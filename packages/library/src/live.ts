/**
 * Live alerts (API.md §5.29, "Live alerts"), kept in the project's library
 * object beside its insight alerts: each the event it watches, its filters
 * as written and as compiled, its condition (`@plovent/alerts`' `live.ts`),
 * the settings it shares with other alerts — snooze, quiet hours, weekends —
 * and its state. Their own tables, since a live alert watches no insight.
 *
 * What it is judged on is kept here too, by arrival: a minute's count and
 * its visitors, an hour's count, the values a first-seen alert has seen, the
 * events already counted, the notices it told, which are its outbox until
 * a destination takes them, and its hours held to the committed table.
 *
 * What the edge matches events to is published from here, on every change,
 * to the flags object's definitions copy (`definitions()`).
 */

import {
	type AlertState,
	chargeNotice,
	conditionText,
	countIn,
	countText,
	decideFiringEpisode,
	evaluateLifecycleCheck,
	evaluateLifecycleFailure,
	expectedIn,
	firstSeenText,
	type LifecycleCheck,
	type LiveBucket,
	type LiveBudget,
	type LiveCondition,
	type LiveDefinition,
	type LiveFilters,
	LIVE_ALERT_ERRORED,
	LIVE_ALERT_FIRING,
	LIVE_ALERT_RESOLVED,
	LIVE_INTERVAL,
	LIVE_NOTICES_PER_HOUR,
	LIVE_SEED_EVERY_MS,
	LIVE_SEED_RETRY_MS,
	type LiveSeeding,
	type LiveSeedTarget,
	livePolicy,
	liveSnapshot,
	MAX_FIRST_SEEN_VALUES,
	MAX_LIVE_ALERTS,
	MAX_VISITORS_A_MINUTE,
	minuteOf,
	nextTellable,
	PERSONAL_TAGS,
	quietAt,
	seedsFromTable,
	type ScheduleRestriction,
	SPIKE_BUCKET_MINUTES,
	SPIKE_BUCKETS,
	spikeOf,
	STOP_MIN_EXPECTED,
	visitorsIn,
	windowStart,
} from "@plovent/alerts";
import { uuidT } from "@plovent/schema";
import type { AgentAlertCaps, AlertRefusal } from "./alerts.ts";
import { parsed, type Sql, type Transact } from "./sql.ts";

/** The live alerts' tables, as their migration makes them. Times are epoch ms, JSON is text. */
export const LIVE_TABLES: readonly string[] = [
	`CREATE TABLE live_alerts (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL DEFAULT '',
		created_by TEXT NOT NULL,
		agent_made INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		enabled INTEGER NOT NULL DEFAULT 1,
		event TEXT NOT NULL,
		filters TEXT NOT NULL,
		compiled TEXT NOT NULL,
		condition TEXT NOT NULL,
		skip_weekend INTEGER NOT NULL DEFAULT 0,
		schedule_restriction TEXT,
		notify_resolve INTEGER NOT NULL DEFAULT 1,
		renotify_minutes INTEGER,
		snoozed_until INTEGER,
		state TEXT NOT NULL DEFAULT 'not_firing',
		consecutive_failures INTEGER NOT NULL DEFAULT 0,
		last_notified_at INTEGER,
		firing_started_at INTEGER,
		last_judged_at INTEGER,
		last_value REAL,
		observing_since INTEGER NOT NULL,
		halted TEXT,
		held INTEGER NOT NULL DEFAULT 0,
		seeded_at INTEGER,
		seed_error TEXT,
		expected TEXT
	)`,
	// A minute's count by arrival, and its visitors' hashes, a thousand at most.
	`CREATE TABLE live_buckets (
		alert_id TEXT NOT NULL,
		minute INTEGER NOT NULL,
		count INTEGER NOT NULL,
		visitors TEXT,
		PRIMARY KEY (alert_id, minute)
	) WITHOUT ROWID`,
	// An hour's count by arrival, which the hourly drift check reads against the table.
	`CREATE TABLE live_hours (
		alert_id TEXT NOT NULL,
		hour INTEGER NOT NULL,
		count INTEGER NOT NULL,
		PRIMARY KEY (alert_id, hour)
	) WITHOUT ROWID`,
	// A first-seen alert's values: property values, never a person's or a visitor's id.
	`CREATE TABLE live_firsts (
		alert_id TEXT NOT NULL,
		value TEXT NOT NULL,
		first_at INTEGER NOT NULL,
		seeded INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (alert_id, value)
	) WITHOUT ROWID`,
	// Events counted, by uuid, so a queue's retry counts none twice.
	`CREATE TABLE live_seen (uuid TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID`,
	"CREATE INDEX live_seen_at ON live_seen (at)",
	// What each alert told: its outbox while `next_at` is set, its record after.
	`CREATE TABLE live_notices (
		id TEXT PRIMARY KEY,
		alert_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		event TEXT NOT NULL,
		at INTEGER NOT NULL,
		attempts INTEGER NOT NULL DEFAULT 0,
		next_at INTEGER,
		sent_at INTEGER,
		targets TEXT
	)`,
	"CREATE INDEX live_notices_due ON live_notices (next_at)",
	"CREATE INDEX live_notices_by_alert ON live_notices (alert_id, at)",
	// The project's notices' token bucket.
	`CREATE TABLE live_budget (
		one INTEGER PRIMARY KEY CHECK (one = 1),
		tokens REAL NOT NULL,
		at INTEGER NOT NULL
	)`,
];

/**
 * Each live alert's hours held to the committed table, a week of them: what
 * it counted, what the table holds (null where its filters could not be
 * counted there, and why), and when it was checked.
 */
export const LIVE_DRIFT_TABLES: readonly string[] = [
	`CREATE TABLE live_drift (
		alert_id TEXT NOT NULL,
		hour INTEGER NOT NULL,
		live INTEGER NOT NULL,
		stored INTEGER,
		error TEXT,
		at INTEGER NOT NULL,
		PRIMARY KEY (alert_id, hour)
	) WITHOUT ROWID`,
	"CREATE INDEX live_drift_hour ON live_drift (hour)",
];

/** A live alert's state as the lifecycle keeps it (`@plovent/alerts`' `lifecycle.ts`). */
export type LiveState = "not_firing" | "firing" | "pending_resolve" | "errored";

export interface StoredLiveAlert {
	/** UUIDT, as every alert's. */
	id: string;
	name: string;
	/** The token's id, or `oauth:<id>`. */
	created_by: string;
	/** Whether a limited credential made it (API.md §5.45). */
	agent_made: boolean;
	created_at: number;
	updated_at: number;
	enabled: boolean;
	event: string;
	/** As written: `properties` and `filter_test_accounts`. */
	filters: LiveFilters;
	/** As compiled, a destination's filters with their bytecode: what the edge runs. */
	compiled: Record<string, unknown>;
	condition: LiveCondition;
	skip_weekend: boolean;
	/** Quiet hours: notices wait them out, as other alerts' checks do. */
	schedule_restriction: ScheduleRestriction | null;
	/** Whether a firing's end is told. */
	notify_resolve: boolean;
	/** How long a firing alert waits before telling it again; null never. */
	renotify_minutes: number | null;
	snoozed_until: number | null;
	state: LiveState;
	consecutive_failures: number;
	last_notified_at: number | null;
	firing_started_at: number | null;
	last_judged_at: number | null;
	/** What it was last judged on: a window's count, a spike's five minutes, or the values seen. */
	last_value: number | null;
	/** Since when its buckets count everything: made, enabled, or its condition changed. */
	observing_since: number;
	/** Why it no longer judges, where it does not: a first-seen set past its size. */
	halted: string | null;
	/** Notices held over the project's budget, told as one once it refills. */
	held: number;
	/** When the committed table was last read for it, and what went wrong where it could not be. */
	seeded_at: number | null;
	seed_error: string | null;
	/** A stop's expected rate, events a minute, by UTC hour, read from the committed table. */
	expected: number[] | null;
}

/** A live alert as the API answers it: the alert, and how many values a first-seen one has. */
export interface LiveAlertView {
	alert: StoredLiveAlert;
	/** The values a first-seen alert knows; null for another condition. */
	first_seen_count: number | null;
}

export type LiveAlertOutcome = { alert: LiveAlertView } | { refused: AlertRefusal };

/** What live alerts are kept by: the deployment's caps. */
export interface LiveSettings {
	/** The most live alerts a project keeps: 25 unless set. */
	maxLive: number;
}

