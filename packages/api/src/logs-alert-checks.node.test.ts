/**
 * A logs alert's checks (API.md §5.41), whole: the library object's tick
 * (`prepare`, `record`), the Workflow's steps (`runLogsAlertCheck`) and the
 * Worker's counts (`askLogsAlertCounts`) over DuckDB, held to the
 * integration parts of PostHog's
 * `products/logs/backend/test/test_logs_alerting_activities.py` at
 * `019dfc5109`. Each test is named after PostHog's, a parameterized one's
 * rows after their names. Its pure parts — breaches, N of M, cooldown, the
 * rollback rule, the event-row rule, `next_check_at`'s advance, and pure
 * versions of the classes below — are `packages/alerts/src/logs-alerts.test.ts`'s.
 *
 * Where PostHog mocks ClickHouse, these count real records through DuckDB,
 * an engine in front of it failing as R2 SQL fails (`QueryError`'s statuses)
 * where a test needs a failure; where it mocks Kafka, a tick's `emit`
 * resolves or throws; where it writes a model with the ORM, these write the
 * object's tables. PostHog's `_evaluate_and_save_one(alert, now)` is a tick
 * at `now`, the alert due; its checkpoint is the newest arrival the logs
 * table's manifests hold (`tableFiles`), within ten minutes (PostHog's five).
 *
 * Where Plovent differs by design:
 * - A tick is one instance a project, its alerts counted by one query: no
 *   cohorts, manifests or batches of them.
 * - A failed check's result carries no query duration.
 * - A filter the checks cannot read errs each check as an invalid query,
 *   counting to broken, where PostHog's discovery breaks the alert at once
 *   with a `broken_config` row; the API refuses such a filter, so only a
 *   row written past it has one.
 * - A query-performance failure is a check priced over
 *   `LOGS_ALERT_MAX_BYTES`, refused before it reads: R2 SQL has no
 *   estimate-time error of its own.
 *
 * Left out: metrics, SLO events and Prometheus counters (every
 * `*_counter*` test, the SLO halves of `TestEvaluateCohortBatchActivity`);
 * signals (`TestEmitAlertSignalsActivity`, the `not_signalable` row);
 * Temporal's manifests (`TestCohortManifest`, `TestCohortFromManifest`) and
 * a batch of cohorts (`test_one_cohorts_failure_isolated_within_batch`): a
 * tick is one; the bulk save's IntegrityError fallback
 * (`test_integrity_error_falls_back_to_per_alert`): a record is one
 * transaction; Kafka's flush (`still_pending_after_flush`): a handover is
 * awaited.
 */

import { execFileSync } from "node:child_process";
import type { InternalEvent } from "@plovent/destinations";
import type { LogsAlertCountRequest, LogsAlertCountResult } from "@plovent/library";
import { LOCAL_CATALOG, QueryError, type QueryEngine, type QueryPlan } from "@plovent/query";
import { logRowOf, logsEngine } from "@plovent/query/logs-fixture";
import type { LogRow } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { askLogsAlertCounts } from "./api.ts";
import {
	type Json,
	type LogsAlertsProject,
	type LogsAlertsProjectOptions,
	logsAlertsProject,
} from "./logs-alerts.fixture.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

