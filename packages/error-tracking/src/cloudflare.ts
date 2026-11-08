/**
 * Cloudflare Workers Issues, joined to Plovent (API.md §5.22): a project's
 * connection to its Cloudflare account; what Cloudflare's Issues
 * automations deliver to a generic webhook; the occurrences of each issue
 * read back through Cloudflare's API; and both as events in the project's
 * tables, each occurrence under the person and session `@plovent/worker`
 * put on the request's span as `user.id` and `session.id`: random ids, the
 * visitor's anonymous id and session, whose one link to the person is
 * Plovent's own, which an erasure cuts.
 *
 * Cloudflare groups a Worker's errors into its issues; Plovent keeps
 * neither issue nor grouping of its own for them. It records what happened,
 * joined to who it happened to, and links back to Cloudflare.
 *
 * **Observed, not documented.** Cloudflare documents neither the `data` its
 * Issues automations send (`alert_type`
 * `workers_observability_real_time_issue`) nor the occurrences endpoint
 * (`GET /accounts/{account}/workers/observability/issues/{issue}/occurrences`)
 * at the time of writing. Both are read from deliveries and answers captured
 * live on 2026-10-09 (`fixtures/cloudflare-issues.json`), leniently: a field
 * that is missing is left out, and one that is new is passed over. Check
 * them against Cloudflare's docs once it publishes them.
 */

/** The alert type of an Issues automation's delivery, as observed. */
export const CLOUDFLARE_ISSUE_ALERT = "workers_observability_real_time_issue";

/** An issue Cloudflare told of: one event a delivery. */
export const CLOUDFLARE_ISSUE_EVENT = "$cloudflare_issue";

/** One occurrence of an issue, under the person and session it happened to. */
export const CLOUDFLARE_OCCURRENCE_EVENT = "$cloudflare_issue_occurrence";

/** Cloudflare's API, unless a test says otherwise. */
export const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

/** What the events say sent them. */
export const CLOUDFLARE_LIB = "plovent-cloudflare-issues";

/** How long an occurrence is kept in the project's issues object: the join's window. */
export const CLOUDFLARE_OCCURRENCE_DAYS = 30;

/** How long a delivery's id is kept, to know a retried one. */
export const CLOUDFLARE_DELIVERY_DAYS = 7;

/** A stack kept on an event or in the object, at most: room under a row's 2 MB, and enough to read. */
export const MAX_STACK_CHARS = 4_000;

/** Any one text kept, at most. */
const MAX_TEXT_CHARS = 1_000;

const DAY_MS = 24 * 60 * 60 * 1000;

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const text = (value: unknown, max = MAX_TEXT_CHARS): string | null =>
	typeof value === "string" && value !== "" ? value.slice(0, max) : null;

const integer = (value: unknown): number | null => {
	const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	return typeof number === "number" && Number.isFinite(number) ? Math.trunc(number) : null;
};

/** An instant, epoch ms, from RFC 3339 text or a number of milliseconds. */
const instant = (value: unknown): number | null => {
	if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
	if (typeof value !== "string" || value === "") return null;
	const at = Date.parse(value);
	return Number.isNaN(at) ? null : at;
};

/** `ISSUE_STATUS_ACTIVE` as `active`, `ISSUE_TYPE_LOG` as `log`: Cloudflare's enum, its prefix dropped. */
const enumWord = (value: unknown, prefix: string): string | null => {
	const word = text(value, 100);
	if (word === null) return null;
	return (word.startsWith(prefix) ? word.slice(prefix.length) : word).toLowerCase();
};

const iso = (at: number) => new Date(at).toISOString();

// ---------------------------------------------------------------------------
// The connection.

/** A project's connection to its Cloudflare account, as its issues object keeps it. */
export interface CloudflareConnection {
	/** The account its Workers are in: 32 hex characters. */
	account_id: string;
	/**
	 * The API token Plovent reads occurrences with and the secret
	 * Cloudflare's deliveries carry in `cf-webhook-auth`, sealed together
	 * with `ENCRYPTION_KEY` (`CloudflareSecrets`), bound to the project.
	 */
	sealed: string;
	created_at: number;
	updated_at: number;
	/** When Cloudflare last delivered an issue, epoch ms; null before it has. */
	last_delivery_at: number | null;
	/** Why reading occurrences last failed, Cloudflare's words without the token; null after a read that did not. */
	last_error: string | null;
	last_error_at: number | null;
}

/** What `CloudflareConnection.sealed` holds, opened. */
export interface CloudflareSecrets {
	api_token: string;
	webhook_secret: string;
}

/** What a connection's secrets are sealed for: this project's connection, and no other's. */
export const cloudflareSealedFor = (project: string) => `cloudflare-issues:${project}`;

/** A Cloudflare account id: 32 hex characters. */
export const isCloudflareAccountId = (value: unknown): value is string =>
	typeof value === "string" && /^[0-9a-f]{32}$/u.test(value);

