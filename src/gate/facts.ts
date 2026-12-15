// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import type { AsanaClient } from "../asana/client.ts";
import { AsanaApiError, isAbsent } from "../asana/errors.ts";
import { READ_OPERATIONS } from "../catalog/object-operations.ts";
import { type OperationId, OPERATIONS } from "../catalog/operations.gen.ts";
import { RESOURCES, type Resource, UNDERLYING, underlyingOf } from "../catalog/resources.ts";
import { RESPONSE_SCHEMAS } from "../catalog/schemas.gen.ts";
import { type Logger, silentLogger } from "../log.ts";
import {
	type Branch,
	type Facts,
	type ObjectState,
	WORKSPACE_BRANCH,
	workspaceFacts,
} from "../policy/evaluate.ts";
import { isGid } from "../policy/schema.ts";
import { needsTaskChain, portfoliosNamed } from "../policy/scope.ts";
import type { CompiledWhere, Policy } from "../policy/types.ts";
import {
	type AsanaObject,
	gidOf,
	gidsOf,
	isObject,
	type Ref,
	refOf,
	resourceOfType,
	stringOf,
} from "./objects.ts";
import { PortfolioIndex } from "./portfolio-index.ts";
import { isPathSegment } from "./router.ts";
import {
	checkable,
	fieldsOf,
	parseSelection,
	type Selection,
	widenSelection,
} from "./selection.ts";

/** How deep the parent chain of a subtask is followed (Asana nests subtasks up to 5 levels). */
const MAX_PARENT_DEPTH = 5;

/** `parent.`, `parent.parent.`, … up to {@link MAX_PARENT_DEPTH}. */
const ANCESTOR_PREFIXES: readonly string[] = Array.from({ length: MAX_PARENT_DEPTH }, (_, depth) =>
	"parent.".repeat(depth + 1),
);

/** The members of a custom field that hold objects, which a rule names by gid. */
const HELD_OBJECTS = [
	"enum_value",
	"multi_enum_values",
	"people_value",
	"reference_value",
] as const;

/** The members of a task's custom fields that {@link customFieldValues} reads. */
const CUSTOM_FIELD_MEMBERS: readonly string[] = [
	"custom_fields.gid",
	"custom_fields.display_value",
	...HELD_OBJECTS.map((member) => `custom_fields.${member}.gid`),
];

/** A fact of a task a rule's `where` may name, and the members it is derived from. */
interface TaskFact {
	readonly named: (where: CompiledWhere) => boolean;
	readonly fields: readonly string[];
}

/**
 * Every fact of a task a rule may name, in the order their members are
 * asked for. A rule's `where` is the only reader, so a fact no rule names
 * is neither asked of Asana nor derived; `asana-gate explain` shows them all.
 */
const TASK_FACTS = {
	completed: { named: (where) => where.completed !== undefined, fields: ["completed"] },
	createdBy: { named: (where) => where.createdBy !== undefined, fields: ["created_by"] },
	createdAt: { named: (where) => where.createdWithinMs !== undefined, fields: ["created_at"] },
	due: {
		named: (where) => where.overdue !== undefined || where.dueWithinMs !== undefined,
		fields: ["due_on", "due_at"],
	},
	tags: { named: (where) => where.tags !== undefined, fields: ["tags"] },
	assignee: { named: (where) => where.assignees !== undefined, fields: ["assignee"] },
	customFields: {
		named: (where) => (where.customFields?.length ?? 0) > 0,
		fields: CUSTOM_FIELD_MEMBERS,
	},
	// The team comes with the placement (`memberships.project.team`); see taskFields.
	team: { named: (where) => where.teams !== undefined, fields: [] },
	// The name is always asked for; a rule naming one needs those of projects and sections too (placedBy).
	name: { named: (where) => where.name !== undefined, fields: [] },
} as const satisfies Record<string, TaskFact>;

type TaskFactName = keyof typeof TASK_FACTS;

type TaskNeeds = Readonly<Record<TaskFactName, boolean>>;

const TASK_FACT_NAMES = Object.keys(TASK_FACTS) as TaskFactName[];

const needsWhere = (needed: (name: TaskFactName) => boolean): TaskNeeds =>
	Object.fromEntries(TASK_FACT_NAMES.map((name) => [name, needed(name)])) as TaskNeeds;

const EVERY_TASK_FACT = needsWhere(() => true);

function taskNeedsOf(policy: Policy): TaskNeeds {
	return needsWhere((name) => policy.rules.some((rule) => TASK_FACTS[name].named(rule.where)));
}

/** The `opt_fields` the loader needs on a task to derive the facts in `needs`. */
function taskFields(needs: TaskNeeds): string[] {
	const placement = (prefix: string): string[] => [
		`${prefix}memberships.project`,
		`${prefix}memberships.section`,
		// The project's team in the same response (honoured on GET /tasks/{gid} and
		// typeahead; verified live), so placing a task costs no request per project.
		...(needs.team ? [`${prefix}memberships.project.team`] : []),
	];
	return [
		"name",
		"workspace",
		"parent",
		...placement(""),
		...TASK_FACT_NAMES.flatMap((name) => (needs[name] ? TASK_FACTS[name].fields : [])),
		// The ancestor chain with each ancestor's placement, in the same response
		// (nested `parent.…` selections work; verified live). A subtask's facts then
		// cost no extra request.
		...ANCESTOR_PREFIXES.flatMap((prefix) => placement(prefix)),
	];
}

