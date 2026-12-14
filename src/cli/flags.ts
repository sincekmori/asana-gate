// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { text as readStream } from "node:stream/consumers";
import type { ParseArgsOptionsConfig } from "node:util";

import * as z from "zod";

import { splitList } from "../asana/query.ts";
import { isObject, parseJson } from "../json.ts";
import { messageOf } from "../log.ts";
import type { AnyToolSpec, CliShape } from "../mcp/tools.ts";
import { UsageError } from "./context.ts";

/** What one input member looks like on the command line. */
interface FlagSpec {
	/** The input member this flag sets. */
	readonly key: string;
	/** The flag name without dashes (`due-on`). */
	readonly flag: string;
	/** `file`: the path of a local file whose content, base64-encoded, the flag gives `key` ({@link CliShape.file}). */
	readonly kind: "string" | "number" | "boolean" | "list" | "json" | "file";
	readonly required: boolean;
	readonly positional: boolean;
	readonly description: string;
	readonly choices?: readonly string[];
	readonly nullable: boolean;
	/** For a `file` flag, the input member the file's base name fills unless it is given. */
	readonly fileName?: string;
}

type JsonSchema = Record<string, unknown>;

const kebab = (key: string): string => key.replaceAll("_", "-");

function kindOf(property: JsonSchema): FlagSpec["kind"] {
	const { type } = property;
	const types = Array.isArray(type) ? type : [type];
	if (types.includes("boolean")) {
		return "boolean";
	}
	if (types.includes("number") || types.includes("integer")) {
		return "number";
	}
	if (types.includes("array")) {
		return isObject(property.items) && property.items.type === "object" ? "json" : "list";
	}
	if (types.includes("object")) {
		return "json";
	}
	return "string";
}

/** Unwraps a nullable member (`type: ["string", "null"]` or `anyOf` with a null variant) into its real schema plus a mark. */
function unwrapNullable(property: JsonSchema): { property: JsonSchema; nullable: boolean } {
	const types: unknown[] = Array.isArray(property.type) ? (property.type as unknown[]) : [];
	if (types.includes("null")) {
		const real = types.filter((type) => type !== "null");
		return { property: { ...property, type: real.length === 1 ? real[0] : real }, nullable: true };
	}
	const variants: unknown[] = Array.isArray(property.anyOf) ? (property.anyOf as unknown[]) : [];
	const real = variants.filter((v): v is JsonSchema => isObject(v) && v.type !== "null");
	const [first] = real;
	if (variants.length === 0 || first === undefined) {
		return { property, nullable: false };
	}
	return { property: first, nullable: real.length !== variants.length };
}

/** The `--file <path>` flag of a command that uploads a local file. */
function fileFlag(file: NonNullable<CliShape["file"]>, flags: readonly FlagSpec[]): FlagSpec {
	const flagOf = (key: string): string =>
		`--${flags.find((flag) => flag.key === key)?.flag ?? kebab(key)}`;
	return {
		key: file.content,
		flag: "file",
		kind: "file",
		required: false,
		positional: false,
		description: `Local file to upload in place of ${flagOf(file.content)}, relative to -C; it keeps its name unless ${flagOf(file.name)} is given`,
		nullable: false,
		fileName: file.name,
	};
}

/** The flags of a tool, derived from its input schema; its command-line shape, when it has one, names the positionals and renames flags. */
function flagsOf(spec: AnyToolSpec): FlagSpec[] {
	const shape = spec.cli === false ? undefined : spec.cli;
	const schema = z.toJSONSchema(spec.input, { io: "input" }) as JsonSchema;
	const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
	const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
	const positional = new Set(shape?.positional);
	const flags = Object.entries(properties).map(([key, raw]): FlagSpec => {
		const { property, nullable } = unwrapNullable(raw);
		const choices = Array.isArray(property.enum) ? (property.enum as string[]) : undefined;
		return {
			key,
			flag: shape?.flags?.[key] ?? kebab(key),
			kind: kindOf(property),
			required: required.has(key),
			positional: positional.has(key),
			description: typeof property.description === "string" ? property.description : "",
			...(choices && { choices }),
			nullable,
		};
	});
	return shape?.file === undefined ? flags : [...flags, fileFlag(shape.file, flags)];
}

/** How help shows the value of a flag whose kind does not say it plainly. */
const VALUE_FORMS: Partial<Record<FlagSpec["kind"], string>> = { list: "value,...", file: "path" };