// ---------------------------------------------------------------------------
// A delivery.

/** An issue, as an Issues automation's delivery describes it. */
export interface CloudflareIssue {
	id: string;
	title: string;
	/** `exception` or `log`, as observed; whatever else Cloudflare says, lower-cased. */
	type: string | null;
	/** `active`, as observed. */
	status: string | null;
	/** Its occurrences when the alert was sent. */
	count: number | null;
	fingerprint: string | null;
	first_observed: number | null;
	last_observed: number | null;
	/** The Workers it occurred in. */
	services: string[];
}

/** An Issues automation's delivery, read. */
export interface CloudflareIssueAlert {
	/** `alert_correlation_id`: the same for a start and its end. */
	correlation_id: string;
	/** `start` or `end`: `alert_event`, `ALERT_STATE_EVENT_` dropped. */
	state: string;
	policy_name: string | null;
	/** When Cloudflare sent it: `ts`, seconds, as epoch ms. */
	sent_at: number | null;
	issue: CloudflareIssue;
	/** The issue's page in the Cloudflare dashboard, as the delivery's text gives it. */
	dashboard_url: string | null;
}

export type CloudflareDelivery =
	/** The message Cloudflare sends when a webhook destination is made. */
	| { kind: "test"; text: string }
	| { kind: "issue"; alert: CloudflareIssueAlert }
	/** Another notification a destination shared with other alerts was sent. */
	| { kind: "other"; alert_type: string };

/** The dashboard link a delivery's text names for its issue, where it names one. */
function dashboardLinkIn(body: string | null, issueId: string): string | null {
	if (!body) return null;
	for (const word of body.split(/\s+/u)) {
		if (word.startsWith("https://dash.cloudflare.com/") && word.endsWith(`/issues/${issueId}`)) {
			return word;
		}
	}
	return null;
}

/**
 * A delivery read: the destination's test message, an issue, or another
 * alert; null for a body that is none of these.
 */
export function readCloudflareDelivery(body: unknown): CloudflareDelivery | null {
	if (!isRecord(body)) return null;
	const alertType = text(body.alert_type, 200);
	if (alertType === null) {
		const message = text(body.text, 10_000);
		return message === null ? null : { kind: "test", text: message };
	}
	if (alertType !== CLOUDFLARE_ISSUE_ALERT) return { kind: "other", alert_type: alertType };
	const data = isRecord(body.data) ? body.data : {};
	const raw = isRecord(data.issue) ? data.issue : null;
	const id = raw ? text(raw.id, 200) : null;
	if (!raw || id === null) return null;
	const correlation =
		text(body.alert_correlation_id, 200) ?? text(data.state_correlation_id, 200) ?? id;
	const state =
		enumWord(body.alert_event, "ALERT_STATE_EVENT_") ??
		enumWord(data.state_event, "ALERT_STATE_EVENT_") ??
		"start";
	const services = Array.isArray(raw.services)
		? raw.services
				.map((service) => (isRecord(service) ? text(service.name, 200) : null))
				.filter((name): name is string => name !== null)
		: [];
	const ts = integer(body.ts);
	return {
		kind: "issue",
		alert: {
			correlation_id: correlation,
			state,
			policy_name: text(body.policy_name, 200),
			sent_at: ts === null ? null : ts * 1000,
			issue: {
				id,
				title: text(raw.title) ?? id,
				type: enumWord(raw.type, "ISSUE_TYPE_"),
				status: enumWord(raw.status, "ISSUE_STATUS_"),
				count: integer(raw.count),
				fingerprint: text(raw.fingerprint, 200),
				first_observed: instant(raw.first_observed),
				last_observed: instant(raw.last_observed),
				services,
			},
			dashboard_url: dashboardLinkIn(text(body.text, 10_000), id),
		},
	};
}

/** An issue's page in the dashboard: the delivery's own link, else made from the account and its Worker. */
export function cloudflareIssueUrl(alert: CloudflareIssueAlert, accountId: string): string {
	if (alert.dashboard_url) return alert.dashboard_url;
	const worker = alert.issue.services[0];
	return worker
		? `https://dash.cloudflare.com/${accountId}/workers/services/view/${encodeURIComponent(worker)}/production/issues/${encodeURIComponent(alert.issue.id)}`
		: `https://dash.cloudflare.com/${accountId}/workers-and-pages`;
}

/** Where a delivery's start or end is known again: its correlation and its state. */
export const cloudflareDeliveryId = (alert: CloudflareIssueAlert) =>
	`${alert.correlation_id}:${alert.state}`;

// ---------------------------------------------------------------------------
// Occurrences.

