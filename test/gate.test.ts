// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { data, items, message, setupGate } from "./helpers/gate.ts";
import { fieldsSentTo, hiding } from "./helpers/requests.ts";
import { IN_TWO } from "./helpers/world.ts";

const POLICY = `
version: 1
rules:
  - allow: [read]
  - where: { project: "21" }
    allow: ["task:*", story:create]
  - where: { project: "21", section: "32" }
    deny: [task:update, task:delete, task:complete]
  - where: { project: "23" }
    deny: ["*"]
  - where: { project: "22" }
    allow: [read]
    fields: { task: [completed, due_on] }
`;

/** The same policy with workspace 2 (Other) hidden. */
const WITHOUT_OTHER = `${POLICY}${hiding("2")}`;

/** A fresh fake Asana and a gate over it, per test. */
function setup(): ReturnType<typeof setupGate> {
	return setupGate(POLICY);
}

describe("gate", () => {
	it("returns visible objects with their allowed actions", async () => {
		const { gate } = setup();
		const response = await gate.execute({ method: "GET", path: "/tasks/101" });

		expect(response.status).toBe(200);
		expect(data(response.body).name).toBe("T1");
		expect(data(response.body).allowed_actions).toStrictEqual(
			expect.arrayContaining(["task:read", "task:update", "task:delete"]),
		);
	});

	it("answers like Asana's 404 for invisible objects, including multi-homed ones", async () => {
		const { gate } = setup();
		const hidden = await gate.execute({ method: "GET", path: "/tasks/102" });

		expect(hidden.status).toBe(404);
		expect(message(hidden.body)).toBe("task: Not a recognized ID: 102");
		await expect(gate.execute({ method: "GET", path: "/tasks/103" })).resolves.toMatchObject({
			status: 404,
		});
	});

	it("hides projects the policy denies, and a workspace it denies", async () => {
		const { gate } = setupGate(WITHOUT_OTHER);

		await expect(gate.execute({ method: "GET", path: "/projects/23" })).resolves.toMatchObject({
			status: 404,
		});
		await expect(
			gate.execute({ method: "GET", path: "/projects/23/tasks" }),
		).resolves.toMatchObject({ status: 404 });
		await expect(gate.execute({ method: "GET", path: "/workspaces/2" })).resolves.toMatchObject({
			status: 404,
		});
	});

	it("lets a subtask inherit its parent's placement without an extra request", async () => {
		const { fake, gate } = setup();
		// The placement comes with the loader's own fetch (parent.memberships.*); the fields
		// name no parent, so this checks that fetch alone.
		const response = await gate.execute({
			method: "GET",
			path: "/tasks/104",
			query: { opt_fields: "name" },
		});

		expect(response.status).toBe(200);
		expect(data(response.body).allowed_actions).toContain("task:update");
		expect(fake.calls.filter((c) => c.url.pathname.endsWith("/tasks/101"))).toHaveLength(0);
	});

	it("judges a subtask's parent by the placement its own fetch carries", async () => {
		const { fake, gate } = setup();
		// The one read of the subtask carries the parent's placement beside the caller's fields.
		const response = await gate.execute({
			method: "GET",
			path: "/tasks/104",
			query: { opt_fields: "name,parent.name" },
		});

		expect(response.status).toBe(200);
		expect(data(response.body).parent).toStrictEqual({ gid: "101", name: "T1" });
		expect(fake.calls.map((c) => c.url.pathname)).toStrictEqual(["/api/1.0/tasks/104"]);
	});

	it("refuses actions the policy does not allow with a 403 that names them", async () => {
		const { fake, gate } = setup();
		const rename = await gate.execute({ method: "PUT", path: "/tasks/105", body: { name: "x" } });

		expect(rename.status).toBe(403);
		expect(message(rename.body)).toContain("task:update is not permitted on task 105");

		const complete = await gate.execute({
			method: "PUT",
			path: "/tasks/105",
			body: { data: { completed: false } },
		});

		expect(complete.status).toBe(403);
		expect(message(complete.body)).toContain("task:complete");
		expect(fake.store.get("task", "105")?.name).toBe("T5 done");
	});

	it("refuses deletes the policy does not grant", async () => {
		const { fake, gate } = setup();

		await expect(gate.execute({ method: "DELETE", path: "/tasks/107" })).resolves.toMatchObject({
			status: 403,
		});
		expect(fake.store.get("task", "107")).toBeDefined();
	});

	it("enforces field allowlists on updates", async () => {
		const { fake, gate } = setup();

		await expect(
			gate.execute({ method: "PUT", path: "/tasks/107", body: { completed: true } }),
		).resolves.toMatchObject({ status: 200 });
		await expect(
			gate.execute({ method: "PUT", path: "/tasks/107", body: { due_on: "2026-12-01" } }),
		).resolves.toMatchObject({ status: 200 });

		const rename = await gate.execute({
			method: "PUT",
			path: "/tasks/107",
			body: { name: "renamed" },
		});

		expect(rename.status).toBe(403);
		expect(message(rename.body)).toContain("task.name");
		expect(fake.store.get("task", "107")?.name).toBe("T7 design");
	});

	it("filters lists, decorates items and asks Asana for the fields it needs", async () => {
		const { fake, gate } = setup();
		const response = await gate.execute({ method: "GET", path: "/projects/21/tasks" });

		expect(response.status).toBe(200);
		expect(items(response.body).map((t) => t.gid)).toStrictEqual(["101", "105"]);
		expect(items(response.body)[1]?.allowed_actions).not.toContain("task:update");
		expect(fieldsSentTo(fake, "/projects/21/tasks")).toStrictEqual(
			expect.arrayContaining([
				"name",
				"memberships.project",
				"memberships.section",
				"parent",
				"workspace",
			]),
		);
	});

	it("refills a page that filtering emptied, keeping the pagination token", async () => {
		const { fake, gate } = setup();
		const response = await gate.execute({
			method: "GET",
			path: "/projects/21/tasks",
			query: { limit: "1" },
		});

		expect(items(response.body).map((t) => t.gid)).toStrictEqual(["101"]);
		expect((response.body.next_page as { offset: string }).offset).toBe("2");
		expect(fake.calls.filter((c) => c.url.pathname.endsWith("/projects/21/tasks"))).toHaveLength(2);
	});

	it("filters typeahead results and the workspace list", async () => {
		const { gate } = setup();
		const typeahead = await gate.execute({
			method: "GET",
			path: "/workspaces/1/typeahead",
			query: { resource_type: "task", query: "T" },
		});

		expect(items(typeahead.body).map((t) => t.gid)).toStrictEqual(["101", "105", "107"]);

		// The workspaces of a user in both are judged one by one, like the items of any list.
		const { gate: both } = setupGate(POLICY, { me: IN_TWO });
		const workspaces = await both.execute({ method: "GET", path: "/workspaces" });

		expect(items(workspaces.body).map((w) => w.gid)).toStrictEqual(["1", "2"]);

		const { gate: narrowed } = setupGate(WITHOUT_OTHER, { me: IN_TWO });
		const shown = await narrowed.execute({ method: "GET", path: "/workspaces" });

		expect(items(shown.body).map((w) => w.gid)).toStrictEqual(["1"]);
	});

	it("evaluates task creation where the task will live", async () => {
		const { gate } = setup();
		const ok = await gate.execute({
			method: "POST",
			path: "/tasks",
			body: { name: "new", projects: ["21"] },
		});

		expect(ok.status).toBe(201);
		expect(data(ok.body).allowed_actions).toContain("task:update");
		await expect(
			gate.execute({ method: "POST", path: "/tasks", body: { name: "new", projects: ["23"] } }),
		).resolves.toMatchObject({ status: 404 });
		await expect(
			gate.execute({ method: "POST", path: "/tasks", body: { name: "new", workspace: "1" } }),
		).resolves.toMatchObject({ status: 403 });
	});

	it("evaluates subtask creation under the parent", async () => {
		const { gate } = setup();

		await expect(
			gate.execute({ method: "POST", path: "/tasks/101/subtasks", body: { name: "sub" } }),
		).resolves.toMatchObject({ status: 201 });
		await expect(
			gate.execute({ method: "POST", path: "/tasks/102/subtasks", body: { name: "sub" } }),
		).resolves.toMatchObject({ status: 404 });
	});

	it("lets stories follow their task", async () => {
		const { gate } = setup();
		const list = await gate.execute({ method: "GET", path: "/tasks/101/stories" });

		expect(items(list.body)[0]?.allowed_actions).toStrictEqual(["story:read", "story:create"]);
		await expect(
			gate.execute({ method: "POST", path: "/tasks/101/stories", body: { text: "hi" } }),
		).resolves.toMatchObject({ status: 201 });
		await expect(
			gate.execute({ method: "POST", path: "/tasks/107/stories", body: { text: "hi" } }),
		).resolves.toMatchObject({ status: 403 });
	});

	it("lets a `fields` allowlist grant reacting to a story without editing it", async () => {
		const { gate } = setupGate(
			"version: 1\nrules:\n  - allow: [read]\n  - allow: [story:update]\n    fields: { story: [reactions] }\n",
		);
		const story = { method: "PUT", path: "/stories/501" } as const;
		const reacted = await gate.execute({
			...story,
			body: { reactions: [{ emoji: "🎉", reacted: true }] },
		});
		const edited = await gate.execute({ ...story, body: { text: "edited" } });

		expect(reacted.status).toBe(200);
		expect([edited.status, message(edited.body)]).toStrictEqual([
			403,
			"asana-gate: updating story.text is not permitted here (allowed fields: reactions)",
		]);
	});
});
