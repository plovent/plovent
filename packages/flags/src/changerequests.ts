/**
 * Change requests: what an agent asked of a person, where the agent policy
 * would not let it make the change itself (API.md §5.45; research/agent-writes-design-2026-10-08.md
 * §8). Approvals are an escalation path, not a gate: a change within an
 * agent's limits never waits for one.
 *
 * A request keeps the call the agent made, as it made it, and the version
 * of the object it would change. A person approves it once: the API makes the
 * call again as that person, held to the version it was asked against, so a
 * request outlived by a change to its object is refused, not applied over
 * it. Or a person denies it, or it expires. Each is kept in the activity
 * record (`activity.ts`) with the request: the request itself, its denial,
 * its expiry, an approval that could not be made; and an approved change is
 * the change's own entry, linked to the request.
 *
 * The call is kept whole only while it may be made: a decided request is
 * never made again, so the write that decides it, whichever it is, leaves of
 * its call what any reader is shown of one (`RequestDraft.shown`), the
 * people it names as how many and its secrets as that there were some. An
 * erasure then has nothing of a person to reach in it, and the store holds
 * no secret of it.
 *
 * Kept in the project's flags object beside the record, as its own table:
 * the request and its entry are written in the same synchronous stretch.
 */

import {
	type ActivityDraft,
	type ActivityEntry,
	type ActivityLinks,
	type ActivityNote,
	type ActivityScope,
	type ActivityVerb,
	cleanNote,
	MAX_REASON,
	type MemoryActivity,
	recordActivity,
} from "./activity.ts";

export const REQUEST_STATUSES = [
	"pending",
	"applying",
	"applied",
	"denied",
	"expired",
	"failed",
] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export interface Principal {
	id: string;
	label: string;
	/** The template of its credential (API.md §3.2), where a decision is recorded with it. */
	template?: string;
}

/** A change an agent asked of a person, as kept. */
export interface ChangeRequest {
	id: number;
	at: number;
	expires_at: number;
	status: RequestStatus;
	scope: ActivityScope;
	/** The object's id; null for one the request would make. */
	item_id: string | null;
	/** The flag's key, the experiment's or the cohort's name; for what a request would make, its name. */
	item_key: string;
	/** The object's version the request was asked against; null for one it would make. */
	version: number | null;
	/**
	 * The API's operation asked, and the call as made: what an approval makes
	 * again. Its body is whole while it waits or is being made; decided, it is
	 * the body as any reader is shown it (`RequestDraft.shown`).
	 */
	operation: string;
	method: string;
	path: string;
	body: string | null;
	/** Why the agent policy would not let the agent make it. */
	refused: { code: string; detail: string };
	/** The agent, and how it asked. */
	principal: Principal;
	via: "api" | "mcp";
	tool: string | null;
	client: string | null;
	reason: string | null;
	links: ActivityLinks;
	/** The person who approved or denied it. */
	decided_by: Principal | null;
	decided_at: number | null;
	/** What they said. */
	note: string | null;
	/** Why it failed or expired; what applying it answered, as any reader is shown it. */
	outcome: string | null;
	result: { status: number; body: unknown } | null;
	/** Its entry in the record, and its outcome's. */
	request_entry: number | null;
	outcome_entry: number | null;
}

/** What a request is made from. */
export interface RequestDraft {
	scope: ActivityScope;
	item_id: string | null;
	item_key: string;
	version: number | null;
	operation: string;
	method: string;
	path: string;
	body: string | null;
	/**
	 * The call's body as whoever could not decide the request is shown it: what
	 * is kept of the body once the request is decided, in its place. Without
	 * one, the body is kept as it is.
	 */
	shown?: string | null;
	refused: { code: string; detail: string };
	/** The agent's note, as its write would have been recorded with. */
	note: ActivityNote;
	/** How long it waits for a person. */
	ttl_ms: number;
}

/** A page of requests, newest first. */
export interface RequestQuery {
	status?: RequestStatus | undefined;
	scope?: ActivityScope | undefined;
	item_id?: string | undefined;
	principal?: string | undefined;
	/** Requests older than this id: the next page's cursor. */
	before_id?: number | undefined;
	limit: number;
}

/** What applying an approved request came to. */
export type Settled =
	| { status: "applied"; entry: number | null; result: { status: number; body: unknown } }
	| { status: "failed"; why: string; result?: { status: number; body: unknown } };

