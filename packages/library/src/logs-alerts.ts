/**
 * Logs alerts (API.md §5.41): PostHog's `LogsAlertConfiguration` and
 * `LogsAlertEvent` (`products/logs/backend/models.py` at `019dfc5109`), kept
 * in the project's library object beside its insight alerts, the object's
 * alarm their schedule too. Written as PostHog's serializer writes them
 * (`presentation/views/alerts_api.py`), checked as its Temporal activities
 * check them (`temporal/activities.py`): a project's due alerts are one
 * Workflow instance a tick, and an alert's state and failure count are
 * written only through the shared lifecycle machine (`@plovent/alerts`).
 *
 * A check is recorded only against the alert it read: every write of its
 * owner's bumps `revision`, and a check that finds another revision is
 * dropped, the alert released, as PostHog's lock keeps a save off an alert
 * edited mid-check.
 */

import {
	applyLogsOutcome,
	type CheckCost,
	committedOutcome,
	controlPlane,
	isLogsAlertDue,
	type LifecycleOutcome,
	type LifecycleState,
	LOGS_ALERT_CHECK_INTERVAL_MINUTES,
	LOGS_ALERT_EVENT_RETENTION_DAYS,
	LOGS_ALERT_TIMELINE_HOURS,
	type LogsAlertEventKind,
	type LogsAlertRules,
	logsAlertStateTimeline,
	MAX_LOGS_ALERTS,
	nextAllowedCheckAt,
	nextLogsCheckAt,
	type ScheduleRestriction,
	writesEventRow,
} from "@plovent/alerts";
import { uuidT } from "@plovent/schema";
import type { AlertBook, AlertSettings } from "./alerts.ts";
import { parsed, type Sql, type Transact } from "./sql.ts";

// What the API and a Worker read of the logs alert rules themselves (`@plovent/alerts`), through this package.
export {
	classifyLogsAlertError,
	LOGS_ALERT_CHECK_INTERVAL_MINUTES,
	LOGS_ALERT_EVENT_KINDS,
	LOGS_ALERT_EVENTS,
	LOGS_ALERT_WINDOW_MINUTES,
	type LogsAlertEventKind,
	logsAlertWebhookFunctions,
	type LogsSimulateParams,
	MAX_DESTINATION_IDS_PER_DELETE,
	MAX_LOGS_ALERT_EVALUATION_PERIODS,
	MAX_LOGS_ALERTS,
	MAX_LOGS_SIMULATE_BUCKETS,
	MAX_LOGS_SIMULATE_LOOKBACK_DAYS,
	redactWebhookUrl,
	simulateLogsAlert,
} from "@plovent/alerts";

/** Logs alerts' tables, migration 8's: times epoch ms, JSON text. */
export const LOGS_ALERT_TABLES: readonly string[] = [
	`CREATE TABLE logs_alerts (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		enabled INTEGER NOT NULL DEFAULT 1,
		severity_levels TEXT NOT NULL DEFAULT '[]',
		service_names TEXT NOT NULL DEFAULT '[]',
		filters TEXT,
		threshold_count INTEGER NOT NULL DEFAULT 100,
		threshold_operator TEXT NOT NULL DEFAULT 'above',
		window_minutes INTEGER NOT NULL DEFAULT 5,
		check_interval_minutes INTEGER NOT NULL DEFAULT 5,
		state TEXT NOT NULL DEFAULT 'not_firing',
		evaluation_periods INTEGER NOT NULL DEFAULT 1,
		datapoints_to_alarm INTEGER NOT NULL DEFAULT 1,
		cooldown_minutes INTEGER NOT NULL DEFAULT 0,
		snooze_until INTEGER,
		schedule_restriction TEXT,
		next_check_at INTEGER,
		last_notified_at INTEGER,
		last_checked_at INTEGER,
		consecutive_failures INTEGER NOT NULL DEFAULT 0,
		first_enabled_at INTEGER,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		updated_at INTEGER,
		revision INTEGER NOT NULL DEFAULT 0,
		in_flight TEXT,
		in_flight_until INTEGER
	)`,
	"CREATE INDEX logs_alerts_due ON logs_alerts (enabled, next_check_at)",
	`CREATE TABLE logs_alert_events (
		id TEXT PRIMARY KEY,
		alert_id TEXT NOT NULL,
		kind TEXT NOT NULL DEFAULT 'check',
		created_at INTEGER NOT NULL,
		result_count INTEGER,
		threshold_breached INTEGER NOT NULL,
		state_before TEXT NOT NULL,
		state_after TEXT NOT NULL,
		error_message TEXT,
		query_duration_ms INTEGER
	)`,
	"CREATE INDEX logs_alert_events_by_alert ON logs_alert_events (alert_id, created_at)",
];

