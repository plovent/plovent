/**
 * PostHog's tests of running an insight alert's check, on the library
 * object's alert book (`AlertBook`): `posthog/temporal/tests/
 * test_alerts_activities.py` and `test_alerts_retrieval.py` at `6e7cc9f`.
 * PostHog's phases are Plovent's this way:
 *
 * - `retrieve_due_alerts` and `prepare_alert`'s schedule are the alarm's
 *   `prepare`: the due alerts, in PostHog's order, each skipped for a
 *   weekend, quiet hours or a snooze, or started; and the Workflow's
 *   prepare step, `checkContext`, which finds nothing to do for an alert
 *   gone, disabled, or whose insight was deleted.
 * - `prepare_alert`'s validation and `evaluate_alert`'s evaluation are
 *   `@plovent/alerts`' `evaluateAlert`, whose outcome `record` writes, as
 *   `evaluate_alert` writes under its lock; `record_failed_evaluation` is
 *   `recordFailure`. Where PostHog patches `check_alert_for_insight`, these
 *   record the outcome it would have given; where its patch is the query,
 *   these run `evaluateAlert` over an answer as `/v0/query` gives one.
 * - `notify_alert` is the check's kept event, sent and its receipts
 *   recorded (`pendingNotification`, `recordDelivery`). PostHog emails the
 *   first error of a streak and an auto-disable; here those are the
 *   `$insight_alert_errored` and `$insight_alert_auto_disabled` events,
 *   and there is no email, so receipts are destinations' only.
 * - `cleanup_alert_checks` is `prune`.
 *
 * Left out, each PostHog's own machinery with nothing of it here: admission
 * slots and their leases and heartbeats (a check in flight is a mark on its
 * alert, `in_flight`, here), query cancellation, the AI detector and its
 * executors and queues, email and its availability, plan entitlements,
 * in-app notifications, SLO events and metrics, Redis, and the team
 * round-robin of a scheduler that serves many projects (`test_retrieve_due_alerts_uses_team_rank_rounds`):
 * the object is one project's. SQL alerts' cases
 * (`test_detector_unavailable_data_routes_through_evaluate_alert`, at
 * `019dfc5109`) run `evaluateAlert` over an SQL answer as `/v0/sql` gives
 * one, its probe reporting the query's own `LIMIT` as the API does.
 * Parameterized rows are named as pytest names them.
 */

import {
	alertCheckOffset,
	type CheckOutcome,
	evaluateAlert,
	pythonIsoformat,
	THRESHOLD_BOUNDS_REQUIRED_MESSAGE,
} from "@plovent/alerts";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	alertOf,
	alertRow,
	apiError,
	checkNow,
	checksOf,
	PROJECT,
	SETTINGS,
	testKit,
	totalAnswer,
	updateAlertRow,
	WEBHOOK,
} from "./alerts.fixture.ts";
import { CHECK_BUDGET_MS } from "./alerts.ts";
import { Library } from "./object.ts";
import type { Sql } from "./sql.ts";

/** The object's work over a fresh `node:sqlite`. */
function alertsWork(): { sql: Sql & { db: unknown }; library: Library } {
	const sql = nodeSql();
	return { sql, library: new Library(sql) };
}

const at = (iso: string) => Date.parse(iso);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** What the Workflow's prepare step reads back; its fingerprint, which a record holds to. */
function contextOf(library: Library, id: string) {
	const context = library.alerts.checkContext(id, SETTINGS.timezone);
	if (!context) throw new Error(`no context for ${id}`);
	return context;
}

/** An outcome recorded, as the record step records it: against the fingerprint read. */
function record(
	library: Library,
	id: string,
	outcome: CheckOutcome,
	now: number,
	fingerprint = contextOf(library, id).fingerprint,
	instance = `alert-${id}-${now}`,
) {
	return library.alerts.record(id, instance, fingerprint, outcome, now, SETTINGS, PROJECT);
}

const result = (value: number | null, breaches: string[] | null = null): CheckOutcome => ({
	kind: "result",
	result: { value, breaches },
});

/** A check written straight to its table, PostHog's `_create_alert_check`. */
function checkRow(
	sql: Sql,
	alertId: string,
	fields: { created_at: number; state?: string; targets_notified?: unknown },
): void {
	sql.exec(
		`INSERT INTO alert_checks (id, alert_id, created_at, calculated_value, condition, state, targets_notified)
		 VALUES (?, ?, ?, 1.0, '{"type":"absolute_value"}', ?, ?)`,
		`check-${alertId}-${fields.created_at}`,
		alertId,
		fields.created_at,
		fields.state ?? "Not firing",
		JSON.stringify(fields.targets_notified ?? {}),
	);
}

describe("TestRetrieveDueAlerts", () => {
	it("test_records_metrics_for_due_alerts", () => {
		// Its metrics are PostHog's; the due alert alone is selected.
		const { sql, library } = alertsWork();
		const due = alertRow(sql, library, { next_check_at: at("2026-09-09T11:00:00Z") });
		alertRow(sql, library, { next_check_at: at("2026-09-09T13:00:00Z") });
		const started = library.alerts.prepare(at("2026-09-09T12:00:00Z"), SETTINGS);
		expect(started.map((check) => check.alertId)).toEqual([due]);
	});
});

