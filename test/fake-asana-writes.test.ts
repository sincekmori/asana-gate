// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { createFakeAsana } from "./helpers/fake-asana.ts";
import { type Body, data, type Fake, items, message } from "./helpers/gate.ts";

/** The body of a request (`"POST /tasks"`) served by the fake, which must succeed. */
function served(fake: Fake, request: string, body: Body = {}): Body {
	const [method = "", path = ""] = request.split(" ");
	const reply = fake.api(method, path, body);

	expect(reply.status, `${request}: ${JSON.stringify(reply.body)}`).toBeLessThan(300);

	return reply.body;
}

const get = (fake: Fake, path: string): Body => served(fake, `GET ${path}`);

const gidsOf = (body: Body): string[] => items(body).map((item) => String(item.gid));

describe("placement routes, which change what Asana holds", () => {
	it("adds a task to a project and takes it out again", () => {
		const fake = createFakeAsana();
		served(fake, "POST /tasks/106/addProject", { project: "22", section: "33" });

		expect(gidsOf(get(fake, "/projects/22/tasks"))).toStrictEqual(["107", "106"]);
		expect(data(get(fake, "/tasks/106?opt_fields=projects")).projects).toStrictEqual([
			{ gid: "22", resource_type: "project" },
		]);

		served(fake, "POST /tasks/106/removeProject", { project: "22" });

		expect(gidsOf(get(fake, "/projects/22/tasks"))).toStrictEqual(["107"]);
	});

	it("places a task where addProject says: at the end, or next to a sibling and in its section", () => {
		const fake = createFakeAsana();
		served(fake, "POST /tasks/106/addProject", { project: "21" });

		expect(gidsOf(get(fake, "/sections/32/tasks"))).toStrictEqual(["105", "106"]);

		served(fake, "POST /tasks/106/addProject", { project: "21", insert_before: "101" });

		expect(gidsOf(get(fake, "/projects/21/tasks"))).toStrictEqual(["103", "106", "101", "105"]);
	});

	it("moves a task to the top of another section of its project", () => {
		const fake = createFakeAsana();
		served(fake, "POST /sections/32/addTask", { task: "101" });

		expect(gidsOf(get(fake, "/sections/31/tasks"))).toStrictEqual(["103"]);
		expect(gidsOf(get(fake, "/sections/32/tasks"))).toStrictEqual(["101", "105"]);
	});

	it("changes a task's parent, and refuses a cycle", () => {
		const fake = createFakeAsana();
		const moved = served(fake, "POST /tasks/104/setParent", { parent: "105" });

		expect((data(moved).parent as Body).gid).toBe("105");
		expect(gidsOf(get(fake, "/tasks/105/subtasks"))).toStrictEqual(["104"]);
		expect(gidsOf(get(fake, "/tasks/101/subtasks"))).toStrictEqual([]);
		expect(fake.api("POST", "/tasks/105/setParent", { parent: "104" }).status).toBe(400);

		served(fake, "POST /tasks/104/setParent", { parent: null });

		expect(data(get(fake, "/tasks/104?opt_fields=parent")).parent).toBeNull();
	});

	it("tags, follows and links tasks", () => {
		const fake = createFakeAsana();
		served(fake, "POST /tasks/101/addTag", { tag: "42" });

		expect(gidsOf(get(fake, "/tags/42/tasks"))).toStrictEqual(["101"]);

		served(fake, "POST /tasks/101/removeTag", { tag: "42" });

		expect(gidsOf(get(fake, "/tags/42/tasks"))).toStrictEqual([]);

		const followed = served(fake, "POST /tasks/101/addFollowers", {
			followers: ["bob@acme.test"],
		});

		expect(data(followed).followers).toStrictEqual([
			{ gid: "52", resource_type: "user", name: "Bob" },
		]);

		served(fake, "POST /tasks/101/addDependencies", { dependencies: ["105"] });

		expect(gidsOf(get(fake, "/tasks/105/dependents"))).toStrictEqual(["101"]);
		expect(fake.api("POST", "/tasks/101/addTag", { tag: "999" }).status).toBe(400);
	});

	it("keeps a project's sections, a portfolio's items and a project's custom fields in order", () => {
		const fake = createFakeAsana();
		const section = data(
			served(fake, "POST /projects/21/sections", { name: "Doing", insert_before: "32" }),
		);

		expect(gidsOf(get(fake, "/projects/21/sections"))).toStrictEqual(["31", section.gid, "32"]);

		served(fake, "POST /portfolios/81/addItem", { item: "21", insert_before: "22" });

		expect(gidsOf(get(fake, "/portfolios/81/items"))).toStrictEqual(["21", "22"]);

		served(fake, "POST /portfolios/81/removeItem", { item: "22" });

		expect(gidsOf(get(fake, "/portfolios/81/items"))).toStrictEqual(["21"]);

		served(fake, "POST /projects/21/addCustomFieldSetting", { custom_field: "61" });
		const settings = items(get(fake, "/projects/21/custom_field_settings?opt_fields=custom_field"));

		expect(settings.map((setting) => (setting.custom_field as Body).gid)).toStrictEqual(["61"]);
		expect(
			data(get(fake, "/projects/21?opt_fields=custom_fields.name")).custom_fields,
		).toStrictEqual([{ gid: "61", name: "Owner" }]);
	});
});