/** A logs alert, as kept. */
export interface StoredLogsAlert extends LogsAlertRules {
	last_checked_at: number | null;
	first_enabled_at: number | null;
	created_at: number;
	/** The token's id, or `oauth:<id>`. */
	created_by: string;
	updated_at: number | null;
	/** Bumped by every write of its owner's: a check is recorded only against the revision it read. */
	revision: number;
	/** The Workflow instance checking it, and until when it may. */
	in_flight: string | null;
	in_flight_until: number | null;
}

/** A logs alert's event row, PostHog's `LogsAlertEvent`. */
export interface StoredLogsAlertEvent {
	id: string;
	alert_id: string;
	kind: LogsAlertEventKind;
	created_at: number;
	result_count: number | null;
	threshold_breached: boolean;
	state_before: string;
	state_after: string;
	error_message: string | null;
	query_duration_ms: number | null;
}

/** A logs alert as the API answers it: its latest check error, and its last day's states. */
export interface LogsAlertView {
	alert: StoredLogsAlert;
	last_error_message: string | null;
	state_timeline: Array<{ start: number; end: number; state: string; enabled: boolean }>;
}

/** Why a write was refused: a status, the API's code, PostHog's words, and the field at fault. */
export interface LogsAlertRefusal {
	status: 400 | 404 | 409;
	code: string;
	detail: string;
	attr?: string;
}

export type LogsAlertOutcome = { alert: LogsAlertView } | { refused: LogsAlertRefusal };

/** What a project's logs alerts are kept by. */
export interface LogsAlertSettings extends Pick<AlertSettings, "timezone" | "dailyBytes"> {
	/** The most logs alerts a project keeps: `LOGS_ALERTS_MAX`, PostHog's 20. */
	maxLogsAlerts?: number;
}

/** What a logs alert's scope, threshold and windows are: the fields an owner writes. */
export interface LogsAlertFields {
	name: string;
	enabled: boolean;
	severity_levels: string[];
	service_names: string[];
	filters: unknown[] | null;
	threshold_count: number;
	threshold_operator: "above" | "below";
	window_minutes: number;
	evaluation_periods: number;
	datapoints_to_alarm: number;
	cooldown_minutes: number;
	snooze_until: number | null;
	schedule_restriction: ScheduleRestriction | null;
}

/** A new logs alert, its fields read by the API. */
export interface NewLogsAlert extends LogsAlertFields {
	by: string;
	now: number;
}

/** A change to one: only what is sent. `snooze_until` null unsnoozes. */
export interface LogsAlertChange extends Partial<LogsAlertFields> {
	by: string;
	now: number;
}

/** Which of an alert's events a read asks for: newest first. */
export interface LogsAlertEventsQuery {
	kind?: LogsAlertEventKind;
	limit: number;
	offset: number;
}

/** The checks a Workflow instance runs: the alerts it took, as they were. */
export interface LogsAlertCheckContext {
	alerts: Array<{ rules: StoredLogsAlert; revision: number }>;
	timezone: string;
	budget: { daily: number; spent: number; resets: number };
}

