// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { mkdir, mkdtemp, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { type Command, commandHelp, findCommand } from "../src/cli/commands.ts";
import { inputOf } from "../src/cli/run.ts";

/** `asana-gate attachment create`, the command that uploads a local file. */
function attachmentCreate(): Command {
	const found = findCommand("attachment", "create");
	if (found === undefined) {
		throw new Error("no command attachment create");
	}
	return found;
}

describe("uploading a local file", () => {
	it("reads --file relative to -C, base64-encoded, and names the attachment after it", async () => {
		const create = attachmentCreate();
		const dir = await mkdtemp(join(tmpdir(), "asana-gate-file-"));
		await mkdir(join(dir, "out"));
		await writeFile(join(dir, "out", "chart.png"), "hi");
		const upload = (values: Record<string, unknown>): Promise<Record<string, unknown>> =>
			inputOf(create, [], { parent: "101", file: "out/chart.png", directory: dir, ...values });

		expect(commandHelp(create)).toContain("--file <path>");
		await expect(upload({})).resolves.toStrictEqual({
			parent: "101",
			content_base64: "aGk=",
			file_name: "chart.png",
		});
		await expect(upload({ "file-name": "plot.png" })).resolves.toMatchObject({
			file_name: "plot.png",
		});
	});

	it("refuses a file it cannot or need not read, and content given twice", async () => {
		const create = attachmentCreate();
		const dir = await mkdtemp(join(tmpdir(), "asana-gate-file-"));
		// Sparse, so it takes no room: the size alone is refused, before a read.
		await writeFile(join(dir, "large.bin"), "");
		await truncate(join(dir, "large.bin"), 100 * 1024 * 1024 + 1);
		const upload = (values: Record<string, unknown>): Promise<Record<string, unknown>> =>
			inputOf(create, [], { parent: "101", directory: dir, ...values });

		await expect(upload({ file: "missing.pdf" })).rejects.toThrow(/^cannot read missing\.pdf: /u);
		await expect(upload({ file: "." })).rejects.toThrow("cannot read .: not a file");
		await expect(upload({ file: "large.bin" })).rejects.toThrow(
			"large.bin is larger than the 100MB Asana takes for an attachment",
		);
		await expect(upload({ file: "large.bin", "content-base64": "aGk=" })).rejects.toThrow(
			"--file and --content-base64 cannot be used together",
		);
	});
});
