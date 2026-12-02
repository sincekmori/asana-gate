// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";

import {
	type Action,
	actionOf,
	readActionOf,
	RESOURCE_VERBS,
	type Resource,
	underlyingAction,
	verbOf,
} from "../catalog/resources.ts";
import { inScope, stateMatches } from "./state.ts";
import { type CompiledRule, type CompiledWhere, compareSpecificity, type Policy } from "./types.ts";

/**
 * One hierarchical placement of an object: the path from the workspace down
 * to it. A task that is multi-homed in several projects has one branch per
 * project, and an object in several workspaces (a user) one per workspace;
 * every branch must allow an action.
 */
interface Branch {
	/** The workspace the object is in here; none above every workspace (a request that names none). */
	readonly workspace?: string;
	readonly team?: string;
	/** Every portfolio (transitively) containing the project, or the portfolio itself. */
	readonly portfolios: ReadonlySet<string>;
	readonly project?: string;
	readonly section?: string;
	/** For task-derived objects: the task first, then its ancestors. */
	readonly taskChain: readonly string[];
	/** For task-derived objects: the task belongs to no project (nor any ancestor). */
	readonly unhomed: boolean;
}

/** The state of an object that policies can filter on. */
interface ObjectState {
	readonly name?: string;
	readonly createdBy?: string;
	readonly completed?: boolean;
	readonly hasParent?: boolean;
	/** The due date (`YYYY-MM-DD` or ISO 8601), or `null` when unset. */
	readonly dueOn?: string | null;
	/** ISO 8601 creation time. */
	readonly createdAt?: string;
}

/** Everything the policy can ask about an object. */
interface Facts {
	readonly branches: readonly Branch[];
	/** Tags on the (underlying) task. */
	readonly tags?: ReadonlySet<string>;
	/** Assignee gid of the (underlying) task, or `null` when unassigned. */
	readonly assignee?: string | null;
	/** Per custom field gid, the value representations (option gid, option name, display value). */
	readonly customFields?: ReadonlyMap<string, ReadonlySet<string>>;
	/** The object's own state, for state predicates. */
	readonly state?: ObjectState;
}

const EMPTY: ReadonlySet<string> = new Set();

/** The branch of a workspace-level object. */
const WORKSPACE_BRANCH: Branch = { portfolios: EMPTY, taskChain: [], unhomed: false };

/** Facts of an object at the level of `workspace` (users, tags, custom field definitions, …), or above every workspace without one. */
function workspaceFacts(workspace?: string): Facts {
	return { branches: [{ ...WORKSPACE_BRANCH, ...(workspace !== undefined && { workspace }) }] };
}

function intersects(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	for (const value of a) {
		if (b.has(value)) {
			return true;
		}
	}
	return false;
}

function hierarchyMatches(where: CompiledWhere, branch: Branch): boolean {
	const [self] = branch.taskChain;
	return (
		inScope(where.workspaces, branch.workspace) &&
		inScope(where.teams, branch.team) &&
		(where.portfolios === undefined || intersects(branch.portfolios, where.portfolios)) &&
		inScope(where.projects, branch.project) &&
		inScope(where.sections, branch.section) &&
		inScope(where.tasks, self) &&
		(where.subtrees === undefined ||
			branch.taskChain.some((gid) => where.subtrees?.has(gid) === true)) &&
		(where.unhomed === undefined || branch.unhomed)
	);
}

function crossMatches(where: CompiledWhere, facts: Facts): boolean {
	if (
		where.tags !== undefined &&
		(facts.tags === undefined || !intersects(facts.tags, where.tags))
	) {
		return false;
	}
	if (where.assignees !== undefined && !inScope(where.assignees, facts.assignee ?? undefined)) {
		return false;
	}
	return (where.customFields ?? []).every((predicate) => {
		const values = facts.customFields?.get(predicate.fieldGid);
		return values !== undefined && intersects(values, predicate.values);
	});
}

/** Whether a compiled scope covers a branch of an object with the given facts. */
function whereMatches(where: CompiledWhere, branch: Branch, facts: Facts): boolean {
	return (
		hierarchyMatches(where, branch) && crossMatches(where, facts) && stateMatches(where, facts)
	);
}

/** The outcome of evaluating one action in one branch. */
interface BranchDecision {
	readonly allowed: boolean;
	/** The most specific matching rules that mention the action; deny wins ties. */
	readonly winners: readonly CompiledRule[];
	/** Every matching rule that mentions the action. */
	readonly considered: readonly CompiledRule[];
}

/** What {@link decideInBranch} evaluates. */
interface BranchQuery {
	readonly policy: Policy;
	readonly branch: Branch;
	readonly facts: Facts;
	readonly action: Action;
}

/**
 * Whether an `allow` rule is a filter: narrowed by a tag, assignee, custom
 * field or state predicate. Filters may widen what can be done with objects
 * that are already visible, but never make an object visible, so their
 * `allow` of a `read` action is ignored.
 */
function isFilterRule(rule: CompiledRule): boolean {
	return rule.effect === "allow" && rule.specificity.cross > 0;
}

/** Whether a rule may decide an action here. */
function applies(rule: CompiledRule, action: Action): boolean {
	return rule.actions.has(action) && !(isFilterRule(rule) && verbOf(action) === "read");
}