/** Types a `parent`-like reference of unknown type is probed as. */
const PARENT_TYPES: readonly Resource[] = ["project", "portfolio", "goal", "task", "project_brief"];

/**
 * Per resource that lives inside another object, the members that may name
 * its container (first present wins; the first is the one the gate asks
 * for) and the container's possible types. Every other resource lives at
 * workspace level.
 */
const CONTAINER_MEMBERS: Partial<
	Record<Resource, { members: readonly [string, ...string[]]; types: readonly Resource[] }>
> = {
	story: { members: ["target"], types: ["task", "goal"] },
	attachment: { members: ["parent"], types: PARENT_TYPES },
	status_update: { members: ["parent"], types: PARENT_TYPES },
	allocation: { members: ["parent"], types: PARENT_TYPES },
	budget: { members: ["parent"], types: PARENT_TYPES },
	rate: { members: ["parent"], types: PARENT_TYPES },
	membership: { members: ["parent"], types: PARENT_TYPES },
	project_brief: { members: ["project"], types: ["project"] },
	task_template: { members: ["project"], types: ["project"] },
	project_portfolio_setting: { members: ["project"], types: ["project"] },
	webhook: { members: ["resource"], types: ["project", "task", "portfolio", "goal", "team"] },
	time_tracking_entry: { members: ["task"], types: ["task"] },
	project_template: { members: ["team"], types: ["team"] },
	goal_relationship: { members: ["supported_goal"], types: ["goal"] },
	portfolio_membership: { members: ["portfolio"], types: ["portfolio"] },
	team_membership: { members: ["team"], types: ["team"] },
	// A project membership names its project `parent` when compact and `project` when full (verified live).
	project_membership: { members: ["parent", "project"], types: ["project"] },
	command_coding_agent_session: { members: ["target"], types: ["command_ticket", "command_todo"] },
	command_membership: {
		members: ["parent"],
		types: ["command_teamspace", "command_release", "command_ticket"],
	},
};

/**
 * Per resource, the `opt_fields` {@link FactsLoader.fromObject} needs, and
 * those a plan reads off the loaded object; for one that lives inside
 * another, the member that names its container.
 */
const REQUIRED_FIELDS: Partial<Record<Resource, readonly string[]>> = {
	// Tasks: see taskFields.
	// `name` too: a `where: { name }` filter applies to projects and sections.
	project: ["name", "workspace", "team"],
	section: ["name", "project"],
	portfolio: ["workspace"],
	// Not a fact: whether taking the field off a project deletes it (a local field).
	custom_field: ["is_global_to_workspace"],
	team: ["organization"],
	goal: ["workspace", "team"],
	...Object.fromEntries(
		Object.entries(CONTAINER_MEMBERS).map(([type, { members }]) => [type, [members[0]]]),
	),
	workspace_membership: ["workspace"],
	tag: ["workspace"],
	user: ["workspaces"],
	user_task_list: ["workspace"],
	table: ["workspace"],
	record: ["workspace"],
	role: ["workspace"],
	timesheet_approval_status: ["workspace"],
	agent: ["workspace"],
};

/** Response schemas to use instead of the read operation's. */
const SCHEMA_OVERRIDES: Partial<Record<Resource, string>> = {
	// The full object names its project `project`; the compact one (lists) names it `parent`, which the gate requests.
	project_membership: "ProjectMembershipCompact",
};

/** The operation that reads one object of `type` by gid, where the loader fetches it. */
function readOperationOf(type: Resource): OperationId | undefined {
	return READ_OPERATIONS[type];
}

/** The `GET /<path>/{gid}` of a resource, as the path prefix; `undefined` when it has none. */
function objectPath(type: Resource): string | undefined {
	const id = READ_OPERATIONS[type];
	return id === undefined ? undefined : OPERATIONS[id].path.replace(/\/\{[^}]+\}$/u, "");
}

/** The OpenAPI response schema that describes a resource's objects, when the catalog names one. */
function responseSchemaOf(type: Resource): string | undefined {
	const id = READ_OPERATIONS[type];
	return (
		SCHEMA_OVERRIDES[type] ?? (id === undefined ? undefined : (RESPONSE_SCHEMAS[id] ?? undefined))
	);
}

/**
 * The `opt_fields` a list or object response of `type` must carry for
 * {@link FactsLoader.fromObject} to derive the task facts in `needs` (by
 * default, all of them).
 */
function requiredFields(type: Resource, needs: TaskNeeds = EVERY_TASK_FACT): readonly string[] {
	return type === "task" ? taskFields(needs) : (REQUIRED_FIELDS[type] ?? []);
}

/** A member the gate reads from objects of a resource, and the response schema that describes it. */
interface ReliedMember {
	readonly resource: Resource;
	readonly schema: string;
	readonly member: string;
	/** The member read inside it (`memberships.project` reads `project`), if any. */
	readonly nested: string | undefined;
}

/** Every member the gate reads, for each resource whose objects a response schema describes. */
function reliedMembers(): ReliedMember[] {
	return RESOURCES.flatMap((resource) => {
		const schema = responseSchemaOf(resource);
		return schema === undefined
			? []
			: requiredFields(resource).map((field) => {
					const [member = field, nested] = field.split(".");
					return { resource, schema, member, nested };
				});
	});
}

