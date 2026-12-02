// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { requestMembers } from "../catalog/members.ts";
import { membersUnderneath, type Resource, STANDS_FOR, UNDERLYING } from "../catalog/resources.ts";
import { REFERENCE_MEMBERS } from "../policy/compile-values.ts";
import {
	applyApplication,
	checkRequirement,
	type FieldApplication,
	type FieldRequirement,
} from "../policy/constraints.ts";
import { constraintsFor } from "../policy/effective.ts";
import type { Facts } from "../policy/evaluate.ts";
import type { Policy } from "../policy/types.ts";
import type { FactsLoader } from "./facts.ts";
import { gidsOf, isObject } from "./objects.ts";

type Body = Record<string, unknown>;

/** Reads a member by key; a dotted key (`custom_fields.<gid>`) reaches into nested objects. */
function readMember(body: Body, key: string): unknown {
	let current: unknown = body;
	for (const part of key.split(".")) {
		current = isObject(current) ? current[part] : undefined;
	}
	return current;
}

/** Returns a copy of `body` with the member set; a dotted key creates the objects it passes through. */
function writeMember(body: Body, key: string, value: unknown): Body {
	const [head, ...rest] = key.split(".");
	if (head === undefined || rest.length === 0) {
		return { ...body, [key]: value };
	}
	const nested = body[head];
	return { ...body, [head]: writeMember(isObject(nested) ? nested : {}, rest.join("."), value) };
}

/** The object a request acts on: the policy and the facts the constraints are evaluated against. */
interface Scope {
	readonly policy: Policy;
	readonly facts: Facts;
}

/** A {@link Scope} to shape a request body in, with the loader that finds the users the body names. */
interface ShapeScope extends Scope {
	readonly loader: Pick<FactsLoader, "userGid">;
}

/** What a request body creates or updates, and which of its members the constraints reach (all, without `members`). */
interface ShapeTarget {
	readonly resource: Resource;
	readonly verb: "create" | "update";
	/** The members a body made from a copy or a template may carry itself; the rest is the source's. */
	readonly members?: ReadonlySet<string>;
}

/** A shaped request body, and the constraints it still breaks (empty when it satisfies them). */
interface Shaped {
	readonly data: Body;
	readonly problems: readonly string[];
}

/** Whether `requirements` compare a user member with sets of users, which hold gids. */
const comparesUsers = (key: string, requirements: readonly FieldRequirement[]): boolean =>
	REFERENCE_MEMBERS.get(key) === "user" &&
	requirements.some((r) => r.in !== undefined || r.not_in !== undefined);

/** A user member's value with each user it names (`me`, an email) as their gid; one that names nobody stays. */
async function withUserGids(value: unknown, loader: ShapeScope["loader"]): Promise<unknown> {
	if (Array.isArray(value)) {
		return Promise.all(value.map((item: unknown) => withUserGids(item, loader)));
	}
	return typeof value === "string" ? ((await loader.userGid(value)) ?? value) : value;
}

/**
 * The member of a request for an object of Command's that a request member
 * of the object underneath is, when Command takes one: the one member that
 * stands for it alone (a ticket's `description` for a task's `notes`), or
 * the member of the same name (`name`, `assignee`); `undefined` for one that
 * Command does not take, such as a task's `tags` or one of its custom fields.
 */
function counterpartOf(resource: Resource, member: string): string | undefined {
	const takes = requestMembers(resource) ?? new Set<string>();
	const standing = Object.entries(STANDS_FOR[resource] ?? {});
	const alone = standing.filter(([, beneath]) => beneath.length === 1 && beneath[0] === member);
	const [first] = alone;
	if (first !== undefined) {
		return alone.length === 1 && takes.has(first[0]) ? first[0] : undefined;
	}
	const renamed = standing.some(([own]) => own === member);
	return !renamed && takes.has(member) ? member : undefined;
}

/** A constraint key (`notes`, `custom_fields.<gid>`) of the object underneath, as the key of Command's request it is, if it is one. */
function keyOf(resource: Resource, key: string): string | undefined {
	const [member = key, ...rest] = key.split(".");
	const counterpart = counterpartOf(resource, member);
	return counterpart === undefined ? undefined : [counterpart, ...rest].join(".");
}

/** The constraints on a request for an object of `resource`: its own, and for one of Command's those on the object underneath, through the members that stand for theirs. */
interface InForce {
	readonly applied: [string, FieldApplication][];
	readonly forbidden: string[];
	readonly required: [string, readonly FieldRequirement[]][];
	/** What the constraints underneath ask of a member Command does not take. */
	readonly problems: string[];
}

