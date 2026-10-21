/**
 * Insight alerts for the library's tests (API.md §5.29): the object's work
 * on `node:sqlite`, rows written straight to its tables as PostHog's tests
 * write models with the ORM (`_create_alert`, `_create_alert_check` in
 * `posthog/temporal/tests/test_alerts_activities.py` at `6e7cc9f`), and a
 * check run as the Workflow runs one (`runAlertCheck`) over the object's
 * alert book, each step tried as its policy allows.
 */

import type { ActiveAlertDestination, CheckOutcome } from "@plovent/alerts";
import type { AlertCheckKit, AlertCheckObject, CheckSteps } from "./alert-checks.ts";
import { runAlertCheck } from "./alert-checks.ts";
import type { AlertEvent, AlertSettings, StoredAlert, StoredAlertCheck } from "./alerts.ts";
import { Library } from "./object.ts";
import type { Sql } from "./sql.ts";

/** The project's settings: UTC, PostHog's week, PostHog's limits. */
export const SETTINGS: AlertSettings = {
	timezone: "UTC",
	weekStart: "sunday",
	maxAlerts: 200,
	maxRealTimeAlerts: 10,
};

export const PROJECT = "test";

/** PostHog's `_valid_trends_query()`: a daily trend drawn as one number, a total trend here. */
export const TOTAL_TREND = {
	v: 1,
	kind: "trend",
	series: [{ event: "$pageview" }],
	interval: "total",
};

/** PostHog's `_default_threshold_configuration()`. */
export const UPPER_100 = { type: "absolute", bounds: { upper: 100 } };

/** An insight written straight to its table: its id. */
export function insightRow(
	library: Library,
	fields: { question?: Record<string, unknown>; deleted?: boolean; name?: string } = {},
	now = Date.parse("2026-01-01T00:00:00Z"),
): number {
	return library.insights.insert(
		{
			short_id: library.insights.freeShortId(),
			name: fields.name ?? "insight",
			derived_name: null,
			description: null,
			question: fields.question ?? TOTAL_TREND,
			display: null,
			favorited: false,
			tags: [],
			deleted: fields.deleted ?? false,
			created_at: now,
			created_by: "tok_1",
			agent_made: false,
			last_modified_at: now,
			last_modified_by: "tok_1",
			updated_at: now,
		},
		[],
	);
}

export interface AlertFields {
	insight?: { question?: Record<string, unknown>; deleted?: boolean; name?: string };
	/** An insight already written, in place of a new one. */
	insightId?: number;
	name?: string;
	enabled?: boolean;
	state?: string;
	calculation_interval?: string;
	config?: unknown;
	condition?: unknown;
	threshold_configuration?: Record<string, unknown> | null;
	detector_config?: Record<string, unknown> | null;
	evaluation_delay_intervals?: number;
	skip_weekend?: boolean;
	schedule_restriction?: Record<string, unknown> | null;
	schedule_start_time?: string | null;
	snoozed_until?: number | null;
	next_check_at?: number | null;
	created_at?: number;
}

let made = 0;

/**
 * An alert written straight to its table, with its insight and threshold,
 * PostHog's `_create_alert`: checked by nothing, as the ORM checks nothing.
 * Its id, time-ordered as PostHog's UUIDTs are.
 */
