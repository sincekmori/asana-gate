// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { AsanaClient } from "../../src/asana/client.ts";
import { Gate } from "../../src/gate/gate.ts";
import { compilePolicy } from "../../src/policy/compile.ts";
import { parsePolicy } from "../../src/policy/load.ts";
import type { Me } from "../../src/policy/types.ts";
import { createFakeAsana, type FakeOptions } from "./fake-asana.ts";
import { ME } from "./world.ts";

export type Fake = ReturnType<typeof createFakeAsana>;
export type Body = Record<string, unknown>;

/** How {@link setupGate} builds the gate: the fake's options, and what a test puts in place of the defaults. */
export interface SetupOptions extends FakeOptions {
	/** Whom the policy is compiled for (default: the fake world's own user). */
	readonly me?: Me;
	/** The `fetch` the client sends with, made from the fake (default: the fake's own). */
	readonly fetch?: (fake: Fake) => typeof globalThis.fetch;
}

/** A fresh fake Asana and a gate over it, compiled from `policy`. */
export function setupGate(policy: string, options: SetupOptions = {}): { fake: Fake; gate: Gate } {
	const fake = createFakeAsana(options);
	const fetch = options.fetch?.(fake) ?? fake.fetch;
	const client = new AsanaClient({ token: "test-token", fetch, maxRetries: 0 });
	const compiled = compilePolicy(parsePolicy(policy), options.me ?? ME);
	return { fake, gate: new Gate({ client, policy: compiled }) };
}

/** The `data` object of a response body. */
export const data = (body: Body): Body => body.data as Body;

/**
 * Makes a custom field of `subtype` in workspace 1 (a `reference` field
 * takes `takes`), set to `value` on task 101 when one is given; its gid.
 */
export function customField(
	fake: Fake,
	subtype: string,
	{ value, takes = ["task", "project"] }: { value?: unknown; takes?: readonly string[] } = {},
): string {
	const field = fake.api("POST", "/custom_fields", {
		workspace: "1",
		name: "Field",
		resource_subtype: subtype,
		input_restrictions: [...takes],
	});
	const gid = String(data(field.body).gid);
	if (value !== undefined) {
		fake.api("PUT", "/tasks/101", { custom_fields: { [gid]: value } });
	}
	return gid;
}
/** The `data` list of a response body. */
export const items = (body: Body): Body[] => body.data as Body[];
/** The first error message of a response body. */
export const message = (body: Body): string =>
	(body.errors as { message: string }[])[0]?.message ?? "";
