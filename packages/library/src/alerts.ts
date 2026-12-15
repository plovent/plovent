/**
 * Insight alerts (API.md §5.29): PostHog's `AlertConfiguration`, its
 * `Threshold` and its `AlertCheck`s (`products/alerts/backend/models/alert.py`
 * at `6e7cc9f`), kept in the project's library object beside the insights
 * they watch, so that what PostHog does under its insight lock is one
 * transaction here: an alert made or changed against its insight as it is,
 * an insight's deletion taking its alerts with it, a check written only
 * while the alert and its insight are as the check read them.
 *
 * Writes are checked as PostHog's serializer's `create` and `update` check
 * them (`products/alerts/backend/presentation/views/alert.py`): the request's
 * fields by the API, before; against the insight, here. State is written
 * only by `@plovent/alerts`' state machine, as PostHog's semgrep rule has it.
 *
 * The object's alarm is the schedule: due alerts are prepared as PostHog's
 * `prepare_alert` prepares them — a weekend skipped, quiet hours waited out,
 * a snooze kept or ended, late data waited for — then each is checked by a
 * Workflow instance, which reads the alert back, asks its insight's question
 * and records the check here. Checks are kept 14 days.
 */

import {
	ALERT_CHECK_RETENTION_DAYS,
	ALERTS_NOT_SUPPORTED,
	type AlertCalculationInterval,
	type AlertCheckRecord,
	type AlertEvaluationResult,
	type AlertState,
	addAlertCheck,
	applyDisable,
	applyEnable,
	applyInvalidConfiguration,
	applySnooze,
	applyThresholdChange,
	applyUnsnooze,
	CALCULATION_INTERVAL_ORDER,
	type CheckCost,
	type CheckError,
	type CheckOutcome,
	type DetectorConfigFields,
	firingEventProperties,
	INSIGHT_ALERT_FIRING_EVENT,
	insightFacts,
	isBlockedAt,
	lateDataHold,
	nextCheckAtAfterScheduleRestrictionChange,
	nextCheckTime,
	pythonIsoformat,
	type ScheduleRestriction,
	shouldDefaultCheckOngoingInterval,
	skipBecauseOfWeekend,
	snapToScheduleRestriction,
	type TargetsNotified,
	THRESHOLD_BOUNDS_REQUIRED_MESSAGE,
	validateAlertConfig,
	validateEvaluationDelay,
	type ActiveAlertDestination,
	deliveryReceipts,
	recordAlertDelivery,
	type AlertSchedule,
} from "@plovent/alerts";
import { inParts, rowBytes, SQL_LIMITS, uuidT } from "@plovent/schema";
import type { InsightsState } from "./insights.ts";
import { marks, parsed, type Sql, type Transact } from "./sql.ts";

/** The alerts' tables, as their migration makes them. Times are epoch ms, JSON is text. */
export const ALERT_TABLES: readonly string[] = [
	`CREATE TABLE alerts (
		id TEXT PRIMARY KEY,
		insight_id INTEGER NOT NULL,
		name TEXT NOT NULL DEFAULT '',
		created_by TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		enabled INTEGER NOT NULL DEFAULT 1,
		state TEXT NOT NULL DEFAULT 'Not firing',
		condition TEXT NOT NULL,
		config TEXT NOT NULL,
		threshold TEXT,
		detector_config TEXT,
		calculation_interval TEXT NOT NULL DEFAULT 'daily',
		evaluation_delay_intervals INTEGER NOT NULL DEFAULT 0,
		skip_weekend INTEGER,
		schedule_restriction TEXT,
		schedule_start_time TEXT,
		snoozed_until INTEGER,
		next_check_at INTEGER,
		last_checked_at INTEGER,
		last_notified_at INTEGER,
		in_flight TEXT,
		in_flight_until INTEGER,
		held_until INTEGER
	)`,
	"CREATE INDEX alerts_by_insight ON alerts (insight_id)",
	`CREATE TABLE alert_checks (
		id TEXT PRIMARY KEY,
		alert_id TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		calculated_value REAL,
		condition TEXT,
		state TEXT NOT NULL,
		error TEXT,
		targets_notified TEXT NOT NULL DEFAULT '{}',
		anomaly_scores TEXT,
		triggered_points TEXT,
		triggered_dates TEXT,
		interval TEXT,
		triggered_metadata TEXT,
		notification_sent_at INTEGER,
		notification TEXT,
		instance TEXT UNIQUE
	)`,
	"CREATE INDEX alert_checks_by_alert ON alert_checks (alert_id, created_at)",
	"CREATE TABLE alert_test_deliveries (at INTEGER NOT NULL)",
	"CREATE TABLE alert_jobs (name TEXT PRIMARY KEY, at INTEGER NOT NULL)",
];

/**
 * What alert checks read (API.md §5.29, §3.9), migration 8's: each check's
 * bytes and dollars, where it asked anything, and the project's reads a UTC
 * day, every kind of alert's, which `ALERTS_DAILY_BYTES` holds them to.
 */
export const ALERT_COST_TABLES: readonly string[] = [
	"ALTER TABLE alert_checks ADD COLUMN scanned_bytes INTEGER",
	"ALTER TABLE alert_checks ADD COLUMN cost_usd REAL",
	"CREATE TABLE alert_reads (day INTEGER PRIMARY KEY, bytes INTEGER NOT NULL)",
];

/** An alert's own threshold row, as PostHog keeps `Threshold`. */
export interface StoredThreshold {
	id: string;
	/** Epoch ms. */
	created_at: number;
	name: string;
	/** `InsightThreshold`: `{type, bounds}`. */
	configuration: Record<string, unknown>;
}

export interface StoredAlert {
	/** UUIDT, as PostHog's. */
	id: string;
	insight_id: number;
	name: string;
	/** The token's id, or `oauth:<id>`. */
	created_by: string;
	/**
	 * Whether a limited credential made it (API.md §5.45): theirs to change
	 * then, where one a person made is asked of a person.
	 */
	agent_made: boolean;
	created_at: number;
	enabled: boolean;
	state: AlertState;
	condition: Record<string, unknown>;
	config: Record<string, unknown>;
	threshold: StoredThreshold | null;
	detector_config: Record<string, unknown> | null;
	calculation_interval: string;
	evaluation_delay_intervals: number;
	skip_weekend: boolean | null;
	schedule_restriction: ScheduleRestriction | null;
	schedule_start_time: string | null;
	snoozed_until: number | null;
	/** When it is next due; null before its first check, which makes it due at once. */
	next_check_at: number | null;
	last_checked_at: number | null;
	last_notified_at: number | null;
	/**
	 * When the firing it is in began: the check that found it breached while it
	 * was not firing. Kept while it fires, and through an error, which ends no
	 * firing; null otherwise, and for a firing begun before this was kept
	 * (migration 21). What a guardrail naming it reads (API.md §5.45), where
	 * `last_notified_at` moves only when a destination takes a notification.
	 */
	firing_started_at?: number | null;
	/** The Workflow instance checking it, and until when it may: never two at once. */
	in_flight: string | null;
	in_flight_until: number | null;
	/** Until when a due check waits for late data: when the alarm wakes for it. */
	held_until: number | null;
}

/** A check, as kept. */
export interface StoredAlertCheck extends Omit<AlertCheckRecord, "notification_sent_at"> {
	id: string;
	alert_id: string;
	created_at: number;
	notification_sent_at: number | null;
	/** What it read, and Basin SQL's bill for that; null where it asked nothing. */
	scanned_bytes: number | null;
	cost_usd: number | null;
}

/** What a check announces to the alert's destinations, kept with it until they take it. */
export interface AlertEvent {
	event: string;
	properties: Record<string, unknown>;
}

/** The insight beside each alert: what the API answers and filters by. */
export interface AlertInsight {
	id: number;
	short_id: string;
	name: string | null;
	derived_name: string | null;
	question: Record<string, unknown>;
	tags: string[];
	deleted: boolean;
}

