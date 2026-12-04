// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { renderPolicy } from "../src/cli/skeleton.ts";
import { parsePolicy } from "../src/policy/load.ts";
import type { Me } from "../src/policy/types.ts";
import { data, type Fake, items, setupGate } from "./helpers/gate.ts";
import { callTool, connectMcp, requestOf } from "./helpers/mcp.ts";
import { hiding, requests } from "./helpers/requests.ts";
import { IN_TWO, ME } from "./helpers/world.ts";

const HEADER = "version: 1\nrules:\n";

/** Everything may be read, wherever it is. */
const READ_ANYWHERE = `${HEADER}  - allow: [read]\n`;

/** Everything in workspace 1 (Acme) may be read, and nothing else. */
const READ_IN_ACME = `${HEADER}  - where: { workspace: "1" }\n    allow: [read]\n`;

/** Makes a project in workspace 2 (Other); its gid. */
function elsewhere(fake: Fake): string {
	const project = fake.api("POST", "/projects", { name: "Elsewhere", workspace: "2" });
	return String(data(project.body).gid);
}

/** The status of a GET of `path` under `policy` for `me`, who is in both workspaces unless said otherwise; `{gid}` in it stands for a project made in workspace 2. */
async function statusOf(policy: string, path: string, me: Me = IN_TWO): Promise<number> {
	const { fake, gate } = setupGate(policy, { me });
	const response = await gate.execute({
		method: "GET",
		path: path.replace("{gid}", elsewhere(fake)),
	});
	return response.status;
}

/** The request the tool `name` makes of `input` for `me`, under a policy that reads everything but the workspace `hidden`. */
function toolRequest(
	name: string,
	input: object,
	{ me = ME, hidden }: { readonly me?: Me; readonly hidden?: string } = {},
): unknown {
	const rules = hidden === undefined ? "" : hiding(hidden);
	return requestOf(name, input, setupGate(`${READ_ANYWHERE}${rules}`, { me }).gate.policy);
}

describe("a rule that names no workspace", () => {
	it("holds in every workspace the token reaches", async () => {
		await expect(statusOf(READ_ANYWHERE, "/projects/{gid}")).resolves.toBe(200);
		await expect(statusOf(READ_ANYWHERE, "/projects/21")).resolves.toBe(200);
		await expect(statusOf(READ_ANYWHERE, "/workspaces/2")).resolves.toBe(200);
	});

	it("is all a policy file holds: a workspace of its own is no longer taken", () => {
		expect(() => parsePolicy(`version: 1\nworkspace: "1"\nrules:\n  - allow: [read]\n`)).toThrow(
			'Unrecognized key: "workspace"',
		);
	});
});

describe("a rule that names a workspace", () => {
	it("holds for what is in that workspace alone", async () => {
		await expect(statusOf(READ_IN_ACME, "/projects/21")).resolves.toBe(200);
		await expect(statusOf(READ_IN_ACME, "/users/52")).resolves.toBe(200);
		await expect(statusOf(READ_IN_ACME, "/projects/{gid}")).resolves.toBe(404);
		await expect(statusOf(READ_IN_ACME, "/workspaces/2")).resolves.toBe(404);
	});

	it("decides the workspaces a list across them shows, one by one", async () => {
		const { gate } = setupGate(READ_IN_ACME, { me: IN_TWO });
		const response = await gate.execute({ method: "GET", path: "/workspaces" });

		expect(items(response.body).map((workspace) => workspace.gid)).toStrictEqual(["1"]);
	});

	it("places what a list brings without a workspace of its own in the list's workspace, and else in each of the token's", async () => {
		const { gate } = setupGate(READ_IN_ACME, { me: IN_TWO });
		// A custom field does not tell its workspace: one the list of workspace 1 brings is in it.
		const listed = await gate.execute({ method: "GET", path: "/workspaces/1/custom_fields" });

		expect(items(listed.body).map((field) => field.gid)).toStrictEqual(["61"]);

		// Named by its gid alone it could be in workspace 2 as well, where nothing may be read.
		const alone = await gate.execute({ method: "GET", path: "/custom_fields/61" });

		expect(alone.status).toBe(404);
		// With the token in workspace 1 alone, that is where it is.
		await expect(statusOf(READ_IN_ACME, "/custom_fields/61", ME)).resolves.toBe(200);
	});

	it("keeps what does not tell its workspace hidden wherever a rule could hide it", async () => {
		const policy = `${READ_ANYWHERE}${hiding("2")}`;
		const { gate } = setupGate(policy, { me: IN_TWO });
		const field = await gate.execute({ method: "GET", path: "/custom_fields/61" });

		expect(field.status).toBe(404);
		await expect(statusOf(policy, "/custom_fields/61", ME)).resolves.toBe(200);
	});

	it("judges what a request made in a workspace answers there, when it tells no workspace of its own", async () => {
		const policy = `${HEADER}  - allow: [read, custom_field:create]\n${hiding("2")}`;
		const { gate } = setupGate(policy, { me: IN_TWO });
		const created = await gate.execute({
			method: "POST",
			path: "/custom_fields",
			body: { workspace: "1", name: "Size", resource_subtype: "text" },
		});

		expect(data(created.body).allowed_actions).toContain("custom_field:read");
	});

	it("shows an object an event's change names as each of the token's workspaces says", async () => {
		const policy = `${READ_ANYWHERE}  - where: { workspace: "1" }\n    redact: { user: [name] }\n`;
		const { gate } = setupGate(policy);
		const changes = await gate.execute({
			method: "GET",
			path: "/events",
			query: { resource: "21", sync: "token-assignee" },
		});

		expect(JSON.stringify(changes.body)).toContain('"new_value":{"gid":"52"');
		expect(JSON.stringify(changes.body)).not.toContain("Bob");
	});

	it("is above a rule that names none, and below one that names a team or a project", async () => {
		const policy = `${READ_ANYWHERE}  - where: { workspace: "1" }\n    deny: [project:read]\n  - where: { project: "21" }\n    allow: [project:read]\n`;

		await expect(statusOf(policy, "/projects/22")).resolves.toBe(404);
		await expect(statusOf(policy, "/projects/21")).resolves.toBe(200);
		await expect(statusOf(policy, "/projects/{gid}")).resolves.toBe(200);
	});
});