/** The resources whose objects have a place of their own: {@link FactsLoader.fromObject} places each by itself. */
const PLACED: ReadonlySet<Resource> = new Set([
	"task",
	"project",
	"section",
	"portfolio",
	"team",
	"goal",
]);

/**
 * Whether objects of `type` have a place, their own, that of the object
 * underneath ({@link UNDERLYING}) or that of the object they live inside,
 * where a policy may hide them or redact their members while it shows what
 * names them. Every other object lives at workspace level.
 */
function hasPlace(type: Resource): boolean {
	return PLACED.has(underlyingOf(type)) || Object.hasOwn(CONTAINER_MEMBERS, type);
}

/** The members of a custom field's definition that tell a `reference` field and the types it takes. */
const DEFINITION: readonly string[] = ["resource_subtype", "input_restrictions"];

/** The members of a custom field's definition that tell what values it can hold: its type, its options and the types of objects it takes. */
const HOLDS: Selection = parseSelection([...DEFINITION, "enum_options.name"]) ?? new Map();

/**
 * The types of objects a `reference` custom field takes as its values
 * (`input_restrictions`, which Asana answers for such a field only), from
 * its definition; `undefined` for a field of another type, or none. A type
 * the policy does not model is left out, so a value of that type names
 * nothing the gate could judge.
 */
function referenceTypesOf(definition: AsanaObject | undefined): readonly Resource[] | undefined {
	if (definition?.resource_subtype !== "reference") {
		return undefined;
	}
	const taken: unknown = definition.input_restrictions;
	return (Array.isArray(taken) ? taken : [])
		.map((type: unknown) => resourceOfType(stringOf(type)))
		.filter((type) => type !== undefined);
}

/** What the request asks Asana for: an object, by the fields asked (`*`, the whole object). */
const askedKey = (type: Resource, gid: string, fields: readonly string[] | undefined): string =>
	`${type}:${gid}?${fields?.join(",") ?? "*"}`;

/** Options for {@link FactsLoader}. */
interface FactsLoaderOptions {
	client: AsanaClient;
	policy: Policy;
	logger?: Logger;
	/** Derive every fact of a task, not only those the policy reads (for `explain`). */
	allFacts?: boolean;
}

/** A loaded object together with its resolved facts. */
interface Loaded {
	readonly type: Resource;
	readonly object: AsanaObject;
	readonly facts: Facts;
	/** The loader's own fetch of the object, when `object` is a read of it with other fields. */
	readonly fetched?: AsanaObject;
}

/** One project a task belongs to, and the section within it. */
interface Membership {
	readonly project: string;
	readonly section: string | undefined;
	/** The project's team when the membership embeds it (`null`: none); `undefined` when it does not. */
	readonly team?: string | null;
}

interface Placement {
	readonly chain: readonly string[];
	readonly memberships: readonly Membership[];
}

/** `branches` in each of `workspaces`: an object in several workspaces must be allowed in each. */
function inEach(branches: readonly Branch[], workspaces: readonly string[]): Branch[] {
	return workspaces.flatMap((workspace) => branches.map((branch) => ({ ...branch, workspace })));
}

/** The workspace every branch of `facts` is in, when there is exactly one. */
function soleWorkspace(facts: Facts | undefined): string | undefined {
	const [only, ...others] = new Set(facts?.branches.map((branch) => branch.workspace));
	return others.length === 0 ? only : undefined;
}

/** What `facts` are at workspace level, with `place`: their workspaces, and no other place. */
function workspaceLevel(facts: Facts, place: Partial<Branch> = {}): Facts {
	const workspaces = new Set(facts.branches.map((branch) => branch.workspace));
	return {
		branches: [...workspaces].map((workspace) => ({
			...WORKSPACE_BRANCH,
			...place,
			...(workspace !== undefined && { workspace }),
		})),
	};
}

/** The parent a task embeds together with its placement (`parent.memberships.*`), if any. */
function embeddedParent(task: Readonly<AsanaObject>): AsanaObject | undefined {
	return isObject(task.parent) && Array.isArray(task.parent.memberships) ? task.parent : undefined;
}

/** Whether a membership names both its project and its section, as the loader asks for them. */
function namesPlacement(membership: unknown): boolean {
	return isObject(membership) && "project" in membership && "section" in membership;
}

/** The project memberships of a task (or a task body), from its `memberships` member. */
function membershipsOf(task: Readonly<AsanaObject>): Membership[] {
	if (!Array.isArray(task.memberships)) {
		return [];
	}
	return task.memberships
		.filter((m): m is AsanaObject => isObject(m))
		.map((m) => ({
			project: gidOf(m.project),
			section: gidOf(m.section),
			...(isObject(m.project) && "team" in m.project && { team: gidOf(m.project.team) ?? null }),
		}))
		.filter((m): m is Membership => m.project !== undefined);
}

function customFieldValues(value: unknown): ReadonlyMap<string, ReadonlySet<string>> | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const map = new Map<string, ReadonlySet<string>>();
	for (const field of value.filter(
		(f): f is AsanaObject => isObject(f) && typeof f.gid === "string",
	)) {
		// The objects a field holds are told by gid; only a field that holds none is told by its text.
		const held = HELD_OBJECTS.flatMap((member) => gidsOf(field[member]));
		const display = stringOf(field.display_value);
		const values = held.length > 0 || display === undefined ? held : [display];
		map.set(stringOf(field.gid) ?? "", new Set(values));
	}
	return map;
}

