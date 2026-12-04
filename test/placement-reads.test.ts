// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import type { Gate } from "../src/gate/gate.ts";
import { data, items, setupGate } from "./helpers/gate.ts";
import { asked, PROJECT_POLICY, requests } from "./helpers/requests.ts";

/** Everything is readable, but no project whose name starts with "Back" (project 21 is Backend). */
const NAMED_HIDDEN = `
version: 1
rules:
  - allow: [read]
  - where: { name: { prefix: "Back" } }
    deny: [project:read]
`;

/** What GET /tasks/{gid} shows of the task's memberships when asked for `fields`. */
async function membershipsOf(gate: Gate, gid: string, fields: string): Promise<unknown> {
	const response = await gate.execute({
		method: "GET",
		path: `/tasks/${gid}`,
		query: { opt_fields: fields },
	});
	return data(response.body).memberships;
}

describe("the project and the section a task is in", () => {
	it("are judged by what placed the task, their names read from the answer, without a request for either", async () => {
		const { fake, gate } = setupGate(NAMED_HIDDEN);
		const fields = "memberships.project.name,memberships.section.name";

		await expect(membershipsOf(gate, "101", fields)).resolves.toMatchObject([
			{ project: null, section: { gid: "31", name: "Backlog" } },
		]);
		await expect(membershipsOf(gate, "107", fields)).resolves.toMatchObject([
			{ project: { gid: "22", name: "Design System" }, section: { gid: "33", name: "Inbox" } },
		]);
		expect(requests(fake)).toStrictEqual(["GET /tasks/101", "GET /tasks/107"]);
	});

	it("are read from Asana when the answer carries no name to judge them by", async () => {
		const { fake, gate } = setupGate(NAMED_HIDDEN);

		await expect(
			membershipsOf(gate, "101", "memberships.project.resource_type"),
		).resolves.toMatchObject([{ project: null }]);
		expect(requests(fake)).toStrictEqual(["GET /tasks/101", "GET /projects/21"]);
	});

	it("cost the items of a list no request either", async () => {
		const { fake, gate } = setupGate(NAMED_HIDDEN);
		const response = await gate.execute({
			method: "GET",
			path: "/projects/22/tasks",
			query: { opt_fields: "memberships.project.name,memberships.section.name" },
		});

		expect(items(response.body)).toMatchObject([
			{
				gid: "107",
				memberships: [{ project: { name: "Design System" }, section: { name: "Inbox" } }],
			},
		]);
		expect(requests(fake)).toStrictEqual(["GET /projects/22", "GET /projects/22/tasks"]);
	});
});

describe("an object read to answer a request", () => {
	it("is not asked for again to place what it shows that lives in it", async () => {
		const { fake, gate } = setupGate(PROJECT_POLICY);
		const response = await gate.execute({ method: "GET", path: "/projects/21" });

		// The project's status update lives in the project, which the read itself brought.
		expect(data(response.body).current_status_update).toMatchObject({ gid: "91" });
		expect(asked(fake, "GET /projects/21")).toBe(1);
	});
});