/** A new live alert, its fields read and its filters compiled by the API. */
export interface NewLiveAlert {
	by: string;
	agent?: boolean;
	/** A limited credential's limits, where it is one's. */
	agent_caps?: AgentAlertCaps;
	now: number;
	name: string;
	enabled: boolean;
	event: string;
	filters: LiveFilters;
	compiled: Record<string, unknown>;
	condition: LiveCondition;
	skip_weekend: boolean;
	schedule_restriction: ScheduleRestriction | null;
	snoozed_until: number | null;
	notify_resolve: boolean;
	renotify_minutes: number | null;
	dry?: boolean;
}

/** A change to a live alert: what is sent. The filters come compiled with the event and filters they compile. */
export interface LiveAlertChange {
	by: string;
	now: number;
	agent_caps?: AgentAlertCaps;
	dry?: boolean;
	name?: string;
	enabled?: boolean;
	live?: {
		event: string;
		filters: LiveFilters;
		compiled: Record<string, unknown>;
		condition: LiveCondition;
	};
	skip_weekend?: boolean;
	schedule_restriction?: ScheduleRestriction | null;
	snoozed_until?: number | null;
	notify_resolve?: boolean;
	renotify_minutes?: number | null;
}

/** The last two hours of a live alert, a minute at a time, as `GET /v0/alerts/{id}/live` answers. */
export interface LiveReading {
	alert: StoredLiveAlert;
	/** Each minute that counted an event, oldest first: its start, its count, its visitors where counted. */
	buckets: Array<{ minute: number; count: number; visitors?: number }>;
	first_seen_count: number | null;
	/** What it told, newest first: `LIVE_NOTICES_LISTED` at most, from the week kept. */
	notices: LiveNoticeRecord[];
	/** Its hours held to the committed table, newest first: the week kept. */
	drift: LiveDriftHour[];
}

/**
 * A live alert's hour held to the committed table: what it counted by
 * arrival, what the table holds of the same events that arrived then, and
 * why the table could not be read for it, where it could not.
 */
export interface LiveDriftHour {
	/** The hour's start, epoch ms. */
	hour: number;
	live: number;
	/** Null where its filters could not be counted in the table: `error` says why. */
	stored: number | null;
	error: string | null;
	/** When it was checked. */
	at: number;
}

/** What the hourly check reads of an alert to hold its hour to the table: its event, filters and count. */
export interface LiveHourTarget {
	id: string;
	name: string;
	event: string;
	filters: LiveFilters;
	/** What it counted in the hour, by arrival. */
	live: number;
}

/** An alert whose newest hour held to the table differed by more than `LIVE_DRIFT_NOTICE_SHARE`. */
export interface LiveDrifted {
	alert_id: string;
	name: string;
	hour: number;
	live: number;
	stored: number;
	/** How far apart, as a share of what the table holds: 1 where it holds none and the alert counted some. */
	share: number;
}

/** How far apart an hour's two counts are, as a share of the table's: 1 where it holds none and the alert counted some. */
export const driftShare = (live: number, stored: number): number =>
	stored === 0 ? (live === 0 ? 0 : 1) : Math.abs(live - stored) / stored;

/** Past this share apart, an alert's newest hour is told in `/v0/health`. */
export const LIVE_DRIFT_NOTICE_SHARE = 0.05;

/** How long an alert's hours held to the table are kept: a week. */
export const LIVE_DRIFT_KEPT_MS = 7 * 24 * 60 * 60_000;

/** The most notices a reading lists: the newest. */
export const LIVE_NOTICES_LISTED = 50;

/**
 * A notice an alert told, as its record keeps it: what kind, when it was
 * written, its words (a finding's `message`, an error's `error_message`), and
 * whether it went: `sent_at` once the destinations' dispatch took it, else
 * `next_at`, when it is tried, after `attempts` tries.
 */
export interface LiveNoticeRecord {
	id: string;
	kind: "firing" | "resolved" | "errored" | "held";
	at: number;
	message: string | null;
	attempts: number;
	next_at: number | null;
	sent_at: number | null;
}

/**
 * What the edge matched of one stored batch to one alert
 * (`@plovent/destinations`' `matchLive`): each event's uuid, when it was
 * stored, its visitor's hash where the alert counts visitors, and the
 * property's value where it counts firsts; and how many matched past the
 * batch's cap, counted without them.
 */
export interface LiveMatched {
	alert_id: string;
	events: Array<{ uuid: string; at: number; visitor: string | null; value: string | null }>;
	more: number;
}

/** An internal event a live alert tells, as `internalEvents().emit` takes it: its uuid the notice's id. */
export interface LiveNoticeEvent {
	event: string;
	uuid: string;
	timestamp: string;
	properties: Record<string, unknown>;
}

/** A notice the Worker that observed sends at once, and then says so (`liveNoticesSent`). */
export interface LiveNotice {
	id: string;
	alert_id: string;
	event: LiveNoticeEvent;
}

/** What observing a batch made: the notices to send now, and whether what the edge matches changed. */
export interface LiveObserved {
	notices: LiveNotice[];
	republish: boolean;
}

/** The destinations' queue's message the alarm sends a notice in, one the Worker did not say it sent. */
export const LIVE_NOTICE_MESSAGE = "live_alert_notice";

export interface LiveNoticeMessage {
	kind: typeof LIVE_NOTICE_MESSAGE;
	project: string;
	event: LiveNoticeEvent;
}

/** Whether a queue message is a live alert's notice. */
export function isLiveNoticeMessage(body: unknown): body is LiveNoticeMessage {
	const message = body as Partial<LiveNoticeMessage> | null;
	return (
		message?.kind === LIVE_NOTICE_MESSAGE &&
		typeof message.project === "string" &&
		typeof message.event?.uuid === "string" &&
		typeof message.event.event === "string"
	);
}

/** Where the alarm sends the notices the Worker did not: the destinations' queue. */
export interface LiveNoticeQueue {
	send(message: LiveNoticeMessage): Promise<unknown>;
}

/** How long the Worker that observed has to say it sent a notice before the alarm sends it. */
export const LIVE_NOTICE_GRACE_MS = 60_000;
/** The most notices an alarm sends at once: the rest at its next. */
export const LIVE_NOTICES_A_DRAIN = 50;
const FIRST_RETRY_MS = 30_000;
const LAST_RETRY_MS = 3_600_000;

/** When a notice tried `attempts` times is tried again: half a minute on, doubling to an hour. */
export const liveRetryAt = (attempts: number, now: number): number =>
	now + Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1), LAST_RETRY_MS);

/** What observing needs besides the batch: the time, and the project's time zone, for quiet hours. */
export interface LiveClock {
	now: number;
	timezone: string;
}

/** `LIVE_ALERTS_MAX` unless set. */
export const DEFAULT_MAX_LIVE_ALERTS = MAX_LIVE_ALERTS;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** The minutes a live alert keeps: two hours. */
export const LIVE_MINUTES_KEPT = 120;
/** The hours a live alert keeps, for the drift check: two days. */
export const LIVE_HOURS_KEPT = 48;
/** How long an event counted is remembered, so a retry of its batch counts nothing: two hours. */
export const LIVE_SEEN_KEPT_MS = 2 * 60 * 60_000;
/** The most events remembered, the newest. */
export const LIVE_SEEN_MOST = 50_000;
/** How long what an alert told is kept: a week. */
export const LIVE_NOTICES_KEPT_MS = 7 * 24 * 60 * 60_000;

/** A reading of the table the alarm starts: the alert, the Workflow instance's id, and when it was due. */
export interface LiveSeedStart {
	alertId: string;
	instance: string;
	due: number;
}

/** What a reading of the table needs of its alert: what it reads for, and which watching it is for. */
export interface LiveSeedContext {
	alert: LiveSeedTarget & { id: string; observing_since: number };
}

interface LiveRow extends Record<string, SqlStorageValue> {
	id: string;
	name: string;
	created_by: string;
	agent_made: number;
	created_at: number;
	updated_at: number;
	enabled: number;
	event: string;
	filters: string;
	compiled: string;
	condition: string;
	skip_weekend: number;
	schedule_restriction: string | null;
	notify_resolve: number;
	renotify_minutes: number | null;
	snoozed_until: number | null;
	state: string;
	consecutive_failures: number;
	last_notified_at: number | null;
	firing_started_at: number | null;
	last_judged_at: number | null;
	last_value: number | null;
	observing_since: number;
	halted: string | null;
	held: number;
	seeded_at: number | null;
	seed_error: string | null;
	expected: string | null;
}

