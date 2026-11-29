// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import type { AsanaClient } from "../asana/client.ts";
import type { QueryValue } from "../asana/query.ts";
import { compilePolicies, type PolicySource } from "../policy/compile.ts";
import { type Me, type Policy, PolicyError } from "../policy/types.ts";
import { type AsanaObject, type Ref, refOf, refsOf, stringOf } from "./objects.ts";

/**
 * What a policy leaves to Asana: who the token belongs to, the `me` a rule
 * may name. Everything else a policy names, it names by gid; `init` lists
 * objects by name only for a person to pick their gids from.
 */

interface Named {
	readonly gid: string;
	readonly name: string;
}

/** `{ gid, name }` of a reference that carries both. */
function named(ref: Ref | undefined): Named[] {
	return ref?.name === undefined ? [] : [{ gid: ref.gid, name: ref.name }];
}

/** The first `max` items of the listing at `path`, each with its name; an item without one is left out. */
async function listNamed(
	client: AsanaClient,
	path: string,
	{ max, query = {} }: { readonly max: number; readonly query?: Record<string, QueryValue> },
): Promise<Named[]> {
	const found: Named[] = [];
	for await (const item of client.paginate<AsanaObject>(path, { ...query, opt_fields: ["name"] })) {
		found.push(...named(refOf(item)));
		if (found.length >= max) {
			break;
		}
	}
	return found;
}

/** Who the client's token belongs to, and the workspaces they are in. */
async function whoAmI(client: AsanaClient): Promise<Me> {
	const user = await client.get<AsanaObject>("/users/me", {
		opt_fields: ["name", "email", "workspaces.name"],
	});
	const gid = stringOf(user.gid);
	if (gid === undefined) {
		throw new PolicyError("GET /users/me returned no gid");
	}
	const email = stringOf(user.email);
	const name = stringOf(user.name);
	return {
		gid,
		...(email !== undefined && { email }),
		...(name !== undefined && { name }),
		workspaces: refsOf(user.workspaces).flatMap((workspace) => named(workspace)),
	};
}

/** The policy of `sources`, compiled for the user the client's token belongs to. */
async function policyFor(client: AsanaClient, sources: readonly PolicySource[]): Promise<Policy> {
	return compilePolicies(sources, await whoAmI(client));
}

export { listNamed, policyFor, whoAmI };
export type { Named };
