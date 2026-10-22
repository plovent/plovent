/**
 * What agents do here (API.md §5.48): every MCP tool call as it was made —
 * its tool, how it ended, how long it took and how much it answered, the
 * credential and client behind it, and its arguments' names, never their
 * values — and the gaps agents report, where plovent fell short of what they
 * needed. PostHog's MCP analytics keeps both as events (`$mcp_tool_call`,
 * `$mcp_missing_capability`, in `products/mcp_analytics` at `0899a94`);
 * here they are the project's library object's rows, so they are never in
 * its events, its daily quota or its product analytics, and are read on
 * purpose, by their own routes.
 *
 * Calls are kept 30 days and 100,000 a project, the newest; gaps 365 days and
 * 10,000. A credential reports at most ten gaps an hour.
 *
 * A REST request by a limited credential, or by full access where the
 * project asks, is a call too, `via: "api"`, its operation's id the tool. A call that failed on plovent's side, not the
 * agent's (`isFailure`), claims its tool's alert: the first a tool, then the
 * first after 30 minutes, as PostHog's "A tool call failed" masks one tool's
 * (`frontend/src/scenes/hog-functions/sub-templates/sub-templates.ts` and
 * `nodejs/src/cdp/services/monitoring/hog-masker.service.ts`, at `0899a94`);
 * where the project asks for more than one, only once that many failed in
 * the 30 minutes before. A tool told failing that answers again claims its
 * recovery, once, as PostHog's warehouse syncs tell theirs (`…-recovered`).
 */

import type { Sql, Transact } from "./sql.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** How long a tool call is kept. */
export const CALL_RETENTION_MS = 30 * DAY_MS;
/** How many tool calls a project keeps, the newest. */
export const CALLS_KEPT = 100_000;
/** How long a reported gap is kept. */
export const GAP_RETENTION_MS = 365 * DAY_MS;
/** How many reported gaps a project keeps, the newest. */
export const GAPS_KEPT = 10_000;
/** How many gaps one credential may report an hour. */
export const GAPS_PER_HOUR = 10;
/**
 * How long one failing tool is told of once: PostHog's
 * `MCP_ALERT_MASKING_TTL_SECONDS`, "long enough to collapse a retry loop,
 * short enough that a breakage that is still happening reappears".
 */
export const TOOL_ALERT_MS = 30 * 60_000;

/** The agents' tables, as the fourteenth migration makes them. */
export const AGENT_TABLES: readonly string[] = [
	`CREATE TABLE agent_calls (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		at INTEGER NOT NULL,
		tool TEXT NOT NULL,
		outcome TEXT NOT NULL,
		code TEXT,
		status INTEGER,
		ms INTEGER NOT NULL,
		bytes INTEGER NOT NULL,
		credential TEXT NOT NULL,
		template TEXT,
		auth TEXT NOT NULL,
		client TEXT,
		client_version TEXT,
		user_agent TEXT,
		protocol TEXT,
		arg_keys TEXT NOT NULL DEFAULT '[]'
	)`,
	"CREATE INDEX agent_calls_by_time ON agent_calls (at)",
	`CREATE TABLE agent_gaps (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		at INTEGER NOT NULL,
		kind TEXT NOT NULL,
		goal TEXT NOT NULL,
		tried TEXT NOT NULL,
		problem TEXT NOT NULL,
		tool TEXT,
		error TEXT,
		credential TEXT NOT NULL,
		label TEXT,
		template TEXT,
		via TEXT NOT NULL,
		client TEXT
	)`,
	"CREATE INDEX agent_gaps_by_credential ON agent_gaps (credential, at)",
	"CREATE INDEX agent_gaps_by_time ON agent_gaps (at)",
];

/**
 * REST requests as calls, and the failing tools told of, as the sixteenth
 * migration makes them: a call's `via`, every earlier one MCP's; and each
 * tool's alert, when its window opened.
 */
export const AGENT_API_TABLES: readonly string[] = [
	"ALTER TABLE agent_calls ADD COLUMN via TEXT NOT NULL DEFAULT 'mcp'",
	"CREATE TABLE agent_tool_alerts (tool TEXT PRIMARY KEY, at INTEGER NOT NULL)",
];

/**
 * Recoveries, as the eighteenth migration makes them: whether a tool told
 * failing is failing still, for its recovery to be told once, and when that
 * recovery was. A tool told failing before it was kept is not, so none of
 * those tells a recovery.
 */
