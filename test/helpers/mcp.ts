// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";

import { createAsanaGateServer } from "../../src/mcp/server.ts";
import { type AnyToolSpec, type ToolRequest, TOOLS } from "../../src/mcp/tools.ts";
import type { Policy } from "../../src/policy/types.ts";
import { type Fake, setupGate, type SetupOptions } from "./gate.ts";

const POLICY = `
version: 1
rules:
  - allow: [read]
  - where: { project: "21" }
    allow: ["task:*", story:create]
  - where: { project: "21", section: "32" }
    deny: [task:update, task:complete]
  - where: { project: "23" }
    deny: ["*"]
`;

/** A client connected in memory to a server over the fake Asana, under `policy`; `close` tears both down. */
export async function connectMcp(
	policy = POLICY,
	options: SetupOptions = {},
): Promise<{ client: Client; fake: Fake; close: () => Promise<void> }> {
	const { fake, gate } = setupGate(policy, options);
	const server = createAsanaGateServer(gate, { version: "0.0.0-test" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "test", version: "0" });
	await client.connect(clientTransport);
	return {
		client,
		fake,
		close: async (): Promise<void> => {
			await client.close();
			await server.close();
		},
	};
}

/** The shape of a tool result as the tests read it. */
export type ToolResult = {
	isError?: boolean;
	structuredContent?: Record<string, unknown>;
	content: { type: string; text?: string }[];
};

/** Calls a tool and returns its result. */
export const callTool = async (
	client: Client,
	name: string,
	args: Record<string, unknown>,
): Promise<ToolResult> => (await client.callTool({ name, arguments: args })) as ToolResult;

/** A tool that must exist. */
export function toolNamed(name: string): AnyToolSpec {
	const found = TOOLS.find((spec) => spec.name === name);
	if (found === undefined) {
		throw new Error(`${name} is missing`);
	}
	return found;
}

/** The request a tool makes of `input` under `policy`. */
export function requestOf(name: string, input: unknown, policy: Policy): ToolRequest {
	const spec = toolNamed(name);
	return spec.request(spec.input.parse(input), policy);
}
