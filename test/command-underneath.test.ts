// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { data, items, message, setupGate } from "./helpers/gate.ts";

// Command's objects are projects and tasks underneath (seedCommand in
// helpers/fake-asana.ts): teamspace 24; releases 25 and 26, linked to 24;
// tickets 108 (in 24 and 25), 109 (in 24 and in the Secret project 23) and
// 110 (in 25 alone).

const READ = `version: 1\nrules:\n  - allow: [read]\n`;
const ALL = `version: 1\nrules:\n  - allow: ["*"]\n`;

/** A gate over a fake that serves Command's objects, under `policy`. */
const commandGate = (policy: string): ReturnType<typeof setupGate> =>
	setupGate(policy, { command: true });

const TICKET_108 = { method: "GET", path: "/command/tickets/108" } as const;
const NEW_TICKET = {
	method: "POST",
	path: "/command/tickets",
	body: { name: "Add SSO", teamspace: "24" },
} as const;

describe("what a policy says of the task or the project underneath", () => {
	it("hides through Command what it hides of the object itself", async () => {
		const tasks = commandGate(`${READ}  - where: { project: "23" }\n    deny: [task:read]\n`);
		const hidden = await tasks.gate.execute({ method: "GET", path: "/command/tickets/109" });

		expect([hidden.status, message(hidden.body)]).toStrictEqual([
			404,
			"ticket: Not a recognized ID: 109",
		]);

		const listed = await tasks.gate.execute({
			method: "GET",
			path: "/command/teamspaces/24/tickets",
		});

		expect(items(listed.body).map((item) => item.gid)).toStrictEqual(["108"]);

		const projects = commandGate(`${READ}  - where: { project: "24" }\n    deny: [project:read]\n`);
		const teamspace = await projects.gate.execute({
			method: "GET",
			path: "/command/teamspaces/24",
		});

		expect(teamspace.status).toBe(404);
	});

	it("hides a ticket that a filter hides as a task", async () => {
		const { fake, gate } = commandGate(`${READ}  - where: { tag: "41" }\n    deny: [task:read]\n`);
		fake.api("POST", "/tasks/108/addTag", { tag: "41" });
		const hidden = await gate.execute(TICKET_108);

		expect(hidden.status).toBe(404);
	});

	it("refuses through Command what it refuses on the object itself, confirmations included", async () => {
		const frozen = commandGate(`${ALL}  - where: { project: "24" }\n    deny: [task:update]\n`);
		const renamed = await frozen.gate.execute({
			method: "PUT",
			path: "/command/tickets/108",
			body: { name: "Renamed" },
		});

		expect([renamed.status, message(renamed.body)]).toStrictEqual([
			403,
			"asana-gate: task:update is not permitted on command_ticket 108",
		]);

		const confirmed = commandGate(`${ALL}  - confirm: [task:delete]\n`);
		const deleted = await confirmed.gate.execute({
			method: "DELETE",
			path: "/command/tickets/108",
		});

		expect(deleted.status).toBe(428);
	});

	it("redacts through Command the members that stand for those it redacts", async () => {
		const { gate } = commandGate(`${READ}  - redact: { task: [notes, custom_fields] }\n`);
		const response = await gate.execute(TICKET_108);
		const ticket = data(response.body);

		expect(
			["description", "labels", "short_id"].filter((member) => member in ticket),
		).toStrictEqual([]);
		expect(ticket.name).toBe("Fix login");
	});

	it("shapes a write through Command by the constraints on the object, or refuses one Command cannot meet", async () => {
		const prefixed = commandGate(
			`${ALL}  - where: { project: "24" }\n    apply: { task: { name: { prefix: "[AI] " } } }\n`,
		);
		const created = await prefixed.gate.execute(NEW_TICKET);

		expect([created.status, data(created.body).name]).toStrictEqual([201, "[AI] Add SSO"]);

		const tagged = commandGate(
			`${ALL}  - where: { project: "24" }\n    apply: { task: { tags: { add: ["41"] } } }\n`,
		);
		const refused = await tagged.gate.execute(NEW_TICKET);

		expect([refused.status, message(refused.body)]).toStrictEqual([
			400,
			"asana-gate: the command_ticket does not satisfy the policy: task.tags is set by the policy, and Command does not take it",
		]);

		// A ticket's due date is its task's.
		const dated = commandGate(`${ALL}  - require: { task: { due_on: true } }\n`);
		const undated = await dated.gate.execute(NEW_TICKET);

		expect([undated.status, message(undated.body)]).toStrictEqual([
			400,
			"asana-gate: the command_ticket does not satisfy the policy: due_on is required",
		]);

		const due = await dated.gate.execute({
			...NEW_TICKET,
			body: { ...NEW_TICKET.body, due_on: "2026-12-24" },
		});

		expect(due.status).toBe(201);
	});

	it("holds an update through Command to the fields allowlist of the object", async () => {
		const { gate } = commandGate(
			`${ALL}  - where: { project: "24" }\n    allow: [task:update]\n    fields: { task: [name] }\n`,
		);
		const described = await gate.execute({
			method: "PUT",
			path: "/command/tickets/108",
			body: { description: "New text" },
		});

		expect([described.status, message(described.body)]).toStrictEqual([
			403,
			"asana-gate: updating task.notes is not permitted here (allowed fields: name)",
		]);

		const renamed = await gate.execute({
			method: "PUT",
			path: "/command/tickets/108",
			body: { name: "Fix login now" },
		});

		expect(renamed.status).toBe(200);
	});

	it("needs through Command the verbs a task's members stand for", async () => {
		const policy = `${ALL}  - where: { project: "24" }\n    deny: [task:assign, task:complete]\n`;
		const { gate } = commandGate(policy);
		const assigned = await gate.execute({
			method: "PUT",
			path: "/command/tickets/108",
			body: { assignee: "me" },
		});

		expect([assigned.status, message(assigned.body)]).toStrictEqual([
			403,
			"asana-gate: task:assign is not permitted on command_ticket 108",
		]);

		const completed = await gate.execute({
			method: "PUT",
			path: "/command/todos/111",
			body: { is_completed: true },
		});

		expect([completed.status, message(completed.body)]).toStrictEqual([
			403,
			"asana-gate: task:complete is not permitted on command_todo 111",
		]);
	});
});
