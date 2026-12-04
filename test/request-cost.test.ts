// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { FactsLoader } from "../src/gate/facts.ts";
import type { Gate } from "../src/gate/gate.ts";
import { type Fake, items, setupGate } from "./helpers/gate.ts";
import {
	asked,
	fieldsSentTo,
	PROJECT_POLICY,
	requests,
	TEAM_POLICY,
	tracked,
} from "./helpers/requests.ts";

/** A gate over the fake whose requests go through {@link tracked}. */
function trackedGate(
	policy: string,
	failing?: ReadonlySet<string>,
): { fake: Fake; gate: Gate; concurrency: number[] } {
	let concurrency: number[] = [];
	const { fake, gate } = setupGate(policy, {
		fetch: (made) => {
			const wrapped = tracked(made.fetch, failing);
			({ concurrency } = wrapped);
			return wrapped.fetch;
		},
	});
	return { fake, gate, concurrency };
}

/** The task members a policy reading nothing but placement does not need. */
const TASK_ATTRIBUTES = [
	"tags",
	"assignee",
	"completed",
	"created_by",
	"created_at",
	"due_on",
	"due_at",
	"custom_fields.gid",
	"custom_fields.display_value",
];

describe("a task's team", () => {
	it("is read from the membership, without fetching the project", async () => {
		const { fake, gate } = setupGate(TEAM_POLICY);
		const response = await gate.execute({ method: "GET", path: "/projects/21/tasks" });

		expect(items(response.body).map((task) => task.gid)).toStrictEqual(["101", "105"]);
		expect(requests(fake)).toStrictEqual(["GET /projects/21", "GET /projects/21/tasks"]);
		expect(fieldsSentTo(fake, "/projects/21/tasks")).toStrictEqual(
			expect.arrayContaining(["memberships.project.team", "parent.memberships.project.team"]),
		);
	});

	it("is read from the project when Asana leaves it out of the membership", async () => {
		const { fake, gate } = setupGate(TEAM_POLICY, {
			unhonoured: (_path, field) => field.endsWith("memberships.project.team"),
		});
		const response = await gate.execute({ method: "GET", path: "/projects/21/tasks" });

		expect(items(response.body).map((task) => task.gid)).toStrictEqual(["101", "105"]);
		expect(requests(fake)).toStrictEqual([
			"GET /projects/21",
			"GET /projects/21/tasks",
			"GET /projects/23",
		]);
	});

	it("is neither asked for nor looked up when no rule names a team", async () => {
		const { fake, gate } = setupGate(PROJECT_POLICY);
		const response = await gate.execute({ method: "GET", path: "/projects/21/tasks" });

		expect(items(response.body).map((task) => task.gid)).toStrictEqual(["101", "105"]);
		expect(requests(fake)).toStrictEqual(["GET /projects/21", "GET /projects/21/tasks"]);
		expect(fieldsSentTo(fake, "/projects/21/tasks")).not.toContain("memberships.project.team");
	});
});

describe("the task members the gate asks for", () => {
	it("are only those the policy's rules read", async () => {
		const { fake, gate } = setupGate(PROJECT_POLICY);
		await gate.execute({ method: "GET", path: "/projects/21/tasks" });
		const sent = fieldsSentTo(fake, "/projects/21/tasks");

		expect(sent).toStrictEqual(
			expect.arrayContaining([
				"name",
				"workspace",
				"parent",
				"memberships.project",
				"memberships.section",
			]),
		);

		for (const member of TASK_ATTRIBUTES) {
			expect(sent).not.toContain(member);
		}
	});

	it.each([
		['tag: "41"', ["tags"]],
		["assignee: me", ["assignee"]],
		['custom_field: { "61": "71" }', ["custom_fields.gid", "custom_fields.enum_value.gid"]],
		["completed: true", ["completed"]],
		["created_by: me", ["created_by"]],
		["created_within: 7d", ["created_at"]],
		["overdue: true", ["due_on", "due_at"]],
	])("include what `where: { %s }` reads", async (where, members) => {
		const { fake, gate } = setupGate(`
version: 1
rules:
  - allow: [read]
  - where: { ${where} }
    deny: [task:delete]
`);
		await gate.execute({ method: "GET", path: "/projects/21/tasks" });

		expect(fieldsSentTo(fake, "/projects/21/tasks")).toStrictEqual(expect.arrayContaining(members));
	});

	it("are all asked for when explain shows every fact", async () => {
		const { fake, gate } = setupGate(PROJECT_POLICY);
		const loader = new FactsLoader({ client: gate.client, policy: gate.policy, allFacts: true });
		const loaded = await loader.load("task", "107");

		expect(loaded?.facts).toMatchObject({
			tags: new Set(["41"]),
			assignee: "51",
			state: { createdBy: "52", completed: false },
			branches: [{ team: "11", project: "22" }],
		});
		expect(requests(fake)).toStrictEqual(["GET /tasks/107"]);
		expect(fieldsSentTo(fake, "/tasks/107")).toStrictEqual(
			expect.arrayContaining([...TASK_ATTRIBUTES, "memberships.project.team"]),
		);
	});
});