/** The state predicates can see on a task (or a task body). */
function taskState(task: Readonly<AsanaObject>): ObjectState {
	const createdBy = gidOf(task.created_by);
	const name = stringOf(task.name);
	// Asana sets `due_on` (the local date) whenever `due_at` is set; the instant is more precise.
	const dueOn = stringOf(task.due_at) ?? stringOf(task.due_on);
	const createdAt = stringOf(task.created_at);
	return {
		...(name !== undefined && { name }),
		...(createdBy !== undefined && { createdBy }),
		...(typeof task.completed === "boolean" && { completed: task.completed }),
		hasParent: gidOf(task.parent) !== undefined,
		dueOn: dueOn ?? null,
		...(createdAt !== undefined && { createdAt }),
	};
}

/**
 * Derives the facts (hierarchical placement and cross-cutting attributes) of
 * Asana objects for one passage (a request, or the requests of one tool
 * call), from what Asana says while it runs. A loader is made for a passage
 * and gone with it: it asks Asana for a thing once, however many times the
 * passage needs it, and nothing it learns reaches another passage.
 */
class FactsLoader {
	private readonly client: AsanaClient;
	private readonly policy: Policy;
	private readonly logger: Logger;
	/** What the request has asked of Asana, by what it asked for ({@link askedKey}); those who ask again share the answer. */
	private readonly asked = new Map<string, Promise<unknown>>();
	/** Whether a rule names a task or a subtree, so a task's ancestors must be known. */
	private readonly needsTaskChain: boolean;
	private readonly needs: TaskNeeds;
	/** The `opt_fields` a task's facts need under this policy (see taskFields). */
	private readonly taskFields: readonly string[];
	private readonly members = new Map<Resource, ReadonlySet<string>>();

	public constructor(options: FactsLoaderOptions) {
		this.client = options.client;
		this.policy = options.policy;
		const all = options.allFacts === true;
		this.needs = all ? EVERY_TASK_FACT : taskNeedsOf(options.policy);
		this.taskFields = taskFields(this.needs);
		this.logger = options.logger ?? silentLogger;
		this.needsTaskChain = needsTaskChain(this.policy);
	}

	/**
	 * Forgets what the request has learned. It does once it has written:
	 * Asana may say otherwise from then on, of the object written and of all
	 * that takes its place from it.
	 */
	public forget(): void {
		this.asked.clear();
	}

	/**
	 * The workspaces an object is in: those `value` names (its `workspace`,
	 * a team's `organization`, a user's `workspaces`, which Asana answers as
	 * the ones the token's user is in too). An object that names none is in
	 * those of `within`, the facts of what brought it (the object a list or a
	 * request is made on, the object that nests it), and else could be in any
	 * of the token's, so it is placed in each.
	 */
	private workspacesOf(value: unknown, within?: Facts): string[] {
		const named = gidsOf(value);
		if (named.length > 0) {
			return named;
		}
		const around = new Set(within?.branches.flatMap(({ workspace }) => workspace ?? []));
		return around.size > 0 ? [...around] : this.policy.me.workspaces.map((w) => w.gid);
	}

	/** The facts of an object at workspace level, with `place`, in the workspaces of {@link workspacesOf}. */
	public atWorkspaceLevel(value?: unknown, within?: Facts, place: Partial<Branch> = {}): Facts {
		return {
			branches: inEach([{ ...WORKSPACE_BRANCH, ...place }], this.workspacesOf(value, within)),
		};
	}

	/**
	 * A workspace of the token's user, for which Asana is not asked: the
	 * policy knows them all, and there is no other for the token.
	 * `undefined` for any other gid.
	 */
	public workspace(gid: string): Loaded | undefined {
		return this.policy.me.workspaces.some((workspace) => workspace.gid === gid)
			? {
					type: "workspace",
					object: { gid, resource_type: "workspace" },
					facts: workspaceFacts(gid),
				}
			: undefined;
	}

	/** The answer to `ask`, which goes to Asana once: whoever asks for `key` again shares it. */
	private once<T>(key: string, ask: () => Promise<T>): Promise<T> {
		const answered = this.asked.get(key) as Promise<T> | undefined;
		if (answered !== undefined) {
			return answered;
		}
		const answer = ask();
		this.asked.set(key, answer);
		return answer;
	}

	/**
	 * Loads an object by gid and derives its facts. Resolves to `undefined`
	 * when Asana reports it missing or inaccessible, which the gate treats
	 * exactly like an invisible object.
	 */
	public async load(type: Resource, gid: string): Promise<Loaded | undefined> {
		if (!isPathSegment(gid)) {
			// No object has an empty gid, `.` or `..`; asking Asana would read another path.
			return undefined;
		}
		if (type === "workspace") {
			return this.workspace(gid);
		}
		const underlying = UNDERLYING[type];
		if (underlying !== undefined) {
			// The object underneath is where it is: a ticket is the task, a teamspace the project.
			const loaded = await this.load(underlying, gid);
			return loaded === undefined ? undefined : { ...loaded, type };
		}
		if (objectPath(type) === undefined) {
			// No GET-by-gid exists for this type, so Asana tells no workspace it is in.
			return { type, object: { gid }, facts: this.atWorkspaceLevel() };
		}
		const object = await this.fetchObject(type, gid);
		if (object === undefined) {
			return undefined;
		}
		const facts = await this.fromObject(type, object);
		return facts === undefined ? undefined : { type, object, facts };
	}

