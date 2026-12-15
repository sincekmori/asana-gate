// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { type Body, data, message, setupGate } from "./helpers/gate.ts";

// The fake's Command tickets (seedCommand in helpers/fake-asana.ts) have the
// short ID `T-<gid>` in workspace 1: T-108 (in teamspace 24 and release 25)
// and T-109 (in teamspace 24 and in the Secret project 23).

const ALL = `version: 1\nrules:\n  - allow: ["*"]\n`;

/** A gate over a fake that serves Command's objects, under `policy`. */
const commandGate = (policy: string): ReturnType<typeof setupGate> =>
	setupGate(policy, { command: true });

const IN_1 = { workspace: "1" } as const;

/** The paths of the requests other than reads the fake received. */
const written = (calls: readonly { method: string; url: URL }[]): string[] =>
	calls.filter((call) => call.method !== "GET").map((call) => call.url.pathname);

describe("a ticket named by its short ID", () => {
	it("is read in the workspace the request names", async () => {
		const read = await commandGate(ALL).gate.execute({
			method: "GET",
			path: "/command/tickets/T-108",
			query: IN_1,
		});

		expect([read.status, data(read.body)]).toMatchObject([200, { gid: "108", short_id: "T-108" }]);
	});

	it("is judged and changed as the ticket it names, by its gid", async () => {
		const { fake, gate } = commandGate(ALL);
		const renamed = await gate.execute({
			method: "PUT",
			path: "/command/tickets/T-108",
			query: IN_1,
			body: { name: "Fix login now" },
		});
		const todo = await gate.execute({
			method: "POST",
			path: "/command/tickets/T-108/todos",
			query: IN_1,
			body: { name: "Write more tests" },
		});

		expect([renamed.status, todo.status]).toStrictEqual([200, 201]);
		expect(written(fake.calls)).toStrictEqual([
			"/api/1.0/command/tickets/108",
			"/api/1.0/command/tickets/108/todos",
		]);
	});

	it("answers like one that names nothing when the policy hides the ticket, and tells nothing of it", async () => {
		const { gate } = commandGate(`${ALL}  - where: { project: "23" }\n    deny: [read]\n`);
		const named = (shortId: string): ReturnType<typeof gate.execute> =>
			gate.execute({ method: "DELETE", path: `/command/tickets/${shortId}`, query: IN_1 });
		const [hidden, nothing] = await Promise.all([named("T-109"), named("T-999")]);

		expect([hidden.status, message(hidden.body)]).toStrictEqual([
			404,
			"ticket: Not a recognized ID: T-109",
		]);
		expect([nothing.status, message(nothing.body)]).toStrictEqual([
			404,
			"ticket: Not a recognized ID: T-999",
		]);
	});

	it("needs a workspace the policy shows", async () => {
		const { gate } = commandGate(ALL);
		const ticket = { method: "GET", path: "/command/tickets/T-108" } as const;
		const [unnamed, unknown] = await Promise.all([
			gate.execute(ticket),
			gate.execute({ ...ticket, query: { workspace: "999" } }),
		]);

		expect([unnamed.status, message(unnamed.body)]).toStrictEqual([
			400,
			"workspace: Missing input; a ticket named by its short ID is looked up in its workspace",
		]);
		expect([unknown.status, message(unknown.body)]).toStrictEqual([
			404,
			"workspace: Not a recognized ID: 999",
		]);
	});

	it("is sent by its gid in a batch too, where a read or a deletion names the workspace", async () => {
		const { fake, gate } = commandGate(ALL);
		const batch = (action: Body): ReturnType<typeof gate.execute> =>
			gate.execute({ method: "POST", path: "/batch", body: { actions: [action] } });
		const sent = (): unknown =>
			(
				fake.calls.findLast((call) => call.url.pathname.endsWith("/batch"))?.body as
					| Body
					| undefined
			)?.actions;
		// A write carries its body in `data`, so it names no workspace and its short ID cannot be looked up.
		const renamed = await batch({
			method: "put",
			relative_path: "/command/tickets/T-108",
			data: { name: "x" },
		});

		expect([renamed.status, message(renamed.body)]).toStrictEqual([
			400,
			"actions[0]: workspace: Missing input; a ticket named by its short ID is looked up in its workspace",
		]);
		expect(sent()).toBeUndefined();

		const deleted = await batch({
			method: "delete",
			relative_path: "/command/tickets/T-108",
			data: IN_1,
		});

		expect(deleted.status).toBe(200);
		expect(sent()).toStrictEqual([
			{ method: "delete", relative_path: "/command/tickets/108", data: IN_1, options: {} },
		]);
	});
});
