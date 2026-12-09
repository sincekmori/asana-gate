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

/** A policy under which release 25 changes only `members`. */
const releaseFields = (members: string): string =>
	`${ALL}  - where: { project: "25" }\n    allow: [command_release:update]\n    fields: { command_release: [${members}] }\n`;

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

describe("making a release depend on another", () => {
	const waitOn26 = {
		method: "POST",
		path: "/command/releases/25/dependencies/add",
		body: { dependencies: ["26"] },
	} as const;
	const awaited = {
		method: "POST",
		path: "/command/releases/26/dependents/add",
		body: { dependents: ["25"] },
	} as const;

	it("links both releases, each shown as the other's dependency or dependent", async () => {
		const { gate } = commandGate(ALL);
		const added = await gate.execute(waitOn26);

		expect([added.status, data(added.body).dependencies]).toMatchObject([200, [{ gid: "26" }]]);

		const other = await gate.execute({ method: "GET", path: "/command/releases/26" });

		expect(data(other.body).dependents).toMatchObject([{ gid: "25" }]);

		const removed = await gate.execute({
			...awaited,
			path: "/command/releases/26/dependents/remove",
		});

		expect([removed.status, data(removed.body).dependents]).toStrictEqual([200, []]);
	});

	it("updates the other release as well, whichever side the path names", async () => {
		const { gate } = commandGate(
			`${ALL}  - where: { project: "26" }\n    deny: [command_release:update]\n`,
		);
		const refusal = [
			403,
			"asana-gate: command_release:update is not permitted on command_release 26",
		];
		const added = await gate.execute(waitOn26);
		const awaiting = await gate.execute(awaited);

		expect([added.status, message(added.body)]).toStrictEqual(refusal);
		expect([awaiting.status, message(awaiting.body)]).toStrictEqual(refusal);
	});

	it("drops a hidden release from the links shown, and answers one named as Asana answers an unknown gid", async () => {
		const { fake, gate } = commandGate(
			`${ALL}  - where: { project: "26" }\n    deny: [command_release:read]\n`,
		);
		fake.api("POST", "/command/releases/25/dependencies/add", { dependencies: ["26"] });
		const shown = await gate.execute({ method: "GET", path: "/command/releases/25" });

		expect([shown.status, data(shown.body).dependencies]).toStrictEqual([200, []]);

		const refused = await gate.execute({
			method: "POST",
			path: "/command/releases/25/dependents/add",
			body: { dependents: ["26"] },
		});

		expect([refused.status, message(refused.body)]).toStrictEqual([
			404,
			"release: Not a recognized ID: 26",
		]);
	});

	it("holds the links to a `fields` allowlist of the release", async () => {
		const named = commandGate(releaseFields("name"));
		const refused = await named.gate.execute(waitOn26);

		expect([refused.status, message(refused.body)]).toStrictEqual([
			403,
			"asana-gate: updating command_release.dependencies is not permitted here (allowed fields: name)",
		]);

		const linked = commandGate(releaseFields("dependencies"));
		const added = await linked.gate.execute(waitOn26);

		expect(added.status).toBe(200);
	});
});
