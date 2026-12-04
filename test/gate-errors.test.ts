// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { type Body, data, items, message, setupGate } from "./helpers/gate.ts";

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

/** A fresh fake Asana and a gate over it, per test. */
function setup(): ReturnType<typeof setupGate> {
	return setupGate(POLICY);
}

/** The body of the n-th result of a batch response. */
const batchBody = (body: Body, index: number): Body =>
	(body.data as { body: Body }[])[index]?.body ?? {};

describe("batches, errors and explanations", () => {
	it("refuses a whole batch when one action is refused, and post-processes each result otherwise", async () => {
		const { fake, gate } = setup();
		const refused = await gate.execute({
			method: "POST",
			path: "/batch",
			body: {
				actions: [
					{ relative_path: "/tasks/101", method: "get" },
					{ relative_path: "/tasks/102", method: "get" },
				],
			},
		});

		expect(refused.status).toBe(404);
		expect(fake.calls.filter((c) => c.url.pathname.endsWith("/batch"))).toHaveLength(0);

		const ok = await gate.execute({
			method: "POST",
			path: "/batch",
			body: {
				actions: [
					{ relative_path: "/tasks/101", method: "get", options: { fields: ["name"] } },
					{ relative_path: "/projects/21/tasks", method: "get", data: { limit: 5 } },
				],
			},
		});

		expect(ok.status).toBe(200);
		expect(data(batchBody(ok.body, 0)).allowed_actions).toContain("task:read");
		expect(items(batchBody(ok.body, 1)).map((t) => t.gid)).toStrictEqual(["101", "105"]);
	});

	it("passes Asana's own errors through untouched, sync token included", async () => {
		const { gate } = setup();
		const handshake = await gate.execute({
			method: "GET",
			path: "/events",
			query: { resource: "21" },
		});

		expect(handshake.status).toBe(412);
		expect(handshake.body.sync).toBe("token-1");

		const events = await gate.execute({
			method: "GET",
			path: "/events",
			query: { resource: "21", sync: "token-1" },
		});

		expect(events.status).toBe(200);
		expect(items(events.body).map((e) => (e.resource as { gid: string }).gid)).toStrictEqual([
			"101",
		]);
	});

	it("answers unknown routes like Asana", async () => {
		const { gate } = setup();
		const route = await gate.execute({ method: "GET", path: "/nope" });

		expect(route.status).toBe(404);
		expect(message(route.body)).toBe("No matching route for request");
	});

	it("explains visible objects and hides invisible ones", async () => {
		const { gate } = setup();
		const { explanation } = await gate.explain("task", "105");

		expect(explanation.visible).toBe(true);
		expect(explanation.actions.find((d) => d.action === "task:update")?.allowed).toBe(false);
		await expect(gate.explain("task", "102")).rejects.toMatchObject({ status: 404 });
	});

	it("refuses a batch of more than fifty actions before planning any", async () => {
		const { gate, fake } = setup();
		const actions = Array.from({ length: 51 }, () => ({
			method: "get",
			relative_path: "/tasks/101",
		}));
		const response = await gate.execute({ method: "POST", path: "/batch", body: { actions } });

		expect(response.status).toBe(400);
		expect(message(response.body)).toContain("at most 50");
		expect(fake.calls.filter((c) => c.url.pathname.endsWith("/batch"))).toHaveLength(0);
	});
});
