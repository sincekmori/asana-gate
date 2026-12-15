// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { ruleFor } from "../src/catalog/classification.ts";
import { linkedMember, updatableMembers } from "../src/catalog/members.ts";
import { type OperationId, OPERATIONS } from "../src/catalog/operations.gen.ts";

/** The members a `fields` allowlist of task may name. */
const UPDATABLE = updatableMembers("task") ?? new Set<string>();

const IDS = Object.keys(OPERATIONS) as OperationId[];

/** The members a request of `id` sends. */
const sent = (id: OperationId): readonly string[] => OPERATIONS[id].bodyParams;

/** The members a request of `id` is judged by: a link operation's own, else every member it sends. */
const judged = (id: OperationId): readonly string[] => {
	const member = linkedMember(id);
	return member === undefined ? sent(id) : [member];
};

/** The members judged in operations classified as `task:update` that a `fields` allowlist cannot name. */
const unnamable = (): string[] =>
	IDS.filter((id) => ruleFor(id).action === "task:update").flatMap((id) =>
		judged(id)
			.filter((member) => !UPDATABLE.has(member))
			.map((member) => `${id}: ${member}`),
	);

describe("update field allowlists", () => {
	it("can name every member an operation classified as task:update is judged by", () => {
		expect(unnamable()).toStrictEqual([]);
	});

	it("judges a link operation by the member it changes, which its request sends", () => {
		const links = IDS.filter((id) => linkedMember(id) !== undefined);

		expect(links.filter((id) => !sent(id).includes(String(linkedMember(id))))).toStrictEqual([]);
		expect(links).toHaveLength(8);
		// The type of new dependencies is no member of the task.
		expect([UPDATABLE.has("dependencies"), UPDATABLE.has("dependency_type")]).toStrictEqual([
			true,
			false,
		]);
	});
});
