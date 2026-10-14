/**
 * The metrics SQL as Basin SQL takes it, and run in DataFusion, its engine,
 * with the answers DuckDB gives. PostHog's own cases are the API's
 * (`metrics.node.test.ts`).
 */

import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { micros } from "./logs.fixture.ts";
import { readMicros } from "./logs.ts";
import { metricsEngine, metricsFusionTables, seedMetric } from "./metrics.fixture.ts";
import {
	hasMetricsQuery,
	metricAttributeKeysQuery,
	metricAttributeValuesQuery,
	metricCounterQuery,
	metricHistogramQuery,
	metricHistogramWidthQuery,
	metricInstantQuery,
	metricNameDetailsQuery,
	metricNamesCountQuery,
	metricNamesQuery,
	metricsFreshnessQuery,
	metricSeriesKeysQuery,
	metricSamplesQuery,
	metricsOverviewQuery,
	metricSparklinesQuery,
	type MetricSeriesShape,
	type MetricPoints,
} from "./metrics.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { unkept } from "./project.fixture.ts";

const at = (text: string) => micros(text);
const MINUTE = 60_000_000;

function rows() {
	const base = at("2026-09-17 07:00:00");
	return [
		...seedMetric({
			metric_name: "req",
			points: [
				[base + 5 * MINUTE, 1],
				[base + 7 * MINUTE, 2],
				[base + 65 * MINUTE, 3],
			],
			labels: { env: "prod", path: "/api" },
			resource_labels: { "k8s.pod.name": "web-1" },
			unit: "ms",
		}),
		...seedMetric({
			metric_name: "req",
			points: [
				[base + 6 * MINUTE, 10],
				[base + 70 * MINUTE, 30],
			],
			labels: { env: "dev", path: "/web" },
			resource_labels: { "k8s.pod.name": "web-2" },
			service_name: "web",
		}),
		...seedMetric({
			metric_name: "req",
			points: [[base + 8 * MINUTE, 5]],
			labels: { env: "prod", path: "/x" },
			resource_labels: { env: "staging" },
			unit: "ms",
		}),
		...seedMetric({
			metric_name: "requests_total",
			metric_type: "sum",
			is_monotonic: true,
			points: [
				[base, 100],
				[base + MINUTE / 4, 105],
				[base + MINUTE / 2, 3],
				[base + 2 * MINUTE, 20],
			],
		}),
		...seedMetric({
			metric_name: "requests_total",
			metric_type: "sum",
			aggregation_temporality: "delta",
			points: [
				[base + MINUTE / 3, 4],
				[base + MINUTE, 6],
			],
			labels: { pod: "b" },
			service_name: "worker",
		}),
		...[0, 1, 2].flatMap((i) =>
			seedMetric({
				metric_name: "latency",
				metric_type: "histogram",
				histogram_bounds: [0.1, 0.5, 1],
				histogram_counts: [100 + 10 * i, 100 + 5 * i, 100, 0],
				points: [[base + i * 30_000_000, 0]],
				trace_id: i === 1 ? "0123456789ABCDEF0123456789ABCDEF" : "",
				span_id: i === 1 ? "FEDCBA9876543210" : "",
			}),
		),
		...seedMetric({
			metric_name: "latency",
			metric_type: "histogram",
			aggregation_temporality: "delta",
			histogram_bounds: [0.1, 0.5, 1],
			histogram_counts: [1, 2, 3, 4],
			points: [[base + 45_000_000, 0]],
			labels: { route: "/b" },
		}),
	];
}