describe("TestPrepareAlert", () => {
	it("test_skip_when_alert_not_found", () => {
		const { library } = alertsWork();
		expect(
			library.alerts.checkContext("0190ffff-0000-7000-8000-000000000000", SETTINGS.timezone),
		).toBeNull();
	});

	it.each([
		["disabled", null, { enabled: false }, false],
		["insight_deleted", null, { insight: { deleted: true } }, false],
		["not_due", "2024-06-03T10:00:00Z", { next_check_at: at("2024-06-03T11:00:00Z") }, false],
		// A Saturday.
		["weekend", "2024-12-21T08:00:00Z", { skip_weekend: true, schedule_start_time: "08:30" }, true],
		// Inside the 22:00 to 07:00 quiet window.
		[
			"quiet_hours",
			"2024-06-03T22:30:00Z",
			{ schedule_restriction: { blocked_windows: [{ start: "22:00", end: "07:00" }] } },
			true,
		],
		[
			"snoozed_future",
			"2024-06-03T10:00:00Z",
			{ snoozed_until: at("2024-06-03T12:00:00Z"), state: "Snoozed" },
			false,
		],
	] as const)("test_skip_branches[%s]", (_id, frozen, fields, advances) => {
		const { sql, library } = alertsWork();
		const now = frozen === null ? at("2026-01-02T12:00:00Z") : at(frozen);
		const id = alertRow(sql, library, fields);
		expect(library.alerts.prepare(now, SETTINGS)).toEqual([]);
		const refreshed = alertOf(library, id);
		// Nothing in flight: the skip holds no check.
		expect(refreshed?.in_flight).toBeNull();
		if (advances) {
			expect(refreshed?.next_check_at).not.toBeNull();
			// Advanced at or past now.
			expect(refreshed?.next_check_at).toBeGreaterThanOrEqual(now);
		} else {
			// Non-advancing skips leave next_check_at untouched.
			expect(refreshed?.next_check_at).toBe(
				"next_check_at" in fields ? fields.next_check_at : null,
			);
		}
		// The Workflow's prepare finds nothing to check where the alert or its insight is off.
		if (_id === "disabled" || _id === "insight_deleted") {
			expect(library.alerts.checkContext(id, SETTINGS.timezone)).toBeNull();
		}
	});

	it("test_snoozed_future_preserves_snoozed_until", () => {
		const { sql, library } = alertsWork();
		const snoozed = at("2024-06-03T12:00:00Z");
		const id = alertRow(sql, library, { snoozed_until: snoozed, state: "Snoozed" });
		library.alerts.prepare(at("2024-06-03T10:00:00Z"), SETTINGS);
		expect(alertOf(library, id)?.snoozed_until).toBe(snoozed);
	});

	it("test_snoozed_until_in_past_is_cleared_and_evaluation_proceeds", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library, {
			snoozed_until: at("2024-06-03T09:00:00Z"),
			state: "Snoozed",
		});
		const started = library.alerts.prepare(at("2024-06-03T10:00:00Z"), SETTINGS);
		expect(started.map((check) => check.alertId)).toEqual([id]);
		const refreshed = alertOf(library, id);
		expect(refreshed?.snoozed_until).toBeNull();
		expect(refreshed?.state).toBe("Not firing");
		expect(library.alerts.checkContext(id, SETTINGS.timezone)).not.toBeNull();
	});

	it("test_auto_disable_when_threshold_bounds_empty", async () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library, {
			threshold_configuration: { type: "absolute", bounds: {} },
		});
		const kit = testKit(() => {
			throw new Error("the question is never asked");
		});
		await checkNow(library, id, kit, at("2026-01-02T12:00:00Z"));
		expect(kit.asked).toEqual([]);
		const refreshed = alertOf(library, id);
		expect(refreshed?.enabled).toBe(false);
		expect(refreshed?.state).toBe("Errored");
		expect(checksOf(library, id)[0]?.error).toEqual({ message: THRESHOLD_BOUNDS_REQUIRED_MESSAGE });
		// PostHog emails that it was disabled; its destinations hear it here.
		expect(kit.emitted.map((event) => event.event)).toEqual(["$insight_alert_auto_disabled"]);
		expect(kit.emitted[0]?.properties.error_message).toBe(THRESHOLD_BOUNDS_REQUIRED_MESSAGE);
	});

	it("test_auto_disable_when_config_invalid", async () => {
		const { sql, library } = alertsWork();
		// A config without its required "type".
		const id = alertRow(sql, library, { config: { series_index: 0 } });
		const kit = testKit(() => totalAnswer(1));
		await checkNow(library, id, kit, at("2026-01-02T12:00:00Z"));
		const refreshed = alertOf(library, id);
		expect(refreshed?.enabled).toBe(false);
		expect(refreshed?.state).toBe("Errored");
		// Disabling writes a check recording it.
		const checks = checksOf(library, id);
		expect(checks).toHaveLength(1);
		expect(checks[0]?.state).toBe("Errored");
		expect(checks[0]?.calculated_value).toBeNull();
		const reason = kit.emitted[0]?.properties.error_message as string;
		expect(reason).toContain("Unsupported alert config type");
		expect(checks[0]?.error?.message).toContain(reason);
		expect(kit.asked).toEqual([]);
	});

	it("test_auto_disable_when_the_insight_query_can_no_longer_run", async () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library, {
			insight: {
				question: {
					v: 1,
					kind: "funnel",
					steps: [{ event: "$pageview" }, { event: "$pageview" }],
				},
			},
			config: { type: "FunnelsAlertConfig", metric: "conversion_from_start", funnel_step: null },
		});
		// The question as `/v0/query` would refuse it now.
		const kit = testKit(() => {
			throw apiError(400, "invalid_value", "Funnels require at least two steps.");
		});
		await checkNow(library, id, kit, at("2026-01-02T12:00:00Z"));
		const refreshed = alertOf(library, id);
		expect(refreshed?.enabled).toBe(false);
		expect(refreshed?.state).toBe("Errored");
		expect(checksOf(library, id)[0]?.error).toEqual({
			message: "Funnels require at least two steps.",
			code: "invalid_configuration",
		});
	});

	it("test_evaluate_for_valid_alert[False]", () => {
		// `[True]` is Redis being unreachable, which there is none of here.
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const now = at("2026-01-02T12:00:00Z");
		expect(library.alerts.prepare(now, SETTINGS)).toEqual([
			{ alertId: id, instance: `alert-${id}-${now}`, due: at("2026-01-01T00:00:00Z") },
		]);
		expect(library.alerts.checkContext(id, SETTINGS.timezone)?.fingerprint).toMatch(
			/^[0-9a-f]{16}$/,
		);
	});
});

