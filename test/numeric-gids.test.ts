// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { message, setupGate } from "./helpers/gate.ts";
import { requests } from "./helpers/requests.ts";

/** Everything but the Secret project (23), and no task created for Bob (52). */
const POLICY = `
version: 1
rules:
  - allow: ["*"]
  - where: { project: "23" }
    deny: ["*"]
  - where: { assignee: "52" }
    deny: [task:create]
`;

/** `POST /tasks` with `body`, through a fresh gate under {@link POLICY}. */
async function created(body: Record<string, unknown>): Promise<{ status: number; text: string }> {
	const { gate } = setupGate(POLICY);
	const response = await gate.execute({ method: "POST", path: "/tasks", body });

	return { status: response.status, text: message(response.body) };
}

describe("a gid sent as a number", () => {
	it("names a hidden project as the same gid sent as a string does", async () => {
		const byNumber = await created({ name: "x", projects: [23] });
		const byString = await created({ name: "x", projects: ["23"] });

		expect(byNumber).toStrictEqual({ status: 404, text: "project: Not a recognized ID: 23" });
		expect(byNumber).toStrictEqual(byString);
	});

	it("names a hidden parent, and a user whose tasks may not be created", async () => {
		const parent = await created({ name: "x", parent: 102 });

		expect(parent).toStrictEqual({ status: 404, text: "task: Not a recognized ID: 102" });

		const forBob = await created({ name: "x", projects: ["21"], assignee: 52 });

		expect(forBob).toStrictEqual({
			status: 403,
			text: "asana-gate: task:create is not permitted on task (new)",
		});
	});

	it("reaches Asana when it names what the policy shows", async () => {
		const { fake, gate } = setupGate(POLICY);
		await gate.execute({ method: "POST", path: "/tasks", body: { name: "x", projects: [21] } });

		expect(requests(fake)).toContain("POST /tasks");
	});

	it("names a hidden object in a batch action, and in Command's requests", async () => {
		const { gate } = setupGate(POLICY);
		const actions = [{ method: "post", relative_path: "/tasks", data: { projects: [23] } }];
		const batch = await gate.execute({ method: "POST", path: "/batch", body: { actions } });

		expect([batch.status, message(batch.body)]).toStrictEqual([
			404,
			"actions[0]: project: Not a recognized ID: 23",
		]);

		const command = setupGate(POLICY, { command: true });
		const added = await command.gate.execute({
			method: "POST",
			path: "/command/releases/26/tickets/add",
			body: { tickets: [109] },
		});

		expect([added.status, message(added.body)]).toStrictEqual([
			404,
			"ticket: Not a recognized ID: 109",
		]);
	});
});