	/**
	 * Loads an object a request names as one of `type`. One of Command's is
	 * one only when the Command API reads the gid as one: the project or the
	 * task underneath is there for any project or task, and only Command
	 * tells a teamspace from another project or a ticket from a to-do.
	 */
	public async named(type: Resource, gid: string): Promise<Loaded | undefined> {
		if (
			UNDERLYING[type] !== undefined &&
			(await this.fetchOnce(type, gid, ["name"])) === undefined
		) {
			return undefined;
		}
		return this.load(type, gid);
	}

	/**
	 * The gid of the Command ticket a short ID (`ENG-42`) names in a
	 * workspace, as Command reads it; `undefined` when it names none.
	 */
	public ticketGid(shortId: string, workspace: string): Promise<string | undefined> {
		return this.once(`short_id:${workspace}:${shortId}`, () =>
			this.lookUpTicket(shortId, workspace),
		);
	}

	/** Members of an object of `type` as its own read answers them (Command's, for what only it tells); `undefined` when Asana reports it missing. */
	public readFields(
		type: Resource,
		gid: string,
		fields: readonly string[],
	): Promise<AsanaObject | undefined> {
		return this.fetchOnce(type, gid, fields);
	}

	/** Every item of the list at `path`, with `fields`, as Asana lists it; asked for once in the passage. */
	public listed(path: string, fields: readonly string[]): Promise<AsanaObject[]> {
		return this.once(`list:${path}?${fields.join(",")}`, async () => {
			const items: AsanaObject[] = [];
			for await (const item of this.client.paginate<AsanaObject>(path, {
				opt_fields: [...fields],
			})) {
				items.push(item);
			}
			return items;
		});
	}

	/** The gid of the user `ref` names (`me`, a gid or an email); `undefined` when it names nobody. */
	public async userGid(ref: string): Promise<string | undefined> {
		const { me } = this.policy;
		if (ref === "me" || ref === me.email) {
			return me.gid;
		}
		if (isGid(ref)) {
			return ref;
		}
		const user = await this.load("user", ref);
		return stringOf(user?.object.gid);
	}

	/**
	 * The types of objects the `reference` custom field `field` takes
	 * ({@link referenceTypesOf}); `undefined` for a field of another type, or
	 * one Asana does not show.
	 */
	public async referenceTypes(field: string): Promise<readonly Resource[] | undefined> {
		return referenceTypesOf(await this.fetchOnce("custom_field", field, DEFINITION));
	}

	/**
	 * Reads an object afresh to answer a request for it and to judge it, in
	 * one request: the fields sent are the caller's `selection` together with
	 * what the facts need (none, for the whole object, when the caller names
	 * none), and the object comes back as Asana sent it, for the gate to check
	 * and then cut back to the caller's selection. When the response cannot
	 * carry what the facts need (the caller selects alone a member they read
	 * inside) or does not (Asana left a member out), the facts are loaded as
	 * {@link load} does. Resolves to `undefined` when Asana reports the
	 * object missing or inaccessible.
	 */
	public async read(
		type: Resource,
		gid: string,
		selection: Selection | undefined,
	): Promise<Loaded | undefined> {
		const needed = parseSelection(["name", ...this.requiredFields(type)]) ?? new Map();
		const widened = selection === undefined ? undefined : widenSelection(selection, needed);
		const complete = widened?.complete ?? true;
		const sent = widened === undefined ? undefined : checkable(fieldsOf(widened.sent));
		// Reads of one object with the same fields (a batch naming it twice) share one request.
		const read = this.fetchOnce(type, gid, sent);
		if (!complete || UNDERLYING[type] !== undefined) {
			// The response cannot carry what the facts need, or answers an object whose placement
			// is that of the one underneath: they are loaded alongside.
			return this.besides(type, gid, read);
		}
		const object = await read;
		if (object === undefined) {
			return undefined;
		}
		if (this.carries(type, object)) {
			const facts = await this.fromObject(type, object);
			return facts === undefined ? undefined : { type, object, facts };
		}
		return this.besides(type, gid, read);
	}

	/**
	 * The object `read` brings back, judged by the facts {@link load} derives;
	 * what the read finds (absence, an error) comes first.
	 */
	private async besides(
		type: Resource,
		gid: string,
		read: Promise<AsanaObject | undefined>,
	): Promise<Loaded | undefined> {
		const [fresh, loaded] = await Promise.allSettled([read, this.load(type, gid)]);
		if (fresh.status === "rejected") {
			throw fresh.reason;
		}
		if (fresh.value === undefined) {
			return undefined;
		}
		if (loaded.status === "rejected") {
			throw loaded.reason;
		}
		return loaded.value === undefined
			? undefined
			: { type, object: fresh.value, facts: loaded.value.facts, fetched: loaded.value.object };
	}

	/**
	 * Whether an object carries every member {@link fromObject} reads for
	 * `type` (a response may lack one whose selection Asana did not honour); a
	 * task must also carry its placement ({@link carriesPlacement}), or a
	 * membership naming no section would pass for one outside any section.
	 */
	public carries(type: Resource, object: AsanaObject): boolean {
		const members = this.topMembers(type);
		if (![...members].every((member) => member in object)) {
			return false;
		}
		return type !== "task" || this.carriesPlacement(object);
	}

	/** The `opt_fields` objects of `type` must carry for this loader (and its policy) to derive their facts. */
	public requiredFields(type: Resource): readonly string[] {
		return type === "task" ? this.taskFields : requiredFields(type);
	}

