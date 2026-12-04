// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { AsanaClient } from "../src/asana/client.ts";
import { policyFor } from "../src/gate/identity.ts";
import { parsePolicy } from "../src/policy/load.ts";
import type { Policy } from "../src/policy/types.ts";
import { createFakeAsana } from "./helpers/fake-asana.ts";
import { requests } from "./helpers/requests.ts";

/** A policy that allows reading, compiled for the fake Asana's token; the requests it took. */
async function compiled(): Promise<{ policy: Policy; asked: string[] }> {
	const fake = createFakeAsana();
	const client = new AsanaClient({ token: "test-token", fetch: fake.fetch, maxRetries: 0 });
	const file = parsePolicy("version: 1\nrules:\n  - allow: [read]\n");
	const policy = await policyFor(client, [{ file, path: "policy.yaml", role: "project" }]);
	return { policy, asked: requests(fake) };
}

describe("a policy compiled for a client", () => {
	it("asks Asana who the token belongs to, with the workspaces they are in, and nothing else", async () => {
		const { policy, asked } = await compiled();

		expect(policy.me).toStrictEqual({
			gid: "51",
			email: "me@acme.test",
			name: "Me",
			workspaces: [{ gid: "1", name: "Acme" }],
		});
		expect(asked).toStrictEqual(["GET /users/me"]);
	});
});