/** One occurrence of an issue, as Cloudflare's occurrences endpoint answers it. */
export interface CloudflareOccurrence {
	id: string;
	/** Epoch ms. */
	at: number;
	error: {
		name: string | null;
		message: string | null;
		/** `structured-log`, as observed for a logged error. */
		mechanism: string | null;
		handled: boolean | null;
		stack: string | null;
		signature: string | null;
	};
	worker: { name: string | null; version: string | null };
	invocation: {
		id: string | null;
		/** `fetch`, as observed. */
		type: string | null;
		trace_id: string | null;
		span_id: string | null;
		ray_id: string | null;
		status: number | null;
		url: string | null;
		method: string | null;
		path: string | null;
	};
	/** `cf-ipcountry`, as the request carried it. */
	country: string | null;
	user_agent: string | null;
	/** The span's `user.id`: the visitor's anonymous id, where `@plovent/worker` set it. */
	user: string | null;
	/** The span's `session.id`: the session, where `@plovent/worker` set it. */
	session: string | null;
}

/** The occurrences an answer's `result` holds, each one that has an id and a time; the rest passed over. */
export function readCloudflareOccurrences(result: unknown): CloudflareOccurrence[] {
	if (!Array.isArray(result)) return [];
	const out: CloudflareOccurrence[] = [];
	for (const raw of result) {
		if (!isRecord(raw)) continue;
		const id = text(raw.id, 200);
		const at = instant(raw.timestamp);
		if (id === null || at === null) continue;
		const error = isRecord(raw.error) ? raw.error : {};
		const worker = isRecord(raw.worker) ? raw.worker : {};
		const version = isRecord(worker.scriptVersion) ? worker.scriptVersion : {};
		const invocation = isRecord(raw.invocation) ? raw.invocation : {};
		const request = isRecord(raw.request) ? raw.request : {};
		const headers = isRecord(request.headers) ? request.headers : {};
		const context = isRecord(raw.context) ? raw.context : {};
		out.push({
			id,
			at,
			error: {
				name: text(error.name, 200),
				message: text(error.message),
				mechanism: text(error.mechanism, 100),
				handled: typeof error.handled === "boolean" ? error.handled : null,
				stack: text(error.stack, MAX_STACK_CHARS),
				signature: text(error.signature),
			},
			worker: { name: text(worker.scriptName, 200), version: text(version.id, 200) },
			invocation: {
				id: text(invocation.id, 200),
				type: text(invocation.type, 100),
				trace_id: text(invocation.traceId, 200),
				span_id: text(invocation.spanId, 200),
				ray_id: text(invocation.rayId, 200) ?? text(headers["cf-ray"], 200),
				status: integer(invocation.statusCode),
				url: text(invocation.url, 2_000),
				method: text(invocation.method, 20),
				path: text(invocation.path, 2_000),
			},
			country: text(headers["cf-ipcountry"], 10),
			user_agent: text(headers["user-agent"]),
			user: text(context.user, 200),
			session: text(context.session, 200),
		});
	}
	return out;
}

/**
 * Where the next page of occurrences is, as Cloudflare's v4 API pages a
 * list: a cursor, or a page number short of the last; null where the
 * answer says nothing of more. The endpoint is undocumented, so either.
 */
export function nextCloudflarePage(answer: unknown, page: number): string | null {
	const info = isRecord(answer) && isRecord(answer.result_info) ? answer.result_info : null;
	if (!info) return null;
	const cursor =
		text(info.cursor, 2_000) ?? (isRecord(info.cursors) ? text(info.cursors.after, 2_000) : null);
	if (cursor) return `cursor=${encodeURIComponent(cursor)}`;
	const total = integer(info.total_pages);
	const current = integer(info.page) ?? page;
	return total !== null && current < total ? `page=${current + 1}` : null;
}

// ---------------------------------------------------------------------------
// As events.

/** An event as the project's SDKs would send it, its uuid fixed so a second sending is known. */
export interface CloudflareEvent {
	event: string;
	uuid: string;
	distinct_id: string;
	/** RFC 3339. */
	timestamp: string;
	properties: Json;
}

/** Plovent's own namespace for the uuids of what Cloudflare told it. */
const NAMESPACE = "5c2e0d8a-7d64-4f0b-9b36-1f6b2f0d9e41";