	/** The top-level members of {@link requiredFields}, worked out once per type. */
	private topMembers(type: Resource): ReadonlySet<string> {
		let members = this.members.get(type);
		if (members === undefined) {
			members = new Set(this.requiredFields(type).map((field) => field.split(".")[0] ?? field));
			this.members.set(type, members);
		}
		return members;
	}

	/**
	 * Returns the first of `types` (in their order) that exists for `gid`.
	 * The first type is tried alone, since the lists put the likely one first
	 * and a hit then costs one request; the rest are tried at once, so a miss
	 * costs one more round trip instead of one per type (the client keeps
	 * them within Asana's 50 concurrent reads). The answer, and an error,
	 * are what trying one type after another would give: an error counts only
	 * when no earlier type exists.
	 */
	public async probe(gid: string, types: readonly Resource[]): Promise<Loaded | undefined> {
		const [first, ...rest] = types;
		if (first === undefined) {
			return undefined;
		}
		const loaded = await this.candidate(first, gid);
		if (loaded !== undefined) {
			return loaded;
		}
		const settled = await Promise.allSettled(rest.map((type) => this.candidate(type, gid)));
		for (const result of settled) {
			if (result.status === "rejected") {
				throw result.reason;
			}
			if (result.value !== undefined) {
				return result.value;
			}
		}
		return undefined;
	}

	/**
	 * Loads a probe candidate as {@link named} does; a type the workspace's
	 * plan does not offer (402) is not this object's.
	 */
	private async candidate(type: Resource, gid: string): Promise<Loaded | undefined> {
		try {
			return await this.named(type, gid);
		} catch (error) {
			if (error instanceof AsanaApiError && error.status === 402) {
				return undefined;
			}
			throw error;
		}
	}

	/**
	 * Whether a task carries everything its placement derives from, so that
	 * {@link fromObject} judges it as it would the loader's own fetch of it:
	 * its memberships, each naming its project and section, and, as far as
	 * its placement follows the parent chain, a `parent` member on it and on
	 * every ancestor it embeds (`null` at the root; a parent named without
	 * its placement is fetched). A member that is not there is unknown, not
	 * empty.
	 */
	public carriesPlacement(task: Readonly<AsanaObject>, depth = 0): boolean {
		if (!Array.isArray(task.memberships) || !task.memberships.every(namesPlacement)) {
			return false;
		}
		if (!this.followsParent(membershipsOf(task), depth)) {
			return true;
		}
		if (!("parent" in task)) {
			return false;
		}
		const parent = embeddedParent(task);
		return parent === undefined || this.carriesPlacement(parent, depth + 1);
	}

	/**
	 * The ancestors a task embeds that carry their placement
	 * ({@link carriesPlacement}), by gid. The loader's own fetch of a task
	 * embeds them (`parent.…memberships.*`), so a reference to one of them
	 * is judged without a fetch of its own.
	 */
	public placedAncestors(task: Readonly<AsanaObject>): ReadonlyMap<string, AsanaObject> {
		const placed = new Map<string, AsanaObject>();
		for (let parent = embeddedParent(task); parent !== undefined; parent = embeddedParent(parent)) {
			const gid = stringOf(parent.gid);
			if (gid !== undefined && this.carriesPlacement(parent)) {
				placed.set(gid, parent);
			}
		}
		return placed;
	}

	/** Loads the object a reference points at; `fallback` types are probed when it carries no known type. */
	public loadRef(ref: Ref, fallback: readonly Resource[]): Promise<Loaded | undefined> {
		const type = resourceOfType(ref.resource_type);
		return type === undefined ? this.probe(ref.gid, fallback) : this.load(type, ref.gid);
	}

	/**
	 * The facts of an object that a project, a section or a team takes from
	 * `facts`, which whoever was judged by them names without a request for
	 * it: a project or a section one of their branches names, with the team
	 * and the portfolios it is in, or a team one of them is in. These are the
	 * facts a load of it would derive; a project or a section takes its name
	 * from the reference, and when a rule names a name, one that carries none
	 * is not placed. `undefined` when no branch names the object.
	 */
	public placedBy(facts: Facts, type: Resource, ref: AsanaObject): Facts | undefined {
		const gid = stringOf(ref.gid);
		if (gid === undefined) {
			return undefined;
		}
		// A teamspace or a release is placed as the project it is.
		const kind = underlyingOf(type);
		if (kind === "team") {
			const teams = facts.branches.filter((branch) => branch.team === gid);
			return teams.length === 0 ? undefined : workspaceLevel({ branches: teams }, { team: gid });
		}
		const name = stringOf(ref.name);
		const branch =
			kind === "project" || kind === "section"
				? facts.branches.find((candidate) => candidate[kind] === gid)
				: undefined;
		if (branch?.project === undefined || (name === undefined && this.needs.name)) {
			return undefined;
		}
		const place: Branch = {
			...(branch.workspace !== undefined && { workspace: branch.workspace }),
			...(branch.team !== undefined && { team: branch.team }),
			portfolios: branch.portfolios,
			project: branch.project,
			...(kind === "section" && { section: gid }),
			taskChain: [],
			unhomed: false,
		};
		return { branches: [place], ...(name !== undefined && { state: { name } }) };
	}