describe("TestEvaluateAlert", () => {
	const NOW = at("2026-09-09T12:00:00Z");

	it.each([
		// PostHog's AI detector there; a z-score here, which is not refused.
		[
			"changes0-None",
			{ detector_config: { type: "zscore", threshold: 0.95, window: 30 } },
			result(5),
		],
		["changes1-None", { enabled: false }, result(5)],
		["changes2-None", { calculation_interval: "monthly" }, result(5)],
		[
			"changes3-evaluation_error3",
			{ detector_config: { type: "zscore", threshold: 0.95, window: 30 } },
			{ kind: "error", error: { message: "query failed" } } as CheckOutcome,
		],
		[
			"changes4-evaluation_error4",
			{ detector_config: { type: "zscore", threshold: 0.95, window: 30 } },
			{
				kind: "disable",
				reason: "invalid configuration",
				code: "invalid_configuration",
			} as CheckOutcome,
		],
		["None-None", null, result(5)],
	] as const)(
		"test_executor_and_evaluation_use_the_same_config_snapshot[%s]",
		(_id, changes, outcome) => {
			// The check reads the alert; it changes, or goes, before the check is recorded.
			const { sql, library } = alertsWork();
			const id = alertRow(sql, library);
			const before = alertOf(library, id);
			const { fingerprint } = contextOf(library, id);
			if (changes === null) sql.exec("DELETE FROM alerts WHERE id = ?", id);
			else updateAlertRow(sql, id, changes);
			expect(record(library, id, outcome, NOW, fingerprint)).toEqual({ check: null });
			expect(sql.exec("SELECT count(*) AS n FROM alert_checks").toArray()).toEqual([{ n: 0 }]);
			if (changes !== null) {
				const saved = alertOf(library, id);
				expect(saved?.state).toBe(before?.state);
				expect(saved?.next_check_at).toBe(before?.next_check_at);
			}
		},
	);

	it.each([["insight"], ["threshold"]] as const)(
		"test_evaluation_inputs_cannot_change_between_comparison_and_save[%s]",
		(input) => {
			// One call at a time reaches the object, and a record is one transaction: an
			// edit lands before it, and the check is not written, or after, and the check
			// written holds to the inputs it compared, the edit kept.
			const { sql, library } = alertsWork();
			const id = alertRow(sql, library);
			const edit = () => {
				if (input === "insight") {
					sql.exec(
						"UPDATE insights SET name = 'Changed metric' WHERE id = ?",
						alertOf(library, id)?.insight_id,
					);
				} else {
					const threshold = alertOf(library, id)?.threshold;
					updateAlertRow(sql, id, {
						threshold: {
							...threshold,
							configuration: { type: "absolute", bounds: { upper: 200 } },
						},
					});
				}
			};
			const { fingerprint } = contextOf(library, id);
			edit();
			expect(record(library, id, result(5), NOW, fingerprint)).toEqual({ check: null });
			const second = alertRow(sql, library);
			const compared = contextOf(library, second).fingerprint;
			expect(record(library, second, result(5), NOW, compared).check).not.toBeNull();
		},
	);

	it("test_evaluate_not_firing_no_breaches", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const [started] = library.alerts.prepare(NOW, SETTINGS);
		expect(alertOf(library, id)?.in_flight).toBe(started?.instance);
		const recorded = record(library, id, result(5), NOW, undefined, started?.instance);
		expect(recorded.check?.state).toBe("Not firing");
		// Released.
		expect(alertOf(library, id)?.in_flight).toBeNull();
	});

	it("test_evaluate_leaves_the_slot_a_later_attempt_holds", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const [first] = library.alerts.prepare(NOW, SETTINGS);
		const { fingerprint } = contextOf(library, id);
		// The first check outlives its budget, and the alarm starts another.
		const later = NOW + CHECK_BUDGET_MS + MINUTE;
		const [second] = library.alerts.prepare(later, SETTINGS);
		expect(second?.instance).not.toBe(first?.instance);
		// The first records at last: its check is written, and the second keeps its mark.
		const recorded = library.alerts.record(
			id,
			first?.instance as string,
			fingerprint,
			result(5),
			later,
			SETTINGS,
			PROJECT,
		);
		expect(recorded.check).not.toBeNull();
		expect(alertOf(library, id)?.in_flight).toBe(second?.instance);
	});

	it("test_evaluate_firing_with_breaches", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const recorded = record(library, id, result(100, ["value above threshold"]), NOW);
		expect(recorded.check?.state).toBe("Firing");
		// It notifies: its event is kept to send.
		const pending = library.alerts.pendingNotification(recorded.check?.id as string);
		expect(pending?.event).toBe("$insight_alert_firing");
		expect(pending?.properties.breaches).toBe("value above threshold");
		const [check] = checksOf(library, id);
		expect(check?.state).toBe("Firing");
		expect(check?.targets_notified).toEqual({});
	});

	it("test_evaluate_errored_when_permanent_exception", () => {
		// What `evaluateAlert` makes of an exception in the evaluation: the message, and its stack.
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const recorded = record(
			library,
			id,
			{ kind: "error", error: { message: "insight is misconfigured", traceback: "Error: …" } },
			NOW,
		);
		expect(recorded.check?.state).toBe("Errored");
		expect(library.alerts.pendingNotification(recorded.check?.id as string)?.event).toBe(
			"$insight_alert_errored",
		);
		const [check] = checksOf(library, id);
		expect(check?.state).toBe("Errored");
		expect(check?.error?.message).toContain("misconfigured");
		// An evaluation's error leaves the alert enabled, for the next check to try.
		expect(alertOf(library, id)?.enabled).toBe(true);
	});

	it.each([["Firing"], ["Not firing"]] as const)(
		"test_delayed_data_skips_without_recovery_or_investigation[%s]",
		async (state) => {
			const { sql, library } = alertsWork();
			const id = alertRow(sql, library, {
				insight: {
					question: {
						v: 1,
						kind: "trend",
						series: [{ event: "order completed" }],
						interval: "hour",
					},
				},
				state,
				evaluation_delay_intervals: 2,
			});
			const context = contextOf(library, id);
			const dates = ["2026-01-15T08:00:00Z", "2026-01-15T09:00:00Z", "2026-01-15T10:00:00Z"];
			const outcome = await evaluateAlert(
				context.alert,
				context.insight,
				async () => ({
					kind: "trend",
					results: {
						periods: dates,
						series: [{ series: 0, label: "Orders", values: [0, 0, 0], total: 0 }],
					},
				}),
				{ timezone: "UTC" },
			);
			const recorded = record(library, id, outcome, NOW, context.fingerprint);
			expect(recorded.check?.state).toBe(state);
			expect(library.alerts.pendingNotification(recorded.check?.id as string)).toBeNull();
			const [check] = checksOf(library, id);
			expect(check?.state).toBe(state);
			expect(check?.calculated_value).toBeNull();
			expect(check?.triggered_metadata?.skipped_reason).toBeTruthy();
		},
	);

	it("test_unavailable_data_records_error_without_disabling", () => {
		// `evaluateAlert`'s outcome for data this check cannot have (`AlertDataUnavailableError`).
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const recorded = record(
			library,
			id,
			{ kind: "error", error: { message: "SQL history is incomplete" } },
			NOW,
		);
		expect(recorded.check?.state).toBe("Errored");
		const [check] = checksOf(library, id);
		expect(check?.calculated_value).toBeNull();
		expect(check?.error).toEqual({ message: "SQL history is incomplete" });
		expect(alertOf(library, id)?.enabled).toBe(true);
		// Not the disabling notification: an error's.
		expect(library.alerts.pendingNotification(recorded.check?.id as string)?.event).toBe(
			"$insight_alert_errored",
		);
	});

	it("test_evaluate_auto_disables_and_skips_error_tracking_on_configuration_error[AlertExtractionError]", async () => {
		// The answer is not the shape its config reads: an extraction error. Its event is
		// sent once the first try fails, once only, under the check's id each time.
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const kit = testKit(
			() => ({ kind: "trend", results: { periods: [], series: "not a list" } }),
			(_event, sent) => {
				if (sent === 1) throw new Error("Mail is unavailable");
				return [WEBHOOK];
			},
		);
		await checkNow(library, id, kit, NOW);
		const [check] = checksOf(library, id);
		expect(check?.state).toBe("Errored");
		expect(check?.error?.message).toContain("unexpected result shape");
		expect(check?.error?.code).toBe("invalid_configuration");
		expect(alertOf(library, id)?.enabled).toBe(false);
		expect(kit.emitted).toHaveLength(2);
		const [first, second] = kit.emitted;
		expect(first?.uuid).toBe(second?.uuid);
		expect(second?.event).toBe("$insight_alert_auto_disabled");
		expect(second?.properties.error_message).toContain("unexpected result shape");
		expect(check?.targets_notified).not.toEqual({});
		// A third time, nothing: it is recorded.
		expect(library.alerts.pendingNotification(check?.id as string)).toBeNull();
	});

	it("test_evaluate_non_retryable_when_alert_deleted_mid_workflow", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const { fingerprint } = contextOf(library, id);
		sql.exec("DELETE FROM alerts WHERE id = ?", id);
		expect(record(library, id, result(5), NOW, fingerprint)).toEqual({ check: null });
	});

	it("test_evaluate_non_retryable_when_alert_disabled_mid_workflow", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const { fingerprint } = contextOf(library, id);
		updateAlertRow(sql, id, { enabled: false });
		expect(record(library, id, result(5), NOW, fingerprint)).toEqual({ check: null });
		expect(checksOf(library, id)).toEqual([]);
	});
});

