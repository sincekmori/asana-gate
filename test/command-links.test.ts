// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { type Body, data, items, message, setupGate } from "./helpers/gate.ts";

// The fake's Command objects (seedCommand in helpers/fake-asana.ts): teamspaces
// 24 and 27; releases 25 and 26, both linked to 24; tickets 108 (in 24 and 25),
// 109 (in 24 and in the Secret project 23) and 110 (in 25 alone).

const ALL = `version: 1\nrules:\n  - allow: ["*"]\n`;

/** A gate over a fake that serves Command's objects, under `policy`. */
const commandGate = (policy: string): ReturnType<typeof setupGate> =>
	setupGate(policy, { command: true });

const gids = (body: Body): unknown[] => items(body).map((item) => item.gid);

const UNLINK_24 = {
	method: "POST",
	path: "/command/releases/25/teamspaces/remove",
	body: { teamspaces: ["24"] },
} as const;

const ADD_108 = {
	method: "POST",
	path: "/command/releases/26/tickets/add",
	body: { tickets: ["108"] },
} as const;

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
			"asana-gate: command_ticket:update is not permitted on command_ticket 108",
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
			"asana-gate: project:update is not permitted on command_teamspace 27",
		]);
	});

	it("takes the teamspace's tickets out of the release, and refuses one the policy hides without naming it", async () => {
		const { fake, gate } = commandGate(`${ALL}  - where: { project: "23" }\n    deny: ["*"]\n`);
		// Ticket 109, in teamspace 24 and the Secret project, goes into release 25 as well.
		fake.api("POST", "/tasks/109/addProject", { project: "25" });
		const refused = await gate.execute(UNLINK_24);

		expect([refused.status, message(refused.body)]).toStrictEqual([
			403,
			"asana-gate: command_ticket:update is not permitted on command_release 25",
		]);

		const open = commandGate(ALL);
		const unlinked = await open.gate.execute(UNLINK_24);

		expect([unlinked.status, data(unlinked.body).teamspaces]).toStrictEqual([200, []]);

		const left = await open.gate.execute({ method: "GET", path: "/command/releases/25/tickets" });

		expect(gids(left.body)).toStrictEqual(["110"]);
	});

	it("is what putting a ticket into a release does when it is not linked to the ticket's teamspace", async () => {
		const { fake, gate } = commandGate(
			`${ALL}  - where: { project: "24" }\n    deny: [command_teamspace:update]\n`,
		);
		// Release 26 is unlinked from teamspace 24 behind the gate's back.
		fake.api("POST", "/command/releases/26/teamspaces/remove", { teamspaces: ["24"] });
		const added = await gate.execute(ADD_108);

		expect([added.status, message(added.body)]).toStrictEqual([
			403,
			"asana-gate: command_teamspace:update is not permitted on command_teamspace 24",
		]);

		const created = await gate.execute({
			method: "POST",
			path: "/command/tickets",
			body: { name: "Ship it", teamspace: "24", releases: ["26"] },
		});

		expect(created.status).toBe(403);

		// Release 25 is linked to it: nothing is linked.
		const kept = await gate.execute({ ...ADD_108, path: "/command/releases/25/tickets/add" });

		expect(kept.status).toBe(200);
	});

	it("refuses a link to a teamspace the policy hides without naming it", async () => {
		const { fake, gate } = commandGate(
			`${ALL}  - where: { project: "24" }\n    deny: [command_teamspace:read]\n`,
		);
		fake.api("POST", "/command/releases/26/teamspaces/remove", { teamspaces: ["24"] });
		const added = await gate.execute(ADD_108);

		expect([added.status, message(added.body)]).toStrictEqual([
			403,
			"asana-gate: command_teamspace:update is not permitted on command_release 26",
		]);
	});
});
