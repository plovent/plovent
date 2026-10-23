/**
 * Metrics alerts checked against metrics (API.md §5.29), held to PostHog's
 * tests of them at `019dfc5109`: `posthog/tasks/alerts/test/test_metrics_alerts.py`'s
 * `TestMetricsAlerts`, each test named after PostHog's, a parameterized row
 * as it is named there — the absolute thresholds (3), the empty result read
 * as 0, a group-by firing on any series, a formula's series alone, a
 * relative increase, the feature off (2), simulation refused, token scopes
 * (2), the read paths (2) and the refused configs (3).
 *
 * PostHog's insight is a `MetricsQuery` and its points ClickHouse's; here it
 * is a saved `metrics` question asked of DuckDB over PostHog's seeder's rows
 * (`seedMetric`), and a check runs as the alert's Workflow runs it
 * (`alerts.fixture.ts`) at PostHog's frozen time, 08:55. Asserted as PostHog
 * asserts, but where Plovent differs by design:
 * - A check reads the bucket settled 15 minutes, not the second-to-last one
 *   any series has a point in (decision 2). At 08:55 both are 07:00 where the
 *   08:00 bucket has points, so the thresholds, group-by and formula tests
 *   hold as written; `test_relative_increase_fires` is seeded an hour later,
 *   {6: 10, 7: 15, 8: 15} where PostHog seeds {5: 10, 6: 15, 7: 15}, to keep
 *   what it tests: the anchor compared with the bucket before it.
 * - PostHog's `metrics` feature flag is the deployment's metrics here: off
 *   is a deployment without them (`alerts.metrics` false), refused in
 *   PostHog's words.
 * - The breaches PostHog's mocked email sender is called with are the
 *   firing event's `breaches`.
 * - PostHog's thresholds route (`…/insights/{id}/thresholds`) is not built,
 *   so the read paths are the alert list and an alert's read.
 *
 * Left out: the investigation agent's tests
 * (`test_firing_metrics_alert_runs_investigation_and_persists_summary`,
 * `test_investigation_only_runs_when_enabled`,
 * `test_investigation_failure_is_recorded_without_breaking_the_alert`,
 * `test_multi_clause_alert_investigates_each_distinct_clause`, the three
 * rows of `test_investigation_service_scope_from_clause_filters`,
 * `test_investigation_summary_is_capped`,
 * `test_investigation_flag_still_rejected_for_trends_threshold_alerts`):
 * there are no investigations here, and `investigation_agent_enabled` is
 * refused as an unknown field.
 *
 * And Plovent's own: a metrics insight saved, answered and on a dashboard,
 * the 15-minute settle holding an hourly check, a dead metric read as 0, and
 * what a check read.
 */

import { execFileSync } from "node:child_process";
import { LOCAL_CATALOG, MIN_BILLED_BYTES, PRICE_PER_BYTE, type QueryEngine } from "@plovent/query";
import { metricsEngine, seedMetric } from "@plovent/query/metrics-fixture";
import type { MetricRow } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	type AlertsProject,
	type AlertsProjectOptions,
	alertsProject,
	type Json,
} from "./alerts.fixture.ts";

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

/** 08:55: the 08:00 hourly bucket is still filling; 07:00 is the last complete one. */
const FROZEN_TIME = "2026-09-19T08:55:00Z";

/** The destination every alert here has: it takes each event. */
const DESTINATION = {
	id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f9b17",
	name: "Webhook example.com",
	destination_type: "webhook",
};

/** The test's metric, named per test as PostHog's are. */
const METRIC = "queue.depth";

/** `seed_gauge`: a gauge's point at :30 of each hour given, on the frozen day. */
const gauge = (
	valuesByHour: Record<number, number>,
	labels: Record<string, string> = {},
	metric = METRIC,
): MetricRow[] =>
	seedMetric({
		metric_name: metric,
		metric_type: "gauge",
		points: Object.entries(valuesByHour).map(
			([hour, value]) => [Date.UTC(2026, 8, 19, Number(hour), 30) * 1000, value] as const,
		),
		labels,
	});

/**
 * The tables' files as their manifests would say, for pricing an alert's
 * write as its check would read: 2026's arrivals.
 */