describe("TestEvaluateAlert's SQL cases", () => {
	const NOW = at("2026-09-09T12:00:00Z");

	/** The hourly rows PostHog's patched calculation answers: `hour-i` and its value. */
	const hours = (n: number) => Array.from({ length: n }, (_, i) => [`hour-${i}`, i]);

	it.each([
		["0", hours(100), true, "", "newest rows are missing", true],
		["1", hours(100), true, " LIMIT 200", "newest rows are missing", true],
		["2", hours(200), true, " LIMIT 200", "newest rows are missing", true],
		["3", hours(50), false, " LIMIT 100", "at least 169", true],
		["4", hours(50), false, "", "at least", false],
	] as const)(
		"test_detector_unavailable_data_routes_through_evaluate_alert[%s]",
		async (_row, rows, hasMore, sqlLimit, expectedError, expectDisabled) => {
			// The query boundary alone is faked, as PostHog patches its calculation: a routing or
			// an error's propagation going wrong fails here.
			const { sql, library } = alertsWork();
			const query = `SELECT date_trunc('hour', timestamp) AS bucket, count(*) AS value FROM events GROUP BY bucket ORDER BY bucket ASC${sqlLimit}`;
			const id = alertRow(sql, library, {
				insight: { question: { v: 1, kind: "sql", query, window: { from: "-30d" } } },
				config: { type: "HogQLAlertConfig", evaluation: "last_row", column: "value" },
				detector_config: { type: "mad", window: 168, threshold: 0.95 },
			});
			const explicit = sqlLimit === "" ? null : Number(sqlLimit.replace(" LIMIT ", ""));
			const kit = {
				...testKit(() => {
					throw new Error("an SQL alert asks no question of `/v0/query`");
				}),
				askSql: async (
					_question: Record<string, unknown>,
					options?: { probed?: (probe: { limit: number | null; explicit: number | null }) => void },
				) => {
					options?.probed?.({ limit: explicit ?? 100, explicit });
					return {
						kind: "sql",
						results: {
							columns: ["bucket", "value"],
							types: ["string", "float"],
							rows,
							has_more: hasMore,
						},
						meta: {},
					};
				},
			};
			await checkNow(library, id, kit, NOW);
			const [check] = checksOf(library, id);
			expect(check?.state).toBe("Errored");
			expect(check?.error?.message).toContain(expectedError);
			// A capped result recurs every check: disabled, its owner told. A short history that
			// was not cut may be a young project growing into its window: errored, still enabled.
			expect(alertOf(library, id)?.enabled).toBe(!expectDisabled);
			expect(kit.emitted.map((event) => event.event)).toEqual([
				expectDisabled ? "$insight_alert_auto_disabled" : "$insight_alert_errored",
			]);
		},
	);
});