/** One alert's check, as its Workflow instance hands it back to be recorded. */
export interface LogsAlertCheckResult {
	alert_id: string;
	revision: number;
	outcome: LifecycleOutcome;
	result_count: number | null;
	threshold_breached: boolean;
	error_message: string | null;
	query_duration_ms: number | null;
	/** Whether a queue took its notification: one not taken rolls the alert back, so the next check notifies again. */
	delivered: boolean;
	/** Whether quiet hours began before it notified: nothing is saved but its next check. */
	suppressed: boolean;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** How long a project's tick may run: PostHog's activity timeout, five minutes, less a minute. */
export const LOGS_CHECK_BUDGET_MS = 4 * MINUTE_MS;
/** How long after a Workflow would not start one is tried again. */
const START_RETRY_MS = MINUTE_MS;

interface LogsAlertRow extends Record<string, SqlStorageValue> {
	id: string;
	name: string;
	enabled: number;
	severity_levels: string;
	service_names: string;
	filters: string | null;
	threshold_count: number;
	threshold_operator: string;
	window_minutes: number;
	check_interval_minutes: number;
	state: string;
	evaluation_periods: number;
	datapoints_to_alarm: number;
	cooldown_minutes: number;
	snooze_until: number | null;
	schedule_restriction: string | null;
	next_check_at: number | null;
	last_notified_at: number | null;
	last_checked_at: number | null;
	consecutive_failures: number;
	first_enabled_at: number | null;
	created_at: number;
	created_by: string;
	updated_at: number | null;
	revision: number;
	in_flight: string | null;
	in_flight_until: number | null;
}

interface EventRow extends Record<string, SqlStorageValue> {
	id: string;
	alert_id: string;
	kind: string;
	created_at: number;
	result_count: number | null;
	threshold_breached: number;
	state_before: string;
	state_after: string;
	error_message: string | null;
	query_duration_ms: number | null;
}

const alertOf = (row: LogsAlertRow): StoredLogsAlert => ({
	id: row.id,
	name: row.name,
	enabled: row.enabled === 1,
	severity_levels: parsed<string[]>(row.severity_levels, []),
	service_names: parsed<string[]>(row.service_names, []),
	filters: parsed<unknown[] | null>(row.filters, null),
	threshold_count: row.threshold_count,
	threshold_operator: row.threshold_operator === "below" ? "below" : "above",
	window_minutes: row.window_minutes,
	check_interval_minutes: row.check_interval_minutes,
	state: row.state as LifecycleState,
	evaluation_periods: row.evaluation_periods,
	datapoints_to_alarm: row.datapoints_to_alarm,
	cooldown_minutes: row.cooldown_minutes,
	snooze_until: row.snooze_until,
	schedule_restriction: parsed<ScheduleRestriction | null>(row.schedule_restriction, null),
	next_check_at: row.next_check_at,
	last_notified_at: row.last_notified_at,
	last_checked_at: row.last_checked_at,
	consecutive_failures: row.consecutive_failures,
	first_enabled_at: row.first_enabled_at,
	created_at: row.created_at,
	created_by: row.created_by,
	updated_at: row.updated_at,
	revision: row.revision,
	in_flight: row.in_flight,
	in_flight_until: row.in_flight_until,
});

const eventOf = (row: EventRow): StoredLogsAlertEvent => ({
	id: row.id,
	alert_id: row.alert_id,
	kind: row.kind as LogsAlertEventKind,
	created_at: row.created_at,
	result_count: row.result_count,
	threshold_breached: row.threshold_breached === 1,
	state_before: row.state_before,
	state_after: row.state_after,
	error_message: row.error_message,
	query_duration_ms: row.query_duration_ms,
});

/** Thrown inside a write's transaction, which then keeps nothing; answered as the refusal. */
class Refused extends Error {
	readonly refusal: LogsAlertRefusal;
	constructor(refusal: LogsAlertRefusal) {
		super(refusal.detail);
		this.refusal = refusal;
	}
}

const refuse = (detail: string, attr?: string): Refused =>
	new Refused({ status: 400, code: "invalid_value", detail, ...(attr ? { attr } : {}) });

/**
 * The filters a check can count by: PostHog's `_validate_filters`, in this
 * API's names, required of every alert but a draft (disabled).
 */
const hasScope = (fields: Pick<LogsAlertFields, "severity_levels" | "service_names" | "filters">) =>
	fields.severity_levels.length > 0 ||
	fields.service_names.length > 0 ||
	(fields.filters?.length ?? 0) > 0;

const SCOPE_REQUIRED =
	"At least one filter is required (severity_levels, service_names, or filters).";

/** The fields whose change starts an alert over, PostHog's `threshold_or_filter_fields`. */
const THRESHOLD_FIELDS = [
	"threshold_count",
	"threshold_operator",
	"severity_levels",
	"service_names",
	"filters",
	"datapoints_to_alarm",
	"evaluation_periods",
] as const;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The project's logs alerts, their events and their schedule, over the object's SQL. */
export class LogsAlertBook {
	private readonly sql: Sql;
	private readonly transact: Transact;
	/** The insight alerts' book: the day's reads every kind of alert check shares. */
	private readonly alerts: AlertBook;

	constructor(sql: Sql, transact: Transact, alerts: AlertBook) {
		this.sql = sql;
		this.transact = transact;
		this.alerts = alerts;
	}

	private write<T>(work: () => T): T | { refused: LogsAlertRefusal } {
		try {
			return this.transact(work);
		} catch (error) {
			if (error instanceof Refused) return { refused: error.refusal };
			throw error;
		}
	}

	// ---- Rows -----------------------------------------------------------------

	private row(id: string): StoredLogsAlert | null {
		const row = this.sql
			.exec<LogsAlertRow>("SELECT * FROM logs_alerts WHERE id = ?", id)
			.toArray()[0];
		return row ? alertOf(row) : null;
	}