/** Why a call on a request was refused: 404, 409 or 429, and words a model can act on. */
export interface RequestRefused {
	refused: { status: 404 | 409 | 429; code: string; detail: string };
}

export type RequestCall =
	| { op: "make"; draft: RequestDraft; now: number; max_pending: number }
	| { op: "get"; id: number; now: number }
	| { op: "list"; query: RequestQuery; now: number }
	| { op: "claim"; id: number; by: Principal; note: string | null; now: number }
	| { op: "settle"; id: number; outcome: Settled; now: number }
	| { op: "deny"; id: number; by: Principal; note: string | null; now: number };

export type RequestAnswer<C extends RequestCall> = C extends { op: "make" }
	? { request: ChangeRequest } | RequestRefused
	: C extends { op: "get" }
		? ChangeRequest | null
		: C extends { op: "list" }
			? { requests: ChangeRequest[]; next: number | null }
			: C extends { op: "claim" }
				? { request: ChangeRequest } | RequestRefused
				: C extends { op: "settle" }
					? ChangeRequest | null
					: C extends { op: "deny" }
						? { request: ChangeRequest } | RequestRefused
						: never;

/** Who expires a request: the deployment itself. */
export const NOBODY: Principal = { id: "plovent", label: "plovent" };
/** How long an approval may take to be made before it is taken to have failed. */
export const APPLYING_MS = 5 * 60_000;
/** The requests a project keeps at most: past it, the oldest decided go. Their entries stay. */
export const MAX_REQUESTS = 10_000;
/** The longest call body kept: the API's own limit on a write's. */
export const MAX_REQUEST_BODY = 64 * 1024;
/** The longest result kept of what applying answered. */
const MAX_RESULT = 16 * 1024;
const MAX_NOTE = 2_000;

/** A result as kept: its body cut to what fits, as text, where it does not. */
function keptResult(result: { status: number; body: unknown } | undefined) {
	if (!result) return null;
	const text = JSON.stringify(result.body ?? null);
	return text.length <= MAX_RESULT
		? result
		: { status: result.status, body: `${text.slice(0, MAX_RESULT)}…` };
}

/** The record's entry for something that came of a request: it links the request, and changes nothing. */
function requestEntry(
	request: ChangeRequest,
	verb: ActivityVerb,
	note: ActivityNote,
	at: number,
): ActivityDraft {
	return {
		at,
		scope: request.scope,
		item_id: request.item_id ?? "",
		item_key: request.item_key,
		activity: verb,
		note: { ...note, links: { ...note.links, request: String(request.id) } },
		before: null,
		after: null,
		before_version: null,
		after_version: null,
		experiment_id: null,
	};
}

/** Full access's or the deployment's note on a request's outcome: never a limited credential's. */
function outcomeNote(by: Principal, request: ChangeRequest, reason: string | null): ActivityNote {
	return {
		principal: by,
		template: by.template ?? "system",
		limited: false,
		via: "api",
		...(reason ? { reason: reason.slice(0, MAX_REASON) } : {}),
		links: { ...request.links },
	};
}

/** What a request says when it cannot be decided: decided already, or expired. */
function undecidable(request: ChangeRequest): RequestRefused {
	const by = request.decided_by ? ` by ${request.decided_by.label}` : "";
	switch (request.status) {
		case "expired":
			return {
				refused: {
					status: 409,
					code: "request_expired",
					detail: `request ${request.id} expired at ${new Date(request.expires_at).toISOString()}: the agent can ask again`,
				},
			};
		case "applying":
		case "applied":
			return {
				refused: {
					status: 409,
					code: "request_decided",
					detail: `request ${request.id} was approved already${by}: an approval is used once`,
				},
			};
		case "denied":
			return {
				refused: {
					status: 409,
					code: "request_decided",
					detail: `request ${request.id} was denied${by}`,
				},
			};
		default:
			return {
				refused: {
					status: 409,
					code: "request_decided",
					detail: `request ${request.id} was approved${by}, and could not be made: ${request.outcome ?? "it failed"}`,
				},
			};
	}
}

const tooMany = (max: number): RequestRefused => ({
	refused: {
		status: 429,
		code: "too_many_requests",
		detail: `this project has ${max} requests waiting for a person already: a person can approve or deny them first`,
	},
});

// ---------------------------------------------------------------------------
// In the flags object's SQLite.