describe("TestRecordFailedEvaluation", () => {
	const NOW = at("2026-09-09T12:00:00Z");
	const failed = { message: "Model timed out" };

	it.each([["None"], ["detector"], ["insight"], ["threshold"]] as const)(
		"test_failure_only_records_against_the_prepared_inputs[%s]",
		async (change) => {
			const { sql, library } = alertsWork();
			const id = alertRow(sql, library);
			const alert = alertOf(library, id);
			const prepared = contextOf(library, id);
			expect(prepared.fingerprint).toBeTruthy();
			if (change === "detector") {
				updateAlertRow(sql, id, {
					detector_config: { type: "zscore", threshold: 0.95, window: 30 },
					next_check_at: NOW,
				});
			} else if (change === "insight") {
				sql.exec("UPDATE insights SET name = 'Changed metric' WHERE id = ?", alert?.insight_id);
			} else if (change === "threshold") {
				updateAlertRow(sql, id, {
					threshold: {
						...alert?.threshold,
						configuration: { type: "absolute", bounds: { upper: 200 } },
					},
				});
			}
			const before = alertOf(library, id);
			const recorded = library.alerts.recordFailure(
				id,
				`alert-${id}-${NOW}`,
				prepared.fingerprint,
				failed,
				NOW,
				SETTINGS,
				PROJECT,
			);
			if (change === "None") {
				expect(recorded.check).not.toBeNull();
				return;
			}
			expect(recorded).toEqual({ check: null });
			const after = alertOf(library, id);
			expect(after?.state).toBe(alert?.state);
			expect(after?.next_check_at).toBe(before?.next_check_at);
			expect(checksOf(library, id)).toEqual([]);
			// Prepared again, as the next check prepares it.
			const again = contextOf(library, id);
			if (change === "detector") {
				// A detector on a total trend no longer fits: the check disables the alert.
				const outcome = await evaluateAlert(
					again.alert,
					again.insight,
					async () => {
						throw new Error("never asked");
					},
					{ timezone: "UTC" },
				);
				expect(outcome.kind).toBe("disable");
				record(library, id, outcome, NOW + MINUTE, again.fingerprint);
				expect(alertOf(library, id)?.enabled).toBe(false);
				return;
			}
			const recordedAgain = library.alerts.recordFailure(
				id,
				`alert-${id}-${NOW + MINUTE}`,
				again.fingerprint,
				failed,
				NOW + MINUTE,
				SETTINGS,
				PROJECT,
			);
			expect(recordedAgain.check).not.toBeNull();
		},
	);

	it("test_skips_disabled_alert_without_recording_or_notifying", () => {
		// Disabling an alert mid-check is a person's doing, not a failure: no errored check.
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		updateAlertRow(sql, id, { enabled: false });
		const recorded = library.alerts.recordFailure(
			id,
			`alert-${id}-${NOW}`,
			null,
			{ message: "Alert disabled between prepare and evaluate" },
			NOW,
			SETTINGS,
			PROJECT,
		);
		expect(recorded).toEqual({ check: null });
		expect(checksOf(library, id)).toEqual([]);
	});
});