	private put(alert: StoredLogsAlert): void {
		this.sql.exec(
			`INSERT INTO logs_alerts (id, name, enabled, severity_levels, service_names, filters, threshold_count,
				threshold_operator, window_minutes, check_interval_minutes, state, evaluation_periods, datapoints_to_alarm,
				cooldown_minutes, snooze_until, schedule_restriction, next_check_at, last_notified_at, last_checked_at,
				consecutive_failures, first_enabled_at, created_at, created_by, updated_at, revision, in_flight,
				in_flight_until)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled,
				severity_levels = excluded.severity_levels, service_names = excluded.service_names,
				filters = excluded.filters, threshold_count = excluded.threshold_count,
				threshold_operator = excluded.threshold_operator, window_minutes = excluded.window_minutes,
				check_interval_minutes = excluded.check_interval_minutes, state = excluded.state,
				evaluation_periods = excluded.evaluation_periods, datapoints_to_alarm = excluded.datapoints_to_alarm,
				cooldown_minutes = excluded.cooldown_minutes, snooze_until = excluded.snooze_until,
				schedule_restriction = excluded.schedule_restriction, next_check_at = excluded.next_check_at,
				last_notified_at = excluded.last_notified_at, last_checked_at = excluded.last_checked_at,
				consecutive_failures = excluded.consecutive_failures, first_enabled_at = excluded.first_enabled_at,
				updated_at = excluded.updated_at, revision = excluded.revision, in_flight = excluded.in_flight,
				in_flight_until = excluded.in_flight_until`,
			alert.id,
			alert.name,
			alert.enabled ? 1 : 0,
			JSON.stringify(alert.severity_levels),
			JSON.stringify(alert.service_names),
			alert.filters === null ? null : JSON.stringify(alert.filters),
			alert.threshold_count,
			alert.threshold_operator,
			alert.window_minutes,
			alert.check_interval_minutes,
			alert.state,
			alert.evaluation_periods,
			alert.datapoints_to_alarm,
			alert.cooldown_minutes,
			alert.snooze_until,
			alert.schedule_restriction === null ? null : JSON.stringify(alert.schedule_restriction),
			alert.next_check_at,
			alert.last_notified_at,
			alert.last_checked_at,
			alert.consecutive_failures,
			alert.first_enabled_at,
			alert.created_at,
			alert.created_by,
			alert.updated_at,
			alert.revision,
			alert.in_flight,
			alert.in_flight_until,
		);
	}