export const liveAlertOf = (row: LiveRow): StoredLiveAlert => ({
	id: row.id,
	name: row.name,
	created_by: row.created_by,
	agent_made: row.agent_made === 1,
	created_at: row.created_at,
	updated_at: row.updated_at,
	enabled: row.enabled === 1,
	event: row.event,
	filters: parsed(row.filters, { properties: [] }),
	compiled: parsed(row.compiled, {}),
	condition: parsed(row.condition, { kind: "stopped", window_minutes: 5 } as LiveCondition),
	skip_weekend: row.skip_weekend === 1,
	schedule_restriction: parsed(row.schedule_restriction, null),
	notify_resolve: row.notify_resolve === 1,
	renotify_minutes: row.renotify_minutes,
	snoozed_until: row.snoozed_until,
	state: row.state as LiveState,
	consecutive_failures: row.consecutive_failures,
	last_notified_at: row.last_notified_at,
	firing_started_at: row.firing_started_at,
	last_judged_at: row.last_judged_at,
	last_value: row.last_value,
	observing_since: row.observing_since,
	halted: row.halted,
	held: row.held,
	seeded_at: row.seeded_at,
	seed_error: row.seed_error,
	expected: parsed(row.expected, null),
});

/**
 * The state a live alert shows, in insight alerts' words: snoozed while its
 * snooze runs, firing through a firing, errored where seeding it failed.
 */
export function liveAlertState(alert: StoredLiveAlert, now: number): AlertState {
	if (!alert.enabled) return "Not firing";
	if (alert.snoozed_until !== null && alert.snoozed_until > now) return "Snoozed";
	if (alert.state === "firing" || alert.state === "pending_resolve") return "Firing";
	if (alert.state === "errored") return "Errored";
	return "Not firing";
}

/** Thrown inside a write's transaction, which then keeps nothing; answered as the refusal. */
class Refused extends Error {
	readonly refusal: AlertRefusal;
	constructor(refusal: AlertRefusal) {
		super(refusal.detail);
		this.refusal = refusal;
	}
}

const refuse = (detail: string, attr?: string, code = "invalid_value"): Refused =>
	new Refused({ status: 400, code, detail, ...(attr === undefined ? {} : { attr }) });

/** The live alerts, what they are judged on, and what they told, over the object's SQL. */
export class LiveAlertBook {
	private readonly sql: Sql;
	private readonly transact: Transact;

	constructor(sql: Sql, transact: Transact) {
		this.sql = sql;
		this.transact = transact;
	}

	/** A write as one transaction, a refusal answered rather than thrown. */
	private write<T>(work: () => T): T | { refused: AlertRefusal } {
		try {
			return this.transact(work);
		} catch (error) {
			if (error instanceof Refused) return { refused: error.refusal };
			throw error;
		}
	}

	// ---- Rows -----------------------------------------------------------------

	private row(id: string): StoredLiveAlert | null {
		const row = this.sql.exec<LiveRow>("SELECT * FROM live_alerts WHERE id = ?", id).toArray()[0];
		return row ? liveAlertOf(row) : null;
	}

	private put(alert: StoredLiveAlert): void {
		this.sql.exec(
			`INSERT INTO live_alerts (id, name, created_by, agent_made, created_at, updated_at, enabled, event,
				filters, compiled, condition, skip_weekend, schedule_restriction, notify_resolve, renotify_minutes,
				snoozed_until, state, consecutive_failures, last_notified_at, firing_started_at, last_judged_at,
				last_value, observing_since, halted, held, seeded_at, seed_error, expected)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at,
				enabled = excluded.enabled, event = excluded.event, filters = excluded.filters,
				compiled = excluded.compiled, condition = excluded.condition, skip_weekend = excluded.skip_weekend,
				schedule_restriction = excluded.schedule_restriction, notify_resolve = excluded.notify_resolve,
				renotify_minutes = excluded.renotify_minutes, snoozed_until = excluded.snoozed_until,
				state = excluded.state, consecutive_failures = excluded.consecutive_failures,
				last_notified_at = excluded.last_notified_at, firing_started_at = excluded.firing_started_at,
				last_judged_at = excluded.last_judged_at, last_value = excluded.last_value,
				observing_since = excluded.observing_since, halted = excluded.halted, held = excluded.held,
				seeded_at = excluded.seeded_at, seed_error = excluded.seed_error, expected = excluded.expected`,
			alert.id,
			alert.name,
			alert.created_by,
			alert.agent_made ? 1 : 0,
			alert.created_at,
			alert.updated_at,
			alert.enabled ? 1 : 0,
			alert.event,
			JSON.stringify(alert.filters),
			JSON.stringify(alert.compiled),
			JSON.stringify(alert.condition),
			alert.skip_weekend ? 1 : 0,
			alert.schedule_restriction === null ? null : JSON.stringify(alert.schedule_restriction),
			alert.notify_resolve ? 1 : 0,
			alert.renotify_minutes,
			alert.snoozed_until,
			alert.state,
			alert.consecutive_failures,
			alert.last_notified_at,
			// A firing's start is kept only while there is one.
			alert.state === "firing" || alert.state === "pending_resolve" || alert.state === "errored"
				? alert.firing_started_at
				: null,
			alert.last_judged_at,
			alert.last_value,
			alert.observing_since,
			alert.halted,
			alert.held,
			alert.seeded_at,
			alert.seed_error,
			alert.expected === null ? null : JSON.stringify(alert.expected),
		);
	}

	/** What an alert has counted and seen, gone: its condition or its event changed, or it went. */
	private forget(id: string): void {
		this.sql.exec("DELETE FROM live_buckets WHERE alert_id = ?", id);
		this.sql.exec("DELETE FROM live_hours WHERE alert_id = ?", id);
		this.sql.exec("DELETE FROM live_firsts WHERE alert_id = ?", id);
		this.sql.exec("DELETE FROM live_drift WHERE alert_id = ?", id);
	}

	private firstSeenCount(alert: StoredLiveAlert): number | null {
		if (alert.condition.kind !== "first_seen") return null;
		return (
			this.sql
				.exec<{ n: number }>("SELECT count(*) AS n FROM live_firsts WHERE alert_id = ?", alert.id)
				.toArray()[0]?.n ?? 0
		);
	}

	private viewOf(alert: StoredLiveAlert): LiveAlertView {
		return { alert, first_seen_count: this.firstSeenCount(alert) };
	}

	// ---- Reads ----------------------------------------------------------------

	/** One live alert, or null. */
	alert(id: string): LiveAlertView | null {
		const alert = this.row(id);
		return alert ? this.viewOf(alert) : null;
	}

	/** Every live alert, newest first, by its maker where asked. */
	list(filter: { created_by?: string } = {}): LiveAlertView[] {
		const rows =
			filter.created_by === undefined
				? this.sql
						.exec<LiveRow>("SELECT * FROM live_alerts ORDER BY created_at DESC, id DESC")
						.toArray()
				: this.sql
						.exec<LiveRow>(
							"SELECT * FROM live_alerts WHERE created_by = ? ORDER BY created_at DESC, id DESC",
							filter.created_by,
						)
						.toArray();
		return rows.map((row) => this.viewOf(liveAlertOf(row)));
	}

	/**
	 * What the edge matches stored events to: each enabled alert that still
	 * judges, its filters as compiled, and what a match carries back.
	 */
	definitions(): LiveDefinition[] {
		return this.sql
			.exec<LiveRow>(
				"SELECT * FROM live_alerts WHERE enabled = 1 AND halted IS NULL ORDER BY created_at, id",
			)
			.toArray()
			.map(liveAlertOf)
			.map((alert) => ({
				id: alert.id,
				event: alert.event,
				filters: alert.compiled,
				visitors: alert.condition.kind === "count" && alert.condition.of === "visitors",
				property:
					alert.condition.kind === "first_seen"
						? { name: alert.condition.property, type: alert.condition.property_type }
						: null,
			}));
	}

	/** An alert's last two hours, a minute at a time, from `now`. Null for no such alert. */
	reading(id: string, now: number): LiveReading | null {
		const alert = this.row(id);
		if (!alert) return null;
		const from = Math.floor(now / MINUTE_MS) * MINUTE_MS - (LIVE_MINUTES_KEPT - 1) * MINUTE_MS;
		const visitors = alert.condition.kind === "count" && alert.condition.of === "visitors";
		const buckets = this.sql
			.exec<{ minute: number; count: number; visitors: string | null }>(
				"SELECT minute, count, visitors FROM live_buckets WHERE alert_id = ? AND minute >= ? ORDER BY minute",
				id,
				from,
			)
			.toArray()
			.map((row) => ({
				minute: row.minute,
				count: row.count,
				...(visitors ? { visitors: parsed<string[]>(row.visitors, []).length } : {}),
			}));
		return {
			alert,
			buckets,
			first_seen_count: this.firstSeenCount(alert),
			notices: this.noticesOf(id),
			drift: this.driftOf(id),
		};
	}