describe("TestNotifyAlert", () => {
	const NOW = at("2026-08-11T00:00:00Z");

	it("test_noop_when_not_firing", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const recorded = record(library, id, result(5), NOW);
		expect(recorded.check?.state).toBe("Not firing");
		expect(library.alerts.pendingNotification(recorded.check?.id as string)).toBeNull();
	});

	it("test_records_nothing_when_no_transport_accepts", () => {
		// No receipt, nothing stamped: a check never claims a delivery that did not happen.
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const checkId = record(library, id, result(100, ["value above threshold"]), NOW).check
			?.id as string;
		expect(library.alerts.recordDelivery(checkId, [], NOW)).toBe(false);
		const [check] = checksOf(library, id);
		expect(check?.targets_notified).toEqual({});
		expect(check?.notification_sent_at).toBeNull();
	});

	it("keeps when its firing began, whether or not any destination took a notification", () => {
		// What a guardrail naming it reads (API.md §5.45): without a destination `last_notified_at` never moves.
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const hour = 3_600_000;
		const breached = result(100, ["value above threshold"]);
		const first = record(library, id, breached, NOW).check?.id as string;
		expect(library.alerts.recordDelivery(first, [], NOW)).toBe(false);
		expect(alertOf(library, id)).toMatchObject({
			state: "Firing",
			firing_started_at: NOW,
			last_notified_at: null,
		});
		// Breached still at the next check: the same firing, announced again or not.
		record(library, id, breached, NOW + hour);
		expect(alertOf(library, id)?.firing_started_at).toBe(NOW);
		// Clear, it is over; breached again, another begins.
		record(library, id, result(1, []), NOW + 2 * hour);
		expect(alertOf(library, id)).toMatchObject({ state: "Not firing", firing_started_at: null });
		record(library, id, breached, NOW + 3 * hour);
		expect(alertOf(library, id)?.firing_started_at).toBe(NOW + 3 * hour);
	});

	it("test_sends_breach_notifications_when_firing", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const checkId = record(library, id, result(100, ["value above threshold"]), NOW).check
			?.id as string;
		expect(library.alerts.pendingNotification(checkId)?.properties.breaches).toBe(
			"value above threshold",
		);
		expect(library.alerts.recordDelivery(checkId, [WEBHOOK], NOW)).toBe(true);
		const [check] = checksOf(library, id);
		// No email here: a destination's receipt alone, and no `users`.
		expect(check?.targets_notified).toEqual({
			destinations: [
				{
					channel: "hog_function",
					target: "Webhook example.com",
					target_id: WEBHOOK.id,
					template: "webhook",
					status: "accepted",
					at: "2026-08-11T00:00:00+00:00",
				},
			],
		});
		expect(check?.notification_sent_at).toBe(NOW);
		expect(alertOf(library, id)?.last_notified_at).toBe(NOW);
	});

	it("test_sends_error_notifications_when_errored", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library, { next_check_at: at("2026-08-12T14:30:00Z") });
		const now = at("2026-08-12T14:30:00Z");
		const checkId = record(
			library,
			id,
			{ kind: "error", error: { message: "boom.", traceback: "..." } },
			now,
		).check?.id as string;
		const pending = library.alerts.pendingNotification(checkId);
		expect(pending).toEqual({
			event: "$insight_alert_errored",
			properties: {
				alert_id: id,
				alert_name: "alert",
				insight_id: expect.any(String),
				insight_name: "insight",
				project_name: PROJECT,
				error_message: "boom.",
				// The next check, as PostHog's email promises one: the 01:00 hour the next day,
				// at the alert's offset into it.
				next_check_at: pythonIsoformat(at("2026-08-13T01:00:00Z") + alertCheckOffset("daily", id)),
			},
		});
		expect(library.alerts.recordDelivery(checkId, [WEBHOOK], now)).toBe(true);
		expect(checksOf(library, id)[0]?.targets_notified).toEqual({
			destinations: [expect.objectContaining({ target_id: WEBHOOK.id })],
		});
	});

	it("test_disabled_alert_notification_does_not_promise_a_retry", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const checkId = record(
			library,
			id,
			{ kind: "disable", reason: "Insight has a breakdown.", code: "invalid_configuration" },
			NOW,
		).check?.id as string;
		const pending = library.alerts.pendingNotification(checkId);
		expect(pending?.event).toBe("$insight_alert_auto_disabled");
		expect(pending?.properties.error_message).toBe("Insight has a breakdown.");
		expect(pending?.properties.next_check_at).toBeNull();
	});

	it("test_error_email_includes_next_scheduled_check", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const checkId = record(library, id, { kind: "error", error: { message: "boom" } }, NOW).check
			?.id as string;
		const next = alertOf(library, id)?.next_check_at as number;
		expect(next).toBeGreaterThan(NOW);
		expect(library.alerts.pendingNotification(checkId)?.properties.next_check_at).toBe(
			pythonIsoformat(next),
		);
	});

	it("test_idempotent_when_already_notified", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const checkId = record(library, id, result(100, ["value above threshold"]), NOW).check
			?.id as string;
		expect(library.alerts.recordDelivery(checkId, [WEBHOOK], NOW)).toBe(true);
		const notified = checksOf(library, id)[0]?.targets_notified;
		expect(library.alerts.pendingNotification(checkId)).toBeNull();
		expect(library.alerts.recordDelivery(checkId, [WEBHOOK], NOW + MINUTE)).toBe(false);
		expect(checksOf(library, id)[0]?.targets_notified).toEqual(notified);
	});
});