	private insertEvent(
		alertId: string,
		event: Omit<StoredLogsAlertEvent, "id" | "alert_id" | "created_at">,
		now: number,
	): void {
		this.sql.exec(
			`INSERT INTO logs_alert_events (id, alert_id, kind, created_at, result_count, threshold_breached,
				state_before, state_after, error_message, query_duration_ms)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			uuidT(now),
			alertId,
			event.kind,
			now,
			event.result_count,
			event.threshold_breached ? 1 : 0,
			event.state_before,
			event.state_after,
			event.error_message,
			event.query_duration_ms,
		);
	}

	/** A transition its owner asked for, PostHog's `apply_outcome` with a kind: its state and its row. */
	private transition(
		alert: StoredLogsAlert,
		outcome: { new_state: LifecycleState; consecutive_failures: number },
		kind: LogsAlertEventKind,
		now: number,
	): StoredLogsAlert {
		const applied = applyLogsOutcome(alert, outcome, kind);
		if (applied.event) {
			this.insertEvent(
				alert.id,
				{
					kind: applied.event.kind,
					result_count: null,
					threshold_breached: false,
					state_before: applied.event.state_before,
					state_after: applied.event.state_after,
					error_message: null,
					query_duration_ms: null,
				},
				now,
			);
		}
		return { ...alert, ...applied.fields };
	}

	// ---- Reads ----------------------------------------------------------------

	/**
	 * An alert as answered: its latest errored check's message
	 * (`last_error_message`), and its states over the last day
	 * (`state_timeline`), from its event rows.
	 */
	view(alert: StoredLogsAlert, now: number): LogsAlertView {
		const lastError =
			this.sql
				.exec<{ error_message: string | null }>(
					`SELECT error_message FROM logs_alert_events
					 WHERE alert_id = ? AND kind = 'check' AND error_message IS NOT NULL
					 ORDER BY created_at DESC, id DESC LIMIT 1`,
					alert.id,
				)
				.toArray()[0]?.error_message ?? null;
		const start = now - LOGS_ALERT_TIMELINE_HOURS * 60 * MINUTE_MS;
		const events = this.sql
			.exec<EventRow>(
				"SELECT * FROM logs_alert_events WHERE alert_id = ? AND created_at >= ? ORDER BY created_at, id",
				alert.id,
				start,
			)
			.toArray()
			.map(eventOf);
		const toggle =
			this.sql
				.exec<{ kind: string }>(
					`SELECT kind FROM logs_alert_events
					 WHERE alert_id = ? AND kind IN ('enable', 'disable') AND created_at < ?
					 ORDER BY created_at DESC, id DESC LIMIT 1`,
					alert.id,
					start,
				)
				.toArray()[0]?.kind ?? null;
		return {
			alert,
			last_error_message: lastError,
			state_timeline: logsAlertStateTimeline(
				events,
				alert,
				{ start, end: now },
				toggle as LogsAlertEventKind | null,
			),
		};
	}

	/** One alert, as answered. */
	get(id: string, now: number): LogsAlertView | null {
		const alert = this.row(id);
		return alert ? this.view(alert, now) : null;
	}

	/** Every alert, newest first; those a token made, where asked. */
	list(filter: { created_by?: string }, now: number): LogsAlertView[] {
		const rows = this.sql
			.exec<LogsAlertRow>(
				filter.created_by === undefined
					? "SELECT * FROM logs_alerts ORDER BY created_at DESC, id DESC"
					: "SELECT * FROM logs_alerts WHERE created_by = ? ORDER BY created_at DESC, id DESC",
				...(filter.created_by === undefined ? [] : [filter.created_by]),
			)
			.toArray();
		return rows.map((row) => this.view(alertOf(row), now));
	}

	/**
	 * An alert's events, PostHog's `events` action: newest first, without the
	 * quiet checks — a check that changed no state and erred not — and of one
	 * kind where asked. Null for no such alert.
	 */
	events(
		id: string,
		query: LogsAlertEventsQuery,
	): { events: StoredLogsAlertEvent[]; has_more: boolean } | null {
		if (!this.row(id)) return null;
		const rows = this.sql
			.exec<EventRow>(
				`SELECT * FROM logs_alert_events
				 WHERE alert_id = ?
				 AND (kind != 'check' OR error_message IS NOT NULL OR state_before != state_after)
				 ${query.kind === undefined ? "" : "AND kind = ?"}
				 ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
				id,
				...(query.kind === undefined ? [] : [query.kind]),
				query.limit + 1,
				query.offset,
			)
			.toArray()
			.map(eventOf);
		return { events: rows.slice(0, query.limit), has_more: rows.length > query.limit };
	}

	// ---- Writes ---------------------------------------------------------------

	/**
	 * An alert made, PostHog's `create`: a blank name "Untitled alert",
	 * enabled once if enabled, the project's cap, and due at once or after its
	 * quiet hours. The scope is required unless it is a draft (disabled, no
	 * filters): PostHog's `_validate_filters`.
	 */
	create(input: NewLogsAlert, settings: LogsAlertSettings): LogsAlertOutcome {
		return this.write(() => {
			const now = input.now;
			if (input.enabled && !hasScope(input)) throw refuse(SCOPE_REQUIRED, "filters");
			if (input.datapoints_to_alarm > input.evaluation_periods) {
				throw refuse(
					`Cannot exceed evaluation_periods (${input.datapoints_to_alarm} > ${input.evaluation_periods}).`,
					"datapoints_to_alarm",
				);
			}
			const cap = settings.maxLogsAlerts ?? MAX_LOGS_ALERTS;
			const count =
				this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM logs_alerts").toArray()[0]?.n ?? 0;
			if (count >= cap) throw refuse(`Maximum number of alerts (${cap}) reached for this team.`);
			const alert: StoredLogsAlert = {
				id: uuidT(now),
				name: input.name.trim() || "Untitled alert",
				enabled: input.enabled,
				severity_levels: input.severity_levels,
				service_names: input.service_names,
				filters: input.filters,
				threshold_count: input.threshold_count,
				threshold_operator: input.threshold_operator,
				window_minutes: input.window_minutes,
				check_interval_minutes: LOGS_ALERT_CHECK_INTERVAL_MINUTES,
				state: "not_firing",
				evaluation_periods: input.evaluation_periods,
				datapoints_to_alarm: input.datapoints_to_alarm,
				cooldown_minutes: input.cooldown_minutes,
				snooze_until: input.snooze_until,
				schedule_restriction: input.schedule_restriction,
				next_check_at: input.schedule_restriction
					? nextAllowedCheckAt(now, settings.timezone, input.schedule_restriction)
					: null,
				last_notified_at: null,
				last_checked_at: null,
				consecutive_failures: 0,
				first_enabled_at: input.enabled ? now : null,
				created_at: now,
				created_by: input.by,
				updated_at: now,
				revision: 0,
				in_flight: null,
				in_flight_until: null,
			};
			this.put(alert);
			return { alert: this.view(alert, now) };
		});
	}

