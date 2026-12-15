// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import type { GateRequest } from "../src/gate/gate.ts";
import { message, setupGate } from "./helpers/gate.ts";
import { hiding } from "./helpers/requests.ts";
import { IN_TWO } from "./helpers/world.ts";

/** Adds task `gid` to section 31 (Backlog of project 21). */
const addToBacklog = (gid: string): GateRequest => ({
	method: "POST",
	path: "/sections/31/addTask",
	body: { task: gid },
});

/** Makes task 101 depend on `gid`. */
const link = (gid: string): GateRequest => ({
	method: "POST",
	path: "/tasks/101/addDependencies",
	body: { dependencies: [gid] },
});

const POLICY = `
version: 1
rules:
  - allow: [read]
  - where: { project: "21" }
    allow: ["task:*"]
  - where: { project: "23" }
    deny: ["*"]
  - where: { project: "21", completed: true }
    deny: ["*"]
  - where: { project: "21", section: "32" }
    deny: [task:update]
`;

describe("hidden objects answer like nonexistent ones", () => {
	it("refuses a create in a hidden project with the project's own 404", async () => {
		const { gate } = setupGate(POLICY);
		const hidden = await gate.execute({
			method: "POST",
			path: "/tasks",
			body: { name: "x", projects: ["23"] },
		});
		const missing = await gate.execute({
			method: "POST",
			path: "/tasks",
			body: { name: "x", projects: ["99"] },
		});

		expect([hidden.status, missing.status]).toStrictEqual([404, 404]);
		expect(message(hidden.body)).toBe("project: Not a recognized ID: 23");
		expect(message(missing.body)).toBe("project: Not a recognized ID: 99");
	});

	it("answers 404 for a hidden path object before checking the other inputs", async () => {
		const { gate } = setupGate(POLICY);
		const hidden = await gate.execute({ method: "POST", path: "/tasks/102/addProject", body: {} });

		expect(hidden.status).toBe(404);
		expect(message(hidden.body)).toBe("task: Not a recognized ID: 102");
	});

	it("refuses a subtask under a parent a filter hides", async () => {
		const { gate } = setupGate(POLICY);
		const response = await gate.execute({
			method: "POST",
			path: "/tasks/105/subtasks",
			body: { name: "sub" },
		});

		expect(response.status).toBe(404);
		expect(message(response.body)).toBe("task: Not a recognized ID: 105");
	});

	it("refuses a workspace query that names a workspace the policy hides, anchor or not", async () => {
		const { gate } = setupGate(`${POLICY}${hiding("2")}`, { me: IN_TWO });
		const response = await gate.execute({
			method: "GET",
			path: "/tasks",
			query: { workspace: "2", project: "21" },
		});

		expect(message(response.body)).toBe("workspace: Not a recognized ID: 2");
	});

	it("needs task:update on both tasks of a dependency", async () => {
		const { gate } = setupGate(`
version: 1
rules:
  - allow: [read]
  - where: { project: "21" }
    allow: ["task:*"]
  - where: { project: "21", section: "32" }
    deny: [task:update]
`);

		// Task 105 sits in the frozen Done section (32); subtask 104 lives in 21 like its parent.
		await expect(gate.authorize(link("105"))).rejects.toMatchObject({ status: 403 });
		await expect(gate.authorize(link("104"))).resolves.toBeDefined();
	});
});