describe("TestCleanupAlertChecks", () => {
	it("test_delegates_to_model_classmethod", () => {
		// The cleanup deletes checks past their 14 days, and says how many.
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const now = at("2026-09-30T08:00:00Z");
		checkRow(sql, id, { created_at: now - 15 * DAY });
		checkRow(sql, id, { created_at: now - 14 * DAY - 1 });
		checkRow(sql, id, { created_at: now - 13 * DAY });
		expect(library.alerts.prune(now)).toBe(2);
		expect(checksOf(library, id).map((check) => check.created_at)).toEqual([now - 13 * DAY]);
	});
});

describe("test_alerts_retrieval", () => {
	it("test_retrieve_due_alerts_excludes_future_checks_and_applies_the_documented_order_within_each_team", () => {
		const { sql, library } = alertsWork();
		const specs: Array<[string, string, string | null]> = [
			// These high-priority intervals would lead the result if due filtering regressed.
			["future_real_time", "real_time", "2026-09-10T12:01:00Z"],
			["future_15_minutes", "every_15_minutes", "2026-09-10T12:15:00Z"],
			["fresh_daily_tie_lower_id", "daily", "2026-09-10T11:47:00Z"],
			["fresh_hourly", "hourly", "2026-09-10T11:46:00Z"],
			["aged_real_time", "real_time", "2026-09-10T11:40:00Z"],
			["fresh_daily_earlier", "daily", "2026-09-10T11:46:00Z"],
			["never_checked", "daily", null],
			["fresh_real_time", "real_time", "2026-09-10T11:59:00Z"],
			["aged_daily_oldest", "daily", "2026-09-10T11:30:00Z"],
			["fresh_15_minutes", "every_15_minutes", "2026-09-10T11:58:00Z"],
			["fresh_daily_tie_higher_id", "daily", "2026-09-10T11:47:00Z"],
		];
		const labels = new Map<string, string>();
		for (const [label, interval, next] of specs) {
			const id = alertRow(sql, library, {
				calculation_interval: interval,
				next_check_at: next === null ? null : at(next),
			});
			labels.set(id, label);
		}
		const started = library.alerts.prepare(at("2026-09-10T12:00:00Z"), SETTINGS);
		expect(started.map((check) => labels.get(check.alertId))).toEqual([
			"aged_real_time",
			"fresh_real_time",
			"fresh_15_minutes",
			"fresh_hourly",
			"never_checked",
			"aged_daily_oldest",
			"fresh_daily_earlier",
			"fresh_daily_tie_lower_id",
			"fresh_daily_tie_higher_id",
		]);
	});

	it("test_retrieve_due_alerts_reselects_the_same_oldest_due_alerts_until_they_are_admitted", () => {
		// PostHog's scheduler takes a page and admits it; the alarm here starts every due alert
		// at once and marks it in flight. Starting moves no alert's due time, and one in flight
		// is not started again until its check is recorded or its budget lapses.
		const { sql, library } = alertsWork();
		const due = [0, 1, 2].map((minute) =>
			alertRow(sql, library, {
				next_check_at: at(`2026-09-10T11:0${minute}:00Z`),
			}),
		);
		const now = at("2026-09-10T12:00:00Z");
		const first = library.alerts.prepare(now, SETTINGS);
		expect(first.map((check) => check.alertId)).toEqual(due);
		for (const [index, id] of due.entries()) {
			expect(alertOf(library, id)?.next_check_at).toBe(at(`2026-09-10T11:0${index}:00Z`));
		}
		expect(library.alerts.prepare(now + MINUTE, SETTINGS)).toEqual([]);
		const again = library.alerts.prepare(now + CHECK_BUDGET_MS, SETTINGS);
		expect(again.map((check) => check.alertId)).toEqual(due);
	});
});