	/**
	 * An alert changed, PostHog's `update`: the first transition that applies —
	 * enabling (not firing, failures cleared, first enabled once), disabling,
	 * a snooze or its end, else a new threshold, operator, scope, N or M (a
	 * snooze kept) — each with its row; `snooze_until` kept whatever won; due
	 * now (or after quiet hours) where its threshold, scope, window or quiet
	 * hours changed, or it was enabled with quiet hours. Null for no such alert.
	 */
	update(
		id: string,
		change: LogsAlertChange,
		settings: LogsAlertSettings,
	): LogsAlertOutcome | null {
		const outcome = this.write(() => {
			const current = this.row(id);
			if (!current) return null;
			const now = change.now;
			const pick = <K extends keyof LogsAlertFields>(key: K): StoredLogsAlert[K] =>
				(change[key] === undefined ? current[key] : change[key]) as StoredLogsAlert[K];
			const enabled = pick("enabled");
			const scope = {
				severity_levels: pick("severity_levels"),
				service_names: pick("service_names"),
				filters: pick("filters"),
			};
			if (enabled && !hasScope(scope)) throw refuse(SCOPE_REQUIRED, "filters");
			const periods = pick("evaluation_periods");
			const datapoints = pick("datapoints_to_alarm");
			if (datapoints > periods) {
				throw refuse(
					`Cannot exceed evaluation_periods (${datapoints} > ${periods}).`,
					"datapoints_to_alarm",
				);
			}
			const changed = (key: keyof LogsAlertFields) =>
				change[key] !== undefined && !same(change[key], current[key]);
			const thresholdChanged = THRESHOLD_FIELDS.some(changed);
			const windowChanged = changed("window_minutes");
			const restrictionChanged =
				change.schedule_restriction !== undefined && changed("schedule_restriction");
			const enabledChange =
				change.enabled !== undefined && change.enabled !== current.enabled ? change.enabled : null;
			let alert: StoredLogsAlert = {
				...current,
				...(change.name === undefined ? {} : { name: change.name.trim() || "Untitled alert" }),
				enabled,
				...scope,
				threshold_count: pick("threshold_count"),
				threshold_operator: pick("threshold_operator"),
				window_minutes: pick("window_minutes"),
				evaluation_periods: periods,
				datapoints_to_alarm: datapoints,
				cooldown_minutes: pick("cooldown_minutes"),
				schedule_restriction: pick("schedule_restriction"),
				updated_at: now,
				revision: current.revision + 1,
			};
			const snapshot = { state: current.state, consecutive_failures: current.consecutive_failures };
			if (enabledChange === true) {
				if (alert.first_enabled_at === null) alert.first_enabled_at = now;
				alert = this.transition(alert, controlPlane.enable(snapshot), "enable", now);
			} else if (enabledChange === false) {
				alert = this.transition(alert, controlPlane.disable(snapshot), "disable", now);
			} else if (change.snooze_until !== undefined) {
				alert =
					change.snooze_until === null
						? this.transition(alert, controlPlane.unsnooze(snapshot), "unsnooze", now)
						: this.transition(alert, controlPlane.snooze(snapshot), "snooze", now);
			} else if (thresholdChanged) {
				alert = this.transition(
					alert,
					controlPlane.thresholdChange(snapshot),
					"threshold_change",
					now,
				);
			}
			// The snooze's end is a time, not a state: kept beside whichever transition won.
			if (change.snooze_until !== undefined) alert.snooze_until = change.snooze_until;
			if (
				thresholdChanged ||
				windowChanged ||
				restrictionChanged ||
				(enabledChange === true && alert.schedule_restriction)
			) {
				alert.next_check_at = alert.schedule_restriction
					? nextAllowedCheckAt(now, settings.timezone, alert.schedule_restriction)
					: null;
			}
			this.put(alert);
			return { alert: this.view(alert, now) };
		});
		return outcome;
	}

	/** An alert deleted, its events with it. */
	remove(id: string): boolean {
		return this.transact(() => {
			if (!this.row(id)) return false;
			this.sql.exec("DELETE FROM logs_alert_events WHERE alert_id = ?", id);
			this.sql.exec("DELETE FROM logs_alerts WHERE id = ?", id);
			return true;
		});
	}