	/** An alert's hours held to the table, newest first. */
	private driftOf(id: string): LiveDriftHour[] {
		return this.sql
			.exec<{
				hour: number;
				live: number;
				stored: number | null;
				error: string | null;
				at: number;
			}>(
				"SELECT hour, live, stored, error, at FROM live_drift WHERE alert_id = ? ORDER BY hour DESC",
				id,
			)
			.toArray()
			.map((row) => ({ ...row }));
	}

	/** What an alert told, newest first, `LIVE_NOTICES_LISTED` at most: its words, and whether it went. */
	private noticesOf(id: string): LiveNoticeRecord[] {
		return this.sql
			.exec<{
				id: string;
				kind: string;
				event: string;
				at: number;
				attempts: number;
				next_at: number | null;
				sent_at: number | null;
			}>(
				`SELECT id, kind, event, at, attempts, next_at, sent_at FROM live_notices
				 WHERE alert_id = ? ORDER BY at DESC, id DESC LIMIT ?`,
				id,
				LIVE_NOTICES_LISTED,
			)
			.toArray()
			.map((row) => {
				const properties =
					parsed<Partial<LiveNoticeEvent> | null>(row.event, null)?.properties ?? {};
				const said = properties.message ?? properties.error_message;
				return {
					id: row.id,
					kind: row.kind as LiveNoticeRecord["kind"],
					at: row.at,
					message: typeof said === "string" ? said : null,
					attempts: row.attempts,
					next_at: row.next_at,
					sent_at: row.sent_at,
				};
			});
	}

	// ---- Writes ---------------------------------------------------------------

	/**
	 * A first-seen alert's property, refused where the project tags it
	 * personal in its property definitions (`PERSONAL_TAGS`): its values would
	 * be told in a notice.
	 */
	private checkPersonal(condition: LiveCondition): void {
		if (condition.kind !== "first_seen") return;
		const row = this.sql
			.exec<{ tags: string }>(
				"SELECT tags FROM property_definitions WHERE type = ? AND group_type_index = -1 AND name = ?",
				condition.property_type,
				condition.property,
			)
			.toArray()[0];
		const tags = parsed<string[]>(row?.tags, []);
		if (tags.some((tag) => PERSONAL_TAGS.has(tag))) {
			throw refuse(
				`\`${condition.property}\` is tagged personal in this project's property definitions, and a first-seen alert tells each new value in its notice: watch a property that names no one.`,
				"live.condition.property",
			);
		}
	}

	/** The project's cap, counted only where a write adds an alert. */
	private checkCap(settings: LiveSettings): void {
		const count =
			this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM live_alerts").toArray()[0]?.n ?? 0;
		if (count >= settings.maxLive) {
			throw refuse(
				`Your project has reached the limit of ${settings.maxLive} live alerts.`,
				"calculation_interval",
			);
		}
	}