const CHANGE_REQUESTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS change_requests (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	status TEXT NOT NULL,
	scope TEXT NOT NULL,
	item_id TEXT,
	item_key TEXT NOT NULL,
	version INTEGER,
	operation TEXT NOT NULL,
	method TEXT NOT NULL,
	path TEXT NOT NULL,
	body TEXT,
	shown_body TEXT,
	refused_code TEXT NOT NULL,
	refused_detail TEXT NOT NULL,
	principal_id TEXT NOT NULL,
	principal_label TEXT NOT NULL,
	via TEXT NOT NULL,
	tool TEXT,
	client TEXT,
	reason TEXT,
	links TEXT NOT NULL,
	decided_by_id TEXT,
	decided_by_label TEXT,
	decided_at INTEGER,
	note TEXT,
	outcome TEXT,
	result TEXT,
	request_entry INTEGER,
	outcome_entry INTEGER
);
CREATE INDEX IF NOT EXISTS change_requests_status ON change_requests (status, id);
CREATE INDEX IF NOT EXISTS change_requests_item ON change_requests (scope, item_id, id);
`;

/** The requests' table made, and the column one made before it had gained. */
export function ensureChangeRequests(sql: SqlStorage): void {
	sql.exec(CHANGE_REQUESTS_SCHEMA);
	const columns = sql.exec<{ name: string }>("PRAGMA table_info(change_requests)").toArray();
	if (!columns.some((column) => column.name === "shown_body")) {
		sql.exec("ALTER TABLE change_requests ADD COLUMN shown_body TEXT");
	}
}

/**
 * A request decided keeps its call as it is shown: the whole one goes in the
 * write that decides it. One made without a shown call keeps the one it has.
 */
const AS_SHOWN = "body = COALESCE(shown_body, body), shown_body = NULL";

interface RequestRow extends Record<string, SqlStorageValue> {
	id: number;
	at: number;
	expires_at: number;
	status: string;
	scope: string;
	item_id: string | null;
	item_key: string;
	version: number | null;
	operation: string;
	method: string;
	path: string;
	body: string | null;
	shown_body: string | null;
	refused_code: string;
	refused_detail: string;
	principal_id: string;
	principal_label: string;
	via: string;
	tool: string | null;
	client: string | null;
	reason: string | null;
	links: string;
	decided_by_id: string | null;
	decided_by_label: string | null;
	decided_at: number | null;
	note: string | null;
	outcome: string | null;
	result: string | null;
	request_entry: number | null;
	outcome_entry: number | null;
}

function requestOf(row: RequestRow): ChangeRequest {
	return {
		id: row.id,
		at: row.at,
		expires_at: row.expires_at,
		status: row.status as RequestStatus,
		scope: row.scope as ActivityScope,
		item_id: row.item_id,
		item_key: row.item_key,
		version: row.version,
		operation: row.operation,
		method: row.method,
		path: row.path,
		body: row.body,
		refused: { code: row.refused_code, detail: row.refused_detail },
		principal: { id: row.principal_id, label: row.principal_label },
		via: row.via as "api" | "mcp",
		tool: row.tool,
		client: row.client,
		reason: row.reason,
		links: JSON.parse(row.links) as ActivityLinks,
		decided_by:
			row.decided_by_id === null
				? null
				: { id: row.decided_by_id, label: row.decided_by_label ?? row.decided_by_id },
		decided_at: row.decided_at,
		note: row.note,
		outcome: row.outcome,
		result: row.result === null ? null : (JSON.parse(row.result) as ChangeRequest["result"]),
		request_entry: row.request_entry,
		outcome_entry: row.outcome_entry,
	};
}

/** How the object keeps an entry: its budget, and whether it archives (`store.ts`). */
export interface Keeping {
	budget: number;
	archiving: boolean;
}

/** Answers a call on the project's requests from the object's SQLite. */
export function requestCall<C extends RequestCall>(
	sql: SqlStorage,
	call: C,
	keeping: Keeping,
): RequestAnswer<C> {
	expireDue(sql, call.now, keeping);
	return answerFromSql(sql, call, keeping) as RequestAnswer<C>;
}

const rowOf = (sql: SqlStorage, id: number) =>
	sql.exec<RequestRow>("SELECT * FROM change_requests WHERE id = ?", id).toArray()[0];

/** Each request past its time made what it came to: expired, or failed where an approval never finished. */
function expireDue(sql: SqlStorage, now: number, keeping: Keeping): void {
	const due = sql
		.exec<RequestRow>(
			`SELECT * FROM change_requests WHERE (status = 'pending' AND expires_at <= ?)
			 OR (status = 'applying' AND decided_at <= ?) ORDER BY id LIMIT 100`,
			now,
			now - APPLYING_MS,
		)
		.toArray();
	for (const row of due) {
		const request = requestOf(row);
		if (request.status === "pending") {
			const entry = recordActivity(
				sql,
				requestEntry(request, "expired", outcomeNote(NOBODY, request, null), request.expires_at),
				keeping.budget,
				keeping.archiving,
			);
			sql.exec(
				`UPDATE change_requests SET status = 'expired', outcome = ?, outcome_entry = ?, ${AS_SHOWN}
				 WHERE id = ?`,
				"no person approved or denied it in time",
				entry.id,
				request.id,
			);
		} else {
			const why = "the approval did not finish being made";
			const entry = recordActivity(
				sql,
				requestEntry(
					request,
					"failed",
					outcomeNote(request.decided_by ?? NOBODY, request, why),
					now,
				),
				keeping.budget,
				keeping.archiving,
			);
			sql.exec(
				`UPDATE change_requests SET status = 'failed', outcome = ?, outcome_entry = ?, ${AS_SHOWN}
				 WHERE id = ?`,
				why,
				entry.id,
				request.id,
			);
		}
	}
}

function answerFromSql(sql: SqlStorage, call: RequestCall, keeping: Keeping): unknown {
	switch (call.op) {
		case "make": {
			const pending = sql
				.exec<{ n: number }>("SELECT COUNT(*) AS n FROM change_requests WHERE status = 'pending'")
				.one().n;
			if (pending >= call.max_pending) return tooMany(call.max_pending);
			const { draft } = call;
			const note = cleanNote(draft.note);
			const id = sql
				.exec<{ id: number }>(
					`INSERT INTO change_requests (at, expires_at, status, scope, item_id, item_key, version,
					 operation, method, path, body, shown_body, refused_code, refused_detail, principal_id,
					 principal_label, via, tool, client, reason, links)
					 VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
					call.now,
					call.now + draft.ttl_ms,
					draft.scope,
					draft.item_id,
					draft.item_key,
					draft.version,
					draft.operation,
					draft.method,
					draft.path,
					draft.body,
					draft.shown ?? null,
					draft.refused.code,
					draft.refused.detail,
					note.principal.id,
					note.principal.label,
					note.via,
					note.tool ?? null,
					note.client ?? null,
					note.reason ?? null,
					JSON.stringify(note.links ?? {}),
				)
				.one().id;
			const made = requestOf(rowOf(sql, id) as RequestRow);
			const entry = recordActivity(
				sql,
				requestEntry(made, "requested", note, call.now),
				keeping.budget,
				keeping.archiving,
			);
			sql.exec("UPDATE change_requests SET request_entry = ? WHERE id = ?", entry.id, id);
			pruneRequests(sql);
			return { request: requestOf(rowOf(sql, id) as RequestRow) };
		}
		case "get": {
			const row = rowOf(sql, call.id);
			return row ? requestOf(row) : null;
		}
		case "list": {
			const { query } = call;
			const where: string[] = [];
			const args: SqlStorageValue[] = [];
			const add = (clause: string, value: SqlStorageValue) => {
				where.push(clause);
				args.push(value);
			};
			if (query.status !== undefined) add("status = ?", query.status);
			if (query.scope !== undefined) add("scope = ?", query.scope);
			if (query.item_id !== undefined) add("item_id = ?", query.item_id);
			if (query.principal !== undefined) add("principal_id = ?", query.principal);
			if (query.before_id !== undefined) add("id < ?", query.before_id);
			const rows = sql
				.exec<RequestRow>(
					`SELECT * FROM change_requests ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
					 ORDER BY id DESC LIMIT ?`,
					...args,
					query.limit + 1,
				)
				.toArray();
			const page = rows.slice(0, query.limit).map(requestOf);
			return {
				requests: page,
				next: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
			};
		}
		case "claim": {
			const row = rowOf(sql, call.id);
			if (!row) return missing(call.id);
			const request = requestOf(row);
			if (request.status !== "pending") return undecidable(request);
			sql.exec(
				`UPDATE change_requests SET status = 'applying', decided_by_id = ?, decided_by_label = ?,
				 decided_at = ?, note = ? WHERE id = ? AND status = 'pending'`,
				call.by.id,
				call.by.label,
				call.now,
				call.note === null ? null : call.note.slice(0, MAX_NOTE),
				call.id,
			);
			return { request: requestOf(rowOf(sql, call.id) as RequestRow) };
		}
		case "settle": {
			const row = rowOf(sql, call.id);
			if (!row || row.status !== "applying") return row ? requestOf(row) : null;
			const request = requestOf(row);
			const { outcome } = call;
			if (outcome.status === "applied") {
				sql.exec(
					`UPDATE change_requests SET status = 'applied', outcome_entry = ?, result = ?, ${AS_SHOWN}
					 WHERE id = ?`,
					outcome.entry,
					JSON.stringify(keptResult(outcome.result)),
					call.id,
				);
			} else {
				const entry = recordActivity(
					sql,
					requestEntry(
						request,
						"failed",
						outcomeNote(request.decided_by ?? NOBODY, request, outcome.why),
						call.now,
					),
					keeping.budget,
					keeping.archiving,
				);
				sql.exec(
					`UPDATE change_requests SET status = 'failed', outcome = ?, outcome_entry = ?, result = ?,
					 ${AS_SHOWN} WHERE id = ?`,
					outcome.why.slice(0, MAX_NOTE),
					entry.id,
					outcome.result ? JSON.stringify(keptResult(outcome.result)) : null,
					call.id,
				);
			}
			return requestOf(rowOf(sql, call.id) as RequestRow);
		}
		case "deny": {
			const row = rowOf(sql, call.id);
			if (!row) return missing(call.id);
			const request = requestOf(row);
			if (request.status !== "pending") return undecidable(request);
			const note = call.note === null ? null : call.note.slice(0, MAX_NOTE);
			const entry = recordActivity(
				sql,
				requestEntry(request, "denied", outcomeNote(call.by, request, note), call.now),
				keeping.budget,
				keeping.archiving,
			);
			sql.exec(
				`UPDATE change_requests SET status = 'denied', decided_by_id = ?, decided_by_label = ?,
				 decided_at = ?, note = ?, outcome_entry = ?, ${AS_SHOWN} WHERE id = ?`,
				call.by.id,
				call.by.label,
				call.now,
				note,
				entry.id,
				call.id,
			);
			return { request: requestOf(rowOf(sql, call.id) as RequestRow) };
		}
	}
}