/** {@link PROJECT_POLICY}, and nothing in an object whose name starts with "Secret". */
const BY_NAME = `${PROJECT_POLICY}  - where: { name: { prefix: "Secret" } }\n    deny: ["*"]\n`;

describe("what an answer tells of the objects it names", () => {
	it("judges a project's team by the project", async () => {
		const { fake, gate } = setupGate(TEAM_POLICY);
		await gate.execute({ method: "GET", path: "/projects/21", query: { opt_fields: "name,team" } });

		expect(requests(fake)).toStrictEqual(["GET /projects/21"]);
	});

	it("judges a task's sections by the task, loading them only for a rule that names a name", async () => {
		const query = { opt_fields: "name,memberships.section" };
		const plain = setupGate(PROJECT_POLICY);
		await plain.gate.execute({ method: "GET", path: "/projects/21/tasks", query });

		expect(requests(plain.fake)).toStrictEqual(["GET /projects/21", "GET /projects/21/tasks"]);

		// A section selected alone carries no name to match the rule's by.
		const named = setupGate(BY_NAME);
		await named.gate.execute({ method: "GET", path: "/projects/21/tasks", query });

		expect(requests(named.fake)).toContain("GET /sections/31");
	});

	it("does not ask again for an object a list brought, to place what it shows", async () => {
		const { fake, gate } = setupGate(PROJECT_POLICY);
		await gate.execute({
			method: "GET",
			path: "/workspaces/1/projects",
			query: { opt_fields: "name,current_status_update" },
		});

		// Neither a project nor its status update is asked for again to place what the list shows.
		expect(requests(fake)).toStrictEqual(["GET /workspaces/1/projects"]);
	});

	it("lists a portfolio once, however many of the portfolios the policy names hold it", async () => {
		const { fake, gate } = setupGate(`${PROJECT_POLICY}  - where: { portfolio: ["81", "1001"] }
    deny: [task:delete]
`);
		// Portfolio 1001, the first object a fresh fake makes, inside portfolio 81.
		fake.api("POST", "/portfolios", { name: "Nested", workspace: "1" });
		fake.api("POST", "/portfolios/81/addItem", { item: "1001" });
		await gate.execute({ method: "GET", path: "/tasks/101" });

		expect(asked(fake, "GET /portfolios/1001/items")).toBe(1);
	});
});

describe("probing an object of unknown type", () => {
	// GET /events tries project, task, goal, portfolio and section, in that order.
	it("tries the first type alone and the others at once", async () => {
		const { fake, gate, concurrency } = trackedGate(PROJECT_POLICY);
		await gate.execute({ method: "GET", path: "/events", query: { resource: "31" } });

		expect(requests(fake).slice(0, 5)).toStrictEqual([
			"GET /projects/31",
			"GET /tasks/31",
			"GET /goals/31",
			"GET /portfolios/31",
			"GET /sections/31",
		]);
		expect(concurrency.slice(0, 5)).toStrictEqual([1, 1, 2, 3, 4]);
	});

	it("costs one request when the first type is the object's", async () => {
		const { fake, gate } = trackedGate(PROJECT_POLICY);
		await gate.execute({ method: "GET", path: "/events", query: { resource: "21" } });

		expect(requests(fake)).toStrictEqual(["GET /projects/21", "GET /events"]);
	});

	it("ignores an error of a type after the one that exists", async () => {
		const { gate } = trackedGate(PROJECT_POLICY, new Set(["/goals/101"]));
		const response = await gate.execute({
			method: "GET",
			path: "/events",
			query: { resource: "101" },
		});

		expect(response.status).toBe(412);
	});

	it("fails on an error of a type before the one that exists", async () => {
		const { gate } = trackedGate(PROJECT_POLICY, new Set(["/goals/31"]));
		const response = await gate.execute({
			method: "GET",
			path: "/events",
			query: { resource: "31" },
		});

		expect(response.status).toBe(500);
	});
});