/** The rules of each file; a policy without layers counts as one file. */
function rulesOf(policy: Policy): readonly (readonly CompiledRule[])[] {
	const perLayer = policy.layers.map((_layer, index) =>
		policy.rules.filter((rule) => rule.layer === index),
	);
	return perLayer.length === 0 ? [policy.rules] : perLayer;
}

/** Evaluates an action for one branch under some rules: most specific rule wins, deny wins ties, no rule means no decision. */
function decideRules(rules: readonly CompiledRule[], query: BranchQuery): BranchDecision {
	const { branch, facts, action } = query;
	const considered = rules.filter(
		(rule) => applies(rule, action) && whereMatches(rule.where, branch, facts),
	);
	const [first] = considered;
	if (first === undefined) {
		return { allowed: false, winners: [], considered };
	}
	let best = first;
	for (const rule of considered) {
		if (compareSpecificity(rule.specificity, best.specificity) > 0) {
			best = rule;
		}
	}
	const winners = considered.filter(
		(rule) => compareSpecificity(rule.specificity, best.specificity) === 0,
	);
	return { allowed: winners.every((rule) => rule.effect === "allow"), winners, considered };
}

/** Evaluates an action for one branch: every file in force must allow it, each by its own most specific rule, and on an object of Command's the action underneath it too. */
function decideInBranch(query: BranchQuery): BranchDecision {
	const actions = [query.action, underlyingAction(query.action)].filter((one) => one !== undefined);
	const decisions = actions.flatMap((action) =>
		rulesOf(query.policy).map((rules) => decideRules(rules, { ...query, action })),
	);
	return {
		allowed: decisions.every((decision) => decision.allowed),
		winners: decisions.flatMap((decision) => decision.winners),
		considered: decisions.flatMap((decision) => decision.considered),
	};
}

/** The outcome of evaluating one action for an object: AND over its branches. */
interface Decision {
	readonly action: Action;
	readonly allowed: boolean;
	readonly branches: readonly BranchDecision[];
}

/** Evaluates `action` for an object; every branch must allow it. */
function decide(policy: Policy, facts: Facts, action: Action): Decision {
	if (facts.branches.length === 0) {
		return { action, allowed: false, branches: [] };
	}
	const branches = facts.branches.map((branch) =>
		decideInBranch({ policy, branch, facts, action }),
	);
	return { action, allowed: branches.every((b) => b.allowed), branches };
}

/** Whether `action` is allowed for an object. */
function isAllowed(policy: Policy, facts: Facts, action: Action): boolean {
	return decide(policy, facts, action).allowed;
}

/**
 * Whether an object of `resource` is visible: its `read` action is allowed.
 * A resource without a `read` verb has nothing to hide.
 */
function isVisible(policy: Policy, facts: Facts, resource: Resource): boolean {
	const read = readActionOf(resource);
	return read === undefined || isAllowed(policy, facts, read);
}

/** The workspaces of the token's user that the policy shows, which a request may start from; with one of them, it is the one a request means that names none. */
function shownWorkspaces(policy: Policy): Policy["me"]["workspaces"] {
	return policy.me.workspaces.filter((workspace) =>
		isVisible(policy, workspaceFacts(workspace.gid), "workspace"),
	);
}

/** The actions of `resource` currently allowed on an object (empty when invisible). */
function allowedActions(policy: Policy, facts: Facts, resource: Resource): Action[] {
	if (!isVisible(policy, facts, resource)) {
		return [];
	}
	return RESOURCE_VERBS[resource]
		.map((verb) => actionOf(resource, verb))
		.filter((action) => isAllowed(policy, facts, action));
}

/** A full account of how the policy treats one object, for `explain`. */
interface Explanation {
	readonly resource: Resource;
	readonly visible: boolean;
	readonly actions: readonly Decision[];
}

/** Evaluates every action of `resource` against an object's facts. */
function explainResource(policy: Policy, facts: Facts, resource: Resource): Explanation {
	const actions = RESOURCE_VERBS[resource].map((verb) =>
		decide(policy, facts, actionOf(resource, verb)),
	);
	return { resource, visible: isVisible(policy, facts, resource), actions };
}

/**
 * The actions every file in force allows somewhere: what the policy could
 * ever allow. An `allow` counts for the actions it may decide
 * ({@link applies}), but not for one that a `deny` of its file names over
 * the very same scope: the two are equally specific wherever the `allow`
 * applies, and there `deny` wins.
 */
function grantedActions(policy: Policy): Set<Action> {
	const perLayer = rulesOf(policy).map((rules) => {
		const denies = rules.filter((rule) => rule.effect === "deny");
		const allowed = rules
			.filter((rule) => rule.effect === "allow")
			.flatMap((allow) => {
				// The denies over the allow's very scope, found once for all its actions.
				const over = denies.filter((deny) => isDeepStrictEqual(deny.where, allow.where));
				return [...allow.actions].filter(
					(action) => applies(allow, action) && !over.some((deny) => deny.actions.has(action)),
				);
			});
		return new Set(allowed);
	});
	const [first = new Set<Action>(), ...rest] = perLayer;
	return new Set([...first].filter((action) => rest.every((actions) => actions.has(action))));
}

export {
	allowedActions,
	decide,
	decideRules,
	EMPTY,
	explainResource,
	grantedActions,
	isAllowed,
	isFilterRule,
	isVisible,
	rulesOf,
	shownWorkspaces,
	whereMatches,
	WORKSPACE_BRANCH,
	workspaceFacts,
};
export type { Branch, BranchDecision, BranchQuery, Decision, Explanation, Facts, ObjectState };