const missing = (id: number): RequestRefused => ({
	refused: { status: 404, code: "not_found", detail: `there is no change request ${id}` },
});

/** Past the most a project keeps, the oldest requests no longer waiting go; their entries stay. */
function pruneRequests(sql: SqlStorage): void {
	const count = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM change_requests").one().n;
	if (count <= MAX_REQUESTS) return;
	sql.exec(
		`DELETE FROM change_requests WHERE id IN (
			SELECT id FROM change_requests WHERE status NOT IN ('pending', 'applying') ORDER BY id LIMIT ?
		)`,
		count - MAX_REQUESTS,
	);
}

// ---------------------------------------------------------------------------
// In memory: what the API's own tests stand on.

/** The project's requests in memory, as `MemoryFlagStore` keeps them, its record beside. */
export class MemoryChangeRequests {
	private readonly requests: ChangeRequest[] = [];
	/** Each waiting request's call as it is shown, where it was made with one: `shown_body`. */
	private readonly shown = new Map<number, string>();
	private nextId = 1;
	private readonly record: MemoryActivity;

	constructor(record: MemoryActivity) {
		this.record = record;
	}

	call<C extends RequestCall>(call: C): RequestAnswer<C> {
		this.expireDue(call.now);
		return structuredClone(this.answer(call)) as RequestAnswer<C>;
	}

