/**
 * Agents' tool calls and reported gaps (API.md §5.48): what the MCP server
 * recorded of each tool call, and the API of each REST request by a limited
 * credential, read back, listed or added up; a tool that started failing,
 * told as `$agent_tool_failed`, and one that answers again, as
 * `$agent_tool_recovered`; and a gap an agent reports, kept in the
 * project's library object and told to the project's internal destinations
 * as `$agent_gap_reported`, so a person hears of it. None is an event: none
 * counts toward the daily quota, nor shows in a question.
 */

import {
	AGENT_GAP_REPORTED,
	AGENT_TOOL_FAILED,
	AGENT_TOOL_RECOVERED,
	type InternalEvent,
} from "@plovent/destinations";
import {
	AGENT_CALL_BREAKDOWNS,
	type AgentCall,
	type AgentCallBreakdown,
	GAP_KINDS,
	type GapKind,
	type LibraryClient,
	type RecoveredCall,
	type StoredAgentCall,
	type StoredAgentGap,
} from "@plovent/library";
import * as v from "valibot";
import { AgentGapRequest } from "./agentschema.ts";
import type { Via } from "./agentwrites.ts";
import type { Caller } from "./auth.ts";
import { ApiError, invalid } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { one, readParams } from "./params.ts";
import { type Clock, instantOf } from "./time.ts";

export {
	AGENT_CALL_BREAKDOWNS,
	type AgentCall,
	GAP_KINDS,
	isFailure,
	type RecoveredCall,
	TOOL_ALERT_MS,
} from "@plovent/library";

const iso = (at: number) => new Date(at).toISOString();

/** A page's size and where it starts. */
function pageOf(params: URLSearchParams): { limit: number; before?: number } {
	const limitText = one(params, "limit", 4);
	const limit = limitText === undefined ? 100 : Number(limitText);
	if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
		throw invalid("invalid_value", "`limit` must be a whole number, 1 to 1000", "limit");
	const cursor = one(params, "cursor", 16);
	if (cursor === undefined) return { limit };
	if (!/^[1-9][0-9]{0,14}$/.test(cursor))
		throw invalid("invalid_value", "`cursor` is a page's `next_cursor`", "cursor");
	return { limit, before: Number(cursor) };
}

/** A window's ends, from `from` (`fallback` unless sent) to `to` (now unless sent). */
function windowOf(params: URLSearchParams, clock: Clock, fallback: string) {
	const from = instantOf(one(params, "from", 64) ?? fallback, "from", clock, "from");
	const toText = one(params, "to", 64);
	const to = toText === undefined ? clock.now + 1 : instantOf(toText, "to", clock, "to");
	if (from >= to) throw invalid("invalid_value", "`from` must be before `to`", "from");
	return { from, to };
}