	/**
	 * Derives the facts of an object Asana answered, which carries the fields
	 * of {@link requiredFields}; a later load in the request shares it when it
	 * carries all a load asks for ({@link share}). Resolves to `undefined`
	 * when a container the object points at cannot be loaded.
	 */
	public fromObject(
		type: Resource,
		object: AsanaObject,
		within?: Facts,
	): Promise<Facts | undefined> {
		this.share(type, object);
		if (UNDERLYING[type] !== undefined) {
			// Command's shape of the object carries no placement: the object underneath is loaded.
			return this.underlyingFacts(type, object);
		}
		switch (type) {
			case "task": {
				return this.taskFacts(object);
			}
			case "project": {
				return this.projectFacts(object);
			}
			case "section": {
				return this.sectionFacts(object);
			}
			case "portfolio": {
				return this.portfolioFacts(object);
			}
			case "team": {
				const team = stringOf(object.gid);
				return Promise.resolve(
					team === undefined
						? undefined
						: this.atWorkspaceLevel(object.organization, within, { team }),
				);
			}
			case "goal": {
				const team = gidOf(object.team);
				return Promise.resolve(
					this.atWorkspaceLevel(object.workspace, within, team === undefined ? {} : { team }),
				);
			}
			case "user": {
				return Promise.resolve(this.atWorkspaceLevel(object.workspaces, within));
			}
			case "workspace": {
				return Promise.resolve(this.workspace(stringOf(object.gid) ?? "")?.facts);
			}
			default: {
				return this.derivedFacts(type, object, within);
			}
		}
	}

	/** Facts of an object of Command's, those of the project or the task underneath ({@link load}). */
	private async underlyingFacts(type: Resource, object: AsanaObject): Promise<Facts | undefined> {
		const gid = stringOf(object.gid);
		const loaded = gid === undefined ? undefined : await this.load(type, gid);
		return loaded?.facts;
	}

	/** Facts of objects that live inside another object (stories, webhooks, memberships, …) or at workspace level. */
	private derivedFacts(
		type: Resource,
		object: AsanaObject,
		within: Facts | undefined,
	): Promise<Facts | undefined> {
		const container = CONTAINER_MEMBERS[type];
		if (container === undefined) {
			return Promise.resolve(this.atWorkspaceLevel(object.workspace, within));
		}
		const member = container.members.find((name) => refOf(object[name]) !== undefined);
		return this.factsOfRef(
			member === undefined ? undefined : refOf(object[member]),
			container.types,
		);
	}

	/** The fields a load asks for an object of `type`: what its facts derive from, and its name; all of it for a type whose facts need nothing. */
	private loadFields(type: Resource): readonly string[] | undefined {
		const fields = this.requiredFields(type);
		return fields.length > 0 ? [...new Set(["name", ...fields])] : undefined;
	}

	/** The object as the loader asks for it ({@link loadFields}). */
	private fetchObject(type: Resource, gid: string): Promise<AsanaObject | undefined> {
		return this.fetchOnce(type, gid, this.loadFields(type));
	}

	/** GETs an object with `fields` once in the request: whoever asks for the same shares the answer. */
	private fetchOnce(
		type: Resource,
		gid: string,
		fields: readonly string[] | undefined,
	): Promise<AsanaObject | undefined> {
		return this.once(askedKey(type, gid, fields), () => this.fetch(type, gid, fields));
	}

	/**
	 * Lets a later load in the request share an object Asana answered when it
	 * carries all the load asks for: its name and what its facts derive from
	 * ({@link loadFields}, {@link carries}).
	 */
	private share(type: Resource, object: AsanaObject): void {
		const gid = stringOf(object.gid);
		const fields = this.loadFields(type);
		if (gid === undefined || fields === undefined) {
			return;
		}
		const key = askedKey(type, gid, fields);
		if (!this.asked.has(key) && "name" in object && this.carries(type, object)) {
			this.asked.set(key, Promise.resolve(object));
		}
	}

	/** Asks Command for the ticket a short ID names in a workspace ({@link ticketGid}). */
	private async lookUpTicket(shortId: string, workspace: string): Promise<string | undefined> {
		const path = objectPath("command_ticket");
		if (path === undefined || !isPathSegment(shortId)) {
			return undefined;
		}
		try {
			const ticket = await this.client.get<AsanaObject>(`${path}/${encodeURIComponent(shortId)}`, {
				workspace,
				opt_fields: ["gid"],
			});
			return stringOf(ticket.gid);
		} catch (error) {
			if (isAbsent(error)) {
				return undefined;
			}
			throw error;
		}
	}

	/** GETs an object with `fields` (the whole object without); `undefined` when Asana reports it missing or inaccessible. */
	private async fetch(
		type: Resource,
		gid: string,
		fields: readonly string[] | undefined,
	): Promise<AsanaObject | undefined> {
		const path = objectPath(type);
		// A gid that cannot be sent as its own path segment names nothing.
		if (path === undefined || !isPathSegment(gid)) {
			return undefined;
		}
		try {
			return await this.client.get<AsanaObject>(`${path}/${encodeURIComponent(gid)}`, {
				...(fields !== undefined && { opt_fields: fields }),
			});
		} catch (error) {
			if (isAbsent(error)) {
				this.logger.debug(
					`${type} ${gid}: Asana responded ${error.status}; treating as nonexistent`,
				);
				return undefined;
			}
			throw error;
		}
	}