function inForce(scope: Scope, target: ShapeTarget): InForce {
	const effective = constraintsFor(scope.policy, scope.facts);
	const { members, resource, verb } = target;
	// A constraint reaches the body when it names one of the members the body may carry.
	const reaches = (key: string): boolean =>
		members === undefined || members.has(key.split(".")[0] ?? key);
	const own: InForce = {
		applied: [...(effective.apply.get(resource) ?? [])].filter(([key]) => reaches(key)),
		forbidden: [...(effective.forbid.get(resource) ?? [])].filter((key) => reaches(key)),
		required: [...(effective.require.get(resource) ?? [])].filter(([key]) => reaches(key)),
		problems: [],
	};
	const underlying = UNDERLYING[resource];
	if (underlying === undefined) {
		return own;
	}
	// What is created or updated through Command is the object underneath: its constraints hold, and one
	// that would set or require a member Command does not take cannot be met.
	const beneath = `${underlying}.`;
	for (const [key, application] of effective.apply.get(underlying) ?? []) {
		const mapped = keyOf(resource, key);
		if (mapped !== undefined) {
			own.applied.push([mapped, application]);
		} else if (applyApplication(undefined, application, verb) !== undefined) {
			own.problems.push(`${beneath}${key} is set by the policy, and Command does not take it`);
		}
	}
	for (const key of effective.forbid.get(underlying) ?? []) {
		const mapped = keyOf(resource, key);
		if (mapped !== undefined) {
			own.forbidden.push(mapped);
		}
	}
	for (const [key, requirements] of effective.require.get(underlying) ?? []) {
		const mapped = keyOf(resource, key);
		if (mapped === undefined) {
			const unmet = requirements.flatMap((requirement) =>
				checkRequirement(undefined, requirement, { verb }),
			);
			own.problems.push(
				...unmet.map((violation) => `${beneath}${key} ${violation}, and Command does not take it`),
			);
		} else {
			own.required.push([mapped, requirements]);
		}
	}
	return own;
}

/**
 * Shapes a create or update request body under the constraints in force for
 * its target: applies the `apply` rules, then lists every `forbid` or
 * `require` rule the result does not satisfy. It refuses nothing itself: the
 * gate refuses the request only after its permissions are checked, so that a
 * constraint message cannot reveal an object the policy hides.
 */
async function shapeBody(
	scope: ShapeScope,
	target: ShapeTarget,
	body: Readonly<Body>,
): Promise<Shaped> {
	const { applied, forbidden, required, problems: unmet } = inForce(scope, target);
	let data = { ...body };
	for (const [key, application] of applied) {
		const current = readMember(data, key);
		const next = applyApplication(current, application, target.verb);
		if (next !== current) {
			data = writeMember(data, key, next);
		}
	}
	const problems: string[] = [...unmet];
	for (const key of forbidden) {
		if (readMember(data, key) !== undefined) {
			problems.push(`${key} may not be set`);
		}
	}
	// A request is compared by the users it names, however it names them.
	const violations = await Promise.all(
		required.map(async ([key, requirements]) => {
			const member = readMember(data, key);
			const value = comparesUsers(key, requirements)
				? await withUserGids(member, scope.loader)
				: member;
			return requirements.flatMap((requirement) =>
				checkRequirement(value, requirement, { verb: target.verb }).map(
					(violation) => `${key} ${violation}`,
				),
			);
		}),
	);
	problems.push(...violations.flat());
	return { data, problems };
}

/** An object a request names in its query or body, with the types it may be of: it must be visible. */
interface Named {
	readonly gid: string;
	readonly types: readonly Resource[];
}

/** What a custom field value could name: every text or number in it, alone or in a list, and the `gid` of an object. */
const namedBy = (value: unknown): string[] =>
	(Array.isArray(value) ? value : [value]).flatMap((item: unknown) =>
		typeof item === "number" ? [String(item)] : gidsOf(item),
	);

/**
 * The objects the `reference` custom fields of a body are set to, each with
 * the types its field takes. Only its definition tells such a field from any
 * other, so every field whose value could name something is looked up; and
 * whatever the value of a `reference` field gives is taken for a name,
 * rather than what the gate expects a gid to look like.
 */
async function referencesIn(
	loader: Pick<FactsLoader, "referenceTypes">,
	body: Readonly<Body>,
): Promise<Named[]> {
	const fields = isObject(body.custom_fields) ? Object.entries(body.custom_fields) : [];
	const named = await Promise.all(
		fields.map(async ([field, value]) => {
			const gids = namedBy(value);
			const types = gids.length > 0 ? await loader.referenceTypes(field) : undefined;
			return types === undefined ? [] : gids.map((gid) => ({ gid, types }));
		}),
	);
	return named.flat();
}

/**
 * Removes the members the policy redacts for an object of `resource`; for
 * one of Command's, also those that stand for a member the policy redacts
 * of the object underneath (a ticket's `description` for a task's `notes`).
 */
function redactObject(scope: Scope, resource: Resource, object: Body): Body {
	const { redact } = constraintsFor(scope.policy, scope.facts);
	const own = redact.get(resource);
	const underlying = UNDERLYING[resource];
	const beneath = underlying === undefined ? undefined : redact.get(underlying);
	if ((own?.size ?? 0) === 0 && (beneath?.size ?? 0) === 0) {
		return object;
	}
	const redacted = (key: string): boolean =>
		own?.has(key) === true ||
		membersUnderneath(resource, key).some((member) => beneath?.has(member) === true);
	return Object.fromEntries(Object.entries(object).filter(([key]) => !redacted(key)));
}

export { redactObject, referencesIn, shapeBody };
export type { Named, Scope, Shaped, ShapeTarget };