const WINDOW = { from: at("2026-09-17 06:30:00"), to: at("2026-09-17 09:00:00") };

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	const req: MetricPoints = { window: WINDOW, metricNames: ["req"] };
	const byEnv: MetricSeriesShape = {
		interval: "hour",
		zone: "UTC",
		groupBy: [{ key: "env", scope: "auto" }],
	};
	const kolkata: MetricSeriesShape = { interval: "minute_15", zone: "Asia/Kolkata", groupBy: [] };
	const counters: MetricPoints = {
		window: { from: at("2026-09-17 06:55:00"), to: WINDOW.to },
		metricNames: ["requests_total"],
	};
	const minute: MetricSeriesShape = { interval: "minute", zone: "UTC", groupBy: [] };
	const histograms: MetricPoints = {
		window: { from: at("2026-09-17 06:55:00"), to: WINDOW.to },
		metricNames: ["latency"],
	};
	const now = at("2026-09-17 09:00:00");
	const since = at("2026-09-16 09:00:00");
	return [
		...(["sum", "avg", "count", "min", "max", "p95"] as const).map(
			(aggregation): [string, QueryPlan] => [
				`${aggregation} by env, in hours`,
				metricInstantQuery(req, byEnv, aggregation, given),
			],
		),
		[
			"sum, filtered every way, in quarter hours in Kolkata",
			metricInstantQuery(
				{
					...req,
					metricType: "gauge",
					filters: [
						{ key: "env", op: "neq", value: "dev", scope: "attribute" },
						{ key: "path", op: "regex", value: "^/(api|x)", scope: "auto" },
						{ key: "k8s.pod.name", op: "not_regex", value: "2$", scope: "resource" },
						{ key: "service.name", op: "eq", value: "test-service", scope: "auto" },
					],
				},
				kolkata,
				"sum",
				given,
			),
		],
		[
			"p95 in days, by the resource's pod",
			metricInstantQuery(
				req,
				{
					interval: "day",
					zone: "Europe/Berlin",
					groupBy: [{ key: "k8s.pod.name", scope: "resource" }],
				},
				"p95",
				given,
			),
		],
		[
			"a week's sum",
			metricInstantQuery(
				req,
				{ interval: "week", zone: "America/New_York", groupBy: [] },
				"sum",
				given,
			),
		],
		[
			"increase by the minute",
			metricCounterQuery(counters, minute, { rate: false, from: at("2026-09-17 07:00:00") }, given),
		],
		[
			"rate by the minute, by service",
			metricCounterQuery(
				counters,
				{ ...minute, groupBy: [{ key: "service_name", scope: "auto" }] },
				{ rate: true, from: at("2026-09-17 07:00:00") },
				given,
			),
		],
		["histogram width", metricHistogramWidthQuery(histograms, given)],
		[
			"histogram counts by the minute",
			metricHistogramQuery(
				histograms,
				minute,
				{ from: at("2026-09-17 07:00:00"), width: 4 },
				given,
			),
		],
		[
			"histogram counts, by route, wider than any",
			metricHistogramQuery(
				histograms,
				{ ...minute, groupBy: [{ key: "route", scope: "attribute" }] },
				{ from: at("2026-09-17 07:00:00"), width: 6 },
				given,
			),
		],
		["samples, the newest first", metricSamplesQuery(req, 3, given)],
		[
			"samples on a trace and span",
			metricSamplesQuery(
				{ window: WINDOW, traceId: "0123456789ABCDEF0123456789ABCDEF", spanId: "FEDCBA9876543210" },
				10,
				given,
			),
		],
		["names", metricNamesQuery({ since, now }, given)],
		[
			"names searched, for services",
			metricNamesQuery({ since, now, search: "REQ", services: ["test-service", "web"] }, given),
		],
		[
			"names' details",
			metricNameDetailsQuery({ since, now, names: ["req", "latency", "requests_total"] }, given),
		],
		[
			"sparklines",
			metricSparklinesQuery(
				{
					window: { from: at("2026-09-17 06:30:00"), to: at("2026-09-17 12:30:00") },
					bucketSeconds: 900,
					names: ["req"],
				},
				given,
			),
		],
		["attribute keys", metricAttributeKeysQuery({ since, now, search: "" }, given)],
		["attribute keys searched", metricAttributeKeysQuery({ since, now, search: "PO" }, given)],
		[
			"one metric's keys",
			metricSeriesKeysQuery({ since, now, metricName: "req", search: "" }, given),
		],
		[
			"one metric's keys, service searched by its dotted name",
			metricSeriesKeysQuery({ since, now, metricName: "req", search: "service.n" }, given),
		],
		[
			"a key's values",
			metricAttributeValuesQuery({ from: since, to: now, key: "env", search: "" }, given),
		],
		[
			"the services, searched",
			metricAttributeValuesQuery({ from: since, to: now, key: "service.name", search: "e" }, given),
		],
		["the overview", metricsOverviewQuery({ since, now }, given)],
		["the names' count", metricNamesCountQuery({ since, now }, given)],
		["freshness", metricsFreshnessQuery(given)],
		["has metrics", hasMetricsQuery(given)],
	];
}

/** Times as microseconds: the engines write their fractions apart. */
function timesRead(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
	return rows.map((row) =>
		Object.fromEntries(
			Object.entries(row).map(([key, value]) => [
				key,
				typeof value === "string" && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(value)
					? readMicros(value)
					: value,
			]),
		),
	);
}

describe("the metrics SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("the metrics SQL, in both engines", () => {
	const seeded = rows();
	const { engine, done } = metricsEngine(seeded);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = metricsFusionTables(seeded);
	for (const [i, [name, plan]] of duckPlans.entries()) {
		it(name, async () => {
			const duck = comparable(timesRead((await engine.run(plan)).rows));
			const fusion = comparable(
				timesRead(datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables)),
			);
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(fusion).toEqual(duck);
		});
	}
});