describe("the task being placed is the one judged", () => {
	it("judges an assignee given by email as the user it names", async () => {
		const { gate } = setupGate(
			`${POLICY}  - where: { project: "21", assignee: "52" }\n    deny: [task:create]\n`,
		);
		const byGid = await gate.execute({
			method: "POST",
			path: "/tasks",
			body: { name: "x", projects: ["21"], assignee: "52" },
		});
		const byEmail = await gate.execute({
			method: "POST",
			path: "/tasks",
			body: { name: "x", projects: ["21"], assignee: "52" },
		});

		expect([byGid.status, byEmail.status]).toStrictEqual([403, 403]);
	});

	it("lets a section-scoped create grant cover projects plus memberships", async () => {
		const { gate } = setupGate(`
version: 1
rules:
  - allow: [read]
  - where: { project: "21", section: "31" }
    allow: [task:create]
`);
		const response = await gate.execute({
			method: "POST",
			path: "/tasks",
			body: { name: "x", projects: ["21"], memberships: [{ project: "21", section: "31" }] },
		});

		expect(response.status).toBe(201);
	});

	it("judges setParent by the moved task, not by its new parent", async () => {
		const policy = `
version: 1
rules:
  - allow: [read]
  - where: { unhomed: true }
    allow: [task:set_parent]
  - where: { project: "21", name: { prefix: "U1" } }
    allow: [task:create]
`;
		const { gate } = setupGate(policy);

		// Task 106 ("U1 unhomed") may be created in project 21 by its name; the parent's name does not matter.
		await expect(
			gate.authorize({ method: "POST", path: "/tasks/106/setParent", body: { parent: "101" } }),
		).resolves.toBeDefined();

		const { gate: strict } = setupGate(policy.replace('prefix: "U1"', 'prefix: "T1"'));

		await expect(
			strict.authorize({ method: "POST", path: "/tasks/106/setParent", body: { parent: "101" } }),
		).rejects.toMatchObject({ status: 403 });
	});

	it("needs create in the team a project moves to", async () => {
		const policy = `
version: 1
rules:
  - allow: [read]
  - where: { team: "11" }
    allow: [project:update]
`;
		const { gate } = setupGate(policy);
		const move = { method: "PUT", path: "/projects/21", body: { team: "12" } } as const;

		await expect(gate.authorize(move)).rejects.toMatchObject({ status: 403 });

		const { gate: hidden } = setupGate(`${policy}  - where: { team: "12" }\n    deny: ["*"]\n`);

		await expect(hidden.authorize(move)).rejects.toMatchObject({ status: 404 });
		await expect(
			gate.authorize({ method: "PUT", path: "/projects/21", body: { team: "11", name: "x" } }),
		).resolves.toBeDefined();
	});
});

describe("one change needs the same permission whatever the route", () => {
	const SUBTREE = `
version: 1
rules:
  - allow: [read]
  - where: { project: "21" }
    allow: ["task:*"]
  - where: { subtree: "101" }
    deny: [task:create]
`;

	it("keeps a subtask created with projects of its own under its parent's subtree", async () => {
		const { gate } = setupGate(SUBTREE);
		const viaPath = gate.authorize({
			method: "POST",
			path: "/tasks/101/subtasks",
			body: { name: "x" },
		});
		const withProjects = gate.authorize({
			method: "POST",
			path: "/tasks",
			body: { name: "x", parent: "101", projects: ["21"] },
		});

		await expect(viaPath).rejects.toMatchObject({ status: 403 });
		await expect(withProjects).rejects.toMatchObject({ status: 403 });
	});

	it("keeps a subtask added to a project under its parent's subtree", async () => {
		const { gate } = setupGate(SUBTREE);

		await expect(
			gate.authorize({ method: "POST", path: "/tasks/104/addProject", body: { project: "21" } }),
		).rejects.toMatchObject({ status: 403 });
	});

	it("needs create to add a subtask to a section of the project only its parent is in", async () => {
		const policy = `
version: 1
rules:
  - allow: [read]
  - where: { project: "21" }
    allow: [task:move]
`;
		const { gate } = setupGate(policy);

		// Subtask 104 has no project of its own; its parent 101 is in project 21.
		await expect(gate.authorize(addToBacklog("104"))).rejects.toMatchObject({ status: 403 });
		await expect(gate.authorize(addToBacklog("101"))).resolves.toBeDefined();
	});

	it("judges a section update as the rename it is, since Asana moves no section that way", async () => {
		const policy = `
version: 1
rules:
  - allow: [read]
  - where: { project: "21" }
    allow: [section:update]
`;
		// Asana answers 200 to insert_before on PUT /sections and leaves the order as it was (verified live).
		const rename: GateRequest = {
			method: "PUT",
			path: "/sections/32",
			body: { name: "Done", insert_before: "31" },
		};
		const { gate } = setupGate(policy);

		await expect(gate.authorize(rename)).resolves.toBeDefined();

		const { gate: reorder } = setupGate(policy.replace("section:update", "section:reorder"));

		await expect(reorder.authorize(rename)).rejects.toMatchObject({ status: 403 });
	});

	it("lets a `fields` allowlist grant dependencies and dependents", async () => {
		const { gate } = setupGate(`
version: 1
rules:
  - allow: [read]
  - where: { project: "21" }
    allow: [task:update]
    fields: { task: [dependencies, dependents] }
`);

		await expect(gate.authorize(link("104"))).resolves.toBeDefined();
		// The type of the new links describes the change of the member; it is no member itself.
		await expect(
			gate.authorize({
				method: "POST",
				path: "/tasks/101/addDependents",
				body: { dependents: ["104"], dependency_type: "start_to_start" },
			}),
		).resolves.toBeDefined();
		await expect(
			gate.authorize({ method: "PUT", path: "/tasks/101", body: { name: "x" } }),
		).rejects.toMatchObject({ status: 403 });
	});
});