/** An alert as the API answers it: its insight, its checks, its last value. */
export interface AlertView {
	alert: StoredAlert;
	insight: AlertInsight;
	/** A read's checks, or a list's that marked points; none as a write answers. */
	checks?: StoredAlertCheck[];
	/** Only for one alert read with its checks: how many the dates select. */
	checks_total?: number;
	/** The newest check's value. */
	last_value: number | null;
}

/** Why a write was refused: a status, the API's code, PostHog's words, and the field at fault. */
export interface AlertRefusal {
	status: 400 | 403 | 404 | 409 | 429;
	code: string;
	detail: string;
	attr?: string;
	/** When it would be taken, epoch ms, where waiting is the answer: agents' daily makes. */
	retry_at?: number;
}

/**
 * What limited credentials' alerts are held to (API.md §5.29, §5.45): the
 * project's `agent_writes`, below the deployment's caps, which are
 * everyone's. Counted here, in the write's own transaction, so two at once
 * cannot both pass.
 */
export interface AgentAlertCaps {
	/** Alerts limited credentials made in the last 24 hours that still stand, at most. */
	per_day: number;
	/** Enabled real-time alerts limited credentials made, at most. */
	real_time: number;
	/** Enabled live alerts limited credentials made, at most: `agent_writes.live_alerts`. */
	live?: number;
}

export type AlertOutcome = { alert: AlertView } | { refused: AlertRefusal };

/** The deployment's settings alerts are kept with. */
export interface AlertSettings {
	/** The project's time zone, an IANA name: schedules, weekends and quiet hours are its. */
	timezone: string;
	weekStart: "sunday" | "monday";
	/** The most alerts a project keeps. */
	maxAlerts: number;
	/** The most enabled real-time alerts. */
	maxRealTimeAlerts: number;
	/** The most the project's alert checks read a UTC day, every kind's: `ALERTS_DAILY_BYTES`. */
	dailyBytes?: number;
}

export const DEFAULT_MAX_ALERTS = 200;
export const DEFAULT_MAX_REAL_TIME_ALERTS = 10;
/** `ALERTS_DAILY_BYTES` unless set: 100 GB a UTC day, as views' `MODELING_DAILY_BYTES`. */
export const DEFAULT_ALERTS_DAILY_BYTES = 100_000_000_000;

/** A new alert's threshold, as sent. */
export interface ThresholdInput {
	name?: string;
	configuration?: Record<string, unknown>;
}

/** A new alert, its fields read by the API. */
export interface NewAlert {
	by: string;
	/** A limited credential's (`agent_made`). */
	agent?: boolean;
	/** A limited credential's limits, where it is one's. */
	agent_caps?: AgentAlertCaps;
	now: number;
	insight: number;
	name: string;
	enabled: boolean;
	condition: unknown;
	config: unknown;
	threshold: ThresholdInput | null;
	detector_config: Record<string, unknown> | null;
	calculation_interval: string;
	evaluation_delay_intervals: number;
	skip_weekend: boolean | null;
	schedule_restriction: ScheduleRestriction | null;
	schedule_start_time: string | null;
	snoozed_until: number | null;
	/** Checked whole, as it would be kept, and not kept: what a write is priced on first. */
	dry?: boolean;
}

/**
 * A change to an alert: what is sent, each field read by the API. `threshold`
 * `{}` removes it; `snoozed_until` null unsnoozes.
 */
export interface AlertChange {
	by: string;
	now: number;
	/** A limited credential's limits, where it is one's: held where the alert is limited credentials'. */
	agent_caps?: AgentAlertCaps;
	/** Checked whole, as it would be kept, and not kept. */
	dry?: boolean;
	insight?: number;
	name?: string;
	enabled?: boolean;
	condition?: unknown;
	config?: unknown;
	threshold?: ThresholdInput;
	detector_config?: Record<string, unknown> | null;
	calculation_interval?: string;
	evaluation_delay_intervals?: number;
	skip_weekend?: boolean | null;
	schedule_restriction?: ScheduleRestriction | null;
	schedule_start_time?: string | null;
	snoozed_until?: number | null;
}

/** Which alerts a list asks for: every one of these holds. Newest first. */
export interface AlertFilter {
	insight_id?: number;
	/** Its insight has this tag, as `tagify` keeps tags. */
	insight_tag?: string;
	has_detector?: boolean;
	created_by?: string;
}

/** Which of an alert's checks a read asks for, PostHog's `checks_*` parameters, read. */
export interface ChecksQuery {
	/** Epoch ms, inclusive. */
	from?: number;
	to?: number;
	limit: number;
	offset: number;
}

/** A check started by the alarm. */
export interface StartedCheck {
	alertId: string;
	/** The Workflow instance's id: the alert, and when the check started. */
	instance: string;
	/** When it was due. */
	due: number;
}

/** What a check reads back of its alert and insight, with the fingerprint it is recorded against. */
export interface AlertCheckContext {
	alert: {
		id: string;
		name: string;
		state: AlertState;
		condition: unknown;
		config: unknown;
		threshold: unknown;
		detector_config: unknown;
		evaluation_delay_intervals: number;
		calculation_interval: string;
		last_checked_at: number | null;
	};
	insight: { id: number; short_id: string; name: string | null; question: Record<string, unknown> };
	/** Everything the evaluation reads, hashed: a check is recorded only while it holds. */
	fingerprint: string;
	timezone: string;
	/** The project's daily budget for alert checks, and what they have read today. */
	budget: { daily: number; spent: number; resets: number };
}

