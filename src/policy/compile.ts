// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import type { Action } from "../catalog/resources.ts";
import { expandActionPatterns } from "./actions.ts";
import { compileConstraints, compileFields } from "./compile-constraints.ts";
import type { PolicyFile, PolicyRule, PolicyWhere } from "./schema.ts";
import { compileState, specificityOf } from "./scope.ts";
import {
	type CompiledRule,
	type CompiledWhere,
	LAYER_RANK,
	type LayerRole,
	type Me,
	type Policy,
	PolicyError,
	type PolicyLayer,
} from "./types.ts";

function list<T>(value: T | T[] | undefined): T[] {
	if (value === undefined) {
		return [];
	}
	return Array.isArray(value) ? value : [value];
}

/** The gids a `where` key lists (`me` as the token's own user); `undefined` when it lists none. */
function gids(value: string | string[] | undefined, me?: Me): ReadonlySet<string> | undefined {
	const refs = list(value);
	return refs.length === 0
		? undefined
		: new Set(refs.map((ref) => (ref === "me" && me !== undefined ? me.gid : ref)));
}

function compileWhere(where: PolicyWhere | undefined, me: Me): CompiledWhere {
	if (where === undefined) {
		return {};
	}
	const workspaces = gids(where.workspace);
	const teams = gids(where.team);
	const portfolios = gids(where.portfolio);
	const projects = gids(where.project);
	const sections = gids(where.section);
	const tasks = gids(where.task);
	const subtrees = gids(where.subtree);
	const tags = gids(where.tag);
	const assignees = gids(where.assignee, me);
	const createdBy = gids(where.created_by, me);
	const customFields = Object.entries(where.custom_field ?? {}).map(([fieldGid, value]) => ({
		fieldGid,
		values: new Set(list(value).map(String)),
	}));
	return {
		...(workspaces && { workspaces }),
		...(teams && { teams }),
		...(portfolios && { portfolios }),
		...(projects && { projects }),
		...(sections && { sections }),
		...(tasks && { tasks }),
		...(subtrees && { subtrees }),
		...(where.unhomed === true && { unhomed: true as const }),
		...(tags && { tags }),
		...(assignees && { assignees }),
		...(customFields.length > 0 && { customFields }),
		...(createdBy && { createdBy }),
		...compileState(where),
	};
}

function prefixed(error: unknown, prefix: string): unknown {
	return error instanceof PolicyError ? new PolicyError(`${prefix}: ${error.message}`) : error;
}

function compileRule(
	raw: PolicyRule,
	index: number,
	context: { me: Me; layer: number },
): CompiledRule[] {
	const { layer } = context;
	const where = compileWhere(raw.where, context.me);
	const constraints = compileConstraints(raw, index, context.me);
	const specificity = specificityOf(where);
	const compiled: CompiledRule[] = [];
	const expand = (patterns: readonly string[], kind: "allow" | "deny"): Set<Action> => {
		try {
			return expandActionPatterns(patterns, { grant: kind === "allow" });
		} catch (error) {
			throw prefixed(error, `rules[${index}].${kind}`);
		}
	};
	if (raw.allow !== undefined) {
		const actions = expand(raw.allow, "allow");
		const fields = compileFields(raw.fields, actions, index);
		compiled.push({
			index,
			layer,
			effect: "allow",
			where,
			actions,
			specificity,
			raw,
			...(fields && { fields }),
		});
	}
	if (raw.deny !== undefined) {
		compiled.push({
			index,
			layer,
			effect: "deny",
			where,
			actions: expand(raw.deny, "deny"),
			specificity,
			raw,
		});
	}
	if (constraints !== undefined) {
		compiled.push({
			index,
			layer,
			effect: "constrain",
			where,
			actions: new Set(),
			constraints,
			specificity,
			raw,
		});
	}
	return compiled;
}

/** One policy file to compile, and where it comes from. */
interface PolicySource {
	readonly file: PolicyFile;
	/** The file's path, for messages. */
	readonly path: string;
	readonly role: LayerRole;
}

/**
 * Compiles policy files into one policy for `me`, the user the token
 * belongs to and the `me` a policy may name. The policy allows an action
 * only when every file does. A policy names every other object by gid, so
 * nothing else is asked of Asana to read one.
 */
function compilePolicies(sources: readonly PolicySource[], me: Me): Policy {
	if (sources.length === 0) {
		throw new PolicyError("no policy to compile");
	}
	// From the weakest layer to the strongest, so the strongest wins ties.
	const ordered = sources.toSorted((a, b) => LAYER_RANK[a.role] - LAYER_RANK[b.role]);
	const rules = ordered.flatMap((source, layer) => {
		try {
			return source.file.rules.flatMap((raw, index) => compileRule(raw, index, { me, layer }));
		} catch (error) {
			// With several files, an error says which one it is in.
			throw sources.length > 1 ? prefixed(error, source.path) : error;
		}
	});
	const layers: PolicyLayer[] = ordered.map(({ path: file, role }) => ({ file, role }));
	return { me, layers, rules };
}

/** Compiles one policy file on its own. */
function compilePolicy(file: PolicyFile, me: Me): Policy {
	return compilePolicies([{ file, path: "policy", role: "project" }], me);
}

export { compilePolicies, compilePolicy };
export type { PolicySource };
