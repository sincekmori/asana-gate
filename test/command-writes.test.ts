// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { type Body, data, items, message, setupGate } from "./helpers/gate.ts";

// The fake's Command objects (seedCommand in helpers/fake-asana.ts): teamspaces
// 24 and 27, releases 25 and 26, tickets 108 (in 24 and 25), 109 (in 24 and in
// the Secret project 23) and 110 (in 25 alone), to-do 111 of ticket 108, label
// 43 of teamspace 24 and coding agent 55.

const ALL = `version: 1\nrules:\n  - allow: ["*"]\n`;

/** Everything, and the explicit-only start of a coding agent session. */
const SESSIONS = `${ALL}  - allow: [command_coding_agent_session:create]\n`;

/** A gate over a fake that serves Command's objects, under `policy`. */
const commandGate = (policy: string): ReturnType<typeof setupGate> =>
	setupGate(policy, { command: true });

const gids = (body: Body): unknown[] => items(body).map((item) => item.gid);

/** A policy that reads everything, updates releases, and grants `grant` on tickets with a `fields` allowlist. */
const releasing = (fields: string, grant: string): string =>
	[
		"version: 1",
		"rules:",
		"  - allow: [read, command_release:update]",
		`  - allow: [${grant}]`,
		`    fields: { command_ticket: [${fields}] }`,
		"",
	].join("\n");

/** Ticket 108 added to release 26 under `policy`. */
function addToRelease(policy: string): ReturnType<ReturnType<typeof setupGate>["gate"]["execute"]> {
	const { gate } = commandGate(policy);
	return gate.execute({
		method: "POST",
		path: "/command/releases/26/tickets/add",
		body: { tickets: ["108"] },
	});
}

const LABEL = { method: "DELETE", path: "/command/labels/43" } as const;
const IN_24 = { query: { teamspace: "24" } } as const;

const SESSION = { method: "POST", path: "/command/coding_agent_sessions" } as const;
const ON_108 = { target: "108", coding_agent: "55" };

describe("a write of Command's", () => {
	it("creates a ticket where its teamspace and its releases are, shaped by the constraints on tickets", async () => {
		const policy = [
			"version: 1",
			"rules:",
			"  - allow: [read]",
			'  - where: { project: "24" }',
			"    allow: [command_ticket:create]",
			'    apply: { command_ticket: { name: { prefix: "[AI] " } } }',
			"",
		].join("\n");
		const { gate } = commandGate(policy);
		const created = await gate.execute({
			method: "POST",
			path: "/command/tickets",
			body: { name: "Add SSO", teamspace: "24" },
		});
		expect([created.status, data(created.body)]).toMatchObject([
			201,
			{ name: "[AI] Add SSO", teamspace: { gid: "24" } },
		]);
		// In a release as well, where tickets may not be created.
		const refused = await gate.execute({
			method: "POST",
			path: "/command/tickets",
			body: { name: "Ship it", teamspace: "24", releases: ["25"] },
		});
		expect([refused.status, message(refused.body)]).toStrictEqual([
			403,
			"asana-gate: command_ticket:create is not permitted on command_ticket (new)",
		]);
	});

	it("moves a ticket to another teamspace only where it may be created", async () => {
		const { gate } = commandGate(
			`${ALL}  - where: { project: "27" }\n    deny: [command_ticket:create]\n`,
		);
		const moved = await gate.execute({
			method: "PUT",
			path: "/command/tickets/108",
			body: { teamspace: "27" },
		});
		expect([moved.status, message(moved.body)]).toStrictEqual([
			403,
			"asana-gate: command_ticket:create is not permitted on command_ticket 108",
		]);
		// Naming the teamspace it is in moves nothing.
		const kept = await gate.execute({
			method: "PUT",
			path: "/command/tickets/108",
			body: { name: "Fix login now", teamspace: "24" },
		});
		expect(kept.status).toBe(200);
	});

	it("adds a ticket to a release where it may change the ticket's releases and create it", async () => {
		const unlisted = await addToRelease(releasing("name", "command_ticket:update"));
		expect([unlisted.status, message(unlisted.body)]).toStrictEqual([
			403,
			"asana-gate: updating command_ticket.releases is not permitted here (allowed fields: name)",
		]);
		const uncreatable = await addToRelease(releasing("name, releases", "command_ticket:update"));
		expect([uncreatable.status, message(uncreatable.body)]).toStrictEqual([
			403,
			"asana-gate: command_ticket:create is not permitted on command_ticket 108",
		]);
		const { gate } = commandGate(releasing("name, releases", "command_ticket:create"));
		const added = await gate.execute({
			method: "POST",
			path: "/command/releases/26/tickets/add",
			body: { tickets: ["108"] },
		});
		expect([added.status, data(added.body).resource_type]).toStrictEqual([200, "command_release"]);
		const listed = await gate.execute({ method: "GET", path: "/command/releases/26/tickets" });
		expect(gids(listed.body)).toStrictEqual(["108"]);
	});

	it("creates a to-do as a subtask of its ticket", async () => {
		const { gate } = commandGate(
			`version: 1\nrules:\n  - allow: [read]\n  - where: { subtree: "108" }\n    allow: [command_todo:create]\n`,
		);
		const created = await gate.execute({
			method: "POST",
			path: "/command/tickets/108/todos",
			body: { name: "Review" },
		});
		expect([created.status, data(created.body)]).toMatchObject([
			201,
			{ name: "Review", ticket: { gid: "108" } },
		]);
		const elsewhere = await gate.execute({
			method: "POST",
			path: "/command/tickets/110/todos",
			body: { name: "Review" },
		});
		expect(elsewhere.status).toBe(403);
	});

	it("deletes a label as the teamspace the query names allows", async () => {
		const frozen = commandGate(
			`${ALL}  - where: { project: "24" }\n    deny: [command_label:delete]\n`,
		);
		const refused = await frozen.gate.execute({ ...LABEL, ...IN_24 });
		expect([refused.status, message(refused.body)]).toStrictEqual([
			403,
			"asana-gate: command_label:delete is not permitted on command_teamspace 24",
		]);
		const unnamed = await frozen.gate.execute(LABEL);
		expect([unnamed.status, message(unnamed.body)]).toStrictEqual([
			400,
			"teamspace: Missing input",
		]);
		const hidden = commandGate(`${ALL}  - where: { project: "24" }\n    deny: ["*"]\n`);
		const invisible = await hidden.gate.execute({ ...LABEL, ...IN_24 });
		expect([invisible.status, message(invisible.body)]).toStrictEqual([
			404,
			"teamspace: Not a recognized ID: 24",
		]);
		const deleted = await commandGate(ALL).gate.execute({ ...LABEL, ...IN_24 });
		expect(deleted.status).toBe(200);
	});
});

