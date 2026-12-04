// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { data, type Fake, items, setupGate } from "./helpers/gate.ts";
import { asked, notifications, putNotification, TASKS_ONLY } from "./helpers/requests.ts";

/** Everything is readable; a user's email is redacted, and in project 21 the text of stories and status updates. */
const REDACTING = `
version: 1
rules:
  - allow: [read]
    redact: { user: [email] }
  - where: { project: "21" }
    redact: { story: [text], status_update: [text] }
`;

/** Everything is readable but the stories and status updates of project 21. */
const HIDING = `
version: 1
rules:
  - allow: [read]
  - where: { project: "21" }
    deny: [story:read, status_update:read]
`;

/** Posts a status update with a text on project 21; its gid. */
function report(fake: Fake): string {
	const created = fake.api("POST", "/status_updates", {
		parent: "21",
		title: "Blocked",
		text: "the reason",
		status_type: "at_risk",
	});
	return String(data(created.body).gid);
}

/** Stores a notification about task 101 that names story 501, a comment on it. */
const notify = (fake: Fake): void => {
	putNotification(fake, { gid: "601", task: "101", story: "501" });
};

describe("objects that live inside another", () => {
	it("redacts a project's status update where the project holds it, as the project's place says", async () => {
		const { fake, gate } = setupGate(REDACTING);
		const gid = report(fake);
		const whole = await gate.execute({ method: "GET", path: "/projects/21" });

		expect(data(whole.body).current_status).toMatchObject({ gid, title: "Blocked" });
		expect(data(whole.body).current_status_update).toMatchObject({ gid, title: "Blocked" });

		const selected = await gate.execute({
			method: "GET",
			path: "/projects/21",
			query: { opt_fields: "current_status_update.title,current_status_update.text" },
		});

		expect(data(selected.body).current_status_update).toStrictEqual({ gid, title: "Blocked" });
		expect(JSON.stringify([whole.body, selected.body])).not.toContain("the reason");
	});

	it("removes a status update the policy hides from the project that holds it", async () => {
		const { fake, gate } = setupGate(HIDING);
		report(fake);
		const response = await gate.execute({ method: "GET", path: "/projects/21" });

		expect(response.status).toBe(200);
		expect(data(response.body)).toMatchObject({
			current_status: null,
			current_status_update: null,
		});
	});

	it("redacts the story a notification names as the place of its task says", async () => {
		const { fake, gate } = setupGate(REDACTING);
		notify(fake);
		const response = await gate.execute(notifications("story.text"));

		expect(items(response.body)).toStrictEqual([{ gid: "601", story: { gid: "501" } }]);
	});

	it("removes the story of a notification where the policy hides stories", async () => {
		const { fake, gate } = setupGate(HIDING);
		notify(fake);
		const response = await gate.execute(notifications());

		expect(items(response.body)).toMatchObject([{ gid: "601", story: null }]);
	});

	it("places a project's status update by the project, without a request for it", async () => {
		const { fake, gate } = setupGate(REDACTING);
		const gid = report(fake);
		const response = await gate.execute({
			method: "GET",
			path: "/projects/21",
			query: { opt_fields: "current_status_update.text" },
		});

		expect(data(response.body).current_status_update).toStrictEqual({ gid });
		expect(asked(fake, `GET /status_updates/${gid}`)).toBe(0);
	});

	it("loads a nested object to place it, unless the answer carries what it lives in", async () => {
		const { fake, gate } = setupGate(REDACTING);
		notify(fake);
		const loads = (): number => asked(fake, "GET /stories/501");
		await gate.execute(notifications("story.text,story.target"));
		const carried = loads();
		await gate.execute(notifications("story.text"));

		expect([carried, loads()]).toStrictEqual([0, 1]);
	});
});

describe("objects at workspace level", () => {
	it("stay where a visible object names them, whatever the policy says about reading them", async () => {
		const { gate } = setupGate(TASKS_ONLY);
		const response = await gate.execute({
			method: "GET",
			path: "/tasks/107",
			query: { opt_fields: "assignee.name,tags.name" },
		});

		expect(data(response.body)).toMatchObject({
			assignee: { gid: "51", name: "Me" },
			tags: [{ gid: "41", name: "ai-ok" }],
		});
	});

	it("lose the members the policy redacts", async () => {
		const { gate } = setupGate(REDACTING);
		const response = await gate.execute({
			method: "GET",
			path: "/tasks/107",
			query: { opt_fields: "assignee.name,assignee.email" },
		});

		expect(data(response.body).assignee).toStrictEqual({ gid: "51", name: "Me" });
	});
});
