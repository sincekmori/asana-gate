// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { setTimeout as sleep } from "node:timers/promises";

import { splitList } from "../../src/asana/query.ts";
import type { GateRequest } from "../../src/gate/gate.ts";
import type { Fake } from "./gate.ts";

/** What the gate asked of Asana: one `METHOD /path` per request, in order. */
const requests = (fake: Fake): string[] =>
	fake.calls.map((call) => `${call.method} ${call.url.pathname.replace(/^\/api\/1\.0/u, "")}`);

/** How often the gate asked Asana for `request` (`METHOD /path`). */
const asked = (fake: Fake, request: string): number =>
	requests(fake).filter((sent) => sent === request).length;

/** The opt_fields of the first request whose path ends with `path`. */
const fieldsSentTo = (fake: Fake, path: string): string[] =>
	splitList(
		fake.calls
			.find((call) => call.url.pathname.endsWith(path))
			?.url.searchParams.get("opt_fields") ?? "",
	);

/** `fetch`, recording how many requests were in flight as each started; a path in `failing` answers 500. */
function tracked(
	fetch: typeof globalThis.fetch,
	failing: ReadonlySet<string> = new Set(),
): { fetch: typeof globalThis.fetch; concurrency: number[] } {
	const concurrency: number[] = [];
	let inFlight = 0;
	const wrapped: typeof globalThis.fetch = async (input, init) => {
		inFlight += 1;
		concurrency.push(inFlight);
		try {
			// Answer on a later turn, so requests sent together overlap.
			await sleep(1);
			const url = input instanceof Request ? input.url : input;
			const path = new URL(url).pathname.replace(/^\/api\/1\.0/u, "");
			return failing.has(path)
				? Response.json({ errors: [{ message: "Server Error" }] }, { status: 500 })
				: await fetch(input, init);
		} finally {
			inFlight -= 1;
		}
	};
	return { fetch: wrapped, concurrency };
}

/** Read everywhere, but nothing of team Design (project 23, where task 103 is also homed). */
const TEAM_POLICY = `
version: 1
rules:
  - allow: [read]
  - where: { team: "12" }
    deny: ["*"]
`;

/** The same tasks hidden by their project; no rule names a team. */
const PROJECT_POLICY = `
version: 1
rules:
  - allow: [read]
  - where: { project: "23" }
    deny: ["*"]
`;

/** The rule that hides everything in `workspace`, to append to a policy's rules. */
const hiding = (workspace: string): string =>
	`  - where: { workspace: "${workspace}" }\n    deny: ["*"]\n`;

/** Tasks of project 22 only: nothing at workspace level is readable, its team included. */
const TASKS_ONLY = `
version: 1
rules:
  - where: { project: "22" }
    allow: ["task:*"]
`;

/** Stores notification `gid` for user 51 about `task`, naming `story` when one is given. */
function putNotification(
	fake: Fake,
	{ gid, task, story }: { gid: string; task: string; story?: string },
): void {
	fake.store.put({
		gid,
		resource_type: "notification",
		is_read: false,
		user: { gid: "51", resource_type: "user" },
		workspace: { gid: "1", resource_type: "workspace" },
		...(story !== undefined && { story: { gid: story, resource_type: "story" } }),
		work_objects: [{ gid: task, resource_type: "task" }],
	});
}

/** The request for user 51's notifications, with `fields` (Asana's default ones without). */
const notifications = (fields?: string): GateRequest => ({
	method: "GET",
	path: "/users/51/notifications",
	query: { workspace: "1", opt_fields: fields },
});

export {
	asked,
	fieldsSentTo,
	hiding,
	notifications,
	PROJECT_POLICY,
	putNotification,
	requests,
	TASKS_ONLY,
	TEAM_POLICY,
	tracked,
};
