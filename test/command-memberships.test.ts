// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { type Body, data, items, message, setupGate } from "./helpers/gate.ts";

// The fake's Command objects (seedCommand in helpers/fake-asana.ts): teamspace
// 24, release 25, ticket 108 (in 24 and 25), and Bob's (52) memberships 61 of
// teamspace 24 and 62 of ticket 108, which he follows.

const ALL = `version: 1\nrules:\n  - allow: ["*"]\n`;

/** A gate over a fake that serves Command's objects, under `policy`. */
const commandGate = (policy: string): ReturnType<typeof setupGate> =>
	setupGate(policy, { command: true });

const gids = (body: Body): unknown[] => items(body).map((item) => item.gid);

/** Reads everything and grants `grant` besides. */
const granting = (grant: string): string =>
	`version: 1\nrules:\n  - allow: [read]\n  - allow: [${grant}]\n`;

const CREATE = { method: "POST", path: "/command/memberships" } as const;

describe("a membership made through Command", () => {
	it("is listed where its teamspace is, as a membership there", async () => {
		const shown = await commandGate(ALL).gate.execute({
			method: "GET",
			path: "/command/memberships",
			query: { parent: "24" },
		});

		expect([shown.status, gids(shown.body)]).toStrictEqual([200, ["61"]]);

		const { gate } = commandGate(`${ALL}  - deny: [membership:read]\n`);
		const hidden = await gate.execute({
			method: "GET",
			path: "/command/memberships",
			query: { parent: "24" },
		});

		expect([hidden.status, message(hidden.body)]).toStrictEqual([
			403,
			"asana-gate: membership:read is not permitted on command_teamspace 24",
		]);
	});

	it("is hidden with the ticket it is on", async () => {
		const { gate } = commandGate(`${ALL}  - where: { project: "25" }\n    deny: [read]\n`);
		const read = await gate.execute({ method: "GET", path: "/command/memberships/62" });

		expect([read.status, message(read.body)]).toStrictEqual([
			404,
			"command_membership: Not a recognized ID: 62",
		]);

		const shown = await gate.execute({ method: "GET", path: "/command/memberships/61" });

		expect([shown.status, data(shown.body)]).toMatchObject([
			200,
			{ gid: "61", parent: { gid: "24" }, access_level: "editor" },
		]);
	});

	it("is created on a teamspace with membership:create as well, shaped by the constraints on memberships", async () => {
		const unlisted = await commandGate(granting("command_membership:create")).gate.execute({
			...CREATE,
			body: { parent: "24", member: "51", access_level: "editor" },
		});

		expect([unlisted.status, message(unlisted.body)]).toStrictEqual([
			403,
			"asana-gate: membership:create is not permitted on command_teamspace 24",
		]);

		const policy = [
			"version: 1",
			"rules:",
			"  - allow: [read, command_membership:create, membership:create]",
			"    require: { membership: { access_level: { in: [viewer, commenter] } } }",
			"",
		].join("\n");
		const { gate } = commandGate(policy);
		const editor = await gate.execute({
			...CREATE,
			body: { parent: "24", member: "51", access_level: "editor" },
		});

		expect([editor.status, message(editor.body)]).toStrictEqual([
			400,
			"asana-gate: the command_membership does not satisfy the policy: access_level must be one of viewer, commenter",
		]);

		const viewer = await gate.execute({
			...CREATE,
			body: { parent: "24", member: "51", access_level: "viewer" },
		});

		expect([viewer.status, data(viewer.body)]).toMatchObject([
			201,
			{ parent: { gid: "24" }, member: { gid: "51" }, access_level: "viewer" },
		]);
	});

	it("is created on a ticket with task:update as well, since it makes its user a follower", async () => {
		const create = { ...CREATE, body: { parent: "108", member: "51" } };
		const unfollowed = await commandGate(
			granting("command_membership:create, membership:create"),
		).gate.execute(create);

		expect([unfollowed.status, message(unfollowed.body)]).toStrictEqual([
			403,
			"asana-gate: task:update is not permitted on command_ticket 108",
		]);

		const { gate, fake } = commandGate(
			granting("command_membership:create, membership:create, task:update"),
		);
		const created = await gate.execute(create);

		expect(created.status).toBe(201);
		expect(fake.store.get("task", "108")?.followers).toStrictEqual([
			{ gid: "52", resource_type: "user" },
			{ gid: "51", resource_type: "user" },
		]);
	});

	it("is deleted from a ticket with task:update as well, since it takes its user off the followers", async () => {
		const { gate } = commandGate(`${ALL}  - deny: [task:update]\n`);
		const unfollowed = await gate.execute({ method: "DELETE", path: "/command/memberships/62" });

		expect([unfollowed.status, message(unfollowed.body)]).toStrictEqual([
			403,
			"asana-gate: task:update is not permitted on command_membership 62",
		]);

		// A teamspace's membership has no follower to take off.
		const left = await gate.execute({ method: "DELETE", path: "/command/memberships/61" });

		expect(left.status).toBe(200);

		const all = commandGate(ALL);
		const deleted = await all.gate.execute({ method: "DELETE", path: "/command/memberships/62" });

		expect(deleted.status).toBe(200);
		expect(all.fake.store.get("task", "108")?.followers).toStrictEqual([]);
	});

	it("is updated with membership:update as well", async () => {
		const update = {
			method: "PUT",
			path: "/command/memberships/61",
			body: { access_level: "viewer" },
		} as const;
		const refused = await commandGate(`${ALL}  - deny: [membership:update]\n`).gate.execute(update);

		expect([refused.status, message(refused.body)]).toStrictEqual([
			403,
			"asana-gate: membership:update is not permitted on command_membership 61",
		]);

		const updated = await commandGate(ALL).gate.execute(update);

		expect([updated.status, data(updated.body)]).toMatchObject([
			200,
			{ gid: "61", access_level: "viewer" },
		]);
	});
});
