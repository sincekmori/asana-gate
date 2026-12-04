// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { type Body, data, items, message, setupGate } from "./helpers/gate.ts";
import { requests } from "./helpers/requests.ts";

// The fake's Command objects (seedCommand in helpers/fake-asana.ts): teamspaces
// 24 and 27, releases 25 and 26, tickets 108 (in 24 and 25), 109 (in 24 and in
// the Secret project 23) and 110 (in 25 alone), to-do 111 of ticket 108, label
// 43 of teamspace 24 and coding agent 55.

const ALL = `version: 1\nrules:\n  - allow: ["*"]\n`;

/** Everything, except what is in the Secret project (23). */
const SECRET_HIDDEN = `${ALL}  - where: { project: "23" }\n    deny: ["*"]\n`;

/** Release 25 hidden as a release, though its tickets are not, and task 102 secret. */
const RELEASE_HIDDEN = `${SECRET_HIDDEN}  - where: { project: "25" }\n    deny: [command_release:read]\n`;

/** A gate over a fake that serves Command's objects, under `policy`. */
const commandGate = (policy: string): ReturnType<typeof setupGate> =>
	setupGate(policy, { command: true });

const gids = (body: Body): unknown[] => items(body).map((item) => item.gid);

/** Ticket 108 as the gate answers it under `policy`. */
async function ticketUnder(policy: string): Promise<Body> {
	const { gate } = commandGate(policy);
	const response = await gate.execute({ method: "GET", path: "/command/tickets/108" });
	return data(response.body);
}

/** A coding agent session the fake starts on ticket 108 behind the gate's back, and its path. */
function sessionPath(fake: ReturnType<typeof setupGate>["fake"]): string {
	const created = fake.api("POST", "/command/coding_agent_sessions", {
		target: "108",
		coding_agent: "55",
	});
	return `/command/coding_agent_sessions/${String(data(created.body).gid)}`;
}

describe("an object of Command's", () => {
	it("is judged where the task or the project underneath is", async () => {
		const { fake, gate } = commandGate(SECRET_HIDDEN);
		const ticket = await gate.execute({ method: "GET", path: "/command/tickets/108" });

		expect([ticket.status, data(ticket.body).allowed_actions]).toStrictEqual([
			200,
			[
				"command_ticket:read",
				"command_ticket:create",
				"command_ticket:update",
				"command_ticket:delete",
			],
		]);
		// The ticket is read once, and placed by its task.
		expect(requests(fake).slice(0, 2)).toStrictEqual([
			"GET /command/tickets/108",
			"GET /tasks/108",
		]);

		// Ticket 109 is a task in the Secret project too: hidden there, as the task is.
		const hidden = await gate.execute({ method: "GET", path: "/command/tickets/109" });

		expect([hidden.status, message(hidden.body)]).toStrictEqual([
			404,
			"ticket: Not a recognized ID: 109",
		]);

		const task = await gate.execute({ method: "GET", path: "/tasks/109" });

		expect(task.status).toBe(404);
	});

	it("leaves a list where the policy hides the task underneath", async () => {
		const { gate } = commandGate(SECRET_HIDDEN);
		const tickets = await gate.execute({ method: "GET", path: "/command/teamspaces/24/tickets" });

		expect(gids(tickets.body)).toStrictEqual(["108"]);
		// Without opt_fields, an item keeps what Asana answers for it by default.
		expect(items(tickets.body)[0]).toMatchObject({ name: "Fix login", short_id: "T-108" });

		const inRelease = await gate.execute({ method: "GET", path: "/command/releases/25/tickets" });

		expect(gids(inRelease.body)).toStrictEqual(["108", "110"]);
	});

	it("shows the objects it nests as the policy says where each lives", async () => {
		const ticket = await ticketUnder(RELEASE_HIDDEN);

		expect(ticket.teamspace).toMatchObject({ gid: "24", name: "Platform space" });
		expect([ticket.releases, ticket.dependencies]).toStrictEqual([[], []]);
		expect(ticket.todos).toMatchObject([{ gid: "111", resource_type: "command_todo" }]);
		// A label lives in its teamspace, at workspace level: it stays where a visible ticket names it.
		expect(ticket.labels).toMatchObject([{ gid: "43", name: "Bug bash" }]);
	});

	it("refuses a filter that names a hidden one as one that names nothing", async () => {
		const { gate } = commandGate(RELEASE_HIDDEN);
		const filtered = await gate.execute({
			method: "GET",
			path: "/command/teamspaces/24/tickets",
			query: { releases: "25" },
		});

		expect([filtered.status, message(filtered.body)]).toStrictEqual([
			404,
			"release: Not a recognized ID: 25",
		]);

		const shown = await gate.execute({
			method: "GET",
			path: "/command/teamspaces/24/tickets",
			query: { releases: "26" },
		});

		expect([shown.status, gids(shown.body)]).toStrictEqual([200, []]);
	});

	it("names the first in order of the hidden or missing objects a request names", async () => {
		const { gate } = commandGate(RELEASE_HIDDEN);
		const filtered = (releases: string): ReturnType<typeof gate.execute> =>
			gate.execute({ method: "GET", path: "/command/teamspaces/24/tickets", query: { releases } });
		const hiddenFirst = await filtered("25,99999");

		expect(message(hiddenFirst.body)).toBe("release: Not a recognized ID: 25");

		const missingFirst = await filtered("99999,25");

		expect(message(missingFirst.body)).toBe("release: Not a recognized ID: 99999");
	});

	it("shows the labels it holds as the policy says of its own place", async () => {
		const ticket = await ticketUnder(
			`${ALL}  - where: { project: "24" }\n    redact: { command_label: [name] }\n`,
		);

		expect(ticket.labels).toStrictEqual([
			{ gid: "43", resource_type: "command_label", color: "blue" },
		]);
	});

	it("takes actions of its own, which a task's do not grant", async () => {
		const { gate } = commandGate(`version: 1\nrules:\n  - allow: [read, "task:*"]\n`);
		const renamed = await gate.execute({
			method: "PUT",
			path: "/command/tickets/108",
			body: { name: "Fix the login" },
		});

		expect([renamed.status, message(renamed.body)]).toStrictEqual([
			403,
			"asana-gate: command_ticket:update is not permitted on command_ticket 108",
		]);

		const asTask = await gate.execute({
			method: "PUT",
			path: "/tasks/108",
			body: { name: "Fix the login" },
		});

		expect(asTask.status).toBe(200);
	});
});

describe("a coding agent session", () => {
	it("is read where the ticket or the to-do it runs on is", async () => {
		const hidden = commandGate(`${ALL}  - where: { project: "25" }\n    deny: ["*"]\n`);
		const unseen = await hidden.gate.execute({ method: "GET", path: sessionPath(hidden.fake) });

		expect(unseen.status).toBe(404);

		const open = commandGate(ALL);
		const read = await open.gate.execute({ method: "GET", path: sessionPath(open.fake) });

		expect([read.status, data(read.body).target]).toMatchObject([200, { gid: "108" }]);
	});

	it("runs one of the coding agents a workspace lists, as the policy shows them there", async () => {
		const list = {
			method: "GET",
			path: "/command/coding_agents",
			query: { workspace: "1" },
		} as const;
		const open = commandGate(ALL);
		const listed = await open.gate.execute(list);

		expect(items(listed.body)).toMatchObject([{ gid: "55", name: "Cursor" }]);

		const hidden = commandGate(`${ALL}  - deny: [command_coding_agent:read]\n`);
		const none = await hidden.gate.execute(list);

		expect([none.status, items(none.body)]).toStrictEqual([200, []]);
	});
});
