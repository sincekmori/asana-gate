// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import type { OperationSpec } from "../catalog/operation-spec.ts";
import { isVisible } from "../policy/evaluate.ts";
import { isGid } from "../policy/schema.ts";
import type { Policy } from "../policy/types.ts";
import { missingInput, notFound } from "./errors.ts";
import type { FactsLoader } from "./facts.ts";

/** The path parameter in which Command takes a ticket's short ID (`ENG-42`) in place of its gid. */
const TICKET_PARAM = "ticket_gid";

/** What {@link withTicketGid} reads of a request. */
interface NamedTicket {
	readonly spec: OperationSpec;
	readonly params: Readonly<Record<string, string>>;
	readonly query: Readonly<Record<string, string>>;
	readonly policy: Policy;
	readonly loader: FactsLoader;
}

/**
 * The path parameters of a request with the ticket it names by its short ID
 * (`ENG-42`), which Command takes in place of the gid from a request that
 * names the ticket's workspace, replaced by the ticket's gid. The gate looks
 * the ticket up in that workspace, which the policy must show, and judges
 * and sends the request as one naming the gid, so that what is judged is
 * what is acted on. A short ID that names no ticket, or one the policy
 * hides, is refused with the 404 of one that names nothing, under the short
 * ID, which tells nothing of the ticket.
 */
async function withTicketGid(request: NamedTicket): Promise<Readonly<Record<string, string>>> {
	const { spec, params, query, policy, loader } = request;
	const named = params[TICKET_PARAM];
	if (named === undefined || isGid(named) || !spec.queryParams.includes("workspace")) {
		return params;
	}
	const { workspace } = query;
	if (workspace === undefined || workspace === "") {
		throw missingInput("workspace", "a ticket named by its short ID is looked up in its workspace");
	}
	const shown = loader.workspace(workspace);
	if (shown === undefined || !isVisible(policy, shown.facts, "workspace")) {
		throw notFound("workspace", workspace);
	}
	const gid = await loader.ticketGid(named, workspace);
	const ticket = gid === undefined ? undefined : await loader.named("command_ticket", gid);
	if (
		gid === undefined ||
		ticket === undefined ||
		!isVisible(policy, ticket.facts, "command_ticket")
	) {
		throw notFound("command_ticket", named);
	}
	return { ...params, [TICKET_PARAM]: gid };
}

export { withTicketGid };