export const AGENT_RECOVERY_TABLES: readonly string[] = [
	"ALTER TABLE agent_tool_alerts ADD COLUMN failing INTEGER NOT NULL DEFAULT 0",
	"ALTER TABLE agent_tool_alerts ADD COLUMN recovered_at INTEGER",
];

/** One tool call, as the MCP server or the API saw it: never an argument's value, nor the answer. */
export interface AgentCall {
	/** When it was asked, epoch ms. */
	at: number;
	/** A tool's name; a REST request's operation's id. */
	tool: string;
	/** An MCP tool call, or a REST request by a limited credential. */
	via: "mcp" | "api";
	outcome: "ok" | "error";
	/** The API's `code` where it refused, or the server's own: `unknown_tool`, `rate_limited`, … */
	code: string | null;
	/** The API's HTTP status, where the API was asked. */
	status: number | null;
	ms: number;
	/** The response's size, in bytes, as sent. */
	bytes: number;
	/** The token's id, `oauth:<person>` for a sign-in, or `admin`. */
	credential: string;
	/** The template its credential was issued from (API.md §3.2). */
	template: string | null;
	auth: "token" | "oauth";
	/** What the client says it is, from the request's `_meta`. */
	client: string | null;
	client_version: string | null;
	user_agent: string | null;
	/** The MCP revision the request spoke. */
	protocol: string | null;
	/** The arguments' names, as sent, a REST request's query's: at most 20. */
	arg_keys: string[];
}

/**
 * The codes the MCP server answers an agent's own mistake with, before the
 * API is asked: a tool by no name it has, one it is not offered, a call of
 * the wrong shape, or too many calls.
 */
const AGENTS_OWN = new Set([
	"unknown_tool",
	"not_offered",
	"invalid_params",
	"invalid_arguments",
	"rate_limited",
]);

/**
 * Whether a call failed on plovent's side, so no other call the agent could
 * make would fix it: a 5xx, but 501, a part of the contract not built or not
 * bound, which says so; or an error with a success's status. Not a 4xx, nor
 * the MCP server's own refusals: what the agent sent, the scopes it holds, a
 * rate. PostHog's alert hears every errored call (`$mcp_is_error`), its
 * `validation`, `permission` and `api_4xx` too.
 */
export function isFailure(call: Pick<AgentCall, "outcome" | "status" | "code">): boolean {
	if (call.outcome !== "error") return false;
	if (call.status === null) return call.code === null || !AGENTS_OWN.has(call.code);
	if (call.status === 501) return false;
	return call.status >= 500 || call.status < 400;
}

/** `isFailure` in SQL, over `agent_calls`' columns. */
const FAILURE_SQL = `outcome = 'error' AND CASE
	WHEN status IS NULL THEN code IS NULL OR code NOT IN (${[...AGENTS_OWN].map((code) => `'${code}'`).join(", ")})
	WHEN status = 501 THEN 0
	ELSE status >= 500 OR status < 400
END`;

/** A call that answered for a tool told failing: its recovery. */
export interface RecoveredCall extends AgentCall {
	/** When the failure told was, epoch ms. */
	failing_since: number;
}

/** The calls a batch claimed, to be told: tools that started failing, and tools told failing that answered again. */
export interface ToldCalls {
	failed: AgentCall[];
	recovered: RecoveredCall[];
}

export interface StoredAgentCall extends AgentCall {
	id: number;
}

/** What a list of calls, or their breakdown, reads. */
export interface AgentCallQuery {
	/** From, inclusive, and to, exclusive, epoch ms. */
	from: number;
	to: number;
	tools?: string[];
	outcome?: "ok" | "error";
	via?: "mcp" | "api";
	credential?: string;
	client?: string;
	code?: string;
	/** Older than this call's id. */
	before?: number;
	limit: number;
}

export const AGENT_CALL_BREAKDOWNS = [
	"tool",
	"client",
	"credential",
	"code",
	"outcome",
	"via",
] as const;
export type AgentCallBreakdown = (typeof AGENT_CALL_BREAKDOWNS)[number];

/** Calls added up by one of their fields. */
export interface AgentCallGroup {
	/** The field's value; null where calls have none: a client that did not say. */
	key: string | null;
	calls: number;
	errors: number;
	ms_mean: number;
	/** The 95th percentile, by nearest rank. */
	ms_p95: number;
	bytes: number;
	last_at: number;
}