	private keep(draft: ActivityDraft): ActivityEntry {
		return this.record.record(draft);
	}

	/** A request decided keeps its call as it is shown, as the object's does (`AS_SHOWN`). */
	private asShown(request: ChangeRequest): void {
		request.body = this.shown.get(request.id) ?? request.body;
		this.shown.delete(request.id);
	}

	private expireDue(now: number): void {
		for (const request of this.requests) {
			if (request.status === "pending" && request.expires_at <= now) {
				const entry = this.keep(
					requestEntry(request, "expired", outcomeNote(NOBODY, request, null), request.expires_at),
				);
				request.status = "expired";
				request.outcome = "no person approved or denied it in time";
				request.outcome_entry = entry.id;
				this.asShown(request);
			} else if (
				request.status === "applying" &&
				request.decided_at !== null &&
				request.decided_at <= now - APPLYING_MS
			) {
				const why = "the approval did not finish being made";
				const entry = this.keep(
					requestEntry(
						request,
						"failed",
						outcomeNote(request.decided_by ?? NOBODY, request, why),
						now,
					),
				);
				request.status = "failed";
				request.outcome = why;
				request.outcome_entry = entry.id;
				this.asShown(request);
			}
		}
	}

	private find(id: number): ChangeRequest | undefined {
		return this.requests.find((request) => request.id === id);
	}