export function alertRow(sql: Sql, library: Library, fields: AlertFields = {}): string {
	const insightId = fields.insightId ?? insightRow(library, fields.insight);
	const created = fields.created_at ?? Date.parse("2026-01-01T00:00:00Z");
	made++;
	const id = `0190${String(made).padStart(4, "0")}-0000-7000-8000-${String(made).padStart(12, "0")}`;
	const threshold =
		fields.threshold_configuration === null
			? null
			: {
					id: `${id}-threshold`,
					created_at: created,
					name: "",
					configuration: fields.threshold_configuration ?? UPPER_100,
				};
	sql.exec(
		`INSERT INTO alerts (id, insight_id, name, created_by, created_at, enabled, state, condition, config,
			threshold, detector_config, calculation_interval, evaluation_delay_intervals, skip_weekend,
			schedule_restriction, schedule_start_time, snoozed_until, next_check_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id,
		insightId,
		fields.name ?? "alert",
		"tok_1",
		created,
		fields.enabled === false ? 0 : 1,
		fields.state ?? "Not firing",
		JSON.stringify(fields.condition ?? { type: "absolute_value" }),
		JSON.stringify(fields.config ?? { type: "TrendsAlertConfig", series_index: 0 }),
		threshold === null ? null : JSON.stringify(threshold),
		fields.detector_config ? JSON.stringify(fields.detector_config) : null,
		fields.calculation_interval ?? "daily",
		fields.evaluation_delay_intervals ?? 0,
		fields.skip_weekend ? 1 : 0,
		fields.schedule_restriction ? JSON.stringify(fields.schedule_restriction) : null,
		fields.schedule_start_time ?? null,
		fields.snoozed_until ?? null,
		fields.next_check_at ?? null,
	);
	return id;
}

/** Columns of an alert changed straight in its table, PostHog's `filter(...).update(...)`: JSON for objects. */
export function updateAlertRow(sql: Sql, id: string, fields: Record<string, unknown>): void {
	for (const [column, value] of Object.entries(fields)) {
		const stored =
			value !== null && typeof value === "object"
				? JSON.stringify(value)
				: typeof value === "boolean"
					? value
						? 1
						: 0
					: value;
		sql.exec(`UPDATE alerts SET ${column} = ? WHERE id = ?`, stored, id);
	}
}

/** The alert as kept. */
export function alertOf(library: Library, id: string): StoredAlert | null {
	return library.alerts.alert(id)?.alert ?? null;
}

/** Its checks, newest first. */
export function checksOf(library: Library, id: string): StoredAlertCheck[] {
	return library.alerts.alert(id, { limit: 500, offset: 0 })?.checks ?? [];
}

/** The object's alert book, as a check's Workflow asks it through the object's client. */
export function bookObject(
	library: Library,
	settings: AlertSettings = SETTINGS,
	project = PROJECT,
): AlertCheckObject {
	const book = library.alerts;
	return {
		alertCheckContext: async (alertId) => book.checkContext(alertId, settings.timezone),
		recordAlertCheck: async (alertId, instance, fingerprint, outcome: CheckOutcome, now) =>
			book.record(alertId, instance, fingerprint, outcome, now, settings, project),
		recordFailedAlertCheck: async (alertId, instance, fingerprint, error, now) =>
			book.recordFailure(alertId, instance, fingerprint, error, now, settings, project),
		alertNotification: async (checkId) => book.pendingNotification(checkId),
		recordAlertDelivery: async (checkId, targets, now) =>
			book.recordDelivery(checkId, targets, now),
	};
}

/**
 * Steps as a Workflow runs them, with no waiting: each tried as its policy
 * allows, its name logged each time it ends, `failed` where it threw.
 */
export function testSteps(log: string[] = []): CheckSteps & { configs: Map<string, unknown> } {
	const configs = new Map<string, unknown>();
	return {
		configs,
		async do(name, config, run) {
			configs.set(name, config);
			const tries = (config.retries?.limit ?? 0) + 1;
			let failure: unknown;
			for (let attempt = 1; attempt <= tries; attempt++) {
				try {
					const value = await run();
					log.push(name);
					return value;
				} catch (error) {
					log.push(`${name} failed`);
					failure = error;
				}
			}
			throw failure;
		},
	};
}

/** What a check's kit was asked and sent. */
export interface KitLog {
	asked: Array<Record<string, unknown>>;
	emitted: Array<AlertEvent & { uuid: string }>;
}

/**
 * A kit whose questions are answered by `answer` and whose events reach
 * `targets`, logging both: a destination's receipt each.
 */
export function testKit(
	answer: (question: Record<string, unknown>, asked: number) => unknown,
	targets: (
		event: AlertEvent & { uuid: string },
		sent: number,
	) => ActiveAlertDestination[] | Promise<ActiveAlertDestination[]> = () => [],
): AlertCheckKit & KitLog {
	const asked: Array<Record<string, unknown>> = [];
	const emitted: Array<AlertEvent & { uuid: string }> = [];
	return {
		asked,
		emitted,
		ask: async (question) => {
			asked.push(question);
			return answer(question, asked.length);
		},
		emit: async (event) => {
			emitted.push(event);
			return targets(event, emitted.length);
		},
	};
}

/** One check of an alert, now, as its Workflow runs it: the steps it ran, in order. */
export async function checkNow(
	library: Library,
	alertId: string,
	kit: AlertCheckKit,
	now: number,
	instance = `alert-${alertId}-${now}`,
	settings: AlertSettings = SETTINGS,
): Promise<string[]> {
	const log: string[] = [];
	await runAlertCheck(
		testSteps(log),
		bookObject(library, settings),
		kit,
		{ alertId, instance },
		() => now,
	);
	return log;
}

/** A trend's answer as `/v0/query` gives it, of one series' total: a total trend's. */
export const totalAnswer = (total: number, label = "$pageview") => ({
	kind: "trend",
	results: {
		periods: ["2026-01-01T00:00:00Z"],
		series: [{ series: 0, label, event: label, math: "total", values: [total], total }],
	},
	meta: {},
});

/** An error as the API throws one: its status, and its body's code and detail. */
export const apiError = (status: number, code: string, detail: string): Error =>
	Object.assign(new Error(detail), { status, body: { type: "invalid_request", code, detail } });

/** A destination that took an event: a webhook's. */
export const WEBHOOK: ActiveAlertDestination = {
	id: "0190f0aa-0000-7000-8000-00000000beef",
	name: "Webhook example.com",
	destination_type: "webhook",
};