describe("the schedule's alarm (Plovent's own)", () => {
	it("holds a check that would read an interval still filling with late data, and keeps its schedule", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library, {
			insight: {
				question: { v: 1, kind: "trend", series: [{ event: "$pageview" }], interval: "hour" },
			},
			calculation_interval: "hourly",
			next_check_at: at("2026-09-10T10:02:00Z"),
		});
		// At 10:02 the 09:00 hour has just ended: held until 10:15.
		expect(library.alerts.prepare(at("2026-09-10T10:02:00Z"), SETTINGS)).toEqual([]);
		const held = alertOf(library, id);
		expect(held?.held_until).toBe(at("2026-09-10T10:15:00Z"));
		expect(held?.next_check_at).toBe(at("2026-09-10T10:02:00Z"));
		expect(library.alerts.nextAlarm(at("2026-09-10T10:02:00Z"))).toBe(at("2026-09-10T10:15:00Z"));
		expect(library.alerts.prepare(at("2026-09-10T10:10:00Z"), SETTINGS)).toEqual([]);
		const started = library.alerts.prepare(at("2026-09-10T10:15:00Z"), SETTINGS);
		expect(started.map((check) => check.alertId)).toEqual([id]);
		// Checked, it is due at its offset into the hour after the one it was due in: 11:0m.
		const recorded = record(
			library,
			id,
			result(5),
			at("2026-09-10T10:16:00Z"),
			undefined,
			started[0]?.instance,
		);
		expect(recorded.check).not.toBeNull();
		const after = alertOf(library, id);
		expect(after?.next_check_at).toBe(at("2026-09-10T11:00:00Z") + alertCheckOffset("hourly", id));
		expect(after?.held_until).toBeNull();
	});

	it("records a replayed check once: the instance finds the check it wrote", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const now = at("2026-09-10T12:00:00Z");
		const { fingerprint } = contextOf(library, id);
		const first = record(library, id, result(100, ["over"]), now, fingerprint, "instance-1");
		const replayed = record(library, id, result(100, ["over"]), now, fingerprint, "instance-1");
		expect(replayed).toEqual(first);
		expect(checksOf(library, id)).toHaveLength(1);
	});

	it("wakes for the earliest due time, a snooze's end, late data or a running check's budget, and the daily prune", () => {
		const { sql, library } = alertsWork();
		const now = at("2026-09-10T12:00:00Z");
		expect(library.alerts.nextAlarm(now)).toBeNull();
		const later = alertRow(sql, library, { next_check_at: now + 30 * MINUTE });
		expect(library.alerts.nextAlarm(now)).toBe(now + 30 * MINUTE);
		// A snooze ending later than the due time is when it is due.
		updateAlertRow(sql, later, { snoozed_until: now + 45 * MINUTE });
		expect(library.alerts.nextAlarm(now)).toBe(now + 45 * MINUTE);
		// Due now; started, it is waited for until its budget ends.
		const due = alertRow(sql, library);
		expect(library.alerts.nextAlarm(now)).toBe(now);
		library.alerts.prepare(now, SETTINGS);
		expect(library.alerts.nextAlarm(now)).toBe(now + CHECK_BUDGET_MS);
		// Without a Workflow to start checks with, only the prune wakes it, and only with checks.
		expect(library.alerts.nextAlarm(now, false)).toBeNull();
		record(library, due, result(5), now, undefined, `alert-${due}-${now}`);
		library.alerts.prune(now);
		expect(library.alerts.nextAlarm(now, false)).toBe(now + DAY);
		// An alert whose insight was deleted, or that is off, does not wake it.
		const { library: empty, sql: emptySql } = alertsWork();
		alertRow(emptySql, empty, { enabled: false });
		alertRow(emptySql, empty, { insight: { deleted: true } });
		expect(empty.alerts.nextAlarm(now)).toBeNull();
	});

	it("tries a check its Workflow would not start again a minute later", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const now = at("2026-09-10T12:00:00Z");
		const [started] = library.alerts.prepare(now, SETTINGS);
		library.alerts.retryLater(id, started?.instance as string, now);
		expect(library.alerts.prepare(now + 30_000, SETTINGS)).toEqual([]);
		expect(library.alerts.prepare(now + MINUTE, SETTINGS).map((check) => check.alertId)).toEqual([
			id,
		]);
	});

	it("prunes once a day", () => {
		const { sql, library } = alertsWork();
		const id = alertRow(sql, library);
		const now = at("2026-09-30T08:00:00Z");
		checkRow(sql, id, { created_at: now - 20 * DAY });
		expect(library.alerts.prune(now)).toBe(1);
		checkRow(sql, id, { created_at: now - 19 * DAY });
		// Not again before a day has passed.
		expect(library.alerts.prune(now + 12 * 60 * MINUTE)).toBe(0);
		expect(library.alerts.prune(now + DAY)).toBe(1);
	});
});