	private answer(call: RequestCall): unknown {
		switch (call.op) {
			case "make": {
				const pending = this.requests.filter((request) => request.status === "pending").length;
				if (pending >= call.max_pending) return tooMany(call.max_pending);
				const { draft } = call;
				const note = cleanNote(draft.note);
				const request: ChangeRequest = {
					id: this.nextId++,
					at: call.now,
					expires_at: call.now + draft.ttl_ms,
					status: "pending",
					scope: draft.scope,
					item_id: draft.item_id,
					item_key: draft.item_key,
					version: draft.version,
					operation: draft.operation,
					method: draft.method,
					path: draft.path,
					body: draft.body,
					refused: { ...draft.refused },
					principal: { ...note.principal },
					via: note.via,
					tool: note.tool ?? null,
					client: note.client ?? null,
					reason: note.reason ?? null,
					links: { ...note.links },
					decided_by: null,
					decided_at: null,
					note: null,
					outcome: null,
					result: null,
					request_entry: null,
					outcome_entry: null,
				};
				this.requests.push(request);
				if (typeof draft.shown === "string") this.shown.set(request.id, draft.shown);
				request.request_entry = this.keep(requestEntry(request, "requested", note, call.now)).id;
				if (this.requests.length > MAX_REQUESTS) {
					const gone = this.requests.findIndex(
						(one) => one.status !== "pending" && one.status !== "applying",
					);
					if (gone >= 0) this.requests.splice(gone, 1);
				}
				return { request };
			}
			case "get":
				return this.find(call.id) ?? null;
			case "list": {
				const { query } = call;
				const found = this.requests
					.filter(
						(request) =>
							(query.status === undefined || request.status === query.status) &&
							(query.scope === undefined || request.scope === query.scope) &&
							(query.item_id === undefined || request.item_id === query.item_id) &&
							(query.principal === undefined || request.principal.id === query.principal) &&
							(query.before_id === undefined || request.id < query.before_id),
					)
					.sort((a, b) => b.id - a.id);
				const page = found.slice(0, query.limit);
				return {
					requests: page,
					next: found.length > query.limit ? (page.at(-1)?.id ?? null) : null,
				};
			}
			case "claim": {
				const request = this.find(call.id);
				if (!request) return missing(call.id);
				if (request.status !== "pending") return undecidable(request);
				request.status = "applying";
				request.decided_by = { ...call.by };
				request.decided_at = call.now;
				request.note = call.note === null ? null : call.note.slice(0, MAX_NOTE);
				return { request };
			}
			case "settle": {
				const request = this.find(call.id);
				if (!request || request.status !== "applying") return request ?? null;
				const { outcome } = call;
				this.asShown(request);
				if (outcome.status === "applied") {
					request.status = "applied";
					request.outcome_entry = outcome.entry;
					request.result = keptResult(outcome.result);
				} else {
					request.outcome_entry = this.keep(
						requestEntry(
							request,
							"failed",
							outcomeNote(request.decided_by ?? NOBODY, request, outcome.why),
							call.now,
						),
					).id;
					request.status = "failed";
					request.outcome = outcome.why.slice(0, MAX_NOTE);
					request.result = keptResult(outcome.result);
				}
				return request;
			}
			case "deny": {
				const request = this.find(call.id);
				if (!request) return missing(call.id);
				if (request.status !== "pending") return undecidable(request);
				const note = call.note === null ? null : call.note.slice(0, MAX_NOTE);
				request.outcome_entry = this.keep(
					requestEntry(request, "denied", outcomeNote(call.by, request, note), call.now),
				).id;
				request.status = "denied";
				request.decided_by = { ...call.by };
				request.decided_at = call.now;
				request.note = note;
				this.asShown(request);
				return { request };
			}
		}
	}
}