const FILES = {
	snapshot_id: "1",
	files: [
		{
			content: 0 as const,
			file_size: 50_000_000,
			record_count: 1_000_000,
			ingest: { min: Date.parse("2026-01-01T00:00:00Z"), max: Date.parse("2026-12-31T00:00:00Z") },
			columns: {
				project_id: 1_000_000,
				timestamp: 2_000_000,
				__ingest_ts: 1_000_000,
				metric_name: 1_000_000,
				value: 8_000_000,
				attributes: 30_000_000,
			},
		},
	],
};

/** A project at the frozen time over these rows, every event taken by its destination, its questions priced. */
function project(
	rows: MetricRow[],
	options: AlertsProjectOptions & { engine?: QueryEngine } = {},
): AlertsProject {
	const { engine, done } = metricsEngine(rows);
	cleanups.push(done);
	return alertsProject(nodeSql(), {
		at: FROZEN_TIME,
		engine,
		build: LOCAL,
		targets: () => [DESTINATION],
		tableFiles: async () => FILES,
		...options,
	});
}

/** `create_metrics_insight`: one clause `a`, its metric's average, grouped as given; or the clauses and formula given. */
async function metricsInsight(
	p: AlertsProject,
	options: { groupBy?: string[]; clauses?: Json[]; formula?: string } = {},
): Promise<Json & { id: number }> {
	const clauses = options.clauses ?? [
		{
			name: "a",
			metric_name: METRIC,
			aggregation: "avg",
			...(options.groupBy ? { group_by: options.groupBy.map((key) => ({ key })) } : {}),
		},
	];
	const made = await p.call("POST", "/v0/insights", {
		name: "metrics insight",
		question: {
			kind: "metrics",
			clauses,
			...(options.formula ? { formula: options.formula } : {}),
		},
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body as Json & { id: number };
}

/** `create_alert`: daily, its bounds sent as PostHog's helper sends them, unset ones null. */
async function createAlert(
	p: AlertsProject,
	insight: Json,
	options: {
		lower?: number;
		upper?: number;
		conditionType?: string;
		config?: Json;
		expectedStatus?: number;
		overrides?: Json;
		token?: string;
	} = {},
): Promise<Json> {
	const response = await p.call(
		"POST",
		"/v0/alerts",
		{
			name: "metrics alert",
			insight: insight.id,
			config: options.config ?? { type: "MetricsAlertConfig" },
			condition: { type: options.conditionType ?? "absolute_value" },
			calculation_interval: "daily",
			threshold: {
				configuration: {
					type: "absolute",
					bounds: { lower: options.lower ?? null, upper: options.upper ?? null },
				},
			},
			...options.overrides,
		},
		options.token,
	);
	expect(response.status, JSON.stringify(response.body)).toBe(options.expectedStatus ?? 201);
	return response.body;
}

/** `run_alert_check`, then the alert and its newest check: PostHog's `AlertConfiguration` and `latest("created_at")`. */
async function runAlertCheck(p: AlertsProject, id: unknown): Promise<{ alert: Json; check: Json }> {
	const steps = await p.check(String(id));
	expect(steps.filter((step) => step.endsWith("failed"))).toEqual([]);
	const read = await p.call("GET", `/v0/alerts/${String(id)}`);
	expect(read.status, JSON.stringify(read.body)).toBe(200);
	const [check] = read.body.checks as Json[];
	if (!check) throw new Error("the alert has no check");
	return { alert: read.body, check };
}

/** What PostHog's mocked breach sender was called with: each firing event's breaches. */
const breachesOf = (p: AlertsProject, id: unknown): string[] =>
	p.emitted
		.filter(
			(sent) => sent.event === "$insight_alert_firing" && sent.properties.alert_id === String(id),
		)
		.map((sent) => String(sent.properties.breaches));

describe.skipIf(!hasDuckDb())("TestMetricsAlerts", () => {
	it.each([
		// (name, seeded value, lower, upper, expected state, expected message fragment)
		["lower_breach_fires", 5.0, 10.0, null, "Firing", "is less than lower threshold (10.0)"],
		["upper_breach_fires", 50.0, null, 20.0, "Firing", "is more than upper threshold (20.0)"],
		["within_bounds_not_firing", 15.0, 10.0, 20.0, "Not firing", null],
	] as const)(
		"test_absolute_threshold: %s",
		async (_name, seeded, lower, upper, expectedState, expectedFragment) => {
			// Two complete hourly buckets; the anchor is the bucket settled, 07:00.
			const p = project(gauge({ 6: seeded, 7: seeded, 8: seeded }));
			const insight = await metricsInsight(p);
			const alert = await createAlert(p, insight, {
				...(lower === null ? {} : { lower }),
				...(upper === null ? {} : { upper }),
			});
			expect(alert.state).toBe("Not firing");
			const { alert: updated, check } = await runAlertCheck(p, alert.id);
			expect(updated.state).toBe(expectedState);
			expect(check.calculated_value).toBe(seeded);
			if (expectedFragment === null) {
				expect(breachesOf(p, alert.id)).toEqual([]);
			} else {
				const [breaches] = breachesOf(p, alert.id);
				expect(breaches).toContain(expectedFragment);
			}
		},
	);

	it("test_empty_metrics_result_evaluates_as_zero", async () => {
		// No data at all: the alert evaluates, as 0, and fires a lower bound's breach.
		const p = project([]);
		const insight = await metricsInsight(p);
		const alert = await createAlert(p, insight, { lower: 1.0 });
		const { alert: updated, check } = await runAlertCheck(p, alert.id);
		expect(updated.state).toBe("Firing");
		expect(check.calculated_value).toBe(0);
		expect(check.error).toBeNull();
	});

	it("test_group_by_fires_on_any_breaching_series", async () => {
		// Two label sets, only one breaching: an extractor reading only the first series misses it.
		const p = project([
			...gauge({ 6: 5.0, 7: 5.0 }, { container: "small" }),
			...gauge({ 6: 50.0, 7: 50.0 }, { container: "big" }),
		]);
		const insight = await metricsInsight(p, { groupBy: ["container"] });
		const alert = await createAlert(p, insight, { upper: 20.0 });
		const { alert: updated } = await runAlertCheck(p, alert.id);
		expect(updated.state).toBe("Firing");
		const breaches = breachesOf(p, alert.id);
		expect(breaches).toHaveLength(1);
		expect(breaches[0]).toContain("big");
		expect(breaches[0]).toBe(
			"The metric value (queue.depth {container=big}) for previous interval (50.0) is more than upper threshold (20.0)",
		);
	});

	it("test_formula_alert_evaluates_only_the_formula_series", async () => {
		// Clause `a` (50) breaches the upper bound alone; the formula (a / b = 5) does not.
		const divisor = `${METRIC}.divisor`;
		const p = project([
			...gauge({ 6: 50.0, 7: 50.0 }),
			...gauge({ 6: 10.0, 7: 10.0 }, {}, divisor),
		]);
		const insight = await metricsInsight(p, {
			clauses: [
				{ name: "a", metric_name: METRIC, aggregation: "avg" },
				{ name: "b", metric_name: divisor, aggregation: "avg" },
			],
			formula: "a / b",
		});
		const alert = await createAlert(p, insight, { upper: 20.0 });
		const { alert: updated, check } = await runAlertCheck(p, alert.id);
		expect(updated.state).toBe("Not firing");
		expect(check.calculated_value).toBe(5.0);
		expect(check.error).toBeNull();
		expect(breachesOf(p, alert.id)).toEqual([]);
	});

	it("test_relative_increase_fires", async () => {
		// The anchor (07:00) is 5 above the bucket before it (06:00): seeded an hour later than
		// PostHog's, as the anchor here is the bucket settled, not the second-to-last observed.
		const p = project(gauge({ 6: 10.0, 7: 15.0, 8: 15.0 }));
		const insight = await metricsInsight(p);
		const alert = await createAlert(p, insight, {
			upper: 4.0,
			conditionType: "relative_increase",
		});
		const { alert: updated, check } = await runAlertCheck(p, alert.id);
		expect(updated.state).toBe("Firing");
		expect(check.calculated_value).toBe(5.0);
	});

	it("test_create_rejected_when_metrics_flag_disabled", async () => {
		const p = project([], { metrics: false });
		const insight = await metricsInsight(p);
		const response = await createAlert(p, insight, { lower: 1.0, expectedStatus: 400 });
		const detail = String(response.detail).toLowerCase();
		expect(detail.includes("not enabled") || detail.includes("not supported")).toBe(true);
	});

	it("test_simulate_rejected_when_metrics_flag_disabled", async () => {
		// Simulation is gated as a save is: the gated words, not the unsupported detector's.
		const p = project([], { metrics: false });
		const insight = await metricsInsight(p);
		const response = await p.call("POST", "/v0/alerts/simulate", {
			insight: insight.id,
			detector_config: { type: "zscore", threshold: 0.9, window: 10 },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(JSON.stringify(response.body).toLowerCase()).toContain("not enabled");
	});

	it("test_simulate_rejects_metrics_insight_with_flag_on", async () => {
		// Metrics have no detector: a simulation is a clean 400, not a 500.
		const p = project([]);
		const insight = await metricsInsight(p);
		const response = await p.call("POST", "/v0/alerts/simulate", {
			insight: insight.id,
			detector_config: { type: "zscore", threshold: 0.9, window: 10 },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(JSON.stringify(response.body)).toContain("isn't supported for MetricsQuery");
	});

	it.each([
		// A check asks its question as the project and its values reach destinations, so a
		// token needs the question's scope too: `alert:write` alone would read metrics.
		["alert_write_only_rejected", ["alert:write"], 403],
		["alert_write_with_metrics_read_allowed", ["alert:write", "metrics:read"], 201],
	] as const)("test_api_key_metrics_scope_enforcement: %s", async (_name, scopes, expected) => {
		const p = project([]);
		const insight = await metricsInsight(p);
		const token = await p.issue([...scopes]);
		const response = await createAlert(p, insight, {
			lower: 1.0,
			expectedStatus: expected,
			token,
		});
		if (expected === 403) expect(JSON.stringify(response)).toContain("metrics:read");
	});

	it.each([
		// Reading hides a metrics alert's values from a token without the metrics scope.
		["alert_read_only_hidden", ["alert:read"], false],
		["alert_read_with_metrics_read_visible", ["alert:read", "metrics:read"], true],
	] as const)("test_api_key_read_paths_gate_metrics_alerts: %s", async (_name, scopes, visible) => {
		const p = project([]);
		const insight = await metricsInsight(p);
		const alert = await createAlert(p, insight, { lower: 1.0 });
		const token = await p.issue([...scopes]);
		const listed = await p.call("GET", "/v0/alerts", undefined, token);
		expect(listed.status, JSON.stringify(listed.body)).toBe(200);
		const ids = (listed.body.alerts as Json[]).map((one) => one.id);
		expect(ids.includes(alert.id)).toBe(visible);
		const detail = await p.call("GET", `/v0/alerts/${String(alert.id)}`, undefined, token);
		expect(detail.status, JSON.stringify(detail.body)).toBe(visible ? 200 : 404);
	});

	it.each([
		[
			"trends_config_on_metrics_insight",
			{ type: "TrendsAlertConfig", series_index: 0 },
			{},
			"not supported",
		],
		[
			"detector_config_rejected",
			{ type: "MetricsAlertConfig" },
			{ detector_config: { type: "zscore", threshold: 0.9, window: 10 } },
			"anomaly detection",
		],
		[
			"ongoing_interval_requires_upper_bound",
			{ type: "MetricsAlertConfig", check_ongoing_interval: true },
			{},
			"upper threshold",
		],
	] as const)(
		"test_invalid_configs_rejected: %s",
		async (_name, config, overrides, expectedFragment) => {
			const p = project([]);
			const insight = await metricsInsight(p);
			const response = await createAlert(p, insight, {
				lower: 1.0,
				config,
				overrides,
				expectedStatus: 400,
			});
			expect(JSON.stringify(response).toLowerCase()).toContain(expectedFragment);
		},
	);
});

describe.skipIf(!hasDuckDb())("a metrics insight (Plovent's own)", () => {
	it("is saved with its version and answered as `/v0/query` answers it", async () => {
		const p = project(gauge({ 6: 5.0, 7: 7.0 }));
		const insight = await metricsInsight(p);
		expect(insight.question).toEqual({
			v: 1,
			kind: "metrics",
			clauses: [{ name: "a", metric_name: METRIC, aggregation: "avg" }],
		});
		const answer = await p.call("GET", `/v0/insights/${insight.id}/answer`);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const series = (answer.body.answer as Json).results as Json[];
		expect(series).toHaveLength(1);
		const [only] = series;
		if (!only) throw new Error("the answer has no series");
		expect((only.points as Json[]).map((point) => point.value)).toEqual([5, 7]);
		const counts = await p.issue(["insight:read", "query:read"]);
		const refused = await p.call("GET", `/v0/insights/${insight.id}/answer`, undefined, counts);
		expect(refused.status, JSON.stringify(refused.body)).toBe(403);
	});

	it("takes a dashboard's window, and no other layer", async () => {
		const p = project(gauge({ 6: 5.0, 7: 7.0 }));
		const insight = await metricsInsight(p);
		const dashboard = await p.call("POST", "/v0/dashboards", {
			name: "dashboard",
			filters: {
				window: { from: "2026-09-19T07:00:00Z" },
				filters: [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }],
			},
		});
		expect(dashboard.status, JSON.stringify(dashboard.body)).toBe(201);
		const placed = await p.call(
			"POST",
			`/v0/dashboards/${String(dashboard.body.id)}/create_insight_tile`,
			{ insight: insight.id },
		);
		expect(placed.status, JSON.stringify(placed.body)).toBe(201);
		const answers = await p.call("GET", `/v0/dashboards/${String(dashboard.body.id)}/answers`);
		expect(answers.status, JSON.stringify(answers.body)).toBe(200);
		const [tile] = answers.body.tiles as Json[];
		if (!tile) throw new Error("the dashboard has no tile");
		expect(tile.error).toBeUndefined();
		expect((tile.question as Json).window).toEqual({ from: "2026-09-19T07:00:00Z" });
		expect((tile.question as Json).filters).toBeUndefined();
		const [series] = (tile.answer as Json).results as Json[];
		if (!series) throw new Error("the tile has no series");
		expect((series.points as Json[]).map((point) => point.value)).toEqual([7]);
	});
});

describe.skipIf(!hasDuckDb())("a metrics alert's check (Plovent's own)", () => {
	const SETTINGS = {
		timezone: "UTC",
		weekStart: "sunday" as const,
		maxAlerts: 200,
		maxRealTimeAlerts: 10,
	};

	it("is held until its last complete bucket has settled 15 minutes: due at 08:05, checked at 08:15", async () => {
		const p = project(gauge({ 6: 5.0, 7: 7.0 }));
		p.travel("2026-09-19T08:00:00Z");
		const insight = await metricsInsight(p);
		const alert = await createAlert(p, insight, { upper: 100 });
		const id = String(alert.id);
		expect(p.work.alerts.prepare(Date.parse("2026-09-19T08:05:00Z"), SETTINGS)).toEqual([]);
		expect(p.work.alerts.alert(id)?.alert.held_until).toBe(Date.parse("2026-09-19T08:15:00Z"));
		expect(p.work.alerts.prepare(Date.parse("2026-09-19T08:10:00Z"), SETTINGS)).toEqual([]);
		const started = p.work.alerts.prepare(Date.parse("2026-09-19T08:15:00Z"), SETTINGS);
		expect(started.map((one) => one.alertId)).toEqual([id]);
		// Checked then, it reads 07:00 to 08:00.
		p.travel("2026-09-19T08:15:00Z");
		const { check } = await runAlertCheck(p, alert.id);
		expect(check.calculated_value).toBe(7);
	});

	it("reads a bucket no point reached as 0: a dead metric's change fires", async () => {
		// The metric stopped after 06:30. PostHog's positional anchor would read its last bucket
		// with a point; here the bucket settled, 07:00, is 0, a decrease of 10.
		const p = project(gauge({ 5: 10.0, 6: 10.0 }));
		const insight = await metricsInsight(p);
		const alert = await createAlert(p, insight, { upper: 5.0, conditionType: "relative_decrease" });
		const { alert: updated, check } = await runAlertCheck(p, alert.id);
		expect(updated.state).toBe("Firing");
		expect(check.calculated_value).toBe(10);
		expect(breachesOf(p, alert.id)).toEqual([
			"The metric value (queue.depth) for previous interval (10.0) decreased more than upper threshold (5.0)",
		]);
	});

	it("records what it read, and its bill", async () => {
		const rows = gauge({ 6: 5.0, 7: 7.0 });
		const { engine: duck, done } = metricsEngine(rows);
		cleanups.push(done);
		// An engine that says what it read, as Basin SQL does: 4 KB a plan.
		const engine: QueryEngine = {
			run: async (plan) => ({ ...(await duck.run(plan)), scanned_bytes: 4096 }),
		};
		const p = alertsProject(nodeSql(), {
			at: FROZEN_TIME,
			engine,
			build: LOCAL,
			targets: () => [DESTINATION],
			tableFiles: async () => FILES,
		});
		const insight = await metricsInsight(p);
		const alert = await createAlert(p, insight, { upper: 100 });
		const { check } = await runAlertCheck(p, alert.id);
		expect(check.error).toBeNull();
		expect(check.scanned_bytes).toBe(4096);
		expect(check.cost_usd).toBeCloseTo(Math.max(4096, MIN_BILLED_BYTES) * PRICE_PER_BYTE, 12);
	});
});