/** What recording a check did: the check, or nothing where the alert changed while it was checked. */
export interface RecordedCheck {
	check: { id: string; state: AlertState } | null;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * How long a check may run, PostHog's budgets added up — prepare, evaluate and
 * notify, its workflow's execution timeout — which every try of every step
 * fits (`alert-checks.ts`): the time an alert is in flight.
 */
export const CHECK_BUDGET_MS = 19 * MINUTE_MS;
export const REAL_TIME_CHECK_BUDGET_MS = 10 * MINUTE_MS;
/** How long after a Workflow would not start one is tried again. */
const START_RETRY_MS = MINUTE_MS;
/** PostHog's test delivery throttle: 10 a minute a project. */
export const TEST_DELIVERIES_PER_MINUTE = 10;
/** The most an errored event's message carries. */
const MAX_ERROR_MESSAGE = 1000;

/**
 * The most characters a check keeps of any one of its texts — a line's label
 * in its breaches and breaching rows, a date, an error's message and
 * traceback — where together they would pass what its row holds
 * (`SQL_LIMITS.rowBytes`) with room for what it gains after, its receipts.
 * PostHog keeps them whole, in Postgres; a label is a breakdown's value,
 * which can be any length. 10,000, as PostHog cuts a line of a function's
 * logs (`MAX_LOG_LENGTH`, `nodejs/src/cdp/utils.ts` at `019dfc5109`). A check
 * holds a few points at most, five breaches and five rows, so cut so, it
 * fits.
 */
const MAX_CHECK_TEXT = 10_000;
const CHECK_ROOM = 16_000;

/** Every string in `value` cut to `MAX_CHECK_TEXT` characters, `...` among them, a surrogate pair kept whole or not at all. */
function cutTexts<T>(value: T): T {
	if (typeof value === "string") {
		if (value.length <= MAX_CHECK_TEXT) return value;
		let end = MAX_CHECK_TEXT - 3;
		if ((value.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
		return `${value.slice(0, end)}...` as T;
	}
	if (Array.isArray(value)) return value.map(cutTexts) as T;
	if (typeof value === "object" && value !== null)
		return Object.fromEntries(
			Object.entries(value).map(([key, field]) => [key, cutTexts(field)]),
		) as T;
	return value;
}

interface AlertRow extends Record<string, SqlStorageValue> {
	id: string;
	insight_id: number;
	name: string;
	created_by: string;
	agent_made: number;
	created_at: number;
	enabled: number;
	state: string;
	condition: string;
	config: string;
	threshold: string | null;
	detector_config: string | null;
	calculation_interval: string;
	evaluation_delay_intervals: number;
	skip_weekend: number | null;
	schedule_restriction: string | null;
	schedule_start_time: string | null;
	snoozed_until: number | null;
	next_check_at: number | null;
	last_checked_at: number | null;
	last_notified_at: number | null;
	firing_started_at: number | null;
	in_flight: string | null;
	in_flight_until: number | null;
	held_until: number | null;
}

interface CheckRow extends Record<string, SqlStorageValue> {
	id: string;
	alert_id: string;
	created_at: number;
	calculated_value: number | null;
	condition: string | null;
	state: string;
	error: string | null;
	targets_notified: string;
	anomaly_scores: string | null;
	triggered_points: string | null;
	triggered_dates: string | null;
	interval: string | null;
	triggered_metadata: string | null;
	notification_sent_at: number | null;
	notification: string | null;
	instance: string | null;
	scanned_bytes: number | null;
	cost_usd: number | null;
}

const alertOf = (row: AlertRow): StoredAlert => ({
	id: row.id,
	insight_id: row.insight_id,
	name: row.name,
	created_by: row.created_by,
	agent_made: row.agent_made === 1,
	created_at: row.created_at,
	enabled: row.enabled === 1,
	state: row.state as AlertState,
	condition: parsed(row.condition, {}),
	config: parsed(row.config, {}),
	threshold: parsed(row.threshold, null),
	detector_config: parsed(row.detector_config, null),
	calculation_interval: row.calculation_interval,
	evaluation_delay_intervals: row.evaluation_delay_intervals,
	skip_weekend: row.skip_weekend === null ? null : row.skip_weekend === 1,
	schedule_restriction: parsed(row.schedule_restriction, null),
	schedule_start_time: row.schedule_start_time,
	snoozed_until: row.snoozed_until,
	next_check_at: row.next_check_at,
	last_checked_at: row.last_checked_at,
	last_notified_at: row.last_notified_at,
	firing_started_at: row.firing_started_at ?? null,
	in_flight: row.in_flight,
	in_flight_until: row.in_flight_until,
	held_until: row.held_until,
});

const checkOf = (row: CheckRow): StoredAlertCheck => ({
	id: row.id,
	alert_id: row.alert_id,
	created_at: row.created_at,
	calculated_value: row.calculated_value,
	condition: parsed(row.condition, {}) as StoredAlertCheck["condition"],
	state: row.state as AlertState,
	error: parsed(row.error, null),
	targets_notified: parsed<TargetsNotified>(row.targets_notified, {}),
	anomaly_scores: parsed(row.anomaly_scores, null),
	triggered_points: parsed(row.triggered_points, null),
	triggered_dates: parsed(row.triggered_dates, null),
	interval: row.interval,
	triggered_metadata: parsed(row.triggered_metadata, null),
	notification_sent_at: row.notification_sent_at,
	scanned_bytes: row.scanned_bytes ?? null,
	cost_usd: row.cost_usd ?? null,
});

const json = (value: unknown): string | null => (value === null ? null : JSON.stringify(value));

/** JSON with every object's keys sorted, as Python's `json.dumps(…, sort_keys=True)`. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.filter((key) => record[key] !== undefined)
			.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

/** FNV-1a, 64 bits, over a text's UTF-16 units: a change's fingerprint, not a secret's. */
function fnv1a(text: string): string {
	let hash = 0xcbf29ce484222325n;
	for (let i = 0; i < text.length; i++) {
		hash ^= BigInt(text.charCodeAt(i));
		hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
	}
	return hash.toString(16).padStart(16, "0");
}

/**
 * Everything a check reads, PostHog's `_evaluation_fingerprint`: the
 * alert's evaluated fields and schedule, its insight's name, question and
 * deletion, and its threshold.
 */
export function evaluationFingerprint(alert: StoredAlert, insight: AlertInsight): string {
	return fnv1a(
		canonical([
			alert.enabled,
			alert.insight_id,
			alert.created_by,
			alert.condition,
			alert.config,
			alert.detector_config,
			alert.evaluation_delay_intervals,
			alert.threshold?.id ?? null,
			alert.calculation_interval,
			alert.next_check_at,
			alert.skip_weekend,
			alert.schedule_start_time,
			alert.schedule_restriction,
			alert.snoozed_until,
			insight.name,
			insight.question,
			insight.deleted,
			alert.threshold?.configuration ?? null,
		]),
	);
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

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Where an alert's cadence puts it among those due: PostHog's `calculation_interval_to_order`. */
const cadenceOrder = (interval: string): number =>
	CALCULATION_INTERVAL_ORDER[interval as AlertCalculationInterval] ?? 9;

/** What the schedule reads of an alert. */
const scheduleOf = (alert: StoredAlert, timezone: string): AlertSchedule => ({
	id: alert.id,
	calculation_interval: alert.calculation_interval,
	next_check_at: alert.next_check_at,
	schedule_start_time: alert.schedule_start_time,
	schedule_restriction: alert.schedule_restriction,
	skip_weekend: alert.skip_weekend,
	timezone,
});

/** The alerts, their checks, and the schedule, over the object's SQL. */
export class AlertBook {
	private readonly sql: Sql;
	private readonly transact: Transact;
	private readonly insights: InsightsState;

	constructor(sql: Sql, transact: Transact, insights: InsightsState) {
		this.sql = sql;
		this.transact = transact;
		this.insights = insights;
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

	private row(id: string): StoredAlert | null {
		const row = this.sql.exec<AlertRow>("SELECT * FROM alerts WHERE id = ?", id).toArray()[0];
		return row ? alertOf(row) : null;
	}

	private insightOf(id: number): AlertInsight | null {
		const insight = this.insights.byId(id, true);
		if (!insight) return null;
		return {
			id: insight.id,
			short_id: insight.short_id,
			name: insight.name,
			derived_name: insight.derived_name,
			question: insight.question,
			tags: insight.tags,
			deleted: insight.deleted,
		};
	}

	private put(alert: StoredAlert): void {
		this.sql.exec(
			`INSERT INTO alerts (id, insight_id, name, created_by, agent_made, created_at, enabled, state, condition,
				config, threshold, detector_config, calculation_interval, evaluation_delay_intervals, skip_weekend,
				schedule_restriction, schedule_start_time, snoozed_until, next_check_at, last_checked_at,
				last_notified_at, firing_started_at, in_flight, in_flight_until, held_until)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET insight_id = excluded.insight_id, name = excluded.name,
				enabled = excluded.enabled, state = excluded.state, condition = excluded.condition,
				config = excluded.config, threshold = excluded.threshold, detector_config = excluded.detector_config,
				calculation_interval = excluded.calculation_interval,
				evaluation_delay_intervals = excluded.evaluation_delay_intervals, skip_weekend = excluded.skip_weekend,
				schedule_restriction = excluded.schedule_restriction,
				schedule_start_time = excluded.schedule_start_time, snoozed_until = excluded.snoozed_until,
				next_check_at = excluded.next_check_at, last_checked_at = excluded.last_checked_at,
				last_notified_at = excluded.last_notified_at,
				firing_started_at = excluded.firing_started_at, in_flight = excluded.in_flight,
				in_flight_until = excluded.in_flight_until, held_until = excluded.held_until`,
			alert.id,
			alert.insight_id,
			alert.name,
			alert.created_by,
			alert.agent_made ? 1 : 0,
			alert.created_at,
			alert.enabled ? 1 : 0,
			alert.state,
			JSON.stringify(alert.condition),
			JSON.stringify(alert.config),
			json(alert.threshold),
			json(alert.detector_config),
			alert.calculation_interval,
			alert.evaluation_delay_intervals,
			alert.skip_weekend === null ? null : alert.skip_weekend ? 1 : 0,
			json(alert.schedule_restriction),
			alert.schedule_start_time,
			alert.snoozed_until,
			alert.next_check_at,
			alert.last_checked_at,
			alert.last_notified_at,
			// A firing's start is kept only while there is one: firing, or errored within it.
			alert.state === "Firing" || alert.state === "Errored"
				? (alert.firing_started_at ?? null)
				: null,
			alert.in_flight,
			alert.in_flight_until,
			alert.held_until,
		);
	}

	private insertCheck(
		alertId: string,
		check: AlertCheckRecord,
		now: number,
		extra: { instance?: string; notification?: AlertEvent | null; cost?: CheckCost } = {},
	): string {
		const id = uuidT(now);
		if (extra.cost) this.spend(now, extra.cost.scanned_bytes);
		const values = (kept: AlertCheckRecord, notification: AlertEvent | null) => [
			id,
			alertId,
			now,
			kept.calculated_value !== null && Number.isFinite(kept.calculated_value)
				? kept.calculated_value
				: null,
			JSON.stringify(kept.condition),
			kept.state,
			json(kept.error),
			JSON.stringify(kept.targets_notified),
			json(kept.anomaly_scores),
			json(kept.triggered_points),
			json(kept.triggered_dates),
			kept.interval,
			json(kept.triggered_metadata),
			kept.notification_sent_at ?? null,
			json(notification),
			extra.instance ?? null,
			extra.cost ? Math.round(extra.cost.scanned_bytes) : null,
			extra.cost ? extra.cost.cost_usd : null,
		];
		let row = values(check, extra.notification ?? null);
		// Its labels and words, from the insight's data or another system, cut where they would pass its row.
		if (rowBytes(...row) > SQL_LIMITS.rowBytes - CHECK_ROOM) {
			const cut: AlertCheckRecord = {
				...check,
				error: cutTexts(check.error),
				triggered_dates: cutTexts(check.triggered_dates),
				triggered_metadata: cutTexts(check.triggered_metadata),
			};
			row = values(cut, cutTexts(extra.notification ?? null));
		}
		this.sql.exec(
			`INSERT INTO alert_checks (id, alert_id, created_at, calculated_value, condition, state, error,
				targets_notified, anomaly_scores, triggered_points, triggered_dates, interval, triggered_metadata,
				notification_sent_at, notification, instance, scanned_bytes, cost_usd)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			...row,
		);
		return id;
	}

	/** Bytes an alert check read, added to its UTC day's: every kind's checks are one budget. */
	spend(now: number, bytes: number): void {
		if (!(bytes > 0)) return;
		this.sql.exec(
			"INSERT INTO alert_reads (day, bytes) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET bytes = bytes + excluded.bytes",
			Math.floor(now / DAY_MS) * DAY_MS,
			Math.round(bytes),
		);
	}

	/** The project's daily budget for alert checks now: `ALERTS_DAILY_BYTES`, what they read today, and when the day ends. */
	budget(now: number, settings: Pick<AlertSettings, "dailyBytes">) {
		const day = Math.floor(now / DAY_MS) * DAY_MS;
		const spent =
			this.sql
				.exec<{ bytes: number }>("SELECT bytes FROM alert_reads WHERE day = ?", day)
				.toArray()[0]?.bytes ?? 0;
		return {
			daily: settings.dailyBytes ?? DEFAULT_ALERTS_DAILY_BYTES,
			spent,
			resets: day + DAY_MS,
		};
	}

	private lastValue(alertId: string): number | null {
		return (
			this.sql
				.exec<{ calculated_value: number | null }>(
					"SELECT calculated_value FROM alert_checks WHERE alert_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
					alertId,
				)
				.toArray()[0]?.calculated_value ?? null
		);
	}

	private viewOf(alert: StoredAlert, checks?: StoredAlertCheck[], total?: number): AlertView {
		return {
			alert,
			insight: this.insightOf(alert.insight_id) as AlertInsight,
			...(checks === undefined ? {} : { checks }),
			...(total === undefined ? {} : { checks_total: total }),
			last_value: this.lastValue(alert.id),
		};
	}

	/** An alert as a write answers it: no checks, as PostHog's serializer has none to show. */
	private writtenView(id: string): AlertView {
		return this.viewOf(this.row(id) as StoredAlert);
	}

	// ---- Reads ----------------------------------------------------------------

	/** One alert, with the checks a read asks for, newest first, and how many the dates select. */
	alert(id: string, query: ChecksQuery = { limit: 5, offset: 0 }): AlertView | null {
		const alert = this.row(id);
		if (!alert) return null;
		const where = ["alert_id = ?"];
		const bindings: unknown[] = [id];
		if (query.from !== undefined) {
			where.push("created_at >= ?");
			bindings.push(query.from);
		}
		if (query.to !== undefined) {
			where.push("created_at <= ?");
			bindings.push(query.to);
		}
		const total =
			this.sql
				.exec<{ n: number }>(
					`SELECT count(*) AS n FROM alert_checks WHERE ${where.join(" AND ")}`,
					...bindings,
				)
				.toArray()[0]?.n ?? 0;
		const offset = Math.min(query.offset, total);
		const checks = this.sql
			.exec<CheckRow>(
				`SELECT * FROM alert_checks WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
				...bindings,
				query.limit,
				offset,
			)
			.toArray()
			.map(checkOf);
		return this.viewOf(alert, checks, total);
	}

	/**
	 * Every alert a list asks for, newest first, each with the checks a chart
	 * marks: those that flagged points, every one kept.
	 */
	list(filter: AlertFilter = {}): AlertView[] {
		const where: string[] = [];
		const bindings: unknown[] = [];
		if (filter.insight_id !== undefined) {
			where.push("alerts.insight_id = ?");
			bindings.push(filter.insight_id);
		}
		if (filter.has_detector !== undefined) {
			where.push(
				filter.has_detector
					? "alerts.detector_config IS NOT NULL"
					: "alerts.detector_config IS NULL",
			);
		}
		if (filter.created_by !== undefined) {
			where.push("alerts.created_by = ?");
			bindings.push(filter.created_by);
		}
		if (filter.insight_tag !== undefined) {
			where.push(
				"EXISTS (SELECT 1 FROM insights, json_each(insights.tags) WHERE insights.id = alerts.insight_id AND json_each.value = ?)",
			);
			bindings.push(filter.insight_tag);
		}
		const rows = this.sql
			.exec<AlertRow>(
				`SELECT alerts.* FROM alerts ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
				 ORDER BY alerts.created_at DESC, alerts.id DESC`,
				...bindings,
			)
			.toArray()
			.map(alertOf);
		if (rows.length === 0) return [];
		const firing = new Map<string, StoredAlertCheck[]>();
		// An alert's checks are all in its part's answer, newest first.
		const checks = inParts(rows.map((alert) => alert.id)).flatMap((part) =>
			this.sql
				.exec<CheckRow>(
					`SELECT * FROM alert_checks WHERE alert_id IN (${marks(part)})
					 AND triggered_points IS NOT NULL AND triggered_points != '[]'
					 ORDER BY created_at DESC, id DESC`,
					...part,
				)
				.toArray(),
		);
		for (const row of checks) {
			const list = firing.get(row.alert_id) ?? [];
			list.push(checkOf(row));
			firing.set(row.alert_id, list);
		}
		return rows.map((alert) => this.viewOf(alert, firing.get(alert.id) ?? []));
	}

	/** The ids of an insight's alerts. */
	idsOnInsight(insightId: number): string[] {
		return this.sql
			.exec<{ id: string }>("SELECT id FROM alerts WHERE insight_id = ? ORDER BY id", insightId)
			.toArray()
			.map((row) => row.id);
	}

	// ---- Writes ---------------------------------------------------------------

	/**
	 * The insight an alert is made or pointed at: one of the project's, not
	 * deleted, and of a kind that can carry an alert.
	 */
	private targetInsight(id: number): AlertInsight {
		const insight = this.insightOf(id);
		if (!insight)
			throw refuse(`Invalid pk "${id}" - object does not exist.`, "insight", "does_not_exist");
		if (insight.deleted) throw refuse("This insight was deleted. Pick another insight.", "insight");
		return insight;
	}

	/**
	 * The alert as it will be kept, checked against its insight as PostHog's
	 * `validate` checks it: the kind, the ongoing-interval default written in
	 * first so that what is checked is what is kept, the delay, then the
	 * config; bounds required only of a threshold alert being made, or whose
	 * threshold or detector this write sends.
	 */
	private checked(alert: StoredAlert, insight: AlertInsight, requireBounds: boolean): StoredAlert {
		const facts = insightFacts(insight.question);
		if (!facts) throw refuse(ALERTS_NOT_SUPPORTED, "insight");
		let config: unknown = alert.config;
		if (
			!alert.evaluation_delay_intervals &&
			isObject(config) &&
			config.check_ongoing_interval == null &&
			shouldDefaultCheckOngoingInterval({
				insight: facts,
				config,
				condition: alert.condition,
				threshold: alert.threshold?.configuration ?? null,
				calculationInterval: alert.calculation_interval,
			})
		) {
			config = { ...config, check_ongoing_interval: true };
		}
		try {
			validateEvaluationDelay(facts, config, alert.evaluation_delay_intervals);
			validateAlertConfig({
				insight: facts,
				condition: alert.condition,
				config,
				threshold: alert.threshold?.configuration ?? null,
				calculationInterval: alert.calculation_interval,
				detectorConfig: alert.detector_config,
				requireThresholdBounds: requireBounds && alert.detector_config === null,
			});
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			if (error.message === THRESHOLD_BOUNDS_REQUIRED_MESSAGE)
				throw refuse(error.message, "threshold.configuration");
			throw refuse(error.message);
		}
		return { ...alert, config: config as Record<string, unknown> };
	}

	/** The project's real-time limit, counted only where a write adds an enabled real-time alert. */
	private checkRealTime(alert: StoredAlert, before: StoredAlert | null, settings: AlertSettings) {
		if (alert.calculation_interval !== "real_time" || !alert.enabled) return;
		if (before && before.calculation_interval === "real_time" && before.enabled) return;
		const others =
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM alerts WHERE calculation_interval = 'real_time' AND enabled = 1 AND id != ?",
					alert.id,
				)
				.toArray()[0]?.n ?? 0;
		if (others >= settings.maxRealTimeAlerts) {
			throw refuse(
				`Your team has reached the limit of ${settings.maxRealTimeAlerts} real-time alerts.`,
				"calculation_interval",
			);
		}
	}

	/**
	 * Agents' own limits (`AgentAlertCaps`), after the project's: an alert a
	 * limited credential makes within the day's, and one of theirs that
	 * becomes an enabled real-time one within theirs.
	 */
	private checkAgentCaps(
		alert: StoredAlert,
		before: StoredAlert | null,
		caps: AgentAlertCaps,
		now: number,
	) {
		if (!before) {
			// Live alerts' makes too: a day's alerts are every kind's.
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
		if (!alert.agent_made || alert.calculation_interval !== "real_time" || !alert.enabled) return;
		if (before && before.calculation_interval === "real_time" && before.enabled) return;
		const theirs =
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM alerts WHERE agent_made = 1 AND calculation_interval = 'real_time' AND enabled = 1 AND id != ?",
					alert.id,
				)
				.toArray()[0]?.n ?? 0;
		if (theirs >= caps.real_time) {
			throw new Refused({
				status: 403,
				code: "agent_real_time_alerts",
				detail: `Limited credentials' alerts check in real time ${caps.real_time} at a time in this project.`,
				attr: "calculation_interval",
			});
		}
	}

	/** An alert made, PostHog's `create`: its threshold row with it; a start time computes its first check. */
	create(input: NewAlert, settings: AlertSettings): AlertOutcome {
		return this.write(() => {
			const insight = this.targetInsight(input.insight);
			const now = input.now;
			let alert: StoredAlert = {
				id: uuidT(now),
				insight_id: insight.id,
				name: input.name,
				created_by: input.by,
				agent_made: input.agent === true,
				created_at: now,
				enabled: input.enabled,
				state: "Not firing",
				condition: input.condition as Record<string, unknown>,
				config: input.config as Record<string, unknown>,
				threshold: input.threshold
					? {
							id: uuidT(now),
							created_at: now,
							name: input.threshold.name ?? "",
							configuration: input.threshold.configuration ?? {},
						}
					: null,
				detector_config: input.detector_config,
				calculation_interval: input.calculation_interval,
				evaluation_delay_intervals: input.evaluation_delay_intervals,
				skip_weekend: input.skip_weekend,
				schedule_restriction: input.schedule_restriction,
				schedule_start_time: input.schedule_start_time,
				snoozed_until: input.snoozed_until,
				next_check_at: null,
				last_checked_at: null,
				last_notified_at: null,
				in_flight: null,
				in_flight_until: null,
				held_until: null,
			};
			alert = this.checked(alert, insight, true);
			const count =
				this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM alerts").toArray()[0]?.n ?? 0;
			if (count >= settings.maxAlerts) {
				throw refuse(`Your team has reached the limit of ${settings.maxAlerts} alerts.`, "alert");
			}
			this.checkRealTime(alert, null, settings);
			if (input.agent_caps) this.checkAgentCaps(alert, null, input.agent_caps, now);
			if (input.dry) return { alert: { alert, insight, last_value: null } };
			if (alert.schedule_start_time !== null) {
				alert.next_check_at = nextCheckAtAfterScheduleRestrictionChange(
					scheduleOf(alert, settings.timezone),
					now,
				);
			}
			this.put(alert);
			return { alert: this.writtenView(alert.id) };
		});
	}

	/**
	 * An alert changed, PostHog's `update`: checked again whole against its
	 * insight; enabled again from scratch; a change to what it evaluates
	 * starting it over, unsnoozed, and due now, as a changed interval is; a
	 * snooze or its end written as a check; disabled last, so a disabled alert
	 * is never snoozed; quiet hours or a start time changed scheduled from
	 * now. Null for no such alert.
	 */
	update(id: string, change: AlertChange, settings: AlertSettings): AlertOutcome | null {
		const outcome = this.write(() => {
			const current = this.row(id);
			if (!current) return null;
			const now = change.now;
			const insight = this.targetInsight(change.insight ?? current.insight_id);
			let threshold = current.threshold;
			let thresholdChanged = false;
			if (change.threshold !== undefined) {
				if (Object.keys(change.threshold).length === 0) {
					threshold = null;
					thresholdChanged = true;
				} else if (current.threshold) {
					threshold = {
						...current.threshold,
						...(change.threshold.name === undefined ? {} : { name: change.threshold.name }),
						...(change.threshold.configuration === undefined
							? {}
							: { configuration: change.threshold.configuration }),
					};
					thresholdChanged =
						canonical(threshold.configuration) !== canonical(current.threshold.configuration);
				} else {
					threshold = {
						id: uuidT(now),
						created_at: now,
						name: change.threshold.name ?? "",
						configuration: change.threshold.configuration ?? {},
					};
					thresholdChanged = true;
				}
			}
			let alert: StoredAlert = {
				...current,
				insight_id: insight.id,
				...(change.name === undefined ? {} : { name: change.name }),
				...(change.enabled === undefined ? {} : { enabled: change.enabled }),
				...(change.condition === undefined
					? {}
					: { condition: change.condition as Record<string, unknown> }),
				...(change.config === undefined
					? {}
					: { config: change.config as Record<string, unknown> }),
				threshold,
				...(change.detector_config === undefined
					? {}
					: { detector_config: change.detector_config }),
				...(change.calculation_interval === undefined
					? {}
					: { calculation_interval: change.calculation_interval }),
				...(change.evaluation_delay_intervals === undefined
					? {}
					: { evaluation_delay_intervals: change.evaluation_delay_intervals }),
				...(change.skip_weekend === undefined ? {} : { skip_weekend: change.skip_weekend }),
				...(change.schedule_restriction === undefined
					? {}
					: { schedule_restriction: change.schedule_restriction }),
				...(change.schedule_start_time === undefined
					? {}
					: { schedule_start_time: change.schedule_start_time }),
			};
			alert = this.checked(
				alert,
				insight,
				change.threshold !== undefined || change.detector_config !== undefined,
			);
			this.checkRealTime(alert, current, settings);
			if (change.agent_caps) this.checkAgentCaps(alert, current, change.agent_caps, now);
			if (change.dry) return { alert: { alert, insight, last_value: null } };

			const enableNow = change.enabled === true && !current.enabled;
			if (enableNow) alert = { ...alert, ...applyEnable() };
			const evaluationChanged =
				thresholdChanged ||
				canonical(alert.condition) !== canonical(current.condition) ||
				canonical(alert.config) !== canonical(current.config) ||
				alert.skip_weekend !== current.skip_weekend ||
				canonical(alert.detector_config) !== canonical(current.detector_config) ||
				alert.evaluation_delay_intervals !== current.evaluation_delay_intervals;
			const intervalChanged = alert.calculation_interval !== current.calculation_interval;
			if (enableNow || evaluationChanged || intervalChanged) {
				if (evaluationChanged) alert = { ...alert, ...applyThresholdChange() };
				alert.next_check_at = now;
			}
			const snoozeChanged = change.snoozed_until !== undefined;
			if (snoozeChanged) {
				alert.snoozed_until = change.snoozed_until ?? null;
				alert = {
					...alert,
					...(change.snoozed_until === null ? applyUnsnooze() : applySnooze()),
				};
			}
			if (!alert.enabled) alert = { ...alert, ...applyDisable() };
			if (snoozeChanged) {
				this.insertCheck(
					alert.id,
					{
						calculated_value: null,
						condition: alert.condition as unknown as AlertCheckRecord["condition"],
						state: alert.state,
						error: null,
						targets_notified: {},
						anomaly_scores: null,
						triggered_points: null,
						triggered_dates: null,
						interval: null,
						triggered_metadata: null,
					},
					now,
				);
			}
			const scheduleChanged =
				canonical(alert.schedule_restriction) !== canonical(current.schedule_restriction) ||
				alert.schedule_start_time !== current.schedule_start_time;
			if (scheduleChanged) {
				alert.next_check_at = nextCheckAtAfterScheduleRestrictionChange(
					scheduleOf(alert, settings.timezone),
					now,
				);
			}
			this.put(alert);
			return { alert: this.writtenView(alert.id) };
		});
		return outcome;
	}

	/** An alert deleted, its checks with it. */
	remove(id: string): boolean {
		return this.transact(() => {
			if (!this.row(id)) return false;
			this.sql.exec("DELETE FROM alert_checks WHERE alert_id = ?", id);
			this.sql.exec("DELETE FROM alerts WHERE id = ?", id);
			return true;
		});
	}

	/** An insight's alerts deleted, with their checks: its ids. Inside the insight's write. */
	removeForInsight(insightId: number): string[] {
		const ids = this.idsOnInsight(insightId);
		if (ids.length === 0) return [];
		this.sql.exec(
			"DELETE FROM alert_checks WHERE alert_id IN (SELECT id FROM alerts WHERE insight_id = ?)",
			insightId,
		);
		this.sql.exec("DELETE FROM alerts WHERE insight_id = ?", insightId);
		return ids;
	}

	/**
	 * A test delivery admitted, PostHog's `AlertTestDeliveryThrottle`: ten a
	 * minute a project. Otherwise, when the next is allowed.
	 */
	admitTestDelivery(now: number): { admitted: true } | { retryAt: number } {
		return this.transact(() => {
			this.sql.exec("DELETE FROM alert_test_deliveries WHERE at <= ?", now - MINUTE_MS);
			const recent = this.sql
				.exec<{ at: number }>("SELECT at FROM alert_test_deliveries ORDER BY at")
				.toArray();
			if (recent.length >= TEST_DELIVERIES_PER_MINUTE) {
				return { retryAt: (recent[0]?.at ?? now) + MINUTE_MS };
			}
			this.sql.exec("INSERT INTO alert_test_deliveries (at) VALUES (?)", now);
			return { admitted: true as const };
		});
	}

	// ---- The schedule ---------------------------------------------------------

	/**
	 * The due alerts prepared and marked in flight, PostHog's
	 * `retrieve_due_alerts` and `prepare_alert`: every enabled one whose
	 * insight stands, due, not in flight, not snoozed into the future, in
	 * PostHog's order (the cheaper, more urgent cadences first, then the
	 * longest overdue). A weekend it skips moves it to its next check; quiet
	 * hours to their first free minute; a snooze that has run out is ended;
	 * a check that would read an interval still filling with late data waits
	 * for it. With `start` false nothing is started: the alarm then has no
	 * Workflow to start checks with.
	 */
	prepare(now: number, settings: AlertSettings, start = true): StartedCheck[] {
		return this.transact(() => {
			const rows = this.sql
				.exec<AlertRow>(
					`SELECT alerts.* FROM alerts JOIN insights ON insights.id = alerts.insight_id
					 WHERE alerts.enabled = 1 AND insights.deleted = 0
					 AND (alerts.in_flight_until IS NULL OR alerts.in_flight_until <= ?)
					 AND (alerts.next_check_at IS NULL OR alerts.next_check_at <= ?)
					 AND (alerts.snoozed_until IS NULL OR alerts.snoozed_until <= ?)
					 AND (alerts.held_until IS NULL OR alerts.held_until <= ?)`,
					now,
					now,
					now,
					now,
				)
				.toArray()
				.map(alertOf)
				.sort(
					(a, b) =>
						cadenceOrder(a.calculation_interval) - cadenceOrder(b.calculation_interval) ||
						(a.next_check_at ?? Number.NEGATIVE_INFINITY) -
							(b.next_check_at ?? Number.NEGATIVE_INFINITY) ||
						// Then by id, as PostHog's order ends: time-ordered, so the older first.
						(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
				);
			const started: StartedCheck[] = [];
			for (const due of rows) {
				let alert = { ...due, in_flight: null, in_flight_until: null, held_until: null };
				const schedule = scheduleOf(alert, settings.timezone);
				if (skipBecauseOfWeekend(schedule, now)) {
					this.put({ ...alert, next_check_at: nextCheckTime(schedule, now) });
					continue;
				}
				if (isBlockedAt(schedule, now)) {
					this.put({ ...alert, next_check_at: snapToScheduleRestriction(schedule, now) });
					continue;
				}
				if (alert.snoozed_until !== null) {
					// Ended: cleared, and evaluated from scratch.
					alert = { ...alert, snoozed_until: null, ...applyUnsnooze() };
				}
				const insight = this.insightOf(alert.insight_id);
				const facts = insight ? insightFacts(insight.question) : null;
				const held = facts
					? lateDataHold({
							insight: facts,
							config: alert.config,
							condition: alert.condition,
							detector: alert.detector_config !== null,
							delay: alert.evaluation_delay_intervals,
							now,
							timezone: settings.timezone,
							weekStart: settings.weekStart,
						})
					: null;
				if (held !== null) {
					this.put({ ...alert, held_until: held });
					continue;
				}
				if (!start) {
					this.put(alert);
					continue;
				}
				const instance = `alert-${alert.id}-${now}`;
				const budget =
					alert.calculation_interval === "real_time" ? REAL_TIME_CHECK_BUDGET_MS : CHECK_BUDGET_MS;
				this.put({ ...alert, in_flight: instance, in_flight_until: now + budget });
				started.push({ alertId: alert.id, instance, due: due.next_check_at ?? due.created_at });
			}
			return started;
		});
	}

	/** A check its Workflow would not start: tried again in a minute. */
	retryLater(alertId: string, instance: string, now: number): void {
		this.sql.exec(
			"UPDATE alerts SET in_flight_until = ? WHERE id = ? AND in_flight = ?",
			now + START_RETRY_MS,
			alertId,
			instance,
		);
	}

	/** Checks past their 14 days deleted, once a day: how many. */
	prune(now: number): number {
		return this.transact(() => {
			const last =
				this.sql.exec<{ at: number }>("SELECT at FROM alert_jobs WHERE name = 'prune'").toArray()[0]
					?.at ?? null;
			if (last !== null && now < last + DAY_MS) return 0;
			const before =
				this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM alert_checks").toArray()[0]?.n ?? 0;
			this.sql.exec(
				"DELETE FROM alert_checks WHERE created_at < ?",
				now - ALERT_CHECK_RETENTION_DAYS * DAY_MS,
			);
			this.sql.exec(
				"DELETE FROM alert_reads WHERE day < ?",
				now - ALERT_CHECK_RETENTION_DAYS * DAY_MS,
			);
			const after =
				this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM alert_checks").toArray()[0]?.n ?? 0;
			this.sql.exec(
				"INSERT INTO alert_jobs (name, at) VALUES ('prune', ?) ON CONFLICT (name) DO UPDATE SET at = excluded.at",
				now,
			);
			return before - after;
		});
	}

	/**
	 * When the alarm should next wake: the earliest due time of an enabled
	 * alert whose insight stands — its next check, or later its snooze's end
	 * or its wait for late data — or the end of a running check's budget; and
	 * the next daily prune while there are checks. Null for nothing to do.
	 */
	nextAlarm(now: number, checking = true): number | null {
		const times: number[] = [];
		if (checking) {
			const row = this.sql
				.exec<{ at: number | null }>(
					`SELECT min(CASE WHEN alerts.in_flight_until IS NOT NULL AND alerts.in_flight_until > ?
						THEN alerts.in_flight_until
						ELSE max(coalesce(alerts.next_check_at, 0), coalesce(alerts.snoozed_until, 0),
							coalesce(alerts.held_until, 0)) END) AS at
					 FROM alerts JOIN insights ON insights.id = alerts.insight_id
					 WHERE alerts.enabled = 1 AND insights.deleted = 0`,
					now,
				)
				.toArray()[0];
			if (row?.at !== null && row?.at !== undefined) times.push(Math.max(row.at, now));
		}
		const checks =
			this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM alert_checks").toArray()[0]?.n ?? 0;
		if (checks > 0) {
			const last =
				this.sql.exec<{ at: number }>("SELECT at FROM alert_jobs WHERE name = 'prune'").toArray()[0]
					?.at ?? null;
			times.push(last === null ? now : Math.max(last + DAY_MS, now));
		}
		return times.length > 0 ? Math.min(...times) : null;
	}

	// ---- Checks ---------------------------------------------------------------

	/**
	 * What a check reads back: its alert and insight as they are, and their
	 * fingerprint. Null when it has nothing to check — the alert gone or
	 * disabled, its insight deleted — PostHog's skipped preparations.
	 */
	checkContext(
		alertId: string,
		timezone: string,
		now = Date.now(),
		settings: Pick<AlertSettings, "dailyBytes"> = {},
	): AlertCheckContext | null {
		const alert = this.row(alertId);
		if (!alert || !alert.enabled) return null;
		const insight = this.insightOf(alert.insight_id);
		if (!insight || insight.deleted) return null;
		return {
			budget: this.budget(now, settings),
			alert: {
				id: alert.id,
				name: alert.name,
				state: alert.state,
				condition: alert.condition,
				config: alert.config,
				threshold: alert.threshold?.configuration ?? null,
				detector_config: alert.detector_config,
				evaluation_delay_intervals: alert.evaluation_delay_intervals,
				calculation_interval: alert.calculation_interval,
				last_checked_at: alert.last_checked_at,
			},
			insight: {
				id: insight.id,
				short_id: insight.short_id,
				name: insight.name,
				question: insight.question,
			},
			fingerprint: evaluationFingerprint(alert, insight),
			timezone,
		};
	}

	/** The check an instance wrote, where it wrote one. */
	private checkByInstance(instance: string): { id: string; state: AlertState } | null {
		const row = this.sql
			.exec<{
				id: string;
				state: string;
			}>("SELECT id, state FROM alert_checks WHERE instance = ?", instance)
			.toArray()[0];
		return row ? { id: row.id, state: row.state as AlertState } : null;
	}

	/** The instance done with its alert. */
	private release(alertId: string, instance: string): void {
		this.sql.exec(
			"UPDATE alerts SET in_flight = NULL, in_flight_until = NULL WHERE id = ? AND in_flight = ?",
			alertId,
			instance,
		);
	}

	/**
	 * The alert, if it still is as the check read it; else, released, null:
	 * PostHog's `_evaluation_inputs_match` under the evaluation lock.
	 */
	private unchanged(
		alertId: string,
		instance: string,
		fingerprint: string | null,
	): { alert: StoredAlert; insight: AlertInsight } | null {
		const alert = this.row(alertId);
		const insight = alert ? this.insightOf(alert.insight_id) : null;
		if (
			!alert ||
			!insight ||
			(fingerprint !== null && evaluationFingerprint(alert, insight) !== fingerprint)
		) {
			if (alert) this.release(alertId, instance);
			return null;
		}
		return { alert, insight };
	}

	/** The events a check announces, PostHog's emails as internal events (API.md §5.29). */
	private event(
		kind: "firing" | "errored" | "auto_disabled",
		alert: StoredAlert,
		insight: AlertInsight,
		project: string,
		detail: { breaches?: string[]; message?: string },
	): AlertEvent {
		if (kind === "firing") {
			return {
				event: INSIGHT_ALERT_FIRING_EVENT,
				properties: firingEventProperties(
					{
						alert: {
							id: alert.id,
							name: alert.name,
							state: alert.state,
							last_checked_at: alert.last_checked_at,
							detector_config: alert.detector_config as DetectorConfigFields | null,
						},
						projectName: project,
						insight: { name: insight.name, short_id: insight.short_id },
					},
					{ breaches: (detail.breaches ?? []).join("\n") },
				),
			};
		}
		return {
			event: kind === "errored" ? "$insight_alert_errored" : "$insight_alert_auto_disabled",
			properties: {
				alert_id: alert.id,
				alert_name: alert.name,
				insight_id: insight.short_id,
				insight_name: insight.name,
				project_name: project,
				error_message: (detail.message ?? "").slice(0, MAX_ERROR_MESSAGE),
				next_check_at:
					kind === "errored" && alert.next_check_at !== null
						? pythonIsoformat(alert.next_check_at)
						: null,
			},
		};
	}

	/** A check written, the alert moved on, the instance released, the event kept to send. */
	private written(
		alert: StoredAlert,
		check: AlertCheckRecord,
		instance: string,
		now: number,
		notification: AlertEvent | null,
		cost?: CheckCost,
	): RecordedCheck {
		const id = this.insertCheck(alert.id, check, now, {
			instance,
			notification,
			...(cost ? { cost } : {}),
		});
		// A later check started once this one's budget lapsed keeps its mark: it is still running.
		const mine = alert.in_flight === instance;
		this.put({
			...alert,
			...(mine ? { in_flight: null, in_flight_until: null } : {}),
			held_until: null,
		});
		return { check: { id, state: check.state } };
	}

	/**
	 * A check's outcome recorded, PostHog's `evaluate_alert` under its lock:
	 * nothing where the alert or its insight changed while it was checked, or
	 * went; else the configuration that cannot be evaluated disables the
	 * alert, an error errs it, and a result goes through the state machine
	 * (`add_alert_check`). Written once per instance: a step replayed finds
	 * its check.
	 */
	record(
		alertId: string,
		instance: string,
		fingerprint: string,
		outcome: CheckOutcome,
		now: number,
		settings: AlertSettings,
		project: string,
	): RecordedCheck {
		return this.transact(() => {
			const done = this.checkByInstance(instance);
			if (done) return { check: done };
			const found = this.unchanged(alertId, instance, fingerprint);
			if (!found) return { check: null };
			const { insight } = found;
			let alert = found.alert;
			if (outcome.kind === "disable") {
				// PostHog's `disable_invalid_alert`: disabled and errored, checked now, not due again.
				alert = { ...alert, ...applyInvalidConfiguration(), last_checked_at: now };
				const error: CheckError = {
					message: outcome.reason,
					...(outcome.code ? { code: outcome.code } : {}),
				};
				return this.written(
					alert,
					{
						calculated_value: null,
						condition: alert.condition as unknown as AlertCheckRecord["condition"],
						state: "Errored",
						error,
						targets_notified: {},
						anomaly_scores: null,
						triggered_points: null,
						triggered_dates: null,
						interval: null,
						triggered_metadata: null,
					},
					instance,
					now,
					this.event("auto_disabled", alert, insight, project, { message: outcome.reason }),
					outcome.cost,
				);
			}
			const result: AlertEvaluationResult | null =
				outcome.kind === "result" ? outcome.result : null;
			const error = outcome.kind === "error" ? outcome.error : null;
			return this.added(
				alert,
				insight,
				result,
				error,
				instance,
				now,
				settings,
				project,
				outcome.cost,
			);
		});
	}

	private added(
		alert: StoredAlert,
		insight: AlertInsight,
		result: AlertEvaluationResult | null,
		error: CheckError | null,
		instance: string,
		now: number,
		settings: AlertSettings,
		project: string,
		cost?: CheckCost,
	): RecordedCheck {
		const added = addAlertCheck(
			{
				...scheduleOf(alert, settings.timezone),
				state: alert.state,
				snoozed_until: alert.snoozed_until,
				condition: alert.condition as unknown as AlertCheckRecord["condition"],
			},
			result,
			error,
			now,
		);
		const next: StoredAlert = { ...alert, ...added.alert };
		// A firing begins at the check that finds it breached while it was not firing: one
		// already firing keeps its start, unknown or not, and one errored within a firing its own.
		if (next.state === "Firing" && alert.state !== "Firing") {
			next.firing_started_at = alert.firing_started_at ?? now;
		}
		let notification: AlertEvent | null = null;
		if (added.notify && added.outcome?.notification === "fire") {
			notification = this.event("firing", next, insight, project, {
				breaches: result?.breaches ?? [],
			});
		} else if (added.notify && added.outcome?.notification === "error") {
			notification = this.event("errored", next, insight, project, {
				message: error?.message ?? "",
			});
		}
		return this.written(next, added.check, instance, now, notification, cost);
	}

	/**
	 * An evaluation that ran out of tries recorded as an errored check,
	 * PostHog's `record_failed_evaluation`: only against the inputs the check
	 * read, never for a disabled alert, and not once the alert is due later,
	 * so a failing alert costs one chain of tries a cadence.
	 */
	recordFailure(
		alertId: string,
		instance: string,
		fingerprint: string | null,
		error: CheckError,
		now: number,
		settings: AlertSettings,
		project: string,
	): RecordedCheck {
		return this.transact(() => {
			const done = this.checkByInstance(instance);
			if (done) return { check: done };
			const found = this.unchanged(alertId, instance, fingerprint);
			if (!found) return { check: null };
			const { alert, insight } = found;
			if (!alert.enabled || (alert.next_check_at !== null && alert.next_check_at > now)) {
				this.release(alertId, instance);
				return { check: null };
			}
			return this.added(alert, insight, null, error, instance, now, settings, project);
		});
	}

	/** The event a check is yet to send its destinations: none once a delivery is recorded. */
	pendingNotification(checkId: string): AlertEvent | null {
		const row = this.sql
			.exec<{
				notification: string | null;
				targets_notified: string;
			}>("SELECT notification, targets_notified FROM alert_checks WHERE id = ?", checkId)
			.toArray()[0];
		if (!row || row.notification === null || row.targets_notified !== "{}") return null;
		return parsed<AlertEvent | null>(row.notification, null);
	}

	/**
	 * The destinations that took a check's event recorded, PostHog's
	 * `record_alert_delivery`: a receipt each, when it was sent, and when the
	 * alert last notified. Nothing where none took it.
	 */
	recordDelivery(
		checkId: string,
		targets: readonly ActiveAlertDestination[],
		now: number,
	): boolean {
		return this.transact(() => {
			const row = this.sql
				.exec<{
					alert_id: string;
					targets_notified: string;
				}>("SELECT alert_id, targets_notified FROM alert_checks WHERE id = ?", checkId)
				.toArray()[0];
			if (!row || row.targets_notified !== "{}") return false;
			const recorded = recordAlertDelivery(
				deliveryReceipts(targets, { at: now, accepted: true }),
				now,
			);
			if (!recorded) return false;
			this.sql.exec(
				"UPDATE alert_checks SET targets_notified = ?, notification_sent_at = ? WHERE id = ?",
				JSON.stringify(recorded.check.targets_notified),
				recorded.check.notification_sent_at,
				checkId,
			);
			this.sql.exec(
				"UPDATE alerts SET last_notified_at = ? WHERE id = ?",
				recorded.alert.last_notified_at,
				row.alert_id,
			);
			return true;
		});
	}
}

/** The deployment's alert settings from its variables: the zone as given, checked by the caller. */
export function alertSettingsOf(
	env: {
		PROJECT_TIMEZONE?: string;
		WEEK_START?: string;
		ALERTS_MAX?: string | number;
		REAL_TIME_ALERTS_MAX?: string | number;
		ALERTS_DAILY_BYTES?: string | number;
	},
	timezone: string,
): AlertSettings {
	const count = (value: string | number | undefined, fallback: number) => {
		const n = Number(value ?? fallback);
		return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
	};
	return {
		timezone,
		weekStart: env.WEEK_START?.toLowerCase() === "monday" ? "monday" : "sunday",
		maxAlerts: count(env.ALERTS_MAX, DEFAULT_MAX_ALERTS),
		maxRealTimeAlerts: count(env.REAL_TIME_ALERTS_MAX, DEFAULT_MAX_REAL_TIME_ALERTS),
		dailyBytes: count(env.ALERTS_DAILY_BYTES, DEFAULT_ALERTS_DAILY_BYTES),
	};
}

// What the API and a Worker read of the alert rules themselves (`@plovent/alerts`), through this package.
export {
	alertCheckOffset,
	ALERT_CALCULATION_INTERVALS,
	ALERTS_NOT_SUPPORTED,
	AlertConfigError,
	AlertExtractionError,
	type AskQuestion,
	type AskSql,
	checkQuestionAt,
	DEFAULT_SIMULATION_DETECTOR,
	DelayedEvaluationUnavailable,
	type DetectorConfig,
	type DetectorSimulation,
	firingEventProperties,
	INSIGHT_ALERT_FIRING_EVENT,
	insightFacts,
	isAlertable,
	isAlertCalculationInterval,
	MAX_DESTINATION_IDS_PER_DELETE,
	MAX_EVALUATION_DELAY_INTERVALS,
	QuestionUnanswered,
	redactWebhookUrl,
	type ScheduleRestriction,
	scheduleZone,
	simulateDetectorOnInsight,
	SNOOZE_FORMS,
	snoozedUntil,
	validateAndNormalizeScheduleRestriction,
	validateAndNormalizeScheduleStartTime,
	validateDetectorConfig,
	validateEvaluationDelay,
} from "@plovent/alerts";
export type { ActiveAlertDestination, AlertState, CheckError } from "@plovent/alerts";
