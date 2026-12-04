// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { stringOf } from "../src/json.ts";
import { instructionsFor } from "../src/mcp/instructions.ts";
import { data, setupGate } from "./helpers/gate.ts";
import { hiding } from "./helpers/requests.ts";
import { IN_TWO, ME, WORLD } from "./helpers/world.ts";

const HEADER = "version: 1\nrules:\n";

/** Policies that show the token's user differently through `GET /users/me`. */
const POLICIES = {
	"everything readable": `${HEADER}  - allow: [read]\n`,
	"only a project readable": `${HEADER}  - allow: [workspace:read]\n  - where: { project: "21" }\n    allow: [read]\n`,
	"users readable, the workspace not": `${HEADER}  - allow: [user:read]\n`,
	"email redacted": `${HEADER}  - allow: [read]\n    redact: { user: [email] }\n`,
	"name redacted": `${HEADER}  - allow: [read]\n    redact: { user: [name] }\n`,
};

/** The members of the token's user an agent is shown: by `GET /users/me`, and by the server's instructions. */
async function shownUnder(policy: string): Promise<{ read: string[]; told: string[] }> {
	const { gate } = setupGate(policy);
	const response = await gate.execute({
		method: "GET",
		path: "/users/me",
		query: { opt_fields: "name,email" },
	});
	const me = response.status === 200 ? data(response.body) : {};
	const instructions = instructionsFor(gate.policy);
	return {
		read: [stringOf(me.name), stringOf(me.email)].filter((value) => value !== undefined),
		// The instructions quote the name and give the email as it is.
		told: [WORLD.me.name, WORLD.me.email].filter((value) =>
			instructions.includes(value === WORLD.me.name ? JSON.stringify(value) : value),
		),
	};
}

/** The server's instructions under `policy`, for `me`. */
const told = (policy: string, me = ME): string =>
	instructionsFor(setupGate(policy, { me }).gate.policy);

describe("the instructions about the token's user", () => {
	it.each([
		["everything readable", [WORLD.me.name, WORLD.me.email]],
		["only a project readable", []],
		// Reading a user names no workspace, so it needs none to be readable.
		["users readable, the workspace not", [WORLD.me.name, WORLD.me.email]],
		["email redacted", [WORLD.me.name]],
		["name redacted", [WORLD.me.email]],
	] as const)("tell what GET /users/me shows when %s", async (name, shown) => {
		await expect(shownUnder(POLICIES[name])).resolves.toStrictEqual({
			read: shown,
			told: shown,
		});
	});

	it.each(Object.keys(POLICIES) as (keyof typeof POLICIES)[])(
		"always give the user's gid when %s",
		(name) => {
			const { gate } = setupGate(POLICIES[name]);

			expect(instructionsFor(gate.policy)).toContain(`gid ${WORLD.me.gid}). A user reference`);
		},
	);

	it("name the workspaces of the user that the policy shows, and the one a request means that names none", () => {
		const one =
			'They work in the workspace "Acme" (gid 1), which a tool that takes a workspace means when you name none.';

		expect(told(POLICIES["everything readable"])).toContain(one);
		expect(told(POLICIES["users readable, the workspace not"])).not.toContain("Acme");
		expect(told(POLICIES["everything readable"], IN_TWO)).toContain(
			'They work in these workspaces: "Acme" (gid 1), "Other" (gid 2); name the one you mean wherever a tool takes a workspace.',
		);
		// A workspace the policy hides is not told of, and the other is then the one to mean.
		expect(told(`${POLICIES["everything readable"]}${hiding("2")}`, IN_TWO)).toContain(one);
	});
});