describe("starting a coding agent session", () => {
	it("needs a policy that names the action itself", async () => {
		const refused = await commandGate(ALL).gate.execute({ ...SESSION, body: ON_108 });
		expect([refused.status, message(refused.body)]).toStrictEqual([
			403,
			"asana-gate: command_coding_agent_session:create is not permitted on command_ticket 108",
		]);
		const started = await commandGate(SESSIONS).gate.execute({ ...SESSION, body: ON_108 });
		expect([started.status, data(started.body)]).toMatchObject([
			201,
			{ status: "launching", target: { gid: "108" } },
		]);
		expect(data(started.body).allowed_actions).toStrictEqual([
			"command_coding_agent_session:read",
			"command_coding_agent_session:create",
		]);
	});

	it("runs a coding agent the policy shows, on a ticket or a to-do it shows", async () => {
		const agents = commandGate(`${SESSIONS}  - deny: [command_coding_agent:read]\n`);
		const hiddenAgent = await agents.gate.execute({ ...SESSION, body: ON_108 });
		expect([hiddenAgent.status, message(hiddenAgent.body)]).toStrictEqual([
			404,
			"coding_agent: Not a recognized ID: 55",
		]);
		const secret = commandGate(`${SESSIONS}  - where: { project: "23" }\n    deny: ["*"]\n`);
		const hiddenTicket = await secret.gate.execute({
			...SESSION,
			body: { ...ON_108, target: "109" },
		});
		expect(hiddenTicket.status).toBe(404);
		const onTodo = await secret.gate.execute({ ...SESSION, body: { ...ON_108, target: "111" } });
		expect(data(onTodo.body)).toMatchObject({
			target: { gid: "111", resource_type: "command_todo" },
		});
	});

	it("tells a to-do from a ticket by what Command reads the gid as", async () => {
		// To-dos are hidden, tickets are not: a to-do is no ticket, though both are tasks underneath.
		const { gate } = commandGate(`${SESSIONS}  - deny: [command_todo:read]\n`);
		const onTodo = await gate.execute({ ...SESSION, body: { ...ON_108, target: "111" } });
		expect([onTodo.status, message(onTodo.body)]).toStrictEqual([
			404,
			"ticket: Not a recognized ID: 111",
		]);
		const onTicket = await gate.execute({ ...SESSION, body: ON_108 });
		expect(onTicket.status).toBe(201);
	});
});

describe("linking a release to a teamspace", () => {
	const unlink = { method: "POST", path: "/command/releases/25/teamspaces/remove" } as const;
	const link = { method: "POST", path: "/command/releases/26/teamspaces/add" } as const;
	const body = { teamspaces: ["27"] };

	it("updates the teamspace, and unlinking also its tickets, which leave the release", async () => {
		// Tickets in teamspace 24 are frozen; the teamspaces themselves are not.
		const { gate } = commandGate(
			`${ALL}  - where: { project: "24" }\n    deny: [command_ticket:update]\n`,
		);
		const unlinked = await gate.execute({ ...unlink, body: { teamspaces: ["24"] } });
		expect([unlinked.status, message(unlinked.body)]).toStrictEqual([
			403,
			"asana-gate: command_ticket:update is not permitted on command_teamspace 24",
		]);
		const linked = await gate.execute({ ...link, body });
		expect([linked.status, data(linked.body).teamspaces]).toMatchObject([
			200,
			[{ gid: "24" }, { gid: "27" }],
		]);
		const frozen = commandGate(`${ALL}  - where: { project: "27" }\n    deny: [modify]\n`);
		const refused = await frozen.gate.execute({ ...link, body });
		expect([refused.status, message(refused.body)]).toStrictEqual([
			403,
			"asana-gate: command_teamspace:update is not permitted on command_teamspace 27",
		]);
	});
});
