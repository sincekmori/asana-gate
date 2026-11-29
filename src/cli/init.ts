// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { join } from "node:path";
import { parseArgs } from "node:util";

import { isAbsent } from "../asana/errors.ts";
import { listNamed, type Named, whoAmI } from "../gate/identity.ts";
import { POLICY_FILE, PROJECT_DIR } from "../settings/paths.ts";
import { isFile } from "../system.ts";
import { AGENT_NAMES, agentsNamed, wireAgents } from "./agent.ts";
import { loadCliSettings, TOKEN_OPTIONS, UsageError, usageRows } from "./context.ts";
import { type CommandContext, connect } from "./session.ts";
import {
	MAX_LISTED,
	PROJECT_GITIGNORE,
	PROJECT_SETTINGS,
	renderPolicy,
	type Surveyed,
	USER_SETTINGS,
	writeFiles,
} from "./skeleton.ts";

const INIT_OPTIONS = {
	agent: {
		type: "string",
		multiple: true,
		placeholder: "<name>",
		description: `Also wire the project for an agent (repeatable): ${AGENT_NAMES.join(", ")}`,
	},
	user: {
		type: "boolean",
		default: false,
		description: "Initialize ~/.asana-gate instead of the current project",
	},
	force: { type: "boolean", default: false, description: "Overwrite existing files" },
	...TOKEN_OPTIONS,
} as const;

const USAGE = `Usage: asana-gate init [options]

Create the project's .asana-gate directory: a policy skeleton that lists the
workspaces of the token with their teams and projects, a settings file and a
.gitignore. Files that exist are kept unless --force. With --user, set up
~/.asana-gate (your defaults for every project) instead.

Options:
${usageRows(INIT_OPTIONS)}`;

/** No teams: the workspace is not an organization (only those have teams); other failures propagate. */
function noTeams(error: unknown): Named[] {
	if (isAbsent(error)) {
		return [];
	}
	throw error;
}

/** Looks at one workspace: its teams and its projects, for a person to pick gids from. */
async function surveyed(client: CommandContext["client"], workspace: Named): Promise<Surveyed> {
	const [teams, projects] = await Promise.all([
		listNamed(client, `/workspaces/${workspace.gid}/teams`, { max: MAX_LISTED }).catch(
			(error: unknown) => noTeams(error),
		),
		listNamed(client, `/workspaces/${workspace.gid}/projects`, {
			max: MAX_LISTED,
			query: { archived: false },
		}),
	]);
	console.log(`workspace ${workspace.name} (${workspace.gid})`);
	return { workspace, teams, projects };
}

/** Looks at every workspace of the token and renders the policy skeleton for them. */
async function surveyedPolicy(context: CommandContext): Promise<string> {
	const { client } = context;
	const me = await whoAmI(client);
	return renderPolicy(await Promise.all(me.workspaces.map((w) => surveyed(client, w))));
}

async function runInit(argv: readonly string[], version: string): Promise<number> {
	const { values } = parseArgs({ args: [...argv], options: INIT_OPTIONS, strict: true });
	if (values.help === true) {
		console.log(USAGE);
		return 0;
	}
	const agents = agentsNamed(values.agent ?? []);
	if (agents.length > 0 && values.user) {
		throw new UsageError("--agent wires a project, not ~/.asana-gate; drop --user");
	}
	const loaded = await loadCliSettings(values);
	const root = loaded.projectDir ?? process.cwd();
	const dir = values.user ? loaded.home : join(root, PROJECT_DIR);
	const files = new Map<string, string>();
	if (values.force || !(await isFile(join(dir, POLICY_FILE)))) {
		files.set(POLICY_FILE, await surveyedPolicy(await connect(loaded)));
	}
	files.set("settings.yaml", values.user ? USER_SETTINGS : PROJECT_SETTINGS);
	if (!values.user) {
		files.set(".gitignore", PROJECT_GITIGNORE);
	}
	// Your home directory's files are yours alone; a project's are shared like its code.
	const written = await writeFiles(dir, files, { force: values.force, ownerOnly: values.user });
	for (const [file, status] of written) {
		console.log(`${status} ${file}`);
	}
	if (agents.length > 0) {
		const wiring = await wireAgents(root, agents, {
			version,
			tokenEnv: loaded.settings.token.env,
		});
		for (const file of wiring.written) {
			console.log(`wrote ${file}`);
		}
		for (const note of wiring.notes) {
			console.log(`note: ${note}`);
		}
		for (const { file, text } of wiring.instructions) {
			console.log(`\nAdd to ${file}:\n\n${text}`);
		}
	}
	return 0;
}

export { runInit };
