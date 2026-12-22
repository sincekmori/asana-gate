// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

/**
 * The vocabulary of policy actions: every Asana resource type asana-gate
 * knows, and the verbs that are meaningful for each. An action is written
 * `<resource>:<verb>` in a policy file.
 */
const RESOURCE_VERBS = {
	task: [
		"read",
		"create",
		"update",
		"delete",
		"complete",
		"move",
		"add_project",
		"remove_project",
		"set_parent",
		"assign",
	],
	story: ["read", "create", "update", "delete"],
	attachment: ["read", "create", "delete"],
	section: ["read", "create", "update", "delete", "reorder"],
	project: ["read", "create", "update", "delete", "archive", "manage_members"],
	project_brief: ["read", "create", "update", "delete"],
	status_update: ["read", "create", "delete"],
	project_membership: ["read"],
	project_template: ["read", "create", "delete"],
	task_template: ["read", "delete"],
	custom_field: ["read", "create", "update", "delete"],
	custom_field_setting: ["read", "create", "delete"],
	custom_type: ["read"],
	tag: ["read", "create", "update", "delete", "apply"],
	portfolio: ["read", "create", "update", "delete", "manage_members"],
	portfolio_membership: ["read"],
	project_portfolio_setting: ["read", "update"],
	goal: ["read", "create", "update", "delete"],
	goal_relationship: ["read", "create", "update", "delete"],
	membership: ["read", "create", "update", "delete"],
	team: ["read", "create", "update", "manage_members", "manage_admins"],
	team_membership: ["read"],
	workspace: ["read", "update", "manage_members"],
	workspace_membership: ["read"],
	user: ["read", "update"],
	user_task_list: ["read"],
	notification: ["read", "update"],
	job: ["read"],
	webhook: ["read", "create", "update", "delete"],
	event: ["read"],
	export: ["create"],
	organization_export: ["read", "create"],
	audit_log: ["read"],
	ai_studio_usage: ["read"],
	agent: ["read"],
	access_request: ["read", "create", "update"],
	allocation: ["read", "create", "update", "delete"],
	budget: ["read", "create", "update", "delete"],
	rate: ["read", "create", "update", "delete"],
	role: ["read", "create", "update", "delete"],
	record: ["read", "create", "update", "delete"],
	table: ["read", "create", "update", "delete"],
	rule: ["trigger"],
	ooo_entry: ["read", "create", "update", "delete"],
	time_period: ["read"],
	time_tracking_category: ["read", "create", "update", "delete"],
	time_tracking_entry: ["read", "create", "update", "delete"],
	timesheet_approval_status: ["read", "create", "update"],
	reaction: ["read"],
	command_teamspace: ["read", "create", "update", "delete"],
	command_release: ["read", "create", "update", "delete"],
	command_ticket: ["read", "create", "update", "delete"],
	command_todo: ["read", "create", "update", "delete"],
	command_membership: ["read", "create", "update", "delete"],
	command_label: ["create", "delete"],
	command_coding_agent: ["read"],
	command_coding_agent_session: ["read", "create"],
} as const satisfies Record<string, readonly string[]>;

/** A resource type that policy actions can name. */
type Resource = keyof typeof RESOURCE_VERBS;

/** A verb that some resource supports. */
type Verb = (typeof RESOURCE_VERBS)[Resource][number];

/** A concrete `<resource>:<verb>` action. */
type Action = {
	[R in Resource]: `${R}:${(typeof RESOURCE_VERBS)[R][number]}`;
}[Resource];

/** All resource types, in declaration order. */
const RESOURCES = Object.keys(RESOURCE_VERBS) as Resource[];

/** Every concrete action, in resource declaration order. */
const ALL_ACTIONS: readonly Action[] = RESOURCES.flatMap((resource) =>
	RESOURCE_VERBS[resource].map((verb) => `${resource}:${verb}` as Action),
);

const ACTION_SET: ReadonlySet<string> = new Set(ALL_ACTIONS);

/** Whether `value` is a known resource type. */
function isResource(value: string): value is Resource {
	return Object.hasOwn(RESOURCE_VERBS, value);
}

/** Whether `value` is a known concrete action. */
function isAction(value: string): value is Action {
	return ACTION_SET.has(value);
}

/** The `<resource>:<verb>` action for a pair known to be valid. */
function actionOf(resource: Resource, verb: Verb): Action {
	return `${resource}:${verb}` as Action;
}

/** The verb part of an action. */
function verbOf(action: Action): Verb {
	return action.slice(action.indexOf(":") + 1) as Verb;
}

/** The `<resource>:read` action, when the resource has one. */
function readActionOf(resource: Resource): Action | undefined {
	const action = `${resource}:read`;
	return isAction(action) ? action : undefined;
}

/**
 * Verbs grouped by tier. `read` is the `read` tier; `write` adds every verb
 * that creates or modifies content; `admin` adds the destructive and
 * membership-management verbs.
 */
const VERB_TIERS = {
	read: new Set<Verb>(["read"]),
	write: new Set<Verb>([
		"create",
		"update",
		"complete",
		"move",
		"add_project",
		"remove_project",
		"set_parent",
		"assign",
		"apply",
		"reorder",
		"trigger",
	]),
	admin: new Set<Verb>(["delete", "archive", "manage_members", "manage_admins"]),
} as const;