export const GAP_KINDS = ["missing_tool", "tool_failed", "misleading_docs", "other"] as const;
export type GapKind = (typeof GAP_KINDS)[number];

/** A gap, as an agent reports it and the API stamps who it is. */
export interface NewAgentGap {
	at: number;
	kind: GapKind;
	goal: string;
	tried: string;
	problem: string;
	tool: string | null;
	error: string | null;
	credential: string;
	label: string | null;
	template: string | null;
	via: "mcp" | "api";
	client: string | null;
}

export interface StoredAgentGap extends NewAgentGap {
	id: number;
}

export interface AgentGapQuery {
	from: number;
	to: number;
	kind?: GapKind;
	tool?: string;
	credential?: string;
	before?: number;
	limit: number;
}

type Row = Record<string, SqlStorageValue>;

const text = (value: SqlStorageValue | undefined): string | null =>
	typeof value === "string" ? value : null;

function callOf(row: Row): StoredAgentCall {
	return {
		id: Number(row.seq),
		at: Number(row.at),
		tool: row.tool as string,
		via: row.via === "api" ? "api" : "mcp",
		outcome: row.outcome === "error" ? "error" : "ok",
		code: text(row.code),
		status: row.status === null || row.status === undefined ? null : Number(row.status),
		ms: Number(row.ms),
		bytes: Number(row.bytes),
		credential: row.credential as string,
		template: text(row.template),
		auth: row.auth === "oauth" ? "oauth" : "token",
		client: text(row.client),
		client_version: text(row.client_version),
		user_agent: text(row.user_agent),
		protocol: text(row.protocol),
		arg_keys: JSON.parse(row.arg_keys as string) as string[],
	};
}

function gapOf(row: Row): StoredAgentGap {
	return {
		id: Number(row.seq),
		at: Number(row.at),
		kind: row.kind as GapKind,
		goal: row.goal as string,
		tried: row.tried as string,
		problem: row.problem as string,
		tool: text(row.tool),
		error: text(row.error),
		credential: row.credential as string,
		label: text(row.label),
		template: text(row.template),
		via: row.via === "api" ? "api" : "mcp",
		client: text(row.client),
	};
}

/** The calls' filters, as SQL and its bindings. */
function callsWhere(query: Omit<AgentCallQuery, "limit">): { where: string; bindings: unknown[] } {
	const where = ["at >= ?", "at < ?"];
	const bindings: unknown[] = [query.from, query.to];
	if (query.tools?.length) {
		where.push("tool IN (SELECT value FROM json_each(?))");
		bindings.push(JSON.stringify(query.tools));
	}
	for (const [column, value] of [
		["outcome", query.outcome],
		["via", query.via],
		["credential", query.credential],
		["client", query.client],
		["code", query.code],
	] as const) {
		if (value === undefined) continue;
		where.push(`${column} = ?`);
		bindings.push(value);
	}
	if (query.before !== undefined) {
		where.push("seq < ?");
		bindings.push(query.before);
	}
	return { where: where.join(" AND "), bindings };
}

/** Agents' tool calls and reported gaps, in the library object's SQL. */
export class AgentRecord {
	private readonly sql: Sql;
	private readonly transact: Transact;

	constructor(sql: Sql, transact: Transact) {
		this.sql = sql;
		this.transact = transact;
	}