	/**
	 * A broken alert reset, PostHog's `reset` action: not firing, failures
	 * cleared, due at once, a `reset` row. Only a broken one: "Only broken
	 * alerts can be reset." at `state`. Null for no such alert.
	 */
	reset(id: string, now: number): LogsAlertOutcome | null {
		return this.write(() => {
			const current = this.row(id);
			if (!current) return null;
			if (current.state !== "broken") throw refuse("Only broken alerts can be reset.", "state");
			const alert = this.transition(
				{ ...current, next_check_at: null, updated_at: now, revision: current.revision + 1 },
				controlPlane.userReset({
					state: current.state,
					consecutive_failures: current.consecutive_failures,
				}),
				"reset",
				now,
			);
			this.put(alert);
			return { alert: this.view(alert, now) };
		});
	}

	// ---- The schedule ---------------------------------------------------------

	/**
	 * A tick's due alerts, PostHog's discovery: each enabled one due (its next
	 * check past or none), not broken, not snoozed into the future, not in
	 * flight. One in its quiet hours is moved to their first free minute; the
	 * rest are one Workflow instance's, in flight until it records them or
	 * its budget lapses. Null where there is nothing to check, or no Workflow
	 * to start: then nothing is marked.
	 */
	prepare(
		now: number,
		settings: LogsAlertSettings,
		project: string,
		start = true,
	): { instance: string; alertIds: string[] } | null {
		return this.transact(() => {
			const rows = this.sql
				.exec<LogsAlertRow>(
					`SELECT * FROM logs_alerts WHERE enabled = 1 AND state != 'broken'
					 AND (next_check_at IS NULL OR next_check_at <= ?)
					 AND (in_flight_until IS NULL OR in_flight_until <= ?)
					 ORDER BY next_check_at, id`,
					now,
					now,
				)
				.toArray()
				.map(alertOf)
				.filter((alert) => isLogsAlertDue(alert, now));
			const due: StoredLogsAlert[] = [];
			for (const alert of rows) {
				if (alert.schedule_restriction) {
					let allowed: number;
					try {
						allowed = nextAllowedCheckAt(now, settings.timezone, alert.schedule_restriction);
					} catch (error) {
						// Quiet hours that cannot be read leave this alert out and the rest in, as
						// PostHog's discovery skips a failing row; a tick later, so the alarm does not spin.
						console.error(
							"a logs alert's quiet hours could not be read",
							alert.id,
							error instanceof Error ? error.message : "error",
						);
						this.put({ ...alert, next_check_at: now + alert.check_interval_minutes * MINUTE_MS });
						continue;
					}
					if (allowed > now) {
						this.put({ ...alert, next_check_at: allowed });
						continue;
					}
				}
				due.push(alert);
			}
			if (!start || due.length === 0) return null;
			// A Workflow instance's id: the project's, as an id may spell it, and the tick.
			const instance = `logs-alerts-${project.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 60)}-${now}`;
			for (const alert of due) {
				this.put({ ...alert, in_flight: instance, in_flight_until: now + LOGS_CHECK_BUDGET_MS });
			}
			return { instance, alertIds: due.map((alert) => alert.id) };
		});
	}

	/** A tick its Workflow would not start: its alerts tried again in a minute. */
	retryLater(instance: string, now: number): void {
		this.sql.exec(
			"UPDATE logs_alerts SET in_flight_until = ? WHERE in_flight = ?",
			now + START_RETRY_MS,
			instance,
		);
	}

	/** What a Workflow instance checks: the alerts it took, still enabled, as they are now. */
	checkContext(
		instance: string,
		now: number,
		settings: LogsAlertSettings,
	): LogsAlertCheckContext | null {
		const alerts = this.sql
			.exec<LogsAlertRow>(
				"SELECT * FROM logs_alerts WHERE in_flight = ? AND enabled = 1 ORDER BY id",
				instance,
			)
			.toArray()
			.map(alertOf);
		if (alerts.length === 0) return null;
		return {
			alerts: alerts.map((rules) => ({ rules, revision: rules.revision })),
			timezone: settings.timezone,
			budget: this.alerts.budget(now, settings),
		};
	}

	/** An alert this instance holds, let go without a check. */
	private release(alert: StoredLogsAlert, instance: string): void {
		if (alert.in_flight !== instance) return;
		this.put({ ...alert, in_flight: null, in_flight_until: null });
	}