/** A flag as help shows it: `--flag <kind>`, a switch as `--flag`, a positional as `<key>`. */
function flagForm(flag: FlagSpec): string {
	if (flag.positional) {
		return `<${flag.key}>`;
	}
	if (flag.kind === "boolean") {
		return `--${flag.flag}`;
	}
	return `--${flag.flag} <${VALUE_FORMS[flag.kind] ?? flag.kind}>`;
}

/** What help notes about a flag besides its description: its choices, and whether `null` clears the member. */
function flagNotes(flag: FlagSpec): string[] {
	return [
		flag.choices === undefined ? "" : `one of ${flag.choices.join(", ")}`,
		flag.nullable ? "null clears it" : "",
	].filter((note) => note !== "");
}

/** The `parseArgs` option config for a tool's flags. */
function parseArgsOptions(flags: readonly FlagSpec[]): ParseArgsOptionsConfig {
	const options: ParseArgsOptionsConfig = {};
	for (const flag of flags.filter((f) => !f.positional)) {
		options[flag.flag] =
			flag.kind === "boolean"
				? { type: "boolean" }
				: { type: "string", multiple: flag.kind === "list" };
	}
	return options;
}

const usage = (message: string): Error => new UsageError(message);

/**
 * JSON given on the command line: inline, from a file (`@file`, relative to
 * `base`, the `-C` directory) or from standard input (`-`).
 */
async function readData(data: string, base?: string): Promise<unknown> {
	if (data === "-") {
		return parseJson(await readStream(process.stdin), "stdin", usage);
	}
	if (data.startsWith("@")) {
		const file = resolve(base ?? ".", data.slice(1));
		const text = await readFile(file, "utf8").catch((error: unknown) => {
			throw usage(`cannot read ${data}: ${messageOf(error)}`);
		});
		return parseJson(text, file, usage);
	}
	return parseJson(data, "argument", usage);
}

/** Asana takes attachments up to 100MB; a larger file is refused before it is read (counting generously, in MiB). */
const UPLOAD_LIMIT = 100 * 1024 * 1024;

/** The content of the local file a `file` flag names (relative to `base`, the `-C` directory), base64-encoded. */
async function readUpload(path: string, base?: string): Promise<string> {
	const file = resolve(base ?? ".", path);
	const unreadable = (error: unknown): never => {
		throw usage(`cannot read ${path}: ${messageOf(error)}`);
	};
	const info = await stat(file).catch(unreadable);
	if (!info.isFile()) {
		throw usage(`cannot read ${path}: not a file`);
	}
	if (info.size > UPLOAD_LIMIT) {
		throw usage(`${path} is larger than the 100MB Asana takes for an attachment`);
	}
	const content = await readFile(file).catch(unreadable);
	return content.toString("base64");
}

/**
 * The input members a command's `file` flags name besides the content: the
 * file's base name, for the member that takes it. Giving the content another
 * way as well is refused rather than letting one silently replace the other.
 */
function fileNamesOf(
	flags: readonly FlagSpec[],
	values: Readonly<Record<string, unknown>>,
): Record<string, string> {
	const names: Record<string, string> = {};
	const given = flags.filter(
		(flag) => flag.kind === "file" && typeof values[flag.flag] === "string",
	);
	for (const file of given) {
		const other = flags.find(
			(flag) => flag !== file && flag.key === file.key && values[flag.flag] !== undefined,
		);
		if (other !== undefined) {
			throw usage(`--${file.flag} and --${other.flag} cannot be used together`);
		}
		if (file.fileName !== undefined) {
			names[file.fileName] = basename(String(values[file.flag]));
		}
	}
	return names;
}

/** Turns a parsed command-line value into what the tool's input schema expects; JSON may also name a file or stdin, and a `file` flag names a file to upload. */
async function coerce(flag: FlagSpec, value: unknown, base?: string): Promise<unknown> {
	if (value === undefined) {
		return undefined;
	}
	if (flag.nullable && value === "null") {
		return null;
	}
	switch (flag.kind) {
		case "number": {
			return Number(value);
		}
		case "boolean": {
			return value === true || value === "true";
		}
		case "list": {
			const items = Array.isArray(value) ? value : [value];
			return items.flatMap((item) => splitList(String(item)));
		}
		case "json": {
			if (typeof value !== "string") {
				return value;
			}
			const parsed = await readData(value, base);
			return parsed;
		}
		case "file": {
			return typeof value === "string" ? readUpload(value, base) : value;
		}
		default: {
			return typeof value === "string" ? value : JSON.stringify(value);
		}
	}
}

export { coerce, fileNamesOf, flagForm, flagNotes, flagsOf, parseArgsOptions, readData };
export type { FlagSpec };
