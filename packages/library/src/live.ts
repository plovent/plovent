/**
 * Live alerts (API.md §5.29, "Live alerts"), kept in the project's library
 * object beside its insight alerts: each the event it watches, its filters
 * as written and as compiled, its condition (`@plovent/alerts`' `live.ts`),
 * the settings it shares with other alerts — snooze, quiet hours, weekends —
 * and its state. Their own tables, since a live alert watches no insight.
 *
 * What it is judged on is kept here too, by arrival: a minute's count and
 * its visitors, an hour's count, the values a first-seen alert has seen, the
 * events already counted, and the notices it told, which are its outbox
 * until a destination takes them.
 *
 * What the edge matches events to is published from here, on every change,
 * to the flags object's definitions copy (`definitions()`).
 */

import {
	type AlertState,
	type LiveCondition,
	type LiveDefinition,
	type LiveFilters,
	LIVE_INTERVAL,
	MAX_LIVE_ALERTS,
	PERSONAL_TAGS,
	type ScheduleRestriction,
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
}

/** `LIVE_ALERTS_MAX` unless set. */
export const DEFAULT_MAX_LIVE_ALERTS = MAX_LIVE_ALERTS;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** The minutes a live alert keeps: two hours. */
export const LIVE_MINUTES_KEPT = 120;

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
		return { alert, buckets, first_seen_count: this.firstSeenCount(alert) };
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

	/** When the alarm should next wake for live alerts: a minute on while publishing has failed. Null for nothing. */
	nextAlarm(now: number): number | null {
		const times: number[] = [];
		if (this.unpublished()) times.push(now + MINUTE_MS);
		return times.length > 0 ? Math.min(...times) : null;
	}

	/** Whether any live alert stands: the alarm has nothing of theirs to do otherwise. */
	any(): boolean {
		return (
			(this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM live_alerts").toArray()[0]?.n ?? 0) >
			0
		);
	}
}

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
	DEFAULT_RENOTIFY_MINUTES,
	LIVE_INTERVAL,
	liveDestinationFilters,
	LiveSpecError,
	MAX_RENOTIFY_MINUTES,
	readLiveSpec,
} from "@plovent/alerts";

/** Whether an interval names a live alert. */
export const isLiveInterval = (interval: unknown): boolean => interval === LIVE_INTERVAL;