function oneOf<T extends string>(
	params: URLSearchParams,
	name: string,
	values: readonly T[],
): T | undefined {
	const value = one(params, name, 32);
	if (value === undefined || (values as readonly string[]).includes(value)) return value as T;
	throw invalid(
		"invalid_value",
		`\`${name}\` must be ${values.map((one) => `\`${one}\``).join(", ")}`,
		name,
	);
}

const callJson = ({ id, at, ...call }: StoredAgentCall) => ({ id, at: iso(at), ...call });
const gapJson = ({ id, at, ...gap }: StoredAgentGap) => ({ id, at: iso(at), ...gap });

/**
 * `GET /v0/agent_calls`: the calls in a window (`from`, `-7d` unless sent;
 * `to`), of some tools, an outcome, MCP's or the API's, a credential, a client or an error code,
 * the newest first, a page at a time; or, with `breakdown`, their totals by
 * one of their fields.
 */
export async function listAgentCalls(store: LibraryClient, url: URL, clock: Clock) {
	const params = readParams(url, [
		"from",
		"to",
		"tool",
		"outcome",
		"via",
		"credential",
		"client",
		"code",
		"breakdown",
		"cursor",
		"limit",
	]);
	const tools = params.getAll("tool");
	if (tools.some((tool) => tool === "" || tool.length > 64) || tools.length > 50)
		throw invalid("invalid_value", "`tool` is a tool's name, at most 50 of them", "tool");
	const outcome = oneOf(params, "outcome", ["ok", "error"] as const);
	const via = oneOf(params, "via", ["mcp", "api"] as const);
	const credential = one(params, "credential", 128);
	const client = one(params, "client", 64);
	const code = one(params, "code", 64);
	const breakdown = oneOf<AgentCallBreakdown>(params, "breakdown", AGENT_CALL_BREAKDOWNS);
	const page = pageOf(params);
	const query = {
		...windowOf(params, clock, "-7d"),
		...(tools.length ? { tools } : {}),
		...(outcome ? { outcome } : {}),
		...(via ? { via } : {}),
		...(credential ? { credential } : {}),
		...(client ? { client } : {}),
		...(code ? { code } : {}),
		...page,
	};
	if (breakdown) {
		if (page.before !== undefined)
			throw invalid("invalid_value", "totals have no pages: leave `cursor` out", "cursor");
		const groups = await store.agentCallBreakdown(breakdown, query);
		return {
			breakdown,
			groups: groups.map((group) => ({ ...group, last_at: iso(group.last_at) })),
		};
	}
	const { calls, has_more } = await store.agentCalls(query);
	return {
		calls: calls.map(callJson),
		has_more,
		next_cursor: has_more ? (calls.at(-1)?.id ?? null) : null,
	};
}

/**
 * `GET /v0/agent_gaps`: the gaps reported in a window (`from`, `-30d`
 * unless sent; `to`), of a kind, about a tool or by a credential, the newest
 * first, a page at a time.
 */
export async function listAgentGaps(store: LibraryClient, url: URL, clock: Clock) {
	const params = readParams(url, ["from", "to", "kind", "tool", "credential", "cursor", "limit"]);
	const kind = oneOf<GapKind>(params, "kind", GAP_KINDS);
	const tool = one(params, "tool", 64);
	const credential = one(params, "credential", 128);
	const { gaps, has_more } = await store.agentGaps({
		...windowOf(params, clock, "-30d"),
		...(kind ? { kind } : {}),
		...(tool ? { tool } : {}),
		...(credential ? { credential } : {}),
		...pageOf(params),
	});
	return {
		gaps: gaps.map(gapJson),
		has_more,
		next_cursor: has_more ? (gaps.at(-1)?.id ?? null) : null,
	};
}

/** What `$agent_gap_reported` carries: the gap, and who reported it how. */
export function gapEvent(gap: StoredAgentGap): InternalEvent {
	return {
		event: AGENT_GAP_REPORTED,
		properties: {
			gap_id: gap.id,
			kind: gap.kind,
			goal: gap.goal,
			tried: gap.tried,
			problem: gap.problem,
			tool: gap.tool ?? "",
			error: gap.error ?? "",
			credential: gap.credential,
			reported_by: gap.label || gap.credential,
			template: gap.template ?? "",
			via: gap.via,
			client: gap.client ?? "",
			reported_at: iso(gap.at),
		},
		timestamp: iso(gap.at),
	};
}

/**
 * What `$agent_tool_failed` carries: the failing call that opened its tool's
 * window, never its arguments nor its answer. Told once a tool, then again
 * after 30 minutes (`TOOL_ALERT_MS`), as PostHog's "A tool call failed"
 * masks one tool's; where the project's `agent_calls.failures_to_tell` is
 * above one, only once that many failed in 30 minutes.
 */
export function toolFailedEvent(call: AgentCall): InternalEvent {
	return {
		event: AGENT_TOOL_FAILED,
		properties: {
			tool: call.tool,
			via: call.via,
			code: call.code ?? "",
			status: call.status ?? "",
			credential: call.credential,
			template: call.template ?? "",
			client: call.client ?? "",
			ms: call.ms,
			failed_at: iso(call.at),
		},
		timestamp: iso(call.at),
	};
}

/**
 * What `$agent_tool_recovered` carries: the first call that answered for a
 * tool told failing, after that failure, and when the failure told was;
 * never its arguments nor its answer. Told once for each failure told.
 */
export function toolRecoveredEvent(call: RecoveredCall): InternalEvent {
	return {
		event: AGENT_TOOL_RECOVERED,
		properties: {
			tool: call.tool,
			via: call.via,
			status: call.status ?? "",
			credential: call.credential,
			template: call.template ?? "",
			client: call.client ?? "",
			ms: call.ms,
			failing_since: iso(call.failing_since),
			recovered_at: iso(call.at),
		},
		timestamp: iso(call.at),
	};
}

export interface GapReport {
	store: LibraryClient;
	body: unknown;
	caller: Caller;
	via?: Via;
	now: number;
	/** The project's internal destinations, where it has them. */
	notify?: (event: InternalEvent) => Promise<unknown>;
}

/**
 * `POST /v0/agent_gaps`: a gap kept, and told to the project's internal
 * destinations; a telling that fails is logged, never the agent's answer.
 * Ten an hour a credential, then 429 with when it may again.
 */
export async function reportAgentGap(r: GapReport) {
	const parsed = v.safeParse(AgentGapRequest, r.body);
	if (!parsed.success) throw problemOf(parsed.issues, "the gap");
	const asked = parsed.output;
	const kept = await r.store.reportAgentGap({
		at: r.now,
		kind: asked.kind ?? "other",
		goal: asked.goal,
		tried: asked.tried,
		problem: asked.problem,
		tool: asked.tool ?? null,
		error: asked.error ?? null,
		credential: r.caller.id,
		label: r.caller.label || null,
		template: r.caller.template ?? null,
		via: r.via ? "mcp" : "api",
		client: r.via?.client ?? null,
	});
	if (!("id" in kept)) {
		throw new ApiError(
			429,
			{
				type: "throttled_error",
				code: "rate_limited",
				detail: `This credential reported ten gaps in the last hour: report again in ${kept.retry_after} s, or carry on with the task.`,
				retry_after: kept.retry_after,
			},
			{ "retry-after": String(kept.retry_after) },
		);
	}
	if (r.notify) {
		await r.notify(gapEvent(kept)).catch((error: unknown) => {
			console.error("a gap not told", error instanceof Error ? error.message : "error");
		});
	}
	return {
		id: kept.id,
		at: iso(kept.at),
		detail:
			"Kept for the project's people. Reporting it is not the end of the task: carry on with the tools you have.",
	};
}