	/**
	 * Tool calls kept, in one write; what is past 30 days, or past the newest
	 * 100,000, goes. The failures that claimed their tool's alert are
	 * answered, to be told (`isFailure`): a tool's first, then its first 30
	 * minutes or more after the one told, the window not moved by those in
	 * it, as PostHog's masker sets its key's expiry only once (`EXPIRE … NX`).
	 * With `failuresToTell` above one, a failure claims only once that many
	 * of its tool's, itself among them, failed in the 30 minutes up to it; one
	 * under it claims nothing. And a call that answered (`ok`) for a tool told
	 * failing, after the failure told, claims its recovery: once for each
	 * failure told, so at most one of each a window.
	 */
	recordCalls(calls: readonly AgentCall[], failuresToTell = 1): ToldCalls {
		if (calls.length === 0) return { failed: [], recovered: [] };
		return this.transact(() => {
			const told: ToldCalls = { failed: [], recovered: [] };
			// The tools told failing and not recovered since, by when that was told: read once a batch.
			let failing: Map<string, number> | undefined;
			const failingNow = () => {
				failing ??= new Map(
					this.sql
						.exec<Row>("SELECT tool, at FROM agent_tool_alerts WHERE failing = 1")
						.toArray()
						.map((row) => [row.tool as string, Number(row.at)]),
				);
				return failing;
			};
			for (const call of calls) {
				this.sql.exec(
					`INSERT INTO agent_calls (at, tool, via, outcome, code, status, ms, bytes, credential, template,
						auth, client, client_version, user_agent, protocol, arg_keys)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					call.at,
					call.tool,
					call.via,
					call.outcome,
					call.code,
					call.status,
					Math.max(0, Math.round(call.ms)),
					Math.max(0, Math.round(call.bytes)),
					call.credential,
					call.template,
					call.auth,
					call.client,
					call.client_version,
					call.user_agent,
					call.protocol,
					JSON.stringify(call.arg_keys),
				);
				if (isFailure(call)) {
					if (this.claimAlert(call.tool, call.at, failuresToTell)) {
						told.failed.push(call);
						failingNow().set(call.tool, call.at);
					}
				} else if (call.outcome === "ok") {
					const since = failingNow().get(call.tool);
					if (since !== undefined && call.at > since) {
						this.sql.exec(
							"UPDATE agent_tool_alerts SET failing = 0, recovered_at = ? WHERE tool = ?",
							call.at,
							call.tool,
						);
						failingNow().delete(call.tool);
						told.recovered.push({ ...call, failing_since: since });
					}
				}
			}
			const newest = Math.max(...calls.map((call) => call.at));
			this.sql.exec("DELETE FROM agent_calls WHERE at < ?", newest - CALL_RETENTION_MS);
			this.sql.exec(
				"DELETE FROM agent_calls WHERE seq <= (SELECT max(seq) FROM agent_calls) - ?",
				CALLS_KEPT,
			);
			return told;
		});
	}

	/**
	 * Whether a failure at `at` opens its tool's window: none open, or the
	 * last closed; and, with a threshold above one, that many of its tool's
	 * failed in the 30 minutes up to it, counted from the calls kept.
	 */
	private claimAlert(tool: string, at: number, failuresToTell: number): boolean {
		const open = this.sql
			.exec<Row>("SELECT at FROM agent_tool_alerts WHERE tool = ?", tool)
			.toArray()[0];
		if (open && at < Number(open.at) + TOOL_ALERT_MS) return false;
		if (failuresToTell > 1) {
			const failed = this.sql
				.exec<Row>(
					`SELECT count(*) AS n FROM agent_calls
					 WHERE at > ? AND at <= ? AND tool = ? AND (${FAILURE_SQL})`,
					at - TOOL_ALERT_MS,
					at,
					tool,
				)
				.toArray()[0];
			if (Number(failed?.n ?? 0) < failuresToTell) return false;
		}
		this.sql.exec(
			`INSERT INTO agent_tool_alerts (tool, at, failing, recovered_at) VALUES (?, ?, 1, NULL)
			 ON CONFLICT (tool) DO UPDATE SET at = excluded.at, failing = 1, recovered_at = NULL`,
			tool,
			at,
		);
		return true;
	}

	/**
	 * A claim given back, where telling of it failed, so the tool's next
	 * failure is told: PostHog's masker's `release`. Only the claim made at
	 * `at`; a later one stands.
	 */
	releaseAlert(tool: string, at: number): void {
		this.sql.exec("DELETE FROM agent_tool_alerts WHERE tool = ? AND at = ?", tool, at);
	}

	/**
	 * A recovery's claim given back, where telling of it failed, so the
	 * tool's next answer tells it: only the one claimed at `at`.
	 */
	releaseRecovery(tool: string, at: number): void {
		this.sql.exec(
			"UPDATE agent_tool_alerts SET failing = 1, recovered_at = NULL WHERE tool = ? AND recovered_at = ?",
			tool,
			at,
		);
	}

	/** Calls, the newest first: a page, and whether there are more. */
	calls(query: AgentCallQuery): { calls: StoredAgentCall[]; has_more: boolean } {
		const { where, bindings } = callsWhere(query);
		const rows = this.sql
			.exec<Row>(
				`SELECT * FROM agent_calls WHERE ${where} ORDER BY seq DESC LIMIT ?`,
				...bindings,
				query.limit + 1,
			)
			.toArray();
		return { calls: rows.slice(0, query.limit).map(callOf), has_more: rows.length > query.limit };
	}

	/** Calls added up by one of their fields, the busiest first. */
	breakdown(by: AgentCallBreakdown, query: Omit<AgentCallQuery, "limit" | "before">) {
		// A column's name, written into the SQL: only one of these.
		if (!AGENT_CALL_BREAKDOWNS.includes(by)) throw new Error(`no breakdown by ${String(by)}`);
		const { where, bindings } = callsWhere(query);
		const rows = this.sql
			.exec<Row>(
				`WITH f AS (
					SELECT ${by} AS key, ms, bytes, at, outcome,
						row_number() OVER (PARTITION BY ${by} ORDER BY ms) AS rank,
						count(*) OVER (PARTITION BY ${by}) AS n
					FROM agent_calls WHERE ${where}
				)
				SELECT key, count(*) AS calls, sum(outcome = 'error') AS errors, avg(ms) AS ms_mean,
					min(CASE WHEN rank * 100 >= n * 95 THEN ms END) AS ms_p95,
					sum(bytes) AS bytes, max(at) AS last_at
				FROM f GROUP BY key ORDER BY calls DESC, key`,
				...bindings,
			)
			.toArray();
		return rows.map((row): AgentCallGroup => ({
			key: row.key === null || row.key === undefined ? null : String(row.key as string | number),
			calls: Number(row.calls),
			errors: Number(row.errors),
			ms_mean: Math.round(Number(row.ms_mean)),
			ms_p95: Number(row.ms_p95),
			bytes: Number(row.bytes),
			last_at: Number(row.last_at),
		}));
	}

	/**
	 * A gap kept; or, where its credential has reported ten this hour, in how
	 * many seconds it may again, and nothing kept. What is past 365 days, or
	 * past the newest 10,000, goes.
	 */
	reportGap(gap: NewAgentGap): StoredAgentGap | { retry_after: number } {
		return this.transact(() => {
			const recent = this.sql
				.exec<Row>(
					"SELECT count(*) AS n, min(at) AS oldest FROM agent_gaps WHERE credential = ? AND at > ?",
					gap.credential,
					gap.at - HOUR_MS,
				)
				.toArray()[0];
			if (Number(recent?.n ?? 0) >= GAPS_PER_HOUR) {
				return {
					retry_after: Math.max(1, Math.ceil((Number(recent?.oldest) + HOUR_MS - gap.at) / 1000)),
				};
			}
			this.sql.exec(
				`INSERT INTO agent_gaps (at, kind, goal, tried, problem, tool, error, credential, label, template, via, client)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				gap.at,
				gap.kind,
				gap.goal,
				gap.tried,
				gap.problem,
				gap.tool,
				gap.error,
				gap.credential,
				gap.label,
				gap.template,
				gap.via,
				gap.client,
			);
			const id = Number(
				this.sql.exec<Row>("SELECT last_insert_rowid() AS id").toArray()[0]?.id ?? 0,
			);
			this.sql.exec("DELETE FROM agent_gaps WHERE at < ?", gap.at - GAP_RETENTION_MS);
			this.sql.exec(
				"DELETE FROM agent_gaps WHERE seq <= (SELECT max(seq) FROM agent_gaps) - ?",
				GAPS_KEPT,
			);
			return { ...gap, id };
		});
	}

	/** Reported gaps, the newest first: a page, and whether there are more. */
	gaps(query: AgentGapQuery): { gaps: StoredAgentGap[]; has_more: boolean } {
		const where = ["at >= ?", "at < ?"];
		const bindings: unknown[] = [query.from, query.to];
		for (const [column, value] of [
			["kind", query.kind],
			["tool", query.tool],
			["credential", query.credential],
		] as const) {
			if (value === undefined) continue;
			where.push(`${column} = ?`);
			bindings.push(value);
		}
		if (query.before !== undefined) {
			where.push("seq < ?");
			bindings.push(query.before);
		}
		const rows = this.sql
			.exec<Row>(
				`SELECT * FROM agent_gaps WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
				...bindings,
				query.limit + 1,
			)
			.toArray();
		return { gaps: rows.slice(0, query.limit).map(gapOf), has_more: rows.length > query.limit };
	}
}