	/**
	 * Agents' own limits (`AgentAlertCaps`): an alert a limited credential
	 * makes within the day's, counted with insight alerts; and one of theirs
	 * that becomes an enabled live one within `agent_writes.live_alerts`.
	 */
	private checkAgentCaps(
		alert: StoredLiveAlert,
		before: StoredLiveAlert | null,
		caps: AgentAlertCaps,
		now: number,
	): void {
		if (!before) {
			const made = this.sql
				.exec<{ n: number; oldest: number | null }>(
					`SELECT count(*) AS n, min(created_at) AS oldest FROM (
						SELECT created_at FROM alerts WHERE agent_made = 1 AND created_at > ?
						UNION ALL SELECT created_at FROM live_alerts WHERE agent_made = 1 AND created_at > ?)`,
					now - DAY_MS,
					now - DAY_MS,
				)
				.toArray()[0];
			if ((made?.n ?? 0) >= caps.per_day) {
				throw new Refused({
					status: 429,
					code: "agent_alert_creates",
					detail: `Limited credentials have made ${caps.per_day} alerts in this project in the last day.`,
					retry_at: (made?.oldest ?? now) + DAY_MS,
				});
			}
		}
		const most = caps.live;
		if (most === undefined || !alert.agent_made || !alert.enabled) return;
		if (before?.enabled) return;
		const theirs =
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM live_alerts WHERE agent_made = 1 AND enabled = 1 AND id != ?",
					alert.id,
				)
				.toArray()[0]?.n ?? 0;
		if (theirs >= most) {
			throw new Refused({
				status: 403,
				code: "agent_live_alerts",
				detail: `Limited credentials' live alerts are ${most} at a time in this project.`,
				attr: "enabled",
			});
		}
	}

	/** A live alert made: not firing, observing from now. */
	create(input: NewLiveAlert, settings: LiveSettings): LiveAlertOutcome {
		return this.write(() => {
			const now = input.now;
			const alert: StoredLiveAlert = {
				id: uuidT(now),
				name: input.name,
				created_by: input.by,
				agent_made: input.agent === true,
				created_at: now,
				updated_at: now,
				enabled: input.enabled,
				event: input.event,
				filters: input.filters,
				compiled: input.compiled,
				condition: input.condition,
				skip_weekend: input.skip_weekend,
				schedule_restriction: input.schedule_restriction,
				notify_resolve: input.notify_resolve,
				renotify_minutes: input.renotify_minutes,
				snoozed_until: input.snoozed_until,
				state: "not_firing",
				consecutive_failures: 0,
				last_notified_at: null,
				firing_started_at: null,
				last_judged_at: null,
				last_value: null,
				observing_since: now,
				halted: null,
				held: 0,
				seeded_at: null,
				seed_error: null,
				expected: null,
			};
			this.checkPersonal(alert.condition);
			this.checkCap(settings);
			if (input.agent_caps) this.checkAgentCaps(alert, null, input.agent_caps, now);
			if (input.dry) return { alert: { alert, first_seen_count: null } };
			this.put(alert);
			return { alert: this.viewOf(alert) };
		});
	}

	/**
	 * A live alert changed: a new event, filters or condition start it over —
	 * not firing, what it counted forgotten, its first-seen values read again —
	 * as enabling it does; a snooze, quiet hours, a rename or its telling
	 * settings leave what it counted. Disabled, it is not firing. Null for no
	 * such alert.
	 */
	update(id: string, change: LiveAlertChange, _settings: LiveSettings): LiveAlertOutcome | null {
		return this.write(() => {
			const current = this.row(id);
			if (!current) return null;
			const now = change.now;
			let alert: StoredLiveAlert = {
				...current,
				updated_at: now,
				...(change.name === undefined ? {} : { name: change.name }),
				...(change.enabled === undefined ? {} : { enabled: change.enabled }),
				...(change.skip_weekend === undefined ? {} : { skip_weekend: change.skip_weekend }),
				...(change.schedule_restriction === undefined
					? {}
					: { schedule_restriction: change.schedule_restriction }),
				...(change.snoozed_until === undefined ? {} : { snoozed_until: change.snoozed_until }),
				...(change.notify_resolve === undefined ? {} : { notify_resolve: change.notify_resolve }),
				...(change.renotify_minutes === undefined
					? {}
					: { renotify_minutes: change.renotify_minutes }),
				...(change.live === undefined
					? {}
					: {
							event: change.live.event,
							filters: change.live.filters,
							compiled: change.live.compiled,
							condition: change.live.condition,
						}),
			};
			if (change.live) this.checkPersonal(alert.condition);
			if (change.agent_caps) this.checkAgentCaps(alert, current, change.agent_caps, now);
			if (change.dry) return { alert: { alert, first_seen_count: null } };
			const restarted =
				(change.live !== undefined &&
					(alert.event !== current.event ||
						JSON.stringify(alert.compiled) !== JSON.stringify(current.compiled) ||
						JSON.stringify(alert.condition) !== JSON.stringify(current.condition))) ||
				(alert.enabled && !current.enabled);
			if (restarted) {
				this.forget(id);
				alert = {
					...alert,
					state: "not_firing",
					consecutive_failures: 0,
					firing_started_at: null,
					last_value: null,
					observing_since: now,
					halted: null,
					held: 0,
					seeded_at: null,
					seed_error: null,
					expected: null,
				};
			}
			if (!alert.enabled) alert = { ...alert, state: "not_firing", firing_started_at: null };
			this.put(alert);
			return { alert: this.viewOf(alert) };
		});
	}

	/** A live alert deleted, with what it counted and told. */
	remove(id: string): boolean {
		return this.transact(() => {
			if (!this.row(id)) return false;
			this.forget(id);
			this.sql.exec("DELETE FROM live_notices WHERE alert_id = ?", id);
			this.sql.exec("DELETE FROM live_alerts WHERE id = ?", id);
			return true;
		});
	}

	/**
	 * Whether what the edge matches is as the alerts are: false from a
	 * publishing that failed until one succeeds, kept in `alert_jobs`.
	 */
	markPublished(published: boolean, now: number): void {
		if (published) this.sql.exec("DELETE FROM alert_jobs WHERE name = 'live_unpublished'");
		else
			this.sql.exec(
				"INSERT INTO alert_jobs (name, at) VALUES ('live_unpublished', ?) ON CONFLICT (name) DO NOTHING",
				now,
			);
	}

	/** Whether a publishing failed, and none has succeeded since. */
	unpublished(): boolean {
		return (
			this.sql
				.exec<{ at: number }>("SELECT at FROM alert_jobs WHERE name = 'live_unpublished'")
				.toArray().length > 0
		);
	}

	/**
	 * When the alarm should next wake for live alerts: a minute on while
	 * publishing has failed; the next minute while one is judged by the
	 * minute (a stop, or a firing that may end as its window slides); when
	 * the soonest notice not yet sent is due; when an alert's reading of the
	 * table is, where readings can be started (`seeding`); and an hour on
	 * while anything is kept, to prune it. Null for nothing.
	 */
	nextAlarm(now: number, seeding = false): number | null {
		const times: number[] = [];
		if (this.unpublished()) times.push(now + MINUTE_MS);
		if (this.byTheMinute().length > 0) times.push(minuteOf(now) + MINUTE_MS);
		if (seeding) {
			const seed = this.nextSeed(now);
			if (seed !== null) times.push(seed);
		}
		if (this.keeps()) times.push(now + HOUR_MS);
		const due = this.sql
			.exec<{ at: number | null }>(
				"SELECT min(next_at) AS at FROM live_notices WHERE sent_at IS NULL AND next_at IS NOT NULL",
			)
			.toArray()[0]?.at;
		if (due !== null && due !== undefined) times.push(Math.max(due, now));
		return times.length > 0 ? Math.min(...times) : null;
	}

	// ---- Observing and judging (API.md §5.29) -----------------------------------

	/**
	 * A stored batch's matches counted and judged, in one transaction: each
	 * event not counted before added to its minute, its hour, its visitors and
	 * its alert's first-seen values; then each alert it touched judged —
	 * a count, a spike, a first-seen value — and what that tells written as
	 * notices. An event already counted, a queue's retry, counts nothing; one
	 * stored before its alert was watching neither.
	 */
	observe(matched: readonly LiveMatched[], clock: LiveClock): LiveObserved {
		return this.transact(() => {
			const { now } = clock;
			const notices: LiveNotice[] = [];
			let republish = false;
			const fresh = new Map<string, boolean>();
			const isFresh = (uuid: string): boolean => {
				const known = fresh.get(uuid);
				if (known !== undefined) return known;
				const seen =
					this.sql.exec("SELECT 1 AS one FROM live_seen WHERE uuid = ?", uuid).toArray().length > 0;
				fresh.set(uuid, !seen);
				return !seen;
			};
			for (const match of matched) {
				const alert = this.row(match.alert_id);
				if (!alert || !alert.enabled || alert.halted !== null) continue;
				const minutes = new Map<number, { count: number; visitors: Set<string> }>();
				const hours = new Map<number, number>();
				const values: string[] = [];
				const add = (at: number, n: number, visitor: string | null) => {
					const minute = minuteOf(at);
					const bucket = minutes.get(minute) ?? { count: 0, visitors: new Set<string>() };
					bucket.count += n;
					if (visitor !== null) bucket.visitors.add(visitor);
					minutes.set(minute, bucket);
					const hour = Math.floor(at / HOUR_MS) * HOUR_MS;
					hours.set(hour, (hours.get(hour) ?? 0) + n);
				};
				for (const event of match.events) {
					if (!isFresh(event.uuid)) continue;
					// By arrival, and never later than now.
					const at = Math.min(event.at, now);
					if (at < alert.observing_since) continue;
					add(at, 1, event.visitor);
					if (event.value !== null && !values.includes(event.value)) values.push(event.value);
				}
				if (match.more > 0) add(now, match.more, null);
				if (minutes.size === 0) continue;
				this.count(alert, minutes, hours);
				const judged = this.judgeObserved(alert, values, clock);
				notices.push(...judged.notices);
				republish ||= judged.halted;
			}
			for (const [uuid, isNew] of fresh) {
				if (isNew) this.sql.exec("INSERT INTO live_seen (uuid, at) VALUES (?, ?)", uuid, now);
			}
			return { notices, republish };
		});
	}

	/** A batch's minutes and hours added to what an alert has counted. */
	private count(
		alert: StoredLiveAlert,
		minutes: ReadonlyMap<number, { count: number; visitors: ReadonlySet<string> }>,
		hours: ReadonlyMap<number, number>,
	): void {
		const visitors = alert.condition.kind === "count" && alert.condition.of === "visitors";
		for (const [minute, bucket] of minutes) {
			const kept = this.sql
				.exec<{ count: number; visitors: string | null }>(
					"SELECT count, visitors FROM live_buckets WHERE alert_id = ? AND minute = ?",
					alert.id,
					minute,
				)
				.toArray()[0];
			let hashes: string[] | null = null;
			if (visitors) {
				const all = new Set(parsed<string[]>(kept?.visitors, []));
				for (const visitor of bucket.visitors) {
					if (all.size >= MAX_VISITORS_A_MINUTE) break;
					all.add(visitor);
				}
				hashes = [...all];
			}
			this.sql.exec(
				`INSERT INTO live_buckets (alert_id, minute, count, visitors) VALUES (?, ?, ?, ?)
				 ON CONFLICT (alert_id, minute) DO UPDATE SET count = excluded.count, visitors = excluded.visitors`,
				alert.id,
				minute,
				(kept?.count ?? 0) + bucket.count,
				hashes === null ? null : JSON.stringify(hashes),
			);
		}
		for (const [hour, n] of hours) {
			this.sql.exec(
				`INSERT INTO live_hours (alert_id, hour, count) VALUES (?, ?, ?)
				 ON CONFLICT (alert_id, hour) DO UPDATE SET count = count + excluded.count`,
				alert.id,
				hour,
				n,
			);
		}
	}

	/** An alert's minutes from `from` on, oldest first. */
	private bucketsFrom(id: string, from: number): LiveBucket[] {
		return this.sql
			.exec<{ minute: number; count: number; visitors: string | null }>(
				"SELECT minute, count, visitors FROM live_buckets WHERE alert_id = ? AND minute >= ? ORDER BY minute",
				id,
				from,
			)
			.toArray()
			.map((row) => ({
				minute: row.minute,
				count: row.count,
				...(row.visitors === null ? {} : { visitors: parsed<string[]>(row.visitors, []) }),
			}));
	}

	/** An alert judged after a batch was counted: a count, a spike, or its new values. */
	private judgeObserved(
		alert: StoredLiveAlert,
		values: readonly string[],
		clock: LiveClock,
	): { notices: LiveNotice[]; halted: boolean } {
		const condition = alert.condition;
		if (condition.kind === "first_seen") return this.judgeFirsts(alert, values, clock);
		// A stop is judged by the alarm, every minute; an event arriving ends one at once.
		if (condition.kind === "stopped" && !isFiring(alert)) return { notices: [], halted: false };
		return { notices: this.judge(alert, clock), halted: false };
	}

	/**
	 * A count or a spike judged at `clock.now` by the lifecycle, the alert
	 * written, and what it tells.
	 */
	judge(alert: StoredLiveAlert, clock: LiveClock): LiveNotice[] {
		const { now } = clock;
		const condition = alert.condition;
		let check: LifecycleCheck;
		let value: number | null = null;
		let properties: Record<string, unknown> = {};
		let resolvedText = "";
		if (condition.kind === "count") {
			const buckets = this.bucketsFrom(alert.id, windowStart(now, condition.window_minutes));
			value =
				condition.of === "visitors"
					? visitorsIn(buckets, now, condition.window_minutes)
					: countIn(buckets, now, condition.window_minutes);
			check = { threshold_breached: value >= condition.above };
			const found = countText(alert.event, condition, value);
			properties = {
				value,
				threshold: condition.above,
				window_minutes: condition.window_minutes,
				message: `${found}: the alert asks for ${conditionText(alert.event, condition)}.`,
			};
			resolvedText = `${found}, under the ${condition.above.toLocaleString("en-US")} the alert asks for.`;
		} else if (condition.kind === "spike") {
			const from =
				Math.floor(now / (SPIKE_BUCKET_MINUTES * MINUTE_MS)) * SPIKE_BUCKET_MINUTES * MINUTE_MS;
			const buckets = this.bucketsFrom(
				alert.id,
				from - (SPIKE_BUCKETS - 1) * SPIKE_BUCKET_MINUTES * MINUTE_MS,
			);
			const reading = spikeOf(buckets, now, alert.observing_since, condition);
			if (reading === null) {
				check = { threshold_breached: false, is_inconclusive: true };
			} else {
				value = reading.current;
				check = { threshold_breached: reading.breached };
				const mean = Math.round(reading.baseline * 10) / 10;
				properties = {
					value: reading.current,
					baseline: mean,
					multiplier: condition.multiplier,
					message: `${reading.current.toLocaleString("en-US")} ${alert.event} events in the current 5 minutes, over ${condition.multiplier} times the hour before's mean of ${mean.toLocaleString("en-US")}.`,
				};
				resolvedText = `${reading.current.toLocaleString("en-US")} ${alert.event} events in the current 5 minutes, against the hour before's mean of ${mean.toLocaleString("en-US")}.`;
			}
		} else if (condition.kind === "stopped") {
			const window = condition.window_minutes;
			value = countIn(this.bucketsFrom(alert.id, windowStart(now, window)), now, window);
			const expected = alert.expected === null ? null : expectedIn(alert.expected, now, window);
			// Watched for its whole window, its expected rate read, and a window that expects enough.
			const watched = now - alert.observing_since >= window * MINUTE_MS;
			if (!watched || expected === null || (value === 0 && expected < STOP_MIN_EXPECTED)) {
				check = { threshold_breached: false, is_inconclusive: true };
			} else {
				check = { threshold_breached: value === 0 };
				const about = Math.round(expected * 10) / 10;
				properties = {
					value,
					expected: about,
					window_minutes: window,
					message: `No ${alert.event} events in the last ${window} minutes, where the last 7 days expect about ${about.toLocaleString("en-US")} in that time.`,
				};
				resolvedText = `${countText(alert.event, { kind: "count", window_minutes: window, above: 1, of: "events" }, value)} again.`;
			}
		} else {
			return [];
		}
		return this.decide(alert, check, value, properties, resolvedText, clock);
	}

	/** The lifecycle's decision on a check, the alert written as it leaves it, and what it tells. */
	private decide(
		alert: StoredLiveAlert,
		check: LifecycleCheck,
		value: number | null,
		properties: Record<string, unknown>,
		resolvedText: string,
		clock: LiveClock,
	): LiveNotice[] {
		const { now } = clock;
		const policy = livePolicy(alert);
		const snapshot = liveSnapshot(alert);
		const outcome = evaluateLifecycleCheck(
			snapshot,
			{ ...check, muted: quietAt(this.quiet(alert, clock), now) },
			now,
			policy,
		);
		const episode = decideFiringEpisode(snapshot, outcome, now, policy);
		const next: StoredLiveAlert = {
			...alert,
			state: outcome.new_state as LiveState,
			consecutive_failures: outcome.consecutive_failures,
			firing_started_at:
				episode === null || episode.ended ? null : (episode.started_at ?? alert.firing_started_at),
			last_judged_at: check.is_inconclusive ? alert.last_judged_at : now,
			last_value: value ?? alert.last_value,
			last_notified_at: outcome.update_last_notified_at ? now : alert.last_notified_at,
		};
		const notices: LiveNotice[] = [];
		if (outcome.notification === "fire") {
			const told = this.tell(next, "firing", LIVE_ALERT_FIRING, properties, clock);
			if (told) notices.push(told);
		} else if (outcome.notification === "resolve") {
			const told = this.tell(
				next,
				"resolved",
				LIVE_ALERT_RESOLVED,
				{ value, message: resolvedText },
				clock,
			);
			if (told) notices.push(told);
		} else if (outcome.notification === "error") {
			const told = this.tell(
				next,
				"errored",
				LIVE_ALERT_ERRORED,
				{ error_message: outcome.error_message },
				clock,
			);
			if (told) notices.push(told);
		}
		this.put(next);
		return notices;
	}

	/**
	 * A first-seen alert's new values claimed, and told in one notice where
	 * the alert knows the property's past (it was seeded) and is not snoozed;
	 * held to the end of quiet hours where they are on. Past
	 * `MAX_FIRST_SEEN_VALUES` the alert stops judging, and says why once.
	 */
	private judgeFirsts(
		alert: StoredLiveAlert,
		values: readonly string[],
		clock: LiveClock,
	): { notices: LiveNotice[]; halted: boolean } {
		const { now } = clock;
		if (alert.condition.kind !== "first_seen") return { notices: [], halted: false };
		const fresh: string[] = [];
		for (const value of values) {
			const known =
				this.sql
					.exec(
						"SELECT 1 AS one FROM live_firsts WHERE alert_id = ? AND value = ?",
						alert.id,
						value,
					)
					.toArray().length > 0;
			if (known) continue;
			this.sql.exec(
				"INSERT INTO live_firsts (alert_id, value, first_at, seeded) VALUES (?, ?, ?, 0)",
				alert.id,
				value,
				now,
			);
			fresh.push(value);
		}
		const known = this.firstSeenCount(alert) ?? 0;
		let next: StoredLiveAlert = { ...alert, last_value: known, last_judged_at: now };
		const notices: LiveNotice[] = [];
		if (known > MAX_FIRST_SEEN_VALUES) return { notices: this.halt(next, clock), halted: true };
		const snoozed = alert.snoozed_until !== null && alert.snoozed_until > now;
		if (fresh.length > 0 && alert.seeded_at !== null && !snoozed) {
			const told = this.tell(
				next,
				"firing",
				LIVE_ALERT_FIRING,
				{
					values: fresh.slice(0, 10),
					new_values: fresh.length,
					property: alert.condition.property,
					message: `${firstSeenText(alert.condition.property, fresh)}.`,
				},
				clock,
			);
			if (told) {
				notices.push(told);
				next = { ...next, last_notified_at: now };
			}
		}
		this.put(next);
		return { notices, halted: false };
	}

	/**
	 * A first-seen alert whose property has more values than a set keeps:
	 * it stops judging, errored, says why once, and is no longer matched.
	 */
	private halt(alert: StoredLiveAlert, clock: LiveClock): LiveNotice[] {
		if (alert.condition.kind !== "first_seen") return [];
		const halted = `\`${alert.condition.property}\` has more than ${MAX_FIRST_SEEN_VALUES.toLocaleString("en-US")} values, so a new one is not news: watch a property with fewer, or filter the event to fewer.`;
		return this.fail({ ...alert, halted }, halted, clock);
	}

	/** A failure as the lifecycle takes it, the alert written errored, and its notice where the streak starts. */
	private fail(alert: StoredLiveAlert, message: string, clock: LiveClock): LiveNotice[] {
		const outcome = evaluateLifecycleFailure(alert, { error_message: message }, livePolicy(alert));
		const next: StoredLiveAlert = {
			...alert,
			state: outcome.new_state as LiveState,
			consecutive_failures: outcome.consecutive_failures,
		};
		const notices: LiveNotice[] = [];
		if (outcome.notification === "error") {
			const told = this.tell(
				next,
				"errored",
				LIVE_ALERT_ERRORED,
				{ error_message: message },
				clock,
			);
			if (told) notices.push(told);
		}
		this.put(next);
		return notices;
	}

	/** What quiet hours and weekends read of an alert. */
	private quiet(alert: StoredLiveAlert, clock: LiveClock) {
		return {
			id: alert.id,
			schedule_restriction: alert.schedule_restriction,
			skip_weekend: alert.skip_weekend,
			timezone: clock.timezone,
		};
	}

	/**
	 * A notice written in the judging transaction, its internal event made:
	 * charged to the project's budget, or, past it, counted on the alert to
	 * be told as one summary; inside quiet hours, due at their end, else
	 * handed back to the Worker to send now and due to the alarm a minute on.
	 * The notice handed back, or null where it waits.
	 */
	private tell(
		alert: StoredLiveAlert,
		kind: "firing" | "resolved" | "errored" | "held",
		event: string,
		properties: Record<string, unknown>,
		clock: LiveClock,
	): LiveNotice | null {
		const { now } = clock;
		const budget = this.sql
			.exec<{ tokens: number; at: number }>("SELECT tokens, at FROM live_budget WHERE one = 1")
			.toArray()[0];
		const charged = chargeNotice(budget ?? null, now);
		this.writeBudget(charged.budget);
		if (!charged.admitted) {
			alert.held += 1;
			return null;
		}
		const id = crypto.randomUUID();
		const made: LiveNoticeEvent = {
			event,
			uuid: id,
			timestamp: new Date(now).toISOString(),
			properties: {
				alert_id: alert.id,
				alert_name: alert.name,
				watched_event: alert.event,
				condition_kind: alert.condition.kind,
				condition: conditionText(alert.event, alert.condition),
				state: kind === "resolved" ? "not_firing" : kind === "errored" ? "errored" : "firing",
				...properties,
				// Counted as stored, before the table commits it.
				provisional: true,
			},
		};
		const quiet = kind !== "errored" && quietAt(this.quiet(alert, clock), now);
		const due = quiet ? nextTellable(this.quiet(alert, clock), now) : now + LIVE_NOTICE_GRACE_MS;
		this.sql.exec(
			`INSERT INTO live_notices (id, alert_id, kind, event, at, attempts, next_at, sent_at)
			 VALUES (?, ?, ?, ?, ?, 0, ?, NULL)`,
			id,
			alert.id,
			kind,
			JSON.stringify(made),
			now,
			due,
		);
		return quiet ? null : { id, alert_id: alert.id, event: made };
	}

	private writeBudget(budget: LiveBudget): void {
		this.sql.exec(
			`INSERT INTO live_budget (one, tokens, at) VALUES (1, ?, ?)
			 ON CONFLICT (one) DO UPDATE SET tokens = excluded.tokens, at = excluded.at`,
			budget.tokens,
			budget.at,
		);
	}

	/**
	 * The notices held past the budget, told as one summary an alert once
	 * the bucket has a token again: written for the alarm to send.
	 */
	tellHeld(clock: LiveClock): void {
		this.transact(() => {
			const holding = this.sql
				.exec<LiveRow>("SELECT * FROM live_alerts WHERE held > 0 ORDER BY id")
				.toArray()
				.map(liveAlertOf);
			for (const alert of holding) {
				const held = alert.held;
				const next = { ...alert, held: 0 };
				this.tell(
					next,
					"held",
					LIVE_ALERT_FIRING,
					{
						held,
						message: `${held.toLocaleString("en-US")} more ${held === 1 ? "notice" : "notices"} from this alert were held: a project's live alerts tell ${LIVE_NOTICES_PER_HOUR} an hour at most.`,
					},
					clock,
				);
				// Past the budget still (`tell` counted it on `next`): held as it was, and the rest too.
				if (next.held > 0) break;
				this.put(next);
			}
		});
	}

	/** Notices the Worker sent: kept as the alert's record, no longer due. */
	noticesSent(ids: readonly string[], now: number): void {
		this.transact(() => {
			for (const id of ids) {
				this.sql.exec(
					"UPDATE live_notices SET sent_at = ?, next_at = NULL WHERE id = ? AND sent_at IS NULL",
					now,
					id,
				);
			}
		});
	}

	/**
	 * The notices due and not yet sent, at most `LIVE_NOTICES_A_DRAIN`, each
	 * handed to `send`: sent, kept as the record; not, tried again half a
	 * minute on, doubling to an hour. How many went.
	 */
	async drain(
		now: number,
		send: ((event: LiveNoticeEvent) => Promise<unknown>) | null,
	): Promise<number> {
		const due = this.sql
			.exec<{ id: string; event: string; attempts: number }>(
				`SELECT id, event, attempts FROM live_notices
				 WHERE sent_at IS NULL AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at LIMIT ?`,
				now,
				LIVE_NOTICES_A_DRAIN,
			)
			.toArray();
		let sent = 0;
		for (const row of due) {
			const attempts = row.attempts + 1;
			try {
				if (!send) throw new Error("no destinations' queue is bound");
				await send(parsed<LiveNoticeEvent>(row.event, null as never));
				this.sql.exec(
					"UPDATE live_notices SET sent_at = ?, next_at = NULL, attempts = ? WHERE id = ?",
					now,
					attempts,
					row.id,
				);
				sent++;
			} catch (error) {
				console.error(
					"a live alert's notice not queued; tried again later",
					error instanceof Error ? error.message : "error",
				);
				this.sql.exec(
					"UPDATE live_notices SET attempts = ?, next_at = ? WHERE id = ?",
					attempts,
					liveRetryAt(attempts, now),
					row.id,
				);
			}
		}
		return sent;
	}

	// ---- The minute alarm, readings of the table, upkeep (API.md §5.29) ------------

	/** Enabled alerts still judging. */
	private judging(): StoredLiveAlert[] {
		return this.sql
			.exec<LiveRow>("SELECT * FROM live_alerts WHERE enabled = 1 AND halted IS NULL ORDER BY id")
			.toArray()
			.map(liveAlertOf);
	}

	/**
	 * The alerts the alarm judges each minute: a stop with its expected rate
	 * read, and a count, a spike or a stop that is firing, whose window may
	 * slide past what made it fire.
	 */
	private byTheMinute(): StoredLiveAlert[] {
		return this.judging().filter((alert) =>
			alert.condition.kind === "stopped"
				? alert.expected !== null || isFiring(alert)
				: alert.condition.kind !== "first_seen" && isFiring(alert),
		);
	}

	/**
	 * The minute's judging, on the alarm: each alert `byTheMinute` names
	 * judged at `clock.now`. What it tells is due at once, the alarm's to
	 * send, no Worker having asked.
	 */
	judgeMinute(clock: LiveClock): LiveNotice[] {
		return this.transact(() => {
			const notices: LiveNotice[] = [];
			for (const alert of this.byTheMinute()) notices.push(...this.judge(alert, clock));
			this.dueNow(notices, clock.now);
			return notices;
		});
	}

	/** Notices no Worker will send, due now for the alarm's drain. */
	private dueNow(notices: readonly LiveNotice[], now: number): void {
		for (const notice of notices)
			this.sql.exec("UPDATE live_notices SET next_at = ? WHERE id = ?", now, notice.id);
	}

	/** Whether anything is kept that upkeep prunes. */
	private keeps(): boolean {
		return (
			this.sql
				.exec(
					`SELECT 1 AS one WHERE EXISTS (SELECT 1 FROM live_alerts) OR EXISTS (SELECT 1 FROM live_seen)
					 OR EXISTS (SELECT 1 FROM live_notices)`,
				)
				.toArray().length > 0
		);
	}

	/**
	 * What is past keeping, pruned: minutes past 120, hours past 48, events
	 * counted more than two hours ago or past the newest 50,000, and notices
	 * past a week, sent or not.
	 */
	upkeep(now: number): void {
		this.transact(() => {
			this.sql.exec(
				"DELETE FROM live_buckets WHERE minute < ?",
				minuteOf(now) - (LIVE_MINUTES_KEPT - 1) * MINUTE_MS,
			);
			this.sql.exec(
				"DELETE FROM live_hours WHERE hour < ?",
				Math.floor(now / HOUR_MS) * HOUR_MS - (LIVE_HOURS_KEPT - 1) * HOUR_MS,
			);
			this.sql.exec("DELETE FROM live_seen WHERE at < ?", now - LIVE_SEEN_KEPT_MS);
			const newest = this.sql
				.exec<{ at: number }>(
					"SELECT at FROM live_seen ORDER BY at DESC LIMIT 1 OFFSET ?",
					LIVE_SEEN_MOST - 1,
				)
				.toArray()[0];
			if (newest) this.sql.exec("DELETE FROM live_seen WHERE at < ?", newest.at);
			this.sql.exec("DELETE FROM live_notices WHERE at < ?", now - LIVE_NOTICES_KEPT_MS);
			this.sql.exec("DELETE FROM live_drift WHERE hour < ?", now - LIVE_DRIFT_KEPT_MS);
		});
	}

	// ---- Held to the committed table, hourly (API.md §5.29) --------------------------

	/**
	 * The alerts an hour is held to the table for: each enabled one still
	 * judging that watched the whole hour, its count of the hour by arrival
	 * (0 where it counted none). An alert made, enabled or changed within the
	 * hour counted only part of it, and is not held to it.
	 */
	hourTargets(hour: number): LiveHourTarget[] {
		return this.judging()
			.filter((alert) => alert.observing_since <= hour)
			.map((alert) => ({
				id: alert.id,
				name: alert.name,
				event: alert.event,
				filters: alert.filters,
				live:
					this.sql
						.exec<{ count: number }>(
							"SELECT count FROM live_hours WHERE alert_id = ? AND hour = ?",
							alert.id,
							hour,
						)
						.toArray()[0]?.count ?? 0,
			}));
	}

	/**
	 * An hour's checks written, each alert's what it counted and what the
	 * table holds, or why the table could not be read for it; an alert gone
	 * since is passed over. Kept a week.
	 */
	recordDrift(
		hour: number,
		checked: ReadonlyArray<Pick<LiveDriftHour, "live" | "stored" | "error"> & { alert_id: string }>,
		now: number,
	): void {
		this.transact(() => {
			for (const one of checked) {
				if (!this.row(one.alert_id)) continue;
				this.sql.exec(
					`INSERT INTO live_drift (alert_id, hour, live, stored, error, at) VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT (alert_id, hour) DO UPDATE SET live = excluded.live, stored = excluded.stored,
						error = excluded.error, at = excluded.at`,
					one.alert_id,
					hour,
					one.live,
					one.stored,
					one.error,
					now,
				);
			}
		});
	}

	/**
	 * The alerts whose count of the newest hour held to the table differed
	 * from the table's by more than `LIVE_DRIFT_NOTICE_SHARE`: told until a
	 * later hour is checked, then that hour's.
	 */
	drifted(): LiveDrifted[] {
		const rows = this.sql
			.exec<{ alert_id: string; name: string; hour: number; live: number; stored: number }>(
				`SELECT d.alert_id, a.name, d.hour, d.live, d.stored FROM live_drift d
				 JOIN live_alerts a ON a.id = d.alert_id
				 WHERE d.hour = (SELECT max(hour) FROM live_drift) AND d.stored IS NOT NULL
				 ORDER BY d.alert_id`,
			)
			.toArray();
		return rows.flatMap((row) => {
			const share = driftShare(row.live, row.stored);
			return share > LIVE_DRIFT_NOTICE_SHARE ? [{ ...row, share }] : [];
		});
	}

	/** When an alert's reading of the table was started and has not reported back: its job's time. */
	private seedStarted(id: string): number | null {
		return (
			this.sql
				.exec<{ at: number }>("SELECT at FROM alert_jobs WHERE name = ?", `live_seed:${id}`)
				.toArray()[0]?.at ?? null
		);
	}

	/**
	 * When an alert next reads the table: at once where it never has (made,
	 * enabled, its condition changed), a day after it last did, and an hour
	 * after a reading was started that failed or never reported back.
	 */
	private seedDue(alert: StoredLiveAlert): number | null {
		if (!seedsFromTable(alert.condition)) return null;
		const started = this.seedStarted(alert.id);
		const due = alert.seeded_at === null ? 0 : alert.seeded_at + LIVE_SEED_EVERY_MS;
		return Math.max(due, started === null ? 0 : started + LIVE_SEED_RETRY_MS);
	}

	private nextSeed(now: number): number | null {
		let next: number | null = null;
		for (const alert of this.judging()) {
			const due = this.seedDue(alert);
			if (due !== null) next = Math.min(next ?? Number.POSITIVE_INFINITY, Math.max(due, now));
		}
		return next;
	}

	/**
	 * The readings of the table due now, each marked started so the next
	 * alarm starts none of them again within the hour: one an alert, the
	 * Workflow instance's id its own. None where readings cannot be started.
	 */
	prepareSeeds(now: number, bound: boolean): LiveSeedStart[] {
		if (!bound) return [];
		return this.transact(() => {
			const starts: LiveSeedStart[] = [];
			for (const alert of this.judging()) {
				const due = this.seedDue(alert);
				if (due === null || due > now) continue;
				this.sql.exec(
					"INSERT INTO alert_jobs (name, at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET at = excluded.at",
					`live_seed:${alert.id}`,
					now,
				);
				starts.push({ alertId: alert.id, instance: `live-${alert.id}-${now}`, due });
			}
			return starts;
		});
	}

	/** A reading its Workflow would not start, tried again a minute on. */
	seedNotStarted(id: string, now: number): void {
		this.sql.exec(
			"UPDATE alert_jobs SET at = ? WHERE name = ?",
			now - LIVE_SEED_RETRY_MS + MINUTE_MS,
			`live_seed:${id}`,
		);
	}

	/** What a reading needs of its alert, or null where it reads nothing now: gone, off, halted. */
	seedContext(id: string): LiveSeedContext | null {
		const alert = this.row(id);
		if (!alert || !alert.enabled || alert.halted !== null || !seedsFromTable(alert.condition))
			return null;
		return {
			alert: {
				id: alert.id,
				event: alert.event,
				filters: alert.filters,
				condition: alert.condition,
				observing_since: alert.observing_since,
			},
		};
	}

	/**
	 * A reading of the table written, where its alert is still the watching
	 * it was read for: a first-seen alert's values known (halted past what a
	 * set keeps), a stop's expected rate kept, an alert errored by an earlier
	 * failure judging again; or its failure, the alert errored and told once,
	 * tried again in an hour. What it tells is due at once.
	 */
	recordSeed(
		id: string,
		observingSince: number,
		seeding: LiveSeeding,
		clock: LiveClock,
	): LiveObserved {
		return this.transact(() => {
			const { now } = clock;
			const alert = this.row(id);
			if (!alert || alert.observing_since !== observingSince || alert.halted !== null)
				return { notices: [], republish: false };
			if ("error" in seeding) {
				const notices = this.fail({ ...alert, seed_error: seeding.error }, seeding.error, clock);
				this.dueNow(notices, now);
				return { notices, republish: false };
			}
			this.sql.exec("DELETE FROM alert_jobs WHERE name = ?", `live_seed:${id}`);
			let next: StoredLiveAlert = {
				...alert,
				seeded_at: now,
				seed_error: null,
				...(alert.state === "errored"
					? { state: "not_firing" as const, consecutive_failures: 0 }
					: {}),
			};
			const seed = seeding.seed;
			if (seed.kind === "stopped") {
				this.put({ ...next, expected: seed.expected });
				return { notices: [], republish: false };
			}
			for (const value of seed.values) {
				this.sql.exec(
					`INSERT INTO live_firsts (alert_id, value, first_at, seeded) VALUES (?, ?, ?, 1)
					 ON CONFLICT (alert_id, value) DO UPDATE SET seeded = 1`,
					id,
					value,
					now,
				);
			}
			const known = this.firstSeenCount(next) ?? 0;
			next = { ...next, last_value: known };
			if (seed.more || known > MAX_FIRST_SEEN_VALUES) {
				const notices = this.halt(next, clock);
				this.dueNow(notices, now);
				return { notices, republish: true };
			}
			this.put(next);
			return { notices: [], republish: false };
		});
	}

	/** Whether any live alert stands: the alarm has nothing of theirs to do otherwise. */
	any(): boolean {
		return (
			(this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM live_alerts").toArray()[0]?.n ?? 0) >
			0
		);
	}
}

/** Whether an alert is in a firing: firing, or on its way to resolving. */
const isFiring = (alert: StoredLiveAlert): boolean =>
	alert.state === "firing" || alert.state === "pending_resolve";

/** The deployment's live alert settings from its variables. */
export function liveSettingsOf(env: { LIVE_ALERTS_MAX?: string | number }): LiveSettings {
	const n = Number(env.LIVE_ALERTS_MAX ?? DEFAULT_MAX_LIVE_ALERTS);
	return {
		maxLive: Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_LIVE_ALERTS,
	};
}

export type { LiveCondition, LiveDefinition, LiveFilters, LiveSpec } from "@plovent/alerts";
// What the API reads a live alert's request with (`@plovent/alerts`' `live.ts`), through this package.
export {
	conditionText,
	DEFAULT_RENOTIFY_MINUTES,
	expectedIn,
	LIVE_INTERVAL,
	liveDestinationFilters,
	LiveSpecError,
	MAX_RENOTIFY_MINUTES,
	readLiveSpec,
} from "@plovent/alerts";

/** Whether an interval names a live alert. */
export const isLiveInterval = (interval: unknown): boolean => interval === LIVE_INTERVAL;