describe("creates", () => {
	it("creates objects where the path or the body puts them, and refuses one with no workspace", () => {
		const fake = createFakeAsana();
		const tag = data(served(fake, "POST /workspaces/1/tags", { name: "new" }));

		expect(gidsOf(get(fake, "/tags?workspace=1"))).toContain(tag.gid);

		const project = data(served(fake, "POST /teams/12/projects", { name: "P" }));

		expect(project).toMatchObject({ team: { gid: "12" }, workspace: { gid: "1" } });

		const missing = fake.api("POST", "/tags", { name: "x" });

		expect([missing.status, message(missing.body)]).toStrictEqual([
			400,
			"workspace: Missing input",
		]);
	});

	it("refuses what Asana refuses: a task placed by memberships alone, a parent changed by PUT", () => {
		const fake = createFakeAsana();
		const memberships = [{ project: "21", section: "31" }];
		const unplaced = fake.api("POST", "/tasks", { name: "x", memberships });

		expect([unplaced.status, message(unplaced.body)]).toStrictEqual([
			400,
			"You should specify one of workspace, parent, projects",
		]);
		expect(fake.api("PUT", "/tasks/104", { parent: "105" }).status).toBe(400);
	});

	it("shows only the members Asana's schema names", () => {
		const fake = createFakeAsana();

		// The store files custom field 61 under workspace 1; Asana's custom field has no workspace.
		expect(data(get(fake, "/custom_fields/61?opt_fields=name,workspace"))).toStrictEqual({
			gid: "61",
			name: "Owner",
		});
		expect(gidsOf(get(fake, "/workspaces/1/custom_fields"))).toStrictEqual(["61"]);
	});

	it("creates a task in its projects, with its custom field values", () => {
		const fake = createFakeAsana();
		const task = data(
			served(fake, "POST /tasks", {
				name: "new",
				projects: ["21"],
				assignee: "me",
				custom_fields: { "61": "72" },
			}),
		);

		expect(task).toMatchObject({
			memberships: [{ project: { gid: "21" }, section: { gid: "31" } }],
			assignee: { gid: "51" },
			workspace: { gid: "1" },
		});
		expect((task.custom_fields as Body[])[0]).toMatchObject({
			gid: "61",
			name: "Owner",
			enum_value: { gid: "72", name: "Human" },
			display_value: "Human",
		});
		expect(gidsOf(get(fake, "/sections/31/tasks"))).toStrictEqual(["103", "101", task.gid]);
	});
});
