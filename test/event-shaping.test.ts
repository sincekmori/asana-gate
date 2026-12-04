// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { type Body, items, setupGate } from "./helpers/gate.ts";
import { requests } from "./helpers/requests.ts";

const POLICY = `
version: 1
rules:
  - allow: [read]
  - where: { project: "21" }
    allow: ["task:*"]
    redact: { task: [notes] }
  - where: { project: "23" }
    deny: ["*"]
`;

describe("events", () => {
	it("keeps deleted events of visible parents and clears changes naming hidden objects", async () => {
		const { gate } = setupGate(POLICY);
		const response = await gate.execute({
			method: "GET",
			path: "/events",
			query: { resource: "21", sync: "token-more" },
		});
		const events = items(response.body);

		expect(events.map((event) => (event.resource as Body).gid)).toStrictEqual([
			"101",
			"199",
			"101",
		]);
		expect((events[2]?.change as Body | undefined)?.added_value).toBeNull();
	});

	it("clears a change naming a hidden object by the members the caller selects", async () => {
		const { gate } = setupGate(POLICY);
		const response = await gate.execute({
			method: "GET",
			path: "/events",
			query: {
				resource: "21",
				sync: "token-more",
				opt_fields: "resource.name,change.added_value.name",
			},
		});
		const changes = items(response.body).map((event) => event.change as Body | undefined);

		expect(changes.at(-1)?.added_value).toBeNull();
	});

	it("keeps a change naming an object at workspace level, as a visible object keeps what it names", async () => {
		const { fake, gate } = setupGate(`
version: 1
rules:
  - where: { project: "21" }
    allow: [read]
`);
		const response = await gate.execute({
			method: "GET",
			path: "/events",
			query: { resource: "21", sync: "token-assignee" },
		});

		expect(items(response.body).at(-1)?.change).toStrictEqual({
			field: "assignee",
			action: "changed",
			new_value: { gid: "52", name: "Bob", resource_type: "user" },
		});
		expect(requests(fake).some((sent) => sent.includes("/users/"))).toBe(false);
	});
});