/** A UUIDv5 (RFC 9562) of `name` in Plovent's namespace: the same name, the same id. */
export async function cloudflareUuid(name: string): Promise<string> {
	const namespace = NAMESPACE.replaceAll("-", "");
	const bytes = new Uint8Array(16 + new TextEncoder().encode(name).length);
	for (let i = 0; i < 16; i++) bytes[i] = Number.parseInt(namespace.slice(i * 2, i * 2 + 2), 16);
	bytes.set(new TextEncoder().encode(name), 16);
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)).slice(0, 16);
	hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
	hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
	const hex = [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * What every event of Cloudflare's carries: no person made or changed for
 * it, and no place guessed from the request that delivered it, which is
 * Cloudflare's, not the visitor's.
 */
const SERVER_EVENT = {
	$process_person_profile: false,
	$geoip_disable: true,
	$lib: CLOUDFLARE_LIB,
} as const;

const issueProperties = (alert: CloudflareIssueAlert, url: string): Json => ({
	$cloudflare_issue_id: alert.issue.id,
	$cloudflare_issue_title: alert.issue.title,
	...(alert.issue.type ? { $cloudflare_issue_type: alert.issue.type } : {}),
	$cloudflare_issue_url: url,
});

/** The issue a delivery told of, as one event: who it is about is the issue, never a person. */
export async function cloudflareIssueEvent(
	alert: CloudflareIssueAlert,
	accountId: string,
	receivedAt: number,
): Promise<CloudflareEvent> {
	const { issue } = alert;
	return {
		event: CLOUDFLARE_ISSUE_EVENT,
		uuid: await cloudflareUuid(`issue:${cloudflareDeliveryId(alert)}`),
		distinct_id: `cloudflare-issue:${issue.id}`,
		timestamp: iso(alert.sent_at ?? receivedAt),
		properties: {
			...SERVER_EVENT,
			...issueProperties(alert, cloudflareIssueUrl(alert, accountId)),
			...(issue.status ? { $cloudflare_issue_status: issue.status } : {}),
			...(issue.count === null ? {} : { $cloudflare_issue_count: issue.count }),
			...(issue.fingerprint ? { $cloudflare_issue_fingerprint: issue.fingerprint } : {}),
			...(issue.first_observed === null
				? {}
				: { $cloudflare_issue_first_observed: iso(issue.first_observed) }),
			...(issue.last_observed === null
				? {}
				: { $cloudflare_issue_last_observed: iso(issue.last_observed) }),
			$cloudflare_workers: issue.services,
			$cloudflare_alert_state: alert.state,
			$cloudflare_alert_correlation_id: alert.correlation_id,
			...(alert.policy_name ? { $cloudflare_policy_name: alert.policy_name } : {}),
		},
	};
}

/**
 * An occurrence as an event: under the person and session its span named
 * (`user.id`, `session.id`), else under its Worker; with its error, its
 * Worker's version, the request's Ray ID and trace id, status, URL and
 * country. The person is never made or changed for it: one already known by
 * that distinct id has it, as an anonymous visitor's events do, and a
 * signed-in visitor's anonymous id is one of their person's ids.
 */
export async function cloudflareOccurrenceEvent(
	alert: CloudflareIssueAlert,
	accountId: string,
	occurrence: CloudflareOccurrence,
): Promise<CloudflareEvent> {
	const { error, worker, invocation } = occurrence;
	return {
		event: CLOUDFLARE_OCCURRENCE_EVENT,
		uuid: await cloudflareUuid(`occurrence:${occurrence.id}`),
		distinct_id:
			occurrence.user ?? `cloudflare-worker:${worker.name ?? alert.issue.services[0] ?? "unknown"}`,
		timestamp: iso(occurrence.at),
		properties: {
			...SERVER_EVENT,
			...(occurrence.session ? { $session_id: occurrence.session } : {}),
			...issueProperties(alert, cloudflareIssueUrl(alert, accountId)),
			$cloudflare_occurrence_id: occurrence.id,
			...(occurrence.user ? { $cloudflare_user_id: occurrence.user } : {}),
			...(error.name ? { $cloudflare_error_name: error.name } : {}),
			...(error.message ? { $cloudflare_error_message: error.message } : {}),
			...(error.stack ? { $cloudflare_error_stack: error.stack } : {}),
			...(error.handled === null ? {} : { $cloudflare_error_handled: error.handled }),
			...(error.mechanism ? { $cloudflare_error_mechanism: error.mechanism } : {}),
			...(worker.name ? { $cloudflare_worker: worker.name } : {}),
			...(worker.version ? { $cloudflare_worker_version: worker.version } : {}),
			...(invocation.ray_id ? { $cf_ray: invocation.ray_id } : {}),
			...(invocation.trace_id ? { $trace_id: invocation.trace_id } : {}),
			...(invocation.span_id ? { $span_id: invocation.span_id } : {}),
			...(invocation.type ? { $cloudflare_invocation_type: invocation.type } : {}),
			...(invocation.status === null ? {} : { $cloudflare_status_code: invocation.status }),
			...(invocation.url ? { $cloudflare_url: invocation.url } : {}),
			...(invocation.method ? { $cloudflare_method: invocation.method } : {}),
			...(invocation.path ? { $cloudflare_path: invocation.path } : {}),
			...(occurrence.country ? { $cloudflare_country: occurrence.country } : {}),
		},
	};
}

// ---------------------------------------------------------------------------
// As the issues object keeps them: the join's index.

/** An occurrence as the project's issues object keeps it, by session and person, for answers to join. */
export interface CloudflareOccurrenceRow {
	id: string;
	issue_id: string;
	/** Epoch ms. */
	at: number;
	session_id: string | null;
	distinct_id: string | null;
	ray_id: string | null;
	trace_id: string | null;
	title: string;
	/** `Name: message`, where there is either. */
	error: string | null;
	worker: string | null;
	version: string | null;
	status: number | null;
	url: string | null;
	issue_url: string;
}

/** An occurrence's row, under the issue its delivery named. */
export function cloudflareOccurrenceRow(
	alert: CloudflareIssueAlert,
	accountId: string,
	occurrence: CloudflareOccurrence,
): CloudflareOccurrenceRow {
	const { error } = occurrence;
	const said = [error.name, error.message].filter((part): part is string => part !== null);
	return {
		id: occurrence.id,
		issue_id: alert.issue.id,
		at: occurrence.at,
		session_id: occurrence.session,
		distinct_id: occurrence.user,
		ray_id: occurrence.invocation.ray_id,
		trace_id: occurrence.invocation.trace_id,
		title: alert.issue.title,
		error: said.length > 0 ? said.join(": ").slice(0, MAX_TEXT_CHARS) : null,
		worker: occurrence.worker.name,
		version: occurrence.worker.version,
		status: occurrence.invocation.status,
		url: occurrence.invocation.url,
		issue_url: cloudflareIssueUrl(alert, accountId),
	};
}

/** Occurrences asked for: those in any of the sessions or of any of the people, of an issue, since a time. */
export interface CloudflareOccurrenceQuery {
	session_ids?: readonly string[];
	distinct_ids?: readonly string[];
	/** Ray IDs, matched by their hex part (`rayKey`), with or without the data centre. */
	ray_ids?: readonly string[];
	issue_id?: string;
	/** Epoch ms, inclusive. */
	since?: number;
	limit: number;
}

/** The connection and the join's index, as SQLite keeps them in the issues object and maps in memory. */
export interface CloudflareTables {
	connection(): CloudflareConnection | null;
	putConnection(connection: CloudflareConnection): void;
	deleteConnection(): boolean;
	hasDelivery(id: string): boolean;
	putDelivery(id: string, at: number): void;
	deleteDelivery(id: string): void;
	pruneDeliveries(before: number): void;
	/** Of these occurrence ids, those kept, or erased. */
	knownOccurrences(ids: readonly string[]): Set<string>;
	/** Kept, unless it is kept already or was erased: true where it is kept now. */
	putOccurrence(row: CloudflareOccurrenceRow): boolean;
	occurrences(query: CloudflareOccurrenceQuery): CloudflareOccurrenceRow[];
	/** Occurrences from before `before` dropped, and the ids of erased ones. */
	pruneOccurrences(before: number): void;
	/** The sessions of the occurrences kept under these distinct ids (`user.id`). */
	occurrenceSessions(distinctIds: readonly string[]): string[];
	/**
	 * Occurrences under these distinct ids, or in these sessions, deleted (an
	 * erasure): how many. Each one's id is kept, and its time, nothing else,
	 * until it is past the window, so that a later read of its issue, which
	 * Cloudflare still answers with it for days, neither keeps nor records it
	 * again.
	 */
	eraseOccurrences(distinctIds: readonly string[], sessionIds: readonly string[]): number;
}

/** The connection and the occurrences, as the issues object's callers see them. */
export interface CloudflareStore {
	cloudflareConnection(): Promise<CloudflareConnection | null>;
	putCloudflareConnection(connection: CloudflareConnection): Promise<void>;
	deleteCloudflareConnection(): Promise<boolean>;
	/**
	 * A delivery claimed: true the first time its id is seen, and the
	 * connection's last delivery is now; false for a retried one.
	 */
	claimCloudflareDelivery(id: string, now: number): Promise<boolean>;
	/** A claim given back, where what it was for could not be done: the retry is then a first time. */
	releaseCloudflareDelivery(id: string): Promise<void>;
	/** The occurrences read last: an error, or none. */
	noteCloudflareRead(error: string | null, now: number): Promise<void>;
	/** Of these occurrence ids, those not kept yet. */
	unseenCloudflareOccurrences(ids: readonly string[]): Promise<string[]>;
	/** Occurrences kept, those past the window dropped: the ids kept for the first time. */
	keepCloudflareOccurrences(
		rows: readonly CloudflareOccurrenceRow[],
		now: number,
	): Promise<string[]>;
	/** Occurrences kept, newest first. */
	cloudflareOccurrences(query: CloudflareOccurrenceQuery): Promise<CloudflareOccurrenceRow[]>;
}

/** The connection and the occurrences, over a set of tables, each write done whole. */
export function cloudflareStore(
	tables: () => CloudflareTables,
	atomically: <T>(write: () => T) => T,
): CloudflareStore {
	return {
		cloudflareConnection: async () => tables().connection(),
		putCloudflareConnection: async (connection) =>
			atomically(() => tables().putConnection(connection)),
		deleteCloudflareConnection: async () => atomically(() => tables().deleteConnection()),
		claimCloudflareDelivery: async (id, now) =>
			atomically(() => {
				const kept = tables();
				kept.pruneDeliveries(now - CLOUDFLARE_DELIVERY_DAYS * DAY_MS);
				const connection = kept.connection();
				if (connection) kept.putConnection({ ...connection, last_delivery_at: now });
				if (kept.hasDelivery(id)) return false;
				kept.putDelivery(id, now);
				return true;
			}),
		releaseCloudflareDelivery: async (id) => atomically(() => tables().deleteDelivery(id)),
		noteCloudflareRead: async (error, now) =>
			atomically(() => {
				const kept = tables();
				const connection = kept.connection();
				if (!connection) return;
				kept.putConnection({
					...connection,
					last_error: error,
					last_error_at: error === null ? null : now,
				});
			}),
		unseenCloudflareOccurrences: async (ids) => {
			const known = tables().knownOccurrences(ids);
			return [...new Set(ids)].filter((id) => !known.has(id));
		},
		keepCloudflareOccurrences: async (rows, now) =>
			atomically(() => {
				const kept = tables();
				kept.pruneOccurrences(now - CLOUDFLARE_OCCURRENCE_DAYS * DAY_MS);
				const fresh: string[] = [];
				for (const row of rows) if (kept.putOccurrence(row)) fresh.push(row.id);
				return fresh;
			}),
		cloudflareOccurrences: async (query) => tables().occurrences(query),
	};
}

/**
 * A Ray ID as it is matched: its hex part, lower case, without the data
 * centre a `cf-ray` header ends with (`-LHR`), so a browser's `$cf_ray` and
 * Cloudflare's occurrence name one request alike. Null for none.
 */
export function rayKey(ray: string | null | undefined): string | null {
	if (!ray) return null;
	const dash = ray.indexOf("-");
	const key = (dash > 0 ? ray.slice(0, dash) : ray).trim().toLowerCase();
	return key === "" ? null : key;
}

const rayKeys = (rays: readonly string[] | undefined) => [
	...new Set((rays ?? []).map(rayKey).filter((key): key is string => key !== null)),
];

/** Whether a row answers a query, as the SQL's `WHERE` asks. */
function matches(row: CloudflareOccurrenceRow, query: CloudflareOccurrenceQuery): boolean {
	const sessions = query.session_ids ?? [];
	const people = query.distinct_ids ?? [];
	const rays = rayKeys(query.ray_ids);
	if (sessions.length > 0 || people.length > 0 || rays.length > 0) {
		const bySession = row.session_id !== null && sessions.includes(row.session_id);
		const byPerson = row.distinct_id !== null && people.includes(row.distinct_id);
		const key = rayKey(row.ray_id);
		const byRay = key !== null && rays.includes(key);
		if (!bySession && !byPerson && !byRay) return false;
	}
	if (query.issue_id !== undefined && row.issue_id !== query.issue_id) return false;
	if (query.since !== undefined && row.at < query.since) return false;
	return true;
}

/** Newest first, then by id, so pages are stable. */
const newestFirst = (a: CloudflareOccurrenceRow, b: CloudflareOccurrenceRow) =>
	b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** In memory, for tests that do not need workerd. */
export class MapCloudflareTables implements CloudflareTables {
	held: CloudflareConnection | null = null;
	readonly deliveries = new Map<string, number>();
	readonly rows = new Map<string, CloudflareOccurrenceRow>();
	/** Erased occurrences' ids, each with its time: never kept again. */
	readonly erased = new Map<string, number>();

	connection() {
		return this.held ? { ...this.held } : null;
	}
	putConnection(connection: CloudflareConnection) {
		this.held = { ...connection };
	}
	deleteConnection() {
		const had = this.held !== null;
		this.held = null;
		return had;
	}
	hasDelivery(id: string) {
		return this.deliveries.has(id);
	}
	putDelivery(id: string, at: number) {
		this.deliveries.set(id, at);
	}
	deleteDelivery(id: string) {
		this.deliveries.delete(id);
	}
	pruneDeliveries(before: number) {
		for (const [id, at] of this.deliveries) if (at < before) this.deliveries.delete(id);
	}
	knownOccurrences(ids: readonly string[]) {
		return new Set(ids.filter((id) => this.rows.has(id) || this.erased.has(id)));
	}
	putOccurrence(row: CloudflareOccurrenceRow) {
		if (this.rows.has(row.id) || this.erased.has(row.id)) return false;
		this.rows.set(row.id, { ...row });
		return true;
	}
	occurrences(query: CloudflareOccurrenceQuery) {
		return [...this.rows.values()]
			.filter((row) => matches(row, query))
			.sort(newestFirst)
			.slice(0, query.limit)
			.map((row) => ({ ...row }));
	}
	pruneOccurrences(before: number) {
		for (const [id, row] of this.rows) if (row.at < before) this.rows.delete(id);
		for (const [id, at] of this.erased) if (at < before) this.erased.delete(id);
	}
	occurrenceSessions(distinctIds: readonly string[]) {
		const named = new Set(distinctIds);
		const sessions = new Set<string>();
		for (const row of this.rows.values()) {
			if (row.distinct_id !== null && named.has(row.distinct_id) && row.session_id !== null) {
				sessions.add(row.session_id);
			}
		}
		return [...sessions];
	}
	eraseOccurrences(distinctIds: readonly string[], sessionIds: readonly string[]) {
		const named = new Set(distinctIds);
		const sessions = new Set(sessionIds);
		let erased = 0;
		for (const [id, row] of this.rows) {
			if (
				(row.distinct_id !== null && named.has(row.distinct_id)) ||
				(row.session_id !== null && sessions.has(row.session_id))
			) {
				this.rows.delete(id);
				this.erased.set(id, row.at);
				erased++;
			}
		}
		return erased;
	}
}

/**
 * The occurrences' `ray_key` column, and its index, where a table made
 * before it lacks them: filled from each kept occurrence's own Ray ID.
 */
export function ensureCloudflareRays(sql: SqlStorage): void {
	const columns = sql
		.exec<{ name: string }>("PRAGMA table_info(cloudflare_occurrences)")
		.toArray()
		.map((one) => one.name);
	if (!columns.includes("ray_key")) {
		sql.exec("ALTER TABLE cloudflare_occurrences ADD COLUMN ray_key TEXT");
		const rows = sql
			.exec<{ id: string; doc: string }>("SELECT id, doc FROM cloudflare_occurrences")
			.toArray();
		for (const row of rows) {
			const key = rayKey((JSON.parse(row.doc) as CloudflareOccurrenceRow).ray_id);
			if (key) sql.exec("UPDATE cloudflare_occurrences SET ray_key = ? WHERE id = ?", key, row.id);
		}
	}
	sql.exec(
		"CREATE INDEX IF NOT EXISTS cloudflare_occurrences_ray ON cloudflare_occurrences (ray_key, at)",
	);
}

export const CLOUDFLARE_SCHEMA = `
CREATE TABLE IF NOT EXISTS cloudflare_connection (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	doc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cloudflare_deliveries (
	id TEXT PRIMARY KEY,
	received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS cloudflare_deliveries_received ON cloudflare_deliveries (received_at);
CREATE TABLE IF NOT EXISTS cloudflare_occurrences (
	id TEXT PRIMARY KEY,
	issue_id TEXT NOT NULL,
	at INTEGER NOT NULL,
	session_id TEXT,
	distinct_id TEXT,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cloudflare_occurrences_session ON cloudflare_occurrences (session_id, at);
CREATE INDEX IF NOT EXISTS cloudflare_occurrences_person ON cloudflare_occurrences (distinct_id, at);
CREATE INDEX IF NOT EXISTS cloudflare_occurrences_issue ON cloudflare_occurrences (issue_id, at);
CREATE INDEX IF NOT EXISTS cloudflare_occurrences_at ON cloudflare_occurrences (at);
CREATE TABLE IF NOT EXISTS cloudflare_erased (
	id TEXT PRIMARY KEY,
	at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS cloudflare_erased_at ON cloudflare_erased (at);
`;

/** Ids bound at most this many to a statement: a Durable Object's 100 parameters, with room. */
const IN_CHUNK = 90;

const chunked = <T>(items: readonly T[]) =>
	Array.from({ length: Math.ceil(items.length / IN_CHUNK) }, (_, i) =>
		items.slice(i * IN_CHUNK, (i + 1) * IN_CHUNK),
	);

/** At most this many old rows dropped a write: a write stays small however long the object was idle. */
const PRUNE_BATCH = 500;

/** In SQLite, in the project's issues object. */
export class SqlCloudflareTables implements CloudflareTables {
	private readonly sql: SqlStorage;
	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	connection() {
		const row = this.sql
			.exec<{ doc: string }>("SELECT doc FROM cloudflare_connection WHERE id = 1")
			.toArray()[0];
		return row ? (JSON.parse(row.doc) as CloudflareConnection) : null;
	}
	putConnection(connection: CloudflareConnection) {
		this.sql.exec(
			`INSERT INTO cloudflare_connection (id, doc) VALUES (1, ?)
			 ON CONFLICT (id) DO UPDATE SET doc = excluded.doc`,
			JSON.stringify(connection),
		);
	}
	deleteConnection() {
		const had = this.connection() !== null;
		this.sql.exec("DELETE FROM cloudflare_connection");
		return had;
	}
	hasDelivery(id: string) {
		return (
			this.sql.exec("SELECT 1 FROM cloudflare_deliveries WHERE id = ?", id).toArray().length > 0
		);
	}
	putDelivery(id: string, at: number) {
		this.sql.exec(
			"INSERT INTO cloudflare_deliveries (id, received_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING",
			id,
			at,
		);
	}
	deleteDelivery(id: string) {
		this.sql.exec("DELETE FROM cloudflare_deliveries WHERE id = ?", id);
	}
	pruneDeliveries(before: number) {
		this.sql.exec(
			`DELETE FROM cloudflare_deliveries WHERE id IN
			 (SELECT id FROM cloudflare_deliveries WHERE received_at < ? LIMIT ${PRUNE_BATCH})`,
			before,
		);
	}
	knownOccurrences(ids: readonly string[]) {
		const known = new Set<string>();
		for (const table of ["cloudflare_occurrences", "cloudflare_erased"]) {
			for (const part of chunked([...new Set(ids)])) {
				const rows = this.sql
					.exec<{ id: string }>(
						`SELECT id FROM ${table} WHERE id IN (${part.map(() => "?").join(", ")})`,
						...part,
					)
					.toArray();
				for (const row of rows) known.add(row.id);
			}
		}
		return known;
	}
	putOccurrence(row: CloudflareOccurrenceRow) {
		if (
			this.sql
				.exec(
					"SELECT 1 FROM cloudflare_occurrences WHERE id = ? UNION ALL SELECT 1 FROM cloudflare_erased WHERE id = ?",
					row.id,
					row.id,
				)
				.toArray().length > 0
		) {
			return false;
		}
		this.sql.exec(
			`INSERT INTO cloudflare_occurrences (id, issue_id, at, session_id, distinct_id, ray_key, doc)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			row.id,
			row.issue_id,
			row.at,
			row.session_id,
			row.distinct_id,
			rayKey(row.ray_id),
			JSON.stringify(row),
		);
		return true;
	}
	occurrences(query: CloudflareOccurrenceQuery) {
		const sessions = [...new Set(query.session_ids ?? [])];
		const people = [...new Set(query.distinct_ids ?? [])];
		const rest: string[] = [];
		const restBound: Array<string | number> = [];
		if (query.issue_id !== undefined) {
			rest.push("issue_id = ?");
			restBound.push(query.issue_id);
		}
		if (query.since !== undefined) {
			rest.push("at >= ?");
			restBound.push(query.since);
		}
		const read = (column: string | null, part: readonly string[]) => {
			const where = [
				...(column ? [`${column} IN (${part.map(() => "?").join(", ")})`] : []),
				...rest,
			];
			return this.sql
				.exec<{ doc: string }>(
					`SELECT doc FROM cloudflare_occurrences${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, id DESC LIMIT ?`,
					...part,
					...restBound,
					query.limit,
				)
				.toArray()
				.map((row) => JSON.parse(row.doc) as CloudflareOccurrenceRow);
		};
		const rays = rayKeys(query.ray_ids);
		if (sessions.length === 0 && people.length === 0 && rays.length === 0) return read(null, []);
		const found = new Map<string, CloudflareOccurrenceRow>();
		for (const part of chunked(sessions))
			for (const row of read("session_id", part)) found.set(row.id, row);
		for (const part of chunked(people))
			for (const row of read("distinct_id", part)) found.set(row.id, row);
		for (const part of chunked(rays))
			for (const row of read("ray_key", part)) found.set(row.id, row);
		return [...found.values()].sort(newestFirst).slice(0, query.limit);
	}
	pruneOccurrences(before: number) {
		for (const table of ["cloudflare_occurrences", "cloudflare_erased"]) {
			this.sql.exec(
				`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE at < ? LIMIT ${PRUNE_BATCH})`,
				before,
			);
		}
	}
	occurrenceSessions(distinctIds: readonly string[]) {
		const sessions = new Set<string>();
		for (const part of chunked([...new Set(distinctIds)])) {
			for (const row of this.sql
				.exec<{ session_id: string }>(
					`SELECT DISTINCT session_id FROM cloudflare_occurrences
					 WHERE distinct_id IN (${part.map(() => "?").join(", ")}) AND session_id IS NOT NULL`,
					...part,
				)
				.toArray()) {
				sessions.add(row.session_id);
			}
		}
		return [...sessions];
	}
	eraseOccurrences(distinctIds: readonly string[], sessionIds: readonly string[]) {
		let erased = 0;
		// By each index in turn, a statement at most `IN_CHUNK` ids, each row counted as it goes.
		for (const [column, values] of [
			["distinct_id", distinctIds],
			["session_id", sessionIds],
		] as const) {
			for (const part of chunked([...new Set(values)])) {
				const gone = this.sql
					.exec<{ id: string; at: number }>(
						`DELETE FROM cloudflare_occurrences WHERE ${column} IN (${part.map(() => "?").join(", ")})
						 RETURNING id, at`,
						...part,
					)
					.toArray();
				for (const row of gone) {
					this.sql.exec(
						"INSERT INTO cloudflare_erased (id, at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING",
						row.id,
						row.at,
					);
				}
				erased += gone.length;
			}
		}
		return erased;
	}
}