const LOCAL = { catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
const BASE = "/v0/logs/alerts";
const SECOND = 1000;
const MINUTE = 60_000;
const at = (iso: string) => Date.parse(iso);

let serial = 0;

/** A record at this instant, as intake makes one. */
const record = (when: number, fields: Partial<LogRow> = {}): LogRow =>
	logRowOf({
		uuid: `0192d0a8-0000-7000-8000-${String(++serial).padStart(12, "0")}`,
		timestamp: when * 1000,
		...fields,
	});

/** `count` records of a service at an instant. */
const many = (service: string, when: number, count: number, fields: Partial<LogRow> = {}) =>
	Array.from({ length: count }, (_, i) => record(when + i, { service_name: service, ...fields }));

/**
 * An engine in front of DuckDB: every question kept, failing as `fail`
 * says, and saying it read `scanned` bytes where given.
 */
function faulty(
	rows: LogRow[],
	faults: { fail?: (plan: QueryPlan) => Error | null; scanned?: number } = {},
) {
	const { engine, done } = logsEngine(rows);
	cleanups.push(done);
	const asked: QueryPlan[] = [];
	const wrapped: QueryEngine = {
		run: async (plan) => {
			asked.push(plan);
			const error = faults.fail?.(plan);
			if (error) throw error;
			const result = await engine.run(plan);
			return faults.scanned === undefined ? result : { ...result, scanned_bytes: faults.scanned };
		},
	};
	return { engine: wrapped, asked, faults };
}

/** The batched question: more than one alert's columns. */
const batched = (plan: QueryPlan) => plan.sql.includes("alert_1_period_0");
/** One alert's question, of this service. */
const aloneOf = (plan: QueryPlan, service: string) =>
	!batched(plan) && plan.sql.includes(`'${service}'`);

/** R2 SQL refusing a question, which the asker would have to fix: not of the moment. */
const refusal = (message: string, plan: QueryPlan) => new QueryError(message, plan, 400);
/** R2 SQL throttling: a failure of the moment. */
const throttling = (message: string, plan: QueryPlan) => new QueryError(message, plan, 429);

async function project(
	engine: QueryEngine,
	at: string,
	options: Omit<LogsAlertsProjectOptions, "engine" | "build" | "at"> = {},
): Promise<LogsAlertsProject> {
	return logsAlertsProject(nodeSql(), nodeSql(), { at, engine, build: LOCAL, ...options });
}

const ok = (answer: { status: number; body: Json }, status: number) =>
	expect(answer.status, JSON.stringify(answer.body).slice(0, 600)).toBe(status);

/** An alert made through the API, then written as PostHog's test makes its model. */
async function alert(
	p: LogsAlertsProject,
	fields: Json,
	written: Record<string, string | number | null> = {},
): Promise<string> {
	const answer = await p.call("POST", BASE, {
		name: "Test Alert",
		threshold_count: 10,
		threshold_operator: "above",
		window_minutes: 5,
		...fields,
	});
	ok(answer, 201);
	const id = answer.body.id as string;
	update(p, id, written);
	return id;
}

/** `LogsAlertConfiguration.objects.filter(…).update(…)`: the row written as it is. */
function update(p: LogsAlertsProject, id: string, fields: Record<string, string | number | null>) {
	const keys = Object.keys(fields);
	if (keys.length === 0) return;
	p.sql.exec(
		`UPDATE logs_alerts SET ${keys.map((key) => `${key} = ?`).join(", ")} WHERE id = ?`,
		...keys.map((key) => fields[key] ?? null),
		id,
	);
}

interface AlertRow extends Record<string, string | number | null> {
	state: string;
	enabled: number;
	consecutive_failures: number;
	next_check_at: number | null;
	last_checked_at: number | null;
	last_notified_at: number | null;
	in_flight: string | null;
}

interface EventRow extends Record<string, string | number | null> {
	kind: string;
	result_count: number | null;
	threshold_breached: number;
	state_before: string;
	state_after: string;
	error_message: string | null;
	query_duration_ms: number | null;
}

const row = (p: LogsAlertsProject, id: string) =>
	p.sql.exec<AlertRow>("SELECT * FROM logs_alerts WHERE id = ?", id).toArray()[0] as AlertRow;

const events = (p: LogsAlertsProject, id: string) =>
	p.sql
		.exec<EventRow>(
			"SELECT * FROM logs_alert_events WHERE alert_id = ? ORDER BY created_at, id",
			id,
		)
		.toArray();

/** The events sent of this name. */
const sent = (p: LogsAlertsProject, name: string) =>
	p.emitted.filter((event) => event.event === name);

/** A tick at `when`, the alert due at `due` (now unless given): `_evaluate_and_save_one`. */
async function checkedAt(
	p: LogsAlertsProject,
	id: string,
	when: string,
	due: string | null = when,
	options: Parameters<LogsAlertsProject["tick"]>[0] = {},
) {
	update(p, id, { next_check_at: due === null ? null : at(due) });
	p.travel(when);
	return p.tick(options);
}

/** A tick's events handed over by this, which fails while `failing` says so. */
function handover(failing: () => boolean) {
	const tried: InternalEvent[] = [];
	return {
		tried,
		emit: async (event: InternalEvent) => {
			tried.push(event);
			if (failing()) throw new Error("the destinations' queue took nothing");
			return [];
		},
	};
}

/** The logs table's files as their manifests say: what a check is priced from, its newest arrival `newest`. */
const filesOf = (newest: number) => async () => ({
	snapshot_id: "1",
	files: [
		{
			content: 0 as const,
			file_size: 50_000_000,
			record_count: 1_000_000,
			ingest: { min: newest - 30 * 24 * 3_600_000, max: newest },
			columns: {
				project_id: 1_000_000,
				timestamp: 4_000_000,
				__ingest_ts: 1_000_000,
				severity_text: 1_000_000,
				service_name: 1_000_000,
				body: 30_000_000,
				attributes: 10_000_000,
			},
		},
	],
});

const counts = (result: LogsAlertCountResult | undefined) =>
	result && "counts" in result ? result.counts : null;
const failure = (result: LogsAlertCountResult | undefined) =>
	result && "error" in result ? result.error : null;

/** One alert's windows, as a tick asks them counted. */
const asked = (
	service: string,
	overrides: Partial<LogsAlertCountRequest> = {},
): LogsAlertCountRequest => ({
	scope: { severity_levels: [], service_names: [service], filters: [] },
	next_check_at: null,
	window_minutes: 5,
	evaluation_periods: 1,
	check_interval_minutes: 5,
	...overrides,
});

describe.skipIf(!hasDuckDb())("test_logs_alerting_activities.py", () => {
	describe("TestDiscoverCohortsActivity", () => {
		const settings = { timezone: "UTC" };

		it("test_skips_alert_with_invalid_quiet_hours_and_discovers_healthy_alerts", async () => {
			const { engine } = faulty([]);
			const p = await project(engine, "2026-05-05T23:00:00Z");
			const invalid = await alert(
				p,
				{ name: "invalid quiet hours", threshold_count: 1, service_names: ["invalid"] },
				{ next_check_at: at("2026-05-05T21:55:00Z") },
			);
			// Written past the API, which keeps no quiet hours it cannot read.
			update(p, invalid, {
				schedule_restriction: JSON.stringify({
					blocked_windows: [{ start: "invalid", end: "07:00" }],
				}),
			});
			const healthy = await alert(
				p,
				{ name: "healthy", threshold_count: 1, service_names: ["healthy"] },
				{ next_check_at: at("2026-05-05T21:55:00Z") },
			);
			const taken = p.work.logsAlerts.prepare(p.now(), settings, p.id);
			expect(taken?.alertIds).toEqual([healthy]);
		});

		it("test_reschedules_due_alert_during_quiet_hours_before_evaluation", async () => {
			const { engine } = faulty([]);
			const p = await project(engine, "2026-05-05T23:00:00Z");
			const id = await alert(
				p,
				{
					name: "quiet",
					threshold_count: 1,
					service_names: ["quiet"],
					schedule_restriction: { blocked_windows: [{ start: "22:00", end: "07:00" }] },
				},
				{ next_check_at: at("2026-05-05T21:55:00Z") },
			);
			expect(p.work.logsAlerts.prepare(p.now(), settings, p.id)).toBeNull();
			expect(row(p, id).next_check_at).toBe(at("2026-05-06T07:00:00Z"));
		});

		it("test_returns_manifests_for_due_alerts_only", async () => {
			const { engine } = faulty([]);
			const p = await project(engine, "2026-05-05T10:00:00Z");
			const due = [
				await alert(p, { name: "due_0", threshold_count: 1, service_names: ["svc_0"] }),
				await alert(p, { name: "due_1", threshold_count: 1, service_names: ["svc_1"] }),
			];
			await alert(
				p,
				{ name: "future", threshold_count: 1, service_names: ["svc_future"] },
				{ next_check_at: at("2026-05-05T11:00:00Z") },
			);
			// One instance a project a tick, with every due alert.
			const taken = p.work.logsAlerts.prepare(p.now(), settings, p.id);
			expect(taken?.alertIds.sort()).toEqual([...due].sort());
		});

		it("test_transitions_alert_with_broken_filter_config_to_broken: here it errs, and the rest are checked", async () => {
			const { engine } = faulty([]);
			const p = await project(engine, "2026-05-05T10:00:00Z");
			const healthy = await alert(p, {
				name: "healthy",
				threshold_count: 1,
				service_names: ["ok"],
			});
			const broken = await alert(p, { name: "broken", threshold_count: 1, service_names: ["ok"] });
			// PostHog's production shape, a group as a list: written past the API, which refuses it.
			update(p, broken, { filters: JSON.stringify([[{ type: "AND", values: [] }]]) });
			await p.tick();
			expect(row(p, healthy).last_checked_at).toBe(p.now());
			expect(events(p, healthy)).toEqual([]);
			const [errored] = events(p, broken);
			expect(errored?.error_message).toBeTruthy();
			expect(row(p, broken)).toMatchObject({ state: "not_firing", consecutive_failures: 1 });
		});
	});

	describe("TestEvaluateSingleAlert: the window, through the counts", () => {
		const NOW = "2025-01-01T00:01:00Z";

		async function windowOf(
			newest: number | null,
			when: string,
			overrides: Partial<LogsAlertCountRequest> = {},
		) {
			const { engine } = faulty([]);
			const p = await project(engine, when, newest === null ? {} : { tableFiles: filesOf(newest) });
			const [result] = await askLogsAlertCounts(
				p.env,
				p.api,
				[asked("test-service", overrides)],
				at(when),
			);
			return { date_from: result?.date_from, date_to: result?.date_to };
		}

		it("test_query_uses_checkpoint_as_date_to_when_in_past", async () => {
			const checkpoint = at("2025-01-01T00:00:30Z");
			expect(await windowOf(checkpoint, NOW)).toEqual({
				date_from: checkpoint - 5 * MINUTE,
				date_to: checkpoint,
			});
		});

		it("test_query_uses_now_when_checkpoint_is_in_future", async () => {
			expect(await windowOf(at("2025-01-01T00:02:00Z"), NOW)).toEqual({
				date_from: at(NOW) - 5 * MINUTE,
				date_to: at(NOW),
			});
		});

		it("test_query_uses_now_when_checkpoint_is_none", async () => {
			expect(await windowOf(null, NOW)).toEqual({
				date_from: at(NOW) - 5 * MINUTE,
				date_to: at(NOW),
			});
		});

		it("test_query_ignores_stale_checkpoint_quiet_partition_case", async () => {
			const now = "2025-01-01T01:00:00Z";
			expect(await windowOf(at("2025-01-01T00:00:00Z"), now)).toEqual({
				date_from: at(now) - 5 * MINUTE,
				date_to: at(now),
			});
		});

		it.each([
			["M=3_window=5", 5, 3, 15],
			["M=10_window=5", 5, 10, 50],
			["M=3_window=10", 10, 3, 20],
			["M=10_window=60_worst_case", 60, 10, 105],
		])(
			"test_date_from_covers_full_rolling_check_lookback: %s",
			async (_name, window, periods, range) => {
				const now = "2025-01-01T05:00:00Z";
				expect(
					await windowOf(null, now, { window_minutes: window, evaluation_periods: periods }),
				).toEqual({ date_from: at(now) - range * MINUTE, date_to: at(now) });
			},
		);
	});

	describe("TestEvaluateSingleAlert: a tick, whole", () => {
		const NOW = "2025-01-01T00:01:00Z";
		/** Fifty records in the window a check at 00:01 counts: a breach of 10. */
		const breach = () => many("test-service", at("2025-01-01T00:00:00Z"), 50);
		const quiet = () => many("test-service", at("2025-01-01T00:00:00Z"), 5);

		it("test_suppresses_notification_when_quiet_hours_start_after_evaluation", async () => {
			const { engine } = faulty(many("test-service", at("2025-01-01T21:52:00Z"), 50));
			const p = await project(engine, "2025-01-01T21:58:00Z");
			const id = await alert(p, { service_names: ["test-service"] });
			await checkedAt(p, id, "2025-01-01T21:58:00Z", "2025-01-01T21:55:00Z", {
				// Quiet hours saved after the check counted, and the notification due at 23:00.
				before: (step) => {
					if (step !== "notify") return;
					update(p, id, {
						schedule_restriction: JSON.stringify({
							blocked_windows: [{ start: "22:00", end: "07:00" }],
						}),
					});
					p.travel("2025-01-01T23:00:00Z");
				},
			});
			expect(p.emitted).toEqual([]);
			expect(events(p, id)).toEqual([]);
			expect(row(p, id)).toMatchObject({
				state: "not_firing",
				next_check_at: at("2025-01-02T07:00:00Z"),
				in_flight: null,
			});
		});

		it("test_uses_quiet_hours_saved_after_the_alert_loaded", async () => {
			const { engine } = faulty(many("test-service", at("2025-01-01T21:52:00Z"), 5));
			const p = await project(engine, "2025-01-01T21:58:00Z");
			const id = await alert(p, { service_names: ["test-service"] });
			await checkedAt(p, id, "2025-01-01T21:58:00Z", "2025-01-01T21:55:00Z", {
				before: (step) => {
					if (step !== "evaluate") return;
					update(p, id, {
						schedule_restriction: JSON.stringify({
							blocked_windows: [{ start: "22:00", end: "07:00" }],
						}),
					});
				},
			});
			expect(row(p, id).next_check_at).toBe(at("2025-01-02T07:00:00Z"));
		});

		it("test_last_notified_at_set_after_kafka_success", async () => {
			const { engine } = faulty(breach());
			const p = await project(engine, NOW);
			const id = await alert(p, { service_names: ["test-service"] });
			await checkedAt(p, id, NOW);
			expect(row(p, id)).toMatchObject({ state: "firing", last_notified_at: at(NOW) });
			expect(sent(p, "$logs_alert_firing")).toHaveLength(1);
		});

		it("test_last_notified_at_not_set_on_kafka_failure", async () => {
			const { engine } = faulty(breach());
			const p = await project(engine, NOW);
			const id = await alert(p, { service_names: ["test-service"] });
			const queue = handover(() => true);
			await checkedAt(p, id, NOW, NOW, { emit: queue.emit });
			expect(queue.tried.map((event) => event.event)).toEqual(["$logs_alert_firing"]);
			// Not taken: rolled back, so the next check fires again.
			expect(row(p, id)).toMatchObject({ state: "not_firing", last_notified_at: null });
			expect(row(p, id).next_check_at).toBeGreaterThan(at(NOW));
		});

		it("test_creates_event_row", async () => {
			const { engine } = faulty(breach());
			const p = await project(engine, NOW);
			const id = await alert(p, { service_names: ["test-service"] });
			await checkedAt(p, id, NOW);
			const [check] = events(p, id);
			expect(check).toMatchObject({
				kind: "check",
				result_count: 50,
				threshold_breached: 1,
				state_before: "not_firing",
				state_after: "firing",
				error_message: null,
			});
			expect(check?.query_duration_ms).toBeGreaterThanOrEqual(0);
		});

		it("test_steady_state_writes_no_alert_event", async () => {
			const { engine } = faulty(quiet());
			const p = await project(engine, NOW);
			const id = await alert(p, { service_names: ["test-service"] });
			await checkedAt(p, id, NOW);
			expect(events(p, id)).toEqual([]);
			expect(row(p, id).last_checked_at).toBe(at(NOW));
		});

		it("test_advances_next_check_at", async () => {
			// Every alert of a project shares its slot.
			const { engine } = faulty(quiet());
			const p = await project(engine, NOW);
			const ids: string[] = [];
			for (let i = 0; i < 6; i++) {
				ids.push(
					await alert(
						p,
						{ service_names: ["test-service"] },
						{ next_check_at: at("2025-01-01T00:00:00Z") },
					),
				);
			}
			p.travel(NOW);
			await p.tick();
			const next = new Set(ids.map((id) => row(p, id).next_check_at));
			expect(next.size).toBe(1);
			expect([...next][0]).toBeGreaterThan(at(NOW));
		});

		it("test_advances_next_check_at_past_quiet_hours", async () => {
			const { engine } = faulty(quiet());
			const p = await project(engine, "2025-01-01T21:58:00Z");
			const id = await alert(p, {
				service_names: ["test-service"],
				schedule_restriction: { blocked_windows: [{ start: "22:00", end: "07:00" }] },
			});
			await checkedAt(p, id, "2025-01-01T21:58:00Z", "2025-01-01T21:55:00Z");
			expect(row(p, id).next_check_at).toBe(at("2025-01-02T07:00:00Z"));
		});

		it("test_clickhouse_failure_creates_error_event_row", async () => {
			// Priced over the check's cap: PostHog's estimated-time error, refused before it reads.
			const { engine } = faulty(breach());
			const p = await project(engine, NOW, {
				tableFiles: filesOf(at(NOW) - 30 * SECOND),
				env: { LOGS_ALERT_MAX_BYTES: 1000 },
			});
			const id = await alert(p, { service_names: ["test-service"], enabled: false });
			update(p, id, { enabled: 1 });
			await checkedAt(p, id, NOW);
			const [check] = events(p, id);
			expect(check).toMatchObject({
				result_count: null,
				threshold_breached: 0,
				error_message: "Query is too expensive. Try narrower filters or a shorter window.",
			});
			expect(check?.error_message).not.toContain("bytes");
			expect(row(p, id).consecutive_failures).toBe(1);
		});

		it.each([
			["hits_threshold", 4, "not_firing", "broken", 5, 1],
			["below_threshold", 3, "not_firing", "not_firing", 4, 0],
			["already_broken", 5, "broken", "broken", 5, 0],
		])(
			"test_break_on_consecutive_failures: %s",
			async (_name, failures, state, expectedState, expectedFailures, autoDisabled) => {
				const { engine } = faulty(breach());
				const p = await project(engine, NOW, {
					tableFiles: filesOf(at(NOW) - 30 * SECOND),
					env: { LOGS_ALERT_MAX_BYTES: 1000 },
				});
				const id = await alert(p, {
					service_names: ["test-service"],
					threshold_count: 5,
					enabled: false,
				});
				update(p, id, { enabled: 1, consecutive_failures: failures, state });
				await checkedAt(p, id, NOW);
				expect(row(p, id)).toMatchObject({
					state: expectedState,
					consecutive_failures: expectedFailures,
				});
				const disabled = sent(p, "$logs_alert_auto_disabled");
				expect(disabled).toHaveLength(autoDisabled);
				if (autoDisabled) {
					expect(disabled[0]?.properties.consecutive_failures).toBe(expectedFailures);
					expect(disabled[0]?.properties.last_error_message).toBe(
						"Query is too expensive. Try narrower filters or a shorter window.",
					);
				}
			},
		);

		it("test_errored_notification_emitted_on_first_error", async () => {
			const tick = faulty(breach(), {
				fail: (plan) => refusal("a check R2 SQL will not run", plan),
			});
			const p = await project(tick.engine, NOW);
			const id = await alert(p, { service_names: ["test-service"] });
			await checkedAt(p, id, NOW);
			// Errors move no firing state; the notification and the counter carry them.
			expect(row(p, id)).toMatchObject({ state: "not_firing", consecutive_failures: 1 });
			const errored = sent(p, "$logs_alert_errored");
			expect(errored).toHaveLength(1);
			expect(errored[0]?.properties.consecutive_failures).toBe(1);
		});

		it("test_errored_notification_retried_after_kafka_failure", async () => {
			const tick = faulty(breach(), { fail: (plan) => refusal("CH down", plan) });
			const p = await project(tick.engine, NOW);
			const id = await alert(p, { service_names: ["test-service"] });
			let failing = true;
			const queue = handover(() => failing);
			await checkedAt(p, id, NOW, NOW, { emit: queue.emit });
			// The handover failed: the failure count is rolled back, so the next check sees the first again.
			failing = false;
			await checkedAt(p, id, "2025-01-01T00:06:00Z", "2025-01-01T00:06:00Z", { emit: queue.emit });
			expect(queue.tried.map((event) => event.event)).toEqual([
				"$logs_alert_errored",
				"$logs_alert_errored",
			]);
			expect(sent(p, "$logs_alert_errored")).toHaveLength(1);
			expect(row(p, id).consecutive_failures).toBe(1);
		});

		it("test_enqueue_failure_keeps_successful_checks_counter_reset", async () => {
			// A check that worked proves the alert works: its counter's reset outlives the rollback.
			const tick = faulty(breach());
			const p = await project(tick.engine, NOW);
			const id = await alert(
				p,
				{ service_names: ["test-service"] },
				{ state: "errored", consecutive_failures: 3 },
			);
			let failing = true;
			const queue = handover(() => failing);
			await checkedAt(p, id, NOW, NOW, { emit: queue.emit });
			expect(row(p, id).consecutive_failures).toBe(0);
			failing = false;
			tick.faults.fail = (plan) => refusal("CH down", plan);
			await checkedAt(p, id, "2025-01-01T00:06:00Z", "2025-01-01T00:06:00Z", { emit: queue.emit });
			expect(sent(p, "$logs_alert_errored")).toHaveLength(1);
		});

		it("test_broken_notification_retried_after_kafka_failure", async () => {
			const tick = faulty(breach(), { fail: (plan) => refusal("CH down", plan) });
			const p = await project(tick.engine, NOW);
			// Four failures before: one more is five, broken.
			const id = await alert(
				p,
				{ service_names: ["test-service"] },
				{ state: "errored", consecutive_failures: 4 },
			);
			let failing = true;
			const queue = handover(() => failing);
			await checkedAt(p, id, NOW, NOW, { emit: queue.emit });
			expect(row(p, id).state).not.toBe("broken");
			failing = false;
			await checkedAt(p, id, "2025-01-01T00:06:00Z", "2025-01-01T00:06:00Z", { emit: queue.emit });
			expect(sent(p, "$logs_alert_auto_disabled")).toHaveLength(1);
			expect(row(p, id).state).toBe("broken");
		});

		it("an alert changed while it is checked is let go, unrecorded (Plovent's own: PostHog locks its row)", async () => {
			const { engine } = faulty(breach());
			const p = await project(engine, NOW);
			const id = await alert(p, { service_names: ["test-service"] });
			await checkedAt(p, id, NOW, NOW, {
				before: async (step) => {
					if (step === "record")
						ok(await p.call("PATCH", `${BASE}/${id}`, { name: "Renamed" }), 200);
				},
			});
			expect(events(p, id)).toEqual([]);
			expect(row(p, id)).toMatchObject({
				state: "not_firing",
				last_checked_at: null,
				in_flight: null,
			});
		});

		it("an alert changed before it notifies sends nothing for the check it outlived (Plovent's own)", async () => {
			const { engine } = faulty(breach());
			const p = await project(engine, NOW);
			const id = await alert(p, { service_names: ["test-service"] });
			await checkedAt(p, id, NOW, NOW, {
				before: async (step) => {
					if (step === "notify")
						ok(await p.call("PATCH", `${BASE}/${id}`, { name: "Renamed" }), 200);
				},
			});
			expect(sent(p, "$logs_alert_firing")).toHaveLength(0);
			expect(events(p, id)).toEqual([]);
			expect(row(p, id)).toMatchObject({
				name: "Renamed",
				state: "not_firing",
				last_checked_at: null,
				in_flight: null,
			});
		});
	});

	describe("TestEvaluateSingleAlertEndToEnd", () => {
		/** `_make_alert`: PostHog's defaults for this class. */
		const e2e = (p: LogsAlertsProject, service: string, fields: Json = {}) =>
			alert(p, {
				name: "E2E Test Alert",
				threshold_count: 2,
				threshold_operator: "above",
				window_minutes: 5,
				evaluation_periods: 1,
				service_names: [service],
				...fields,
			});

		it("test_breach_against_real_clickhouse_fires_alert", async () => {
			// Five records at 10:30; due at 10:33, a five-minute window: [10:28, 10:33).
			const { engine } = faulty(many("e2e_eval_test", at("2025-12-16T10:30:00Z"), 5));
			const p = await project(engine, "2025-12-16T10:33:00Z");
			const id = await e2e(p, "e2e_eval_test");
			await checkedAt(p, id, "2025-12-16T10:33:00Z");
			expect(row(p, id).state).toBe("firing");
			expect(sent(p, "$logs_alert_firing")).toHaveLength(1);
		});

		it("test_n_of_m_progression_across_consecutive_evals", async () => {
			const volumes: Array<[string, number]> = [
				["2025-12-16T10:00:30Z", 50],
				["2025-12-16T10:05:30Z", 50],
				["2025-12-16T10:10:30Z", 200],
				["2025-12-16T10:15:30Z", 200],
				["2025-12-16T10:20:30Z", 50],
				["2025-12-16T10:25:30Z", 50],
			];
			const { engine } = faulty(
				volumes.flatMap(([when, count]) => many("n_of_m_progression", at(when), count)),
			);
			const p = await project(engine, "2025-12-16T10:35:00Z");
			const id = await e2e(p, "n_of_m_progression", {
				threshold_count: 100,
				evaluation_periods: 3,
				datapoints_to_alarm: 2,
			});
			const states: string[] = [];
			for (const when of ["10:15", "10:20", "10:25", "10:30"]) {
				await checkedAt(p, id, `2025-12-16T${when}:00Z`);
				states.push(row(p, id).state);
			}
			// 1 of 3, then 2 of 3 fires, 2 of 3 stays firing, 1 of 3 resolves.
			expect(states).toEqual(["not_firing", "firing", "firing", "not_firing"]);
		});

		it("test_cooldown_suppresses_resolve_notification_within_window", async () => {
			const { engine } = faulty(many("cooldown_test", at("2025-12-16T10:18:00Z"), 10));
			const p = await project(engine, "2025-12-16T10:25:00Z");
			const id = await e2e(p, "cooldown_test", { cooldown_minutes: 30 });
			await checkedAt(p, id, "2025-12-16T10:20:00Z");
			expect(row(p, id).state).toBe("firing");
			expect(p.emitted).toHaveLength(1);
			// Nothing in [10:20, 10:25): resolved, within the cooldown, so not announced.
			await checkedAt(p, id, "2025-12-16T10:25:00Z");
			expect(row(p, id).state).toBe("not_firing");
			expect(p.emitted).toHaveLength(1);
		});

		it("test_below_operator_fires_on_truly_silent_service", async () => {
			const { engine } = faulty([]);
			const p = await project(engine, "2025-12-16T10:33:00Z");
			const id = await e2e(p, "truly_silent_service_no_logs", {
				threshold_count: 1,
				threshold_operator: "below",
			});
			await checkedAt(p, id, "2025-12-16T10:33:00Z");
			// No record: count 0 < 1, a breach.
			expect(row(p, id).state).toBe("firing");
		});

		it("test_first_run_with_null_nca_anchors_on_now", async () => {
			const { engine } = faulty(many("null_nca_test", at("2025-12-16T10:30:00Z"), 5));
			const p = await project(engine, "2025-12-16T10:33:00Z");
			const id = await e2e(p, "null_nca_test");
			await checkedAt(p, id, "2025-12-16T10:33:00Z", null);
			expect(row(p, id).state).toBe("firing");
			expect(row(p, id).next_check_at).not.toBeNull();
		});
	});

	describe("TestRunCohortQueryFallback", () => {
		const NOW = at("2025-01-01T00:05:00Z");
		/** `_make_cohort`: n alerts, each its own service, `svc-i`. */
		const cohort = (n: number) => Array.from({ length: n }, (_, i) => asked(`svc-${i}`));

		it("test_falls_back_to_per_alert_on_non_transient_failure", async () => {
			const tick = faulty(many("svc-0", NOW - 2 * MINUTE, 42), {
				fail: (plan) =>
					batched(plan)
						? refusal("query_performance error", plan)
						: aloneOf(plan, "svc-1")
							? refusal("alert-1 also bad", plan)
							: null,
			});
			const p = await project(tick.engine, "2025-01-01T00:05:00Z");
			const [good, bad] = await askLogsAlertCounts(p.env, p.api, cohort(2), NOW);
			expect(counts(good)).toEqual([42]);
			expect(failure(good)).toBeNull();
			expect(counts(bad)).toBeNull();
			expect(failure(bad)?.body.detail).toContain("alert-1 also bad");
			// The batch, then each alert alone.
			expect(tick.asked.map(batched)).toEqual([true, false, false]);
		});

		it("test_skips_fallback_on_transient_error", async () => {
			const tick = faulty([], { fail: (plan) => throttling("server busy", plan) });
			const p = await project(tick.engine, "2025-01-01T00:05:00Z");
			const results = await askLogsAlertCounts(p.env, p.api, cohort(3), NOW);
			// No alert asked alone: a sick cluster is not asked again three times.
			expect(tick.asked).toHaveLength(1);
			for (const result of results) {
				expect(counts(result)).toBeNull();
				expect(failure(result)?.body.detail).toContain("server busy");
			}
		});

		it("test_single_alert_cohort_skips_fallback", async () => {
			const tick = faulty([], { fail: (plan) => refusal("query failed", plan) });
			const p = await project(tick.engine, "2025-01-01T00:05:00Z");
			const [result] = await askLogsAlertCounts(p.env, p.api, cohort(1), NOW);
			expect(tick.asked).toHaveLength(1);
			expect(failure(result)?.body.detail).toContain("query failed");
		});

		it("test_batched_success_skips_fallback", async () => {
			const tick = faulty([0, 1, 2].flatMap((i) => many(`svc-${i}`, NOW - 2 * MINUTE, i)));
			const p = await project(tick.engine, "2025-01-01T00:05:00Z");
			const results = await askLogsAlertCounts(p.env, p.api, cohort(3), NOW);
			expect(tick.asked).toHaveLength(1);
			expect(results.map(counts)).toEqual([[0], [1], [2]]);
			const durations = new Set(
				results.map((result) => (result && "counts" in result ? result.query_duration_ms : null)),
			);
			expect(durations.size).toBe(1);
		});

		it("test_one_cohorts_failure_isolated_from_others", async () => {
			const tick = faulty(
				[0, 1].flatMap((i) => many(`svc-${i}`, NOW - 2 * MINUTE, 7)),
				{
					fail: (plan) => (batched(plan) ? refusal("batched failure", plan) : null),
				},
			);
			const p = await project(tick.engine, "2025-01-01T00:05:00Z");
			const results = await askLogsAlertCounts(p.env, p.api, cohort(2), NOW);
			expect(results.map(counts)).toEqual([[7], [7]]);
		});
	});

	describe("TestRunCohortQueryFallbackEndToEnd", () => {
		const NOW = at("2026-01-01T10:05:00Z");
		const rows = () => [
			...["2026-01-01T10:00:30Z", "2026-01-01T10:01:00Z", "2026-01-01T10:00:45Z"].map((when) =>
				record(at(when), { service_name: "fallback_service_a" }),
			),
			...["2026-01-01T10:02:30Z", "2026-01-01T10:03:30Z"].map((when) =>
				record(at(when), { service_name: "fallback_service_b" }),
			),
		];

		it("test_fallback_runs_per_alert_queries_against_real_clickhouse", async () => {
			const tick = faulty(rows(), {
				fail: (plan) => (batched(plan) ? refusal("batched query timed out", plan) : null),
			});
			const p = await project(tick.engine, "2026-01-01T10:05:00Z");
			const [a, b] = await askLogsAlertCounts(
				p.env,
				p.api,
				[asked("fallback_service_a"), asked("fallback_service_b")],
				NOW,
			);
			expect(counts(a)?.reduce((x, y) => x + y)).toBe(3);
			expect(counts(b)?.reduce((x, y) => x + y)).toBe(2);
			for (const result of [a, b]) {
				expect(result && "counts" in result ? result.query_duration_ms : -1).toBeGreaterThanOrEqual(
					0,
				);
			}
		});

		it("test_fallback_isolates_one_alerts_per_alert_failure", async () => {
			const tick = faulty(rows(), {
				fail: (plan) =>
					batched(plan)
						? refusal("batched query timed out", plan)
						: aloneOf(plan, "fallback_service_b")
							? refusal("simulated per-alert query failure", plan)
							: null,
			});
			const p = await project(tick.engine, "2026-01-01T10:05:00Z");
			const [good, bad] = await askLogsAlertCounts(
				p.env,
				p.api,
				[asked("fallback_service_a"), asked("fallback_service_b")],
				NOW,
			);
			expect(counts(good)?.reduce((x, y) => x + y)).toBe(3);
			expect(counts(bad)).toBeNull();
			expect(failure(bad)?.body.detail).toContain("simulated per-alert query failure");
		});

		it("test_attribute_filter_single_alert_cohort_succeeds_end_to_end", async () => {
			const service = "incident_usage_reporter";
			const tick = faulty([
				record(at("2026-01-01T10:01:10Z"), {
					service_name: service,
					severity_text: "error",
					attributes: { job_kind: "usage-rollup" },
				}),
				record(at("2026-01-01T10:02:20Z"), {
					service_name: service,
					severity_text: "error",
					attributes: { job_kind: "usage-rollup" },
				}),
				record(at("2026-01-01T10:03:30Z"), { service_name: service, severity_text: "error" }),
			]);
			const p = await project(tick.engine, "2026-01-01T10:05:00Z");
			const [result] = await askLogsAlertCounts(
				p.env,
				p.api,
				[
					asked(service, {
						scope: {
							severity_levels: [],
							service_names: [service],
							filters: [
								{
									type: "log_attribute",
									key: "job_kind",
									operator: "exact",
									value: "usage-rollup",
								},
							],
						},
						evaluation_periods: 3,
					}),
				],
				NOW,
			);
			expect(failure(result)).toBeNull();
			expect(counts(result)?.reduce((x, y) => x + y)).toBe(2);
		});
	});

	describe("TestSaveCohortOutcomesFallback", () => {
		it("test_operational_error_propagates: tried again as its step is, then the tick fails", async () => {
			const { engine } = faulty(many("test-service", at("2025-01-01T00:00:00Z"), 5));
			const p = await project(engine, "2025-01-01T00:01:00Z");
			const id = await alert(p, { service_names: ["test-service"] });
			const failing = p.tick({
				object: (real) => ({
					...real,
					recordLogsAlertChecks: async () => {
						throw new Error("connection lost");
					},
				}),
			});
			await expect(failing).rejects.toThrow("connection lost");
			// Still the tick's until its budget lapses, then due again.
			expect(row(p, id).in_flight).not.toBeNull();
			expect(row(p, id).last_checked_at).toBeNull();
		});
	});

	describe("TestResolveNotificationDeliveries", () => {
		const NOW = "2025-01-01T00:01:00Z";

		it.each([
			["delivered", false],
			["delivery_error", true],
		])("test_folds_delivery_outcome_into_notification_failed: %s", async (_name, failed) => {
			const { engine } = faulty(many("test-service", at("2025-01-01T00:00:00Z"), 50));
			const p = await project(engine, NOW);
			const id = await alert(p, { service_names: ["test-service"] });
			const queue = handover(() => failed);
			await checkedAt(p, id, NOW, NOW, { emit: queue.emit });
			expect(queue.tried).toHaveLength(1);
			expect(row(p, id).state).toBe(failed ? "not_firing" : "firing");
		});

		it("test_skips_flush_when_nothing_was_produced", async () => {
			const { engine } = faulty(many("test-service", at("2025-01-01T00:00:00Z"), 5));
			const p = await project(engine, NOW);
			const id = await alert(p, { service_names: ["test-service"] });
			const queue = handover(() => false);
			await checkedAt(p, id, NOW, NOW, { emit: queue.emit });
			expect(queue.tried).toEqual([]);
			expect(row(p, id).last_checked_at).toBe(at(NOW));
		});
	});

	describe("TestNotifiedAlertCollection", () => {
		const NOW = "2025-01-01T00:01:00Z";

		it("test_build_notified_from_saved_includes_fired_notification", async () => {
			const { engine } = faulty(many("checkout", at("2025-01-01T00:00:00Z"), 250));
			const p = await project(engine, NOW);
			const id = await alert(p, {
				name: "Checkout 5xx",
				threshold_count: 100,
				service_names: ["checkout"],
			});
			await checkedAt(p, id, NOW);
			const [fired] = sent(p, "$logs_alert_firing");
			expect(fired?.properties).toMatchObject({
				alert_id: id,
				alert_name: "Checkout 5xx",
				team_id: p.id,
				result_count: 250,
				service_names: ["checkout"],
			});
		});

		it.each([
			["no_notification", 5, false],
			["notification_failed", 250, true],
		])("test_build_notified_from_saved_excludes: %s", async (_name, count, failed) => {
			const { engine } = faulty(many("checkout", at("2025-01-01T00:00:00Z"), count));
			const p = await project(engine, NOW);
			const id = await alert(p, {
				name: "Checkout 5xx",
				threshold_count: 100,
				service_names: ["checkout"],
			});
			const queue = handover(() => failed);
			await checkedAt(p, id, NOW, NOW, { emit: queue.emit });
			expect(sent(p, "$logs_alert_firing")).toEqual([]);
			expect(row(p, id).last_notified_at).toBeNull();
		});
	});

	describe("TestEvaluateCohortBatchActivity", () => {
		it("test_loads_alerts_by_id_and_processes_each_cohort", async () => {
			const tick = faulty([]);
			const p = await project(tick.engine, "2026-05-05T10:05:00Z");
			const ids = [
				await alert(p, { name: "a0", threshold_count: 1, service_names: ["s0"] }),
				await alert(p, { name: "a1", threshold_count: 1, service_names: ["s1"] }),
			];
			expect(await p.tick()).toEqual(["prepare", "evaluate", "notify", "record"]);
			// Both, by one question.
			expect(tick.asked.map(batched)).toEqual([true]);
			for (const id of ids) expect(row(p, id).last_checked_at).toBe(p.now());
		});

		it("test_undelivered_notification_rolls_back_state_before_save", async () => {
			const { engine } = faulty(many("s", at("2025-01-01T00:00:00Z"), 50));
			const p = await project(engine, "2025-01-01T00:01:00Z");
			const id = await alert(p, { name: "a", threshold_count: 10, service_names: ["s"] });
			const queue = handover(() => true);
			await p.tick({ emit: queue.emit });
			// A fire was tried: what the rollback undid, not a missing breach.
			expect(queue.tried.map((event) => event.event)).toEqual(["$logs_alert_firing"]);
			expect(row(p, id)).toMatchObject({ state: "not_firing", last_notified_at: null });
			// The next check comes, and fires again.
			expect(row(p, id).next_check_at).not.toBeNull();
		});
	});
});

describe.skipIf(!hasDuckDb())("logs alerts' checks: what Plovent adds", () => {
	const NOW = "2025-01-01T00:01:00Z";

	it("the day's budget for alert checks refuses a tick: of the moment, in its own words", async () => {
		const { engine } = faulty(many("test-service", at("2025-01-01T00:00:00Z"), 50));
		const p = await project(engine, NOW, {
			tableFiles: filesOf(at(NOW) - 30 * SECOND),
			objectEnv: { ALERTS_DAILY_BYTES: 1000 },
		});
		const id = await alert(p, { service_names: ["test-service"] });
		await checkedAt(p, id, NOW);
		const [check] = events(p, id);
		expect(check?.error_message).toMatch(/^Over the daily budget: /);
		// Not the alert's fault: its state and failures as they were, nothing sent.
		expect(row(p, id)).toMatchObject({ state: "not_firing", consecutive_failures: 0 });
		expect(p.emitted).toEqual([]);
	});

	it("LOGS_ALERT_MAX_BYTES leaves an alert over it out of the tick's question, too expensive", async () => {
		const files = filesOf(at(NOW) - 30 * SECOND);
		// What each would read alone, from a project without the cap.
		const { engine: pricing } = faulty([]);
		const priced = await project(pricing, NOW, { tableFiles: files });
		const heavyAlone = await priced.call("POST", BASE, {
			threshold_count: 10,
			service_names: ["test-service"],
			filters: [{ type: "log", key: "message", operator: "icontains", value: "boom" }],
		});
		const lightAlone = await priced.call("POST", BASE, {
			threshold_count: 10,
			severity_levels: ["error"],
		});
		const heavyBytes = (heavyAlone.body.estimate as Json).bytes as number;
		const lightBytes = (lightAlone.body.estimate as Json).bytes as number;
		expect(heavyBytes).toBeGreaterThan(lightBytes);
		const tick = faulty(many("svc", at("2025-01-01T00:00:00Z"), 3, { severity_text: "error" }));
		const p = await project(tick.engine, NOW, {
			tableFiles: files,
			env: { LOGS_ALERT_MAX_BYTES: Math.floor((heavyBytes + lightBytes) / 2) },
		});
		const light = await alert(p, { threshold_count: 10, severity_levels: ["error"] });
		const other = await alert(p, { threshold_count: 10, severity_levels: ["warn"] });
		const heavy = await alert(
			p,
			{
				threshold_count: 10,
				service_names: ["test-service"],
				filters: [{ type: "log", key: "message", operator: "icontains", value: "boom" }],
				enabled: false,
			},
			{ enabled: 1 },
		);
		p.travel(NOW);
		await p.tick();
		for (const id of [light, other]) {
			expect(events(p, id)).toEqual([]);
			expect(row(p, id).last_checked_at).toBe(p.now());
		}
		expect(events(p, heavy)[0]?.error_message).toBe(
			"Query is too expensive. Try narrower filters or a shorter window.",
		);
		// One question, the others' together, without the heavy one's filter.
		expect(tick.asked.map(batched)).toEqual([true]);
		expect(tick.asked[0]?.sql).not.toContain("boom");
	});

	it("what a tick reads is added to the day's, every kind of alert check's", async () => {
		const tick = faulty(many("test-service", at("2025-01-01T00:00:00Z"), 5), {
			scanned: 12_345_678,
		});
		const p = await project(tick.engine, NOW);
		const id = await alert(p, { service_names: ["test-service"] });
		const day = Math.floor(at(NOW) / 86_400_000) * 86_400_000;
		const read = () =>
			p.sql.exec<{ bytes: number }>("SELECT bytes FROM alert_reads WHERE day = ?", day).toArray()[0]
				?.bytes;
		await checkedAt(p, id, NOW);
		expect(read()).toBe(12_345_678);
		await checkedAt(p, id, "2025-01-01T00:06:00Z");
		expect(read()).toBe(2 * 12_345_678);
	});

	it("the alarm starts one instance a tick, with every due alert, and none while they are in flight", async () => {
		const { engine } = faulty([]);
		const p = await project(engine, NOW);
		const ids = [
			await alert(p, { service_names: ["a"] }),
			await alert(p, { service_names: ["b"] }),
		];
		await p.object.alarm();
		expect(p.started).toHaveLength(1);
		const [instance] = p.started;
		expect(instance?.params).toEqual({ project: p.id, instance: instance?.id });
		for (const id of ids) expect(row(p, id).in_flight).toBe(instance?.id);
		await p.object.alarm();
		expect(p.started).toHaveLength(1);
	});
});