describe("the workspace a tool means", () => {
	it("is the one its input names, else the only one of the user's that the policy shows", () => {
		expect(toolRequest("asana_list_tags", {})).toMatchObject({ path: "/workspaces/1/tags" });
		expect(toolRequest("asana_list_tags", { workspace: "2" })).toMatchObject({
			path: "/workspaces/2/tags",
		});
		// Of two workspaces the policy hides one: the other is the one to mean.
		expect(
			toolRequest(
				"asana_typeahead",
				{ resource_type: "task", query: "T" },
				{ me: IN_TWO, hidden: "1" },
			),
		).toMatchObject({ path: "/workspaces/2/typeahead" });
		expect(
			toolRequest("asana_create_task", { name: "x" }, { me: IN_TWO, hidden: "2" }),
		).toMatchObject({
			body: { workspace: "1" },
		});
	});

	it("must be named when the policy shows several, or none", () => {
		expect(() => toolRequest("asana_list_tags", {}, { me: IN_TWO })).toThrow(
			"workspace: Missing input; name one of 1 (Acme), 2 (Other)",
		);
		expect(() => toolRequest("asana_search_tasks", { text: "x" }, { hidden: "1" })).toThrow(
			"workspace: Missing input; the policy shows no workspace of the token's user",
		);
		// A task that goes into a project needs no workspace.
		expect(
			toolRequest("asana_create_task", { name: "x", projects: ["21"] }, { me: IN_TWO }),
		).toMatchObject({
			body: { projects: ["21"] },
		});
	});

	it("is asked for by the server like any refusal, when a tool call names none of several", async () => {
		const { client, fake, close } = await connectMcp(READ_ANYWHERE, { me: IN_TWO });
		const refused = await callTool(client, "asana_list_tags", {});

		expect(refused.isError).toBe(true);
		expect(refused.structuredContent).toMatchObject({
			errors: [{ message: "workspace: Missing input; name one of 1 (Acme), 2 (Other)" }],
		});
		expect(requests(fake)).toStrictEqual([]);

		const listed = await callTool(client, "asana_list_tags", { workspace: "1" });

		expect(listed.isError).not.toBe(true);

		await close();
	});
});

describe("the policy init writes", () => {
	it("reads everything, and lists each workspace of the token with its teams and projects to pick gids from", () => {
		const text = renderPolicy([
			{
				workspace: { gid: "1", name: "Acme" },
				teams: [{ gid: "11", name: "Platform" }],
				projects: [{ gid: "21", name: "Backend" }],
			},
			{ workspace: { gid: "2", name: "Other" }, teams: [], projects: [] },
		]);

		expect(parsePolicy(text).rules).toStrictEqual([{ allow: ["read"] }]);
		expect(text).toContain('  # - where: { workspace: "1" }\n');
		expect(text).toContain('  # - where: { team: "11" } # Platform\n');
		expect(text).toContain('  # - where: { project: "21" } # Backend\n');
		expect(text).toContain("  # Other: everything in this workspace alone.\n");
	});
});