	/**
	 * A tick's checks recorded, PostHog's `_save_cohort_outcomes`: each alert
	 * still as its check read it gets the outcome — rolled back to its state
	 * before where a queue did not take its notification — its last check,
	 * its next on the five-minute grid at its project's slot and past its
	 * quiet hours, when it last notified where that was delivered, and a row
	 * where its state changed or it erred. One quiet hours began on is only
	 * moved past them; one changed since is let go. What the tick read is
	 * added to the day's. How many were recorded.
	 */
	record(
		instance: string,
		results: readonly LogsAlertCheckResult[],
		cost: CheckCost | null,
		now: number,
		settings: LogsAlertSettings,
		project: string,
	): number {
		return this.transact(() => {
			let recorded = 0;
			if (cost) this.alerts.spend(now, cost.scanned_bytes);
			for (const result of results) {
				const alert = this.row(result.alert_id);
				if (!alert || alert.in_flight !== instance) continue;
				if (alert.revision !== result.revision || !alert.enabled) {
					this.release(alert, instance);
					continue;
				}
				if (result.suppressed) {
					let allowed = alert.next_check_at;
					try {
						if (alert.schedule_restriction) {
							allowed = nextAllowedCheckAt(now, settings.timezone, alert.schedule_restriction);
						}
					} catch {
						// Quiet hours that cannot be read keep its next check as it was.
					}
					this.put({ ...alert, next_check_at: allowed, in_flight: null, in_flight_until: null });
					continue;
				}
				const committed = committedOutcome(alert, result.outcome, result.delivered);
				const applied = applyLogsOutcome(alert, committed);
				if (writesEventRow(alert.state, committed)) {
					this.insertEvent(
						alert.id,
						{
							kind: "check",
							result_count: result.result_count,
							threshold_breached: result.threshold_breached,
							state_before: alert.state,
							state_after: committed.new_state,
							error_message: result.outcome.error_message,
							query_duration_ms: result.query_duration_ms,
						},
						now,
					);
				}
				const notified =
					result.delivered &&
					result.outcome.notification !== "none" &&
					result.outcome.update_last_notified_at;
				this.put({
					...alert,
					...applied.fields,
					...(committed.disable ? { enabled: false } : {}),
					last_checked_at: now,
					next_check_at: nextLogsCheckAt(alert, project, settings.timezone, now),
					last_notified_at: notified ? now : alert.last_notified_at,
					in_flight: null,
					in_flight_until: null,
				});
				recorded++;
			}
			return recorded;
		});
	}

	/** Event rows past their 90 days deleted, once a day: how many. */
	prune(now: number): number {
		return this.transact(() => {
			const last =
				this.sql
					.exec<{ at: number }>("SELECT at FROM alert_jobs WHERE name = 'prune_logs'")
					.toArray()[0]?.at ?? null;
			if (last !== null && now < last + DAY_MS) return 0;
			const before =
				this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM logs_alert_events").toArray()[0]
					?.n ?? 0;
			this.sql.exec(
				"DELETE FROM logs_alert_events WHERE created_at < ?",
				now - LOGS_ALERT_EVENT_RETENTION_DAYS * DAY_MS,
			);
			const after =
				this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM logs_alert_events").toArray()[0]
					?.n ?? 0;
			this.sql.exec(
				"INSERT INTO alert_jobs (name, at) VALUES ('prune_logs', ?) ON CONFLICT (name) DO UPDATE SET at = excluded.at",
				now,
			);
			return before - after;
		});
	}

	/**
	 * When the alarm should next wake for logs alerts: the earliest due time
	 * of an enabled one not broken — its next check, a future snooze's end —
	 * or a running tick's budget; and the next daily prune while there are
	 * events. Null for nothing to do.
	 */
	nextAlarm(now: number, checking = true): number | null {
		const times: number[] = [];
		if (checking) {
			const row = this.sql
				.exec<{ at: number | null }>(
					`SELECT min(CASE WHEN in_flight_until IS NOT NULL AND in_flight_until > ? THEN in_flight_until
						WHEN state = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until > coalesce(next_check_at, 0)
							THEN snooze_until
						ELSE coalesce(next_check_at, 0) END) AS at
					 FROM logs_alerts WHERE enabled = 1 AND state != 'broken'`,
					now,
				)
				.toArray()[0];
			if (row?.at !== null && row?.at !== undefined) times.push(Math.max(row.at, now));
		}
		const events =
			this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM logs_alert_events").toArray()[0]?.n ??
			0;
		if (events > 0) {
			const last =
				this.sql
					.exec<{ at: number }>("SELECT at FROM alert_jobs WHERE name = 'prune_logs'")
					.toArray()[0]?.at ?? null;
			times.push(last === null ? now : Math.max(last + DAY_MS, now));
		}
		return times.length > 0 ? Math.min(...times) : null;
	}
}