	/** What the portfolios the policy names hold, listed once. */
	private portfolios(): Promise<PortfolioIndex> {
		return this.once("portfolios", () =>
			new PortfolioIndex(this.client, this.logger).list(portfoliosNamed(this.policy)),
		);
	}

	/** Facts of the object a reference points at; without one, an object at workspace level in each of the token's workspaces. */
	private async factsOfRef(
		ref: Ref | undefined,
		fallback: readonly Resource[],
	): Promise<Facts | undefined> {
		if (ref === undefined) {
			return this.atWorkspaceLevel();
		}
		const loaded = await this.loadRef(ref, fallback);
		return loaded?.facts;
	}

	private async projectBranch(membership: Membership, chain: readonly string[]): Promise<Branch> {
		const [team, portfolios] = await Promise.all([this.teamOf(membership), this.portfolios()]);
		return {
			...(team !== undefined && { team }),
			portfolios: portfolios.containing(membership.project),
			project: membership.project,
			...(membership.section !== undefined && { section: membership.section }),
			taskChain: chain,
			unhomed: false,
		};
	}

	/** Whether a task's placement takes in its parent's: it has no project of its own, or a rule names tasks. */
	private followsParent(memberships: readonly Membership[], depth: number): boolean {
		return depth < MAX_PARENT_DEPTH && (memberships.length === 0 || this.needsTaskChain);
	}

	/**
	 * The team of a task's project: from the membership when the response
	 * embeds it, otherwise from the project itself; not looked up at all when
	 * no rule names a team.
	 */
	private async teamOf(membership: Membership): Promise<string | undefined> {
		if (!this.needs.team) {
			return undefined;
		}
		if (membership.team !== undefined) {
			return membership.team ?? undefined;
		}
		const project = await this.fetchObject("project", membership.project);
		return project === undefined ? undefined : gidOf(project.team);
	}

	private async resolvePlacement(
		task: AsanaObject,
		chain: readonly string[],
		depth: number,
	): Promise<Placement> {
		const memberships = membershipsOf(task);
		const parent = gidOf(task.parent);
		if (parent === undefined || !this.followsParent(memberships, depth)) {
			return { chain, memberships };
		}
		// Prefer the parent embedded in the response; fetch only when it lacks placement data.
		const parentTask = embeddedParent(task) ?? (await this.fetchObject("task", parent));
		if (parentTask === undefined) {
			return { chain, memberships };
		}
		const inherited = await this.resolvePlacement(parentTask, [...chain, parent], depth + 1);
		return {
			chain: inherited.chain,
			memberships: memberships.length > 0 ? memberships : inherited.memberships,
		};
	}

	private async taskFacts(task: AsanaObject): Promise<Facts> {
		const gid = stringOf(task.gid) ?? "";
		const placement = await this.resolvePlacement(task, [gid], 0);
		const places: Branch[] =
			placement.memberships.length > 0
				? await Promise.all(
						placement.memberships.map((m) => this.projectBranch(m, placement.chain)),
					)
				: [{ ...WORKSPACE_BRANCH, taskChain: placement.chain, unhomed: true }];
		const customFields = customFieldValues(task.custom_fields);
		return {
			branches: inEach(places, this.workspacesOf(task.workspace)),
			// Only what the response carries: the loader asks for what the policy reads.
			...("tags" in task && { tags: new Set(gidsOf(task.tags)) }),
			...("assignee" in task && { assignee: gidOf(task.assignee) ?? null }),
			...(customFields && { customFields }),
			state: taskState(task),
		};
	}

	private async projectFacts(project: AsanaObject): Promise<Facts | undefined> {
		const gid = stringOf(project.gid);
		if (gid === undefined) {
			return undefined;
		}
		const team = gidOf(project.team);
		const portfolios = await this.portfolios();
		const branch: Branch = {
			...(team !== undefined && { team }),
			portfolios: portfolios.containing(gid),
			project: gid,
			taskChain: [],
			unhomed: false,
		};
		const name = stringOf(project.name);
		return {
			branches: inEach([branch], this.workspacesOf(project.workspace)),
			...(name !== undefined && { state: { name } }),
		};
	}

	private async sectionFacts(section: AsanaObject): Promise<Facts | undefined> {
		const gid = stringOf(section.gid);
		const project = gidOf(section.project);
		if (gid === undefined || project === undefined) {
			return undefined;
		}
		const loaded = await this.load("project", project);
		if (loaded === undefined) {
			return undefined;
		}
		const name = stringOf(section.name);
		return {
			...loaded.facts,
			branches: loaded.facts.branches.map((branch) => ({ ...branch, section: gid })),
			...(name !== undefined && { state: { name } }),
		};
	}

	private async portfolioFacts(portfolio: AsanaObject): Promise<Facts | undefined> {
		const gid = stringOf(portfolio.gid);
		if (gid === undefined) {
			return undefined;
		}
		const portfolios = await this.portfolios();
		return this.atWorkspaceLevel(portfolio.workspace, undefined, {
			portfolios: portfolios.lineageOf(gid),
		});
	}
}

export {
	FactsLoader,
	hasPlace,
	HOLDS,
	membershipsOf,
	PARENT_TYPES,
	readOperationOf,
	referenceTypesOf,
	reliedMembers,
	requiredFields,
	responseSchemaOf,
	soleWorkspace,
	taskState,
	workspaceLevel,
};
export type { FactsLoaderOptions, Loaded, Membership, ReliedMember, TaskNeeds };