/**
 * Body members of an `update` that stand for a verb of their own. Updating
 * such a member requires that verb instead of `update`, and a `fields`
 * allowlist naming the member grants that verb. An approval task's
 * `approval_status` completes or reopens it, as `completed` does: Asana
 * keeps the two in step.
 */
const FIELD_VERBS: Partial<Record<Resource, Readonly<Record<string, Verb>>>> = {
	task: { completed: "complete", approval_status: "complete", assignee: "assign" },
	project: { archived: "archive" },
};

/**
 * Actions that are never granted by a group (`read` / `write` / `admin`) or
 * a wildcard (`*`, `webhook:*`, `*:create`): they move data out of Asana or
 * out of asana-gate's control, so a policy must name them literally. A
 * coding agent session hands a ticket or a to-do, and the repositories it
 * names, to a third-party coding agent.
 */
const EXPLICIT_ONLY_ACTIONS: ReadonlySet<Action> = new Set<Action>([
	"webhook:create",
	"webhook:update",
	"export:create",
	"organization_export:create",
	"organization_export:read",
	"audit_log:read",
	"command_coding_agent_session:create",
]);

/**
 * Resources whose objects are objects of another resource underneath, which
 * places them: Command's teamspaces and releases are projects, its tickets
 * tasks, and its to-dos subtasks of their ticket. The Command API answers
 * them in shapes of their own, which carry no placement.
 */
const UNDERLYING: Readonly<Partial<Record<Resource, "project" | "task">>> = {
	command_teamspace: "project",
	command_release: "project",
	command_ticket: "task",
	command_todo: "task",
};

/** The resource underneath objects of `resource` ({@link UNDERLYING}), or `resource` itself. */
function underlyingOf(resource: Resource): Resource {
	return UNDERLYING[resource] ?? resource;
}

/**
 * Per resource of Command's, the resource of the object underneath in what a
 * policy says: an action on one needs the action of the same verb on it
 * ({@link underlyingAction}), and what the policy says of its members holds
 * for those that stand for them. Those of {@link UNDERLYING}, and Command's
 * memberships, which Asana answers as memberships: they live in their
 * teamspace, release or ticket as a membership lives in its parent, rather
 * than being placed as another object.
 */
const UNDERNEATH: Readonly<Partial<Record<Resource, Resource>>> = {
	...UNDERLYING,
	command_membership: "membership",
};

/**
 * The action of the same verb on the object underneath an object of
 * Command's (`command_ticket:update` stands for `task:update`), which must be
 * allowed as well: what is done to one is done to the other.
 */
function underlyingAction(action: Action): Action | undefined {
	const at = action.indexOf(":");
	const underlying = UNDERNEATH[action.slice(0, at) as Resource];
	const beneath = underlying === undefined ? undefined : `${underlying}:${action.slice(at + 1)}`;
	return beneath !== undefined && isAction(beneath) ? beneath : undefined;
}

/**
 * Per resource of Command's, the members of the object underneath that its
 * own members stand for where the names differ (a member of the same name
 * stands for itself): what a policy says of a task's `notes` holds for a
 * ticket's `description`, and what it says of a task's custom fields for the
 * Command fields a teamspace sets up for its tickets (type, size, work
 * stage, labels, ticket ID and predicted dates).
 */
const STANDS_FOR: Readonly<Partial<Record<Resource, Readonly<Record<string, readonly string[]>>>>> =
	{
		command_ticket: {
			description: ["notes"],
			html_description: ["html_notes"],
			is_completed: ["completed"],
			type: ["custom_fields"],
			size: ["custom_fields"],
			work_stage: ["custom_fields"],
			labels: ["custom_fields"],
			short_id: ["custom_fields"],
			predicted_start_on: ["custom_fields"],
			predicted_completion_on: ["custom_fields"],
			teamspace: ["memberships", "projects"],
			releases: ["memberships", "projects"],
		},
		command_todo: { is_completed: ["completed"], ticket: ["parent"] },
		command_teamspace: {
			description: ["notes"],
			html_description: ["html_notes"],
			is_archived: ["archived"],
		},
		command_release: {
			description: ["notes"],
			html_description: ["html_notes"],
			is_completed: ["completed"],
			status: ["current_status_update", "current_status"],
		},
	};

/** The members of the object underneath that `member` of an object of `resource` stands for ({@link STANDS_FOR}). */
function membersUnderneath(resource: Resource, member: string): readonly string[] {
	return STANDS_FOR[resource]?.[member] ?? [member];
}

export {
	actionOf,
	ALL_ACTIONS,
	EXPLICIT_ONLY_ACTIONS,
	FIELD_VERBS,
	isAction,
	isResource,
	readActionOf,
	membersUnderneath,
	RESOURCE_VERBS,
	RESOURCES,
	STANDS_FOR,
	UNDERLYING,
	underlyingAction,
	underlyingOf,
	UNDERNEATH,
	VERB_TIERS,
	verbOf,
};
export type { Action, Resource, Verb };
