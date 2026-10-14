/**
 * Metrics (API.md §5.24), held to PostHog's metrics tests at `6e7cc9f`,
 * the rows planted as its seeder plants them (`_seeder.py`, here
 * `@plovent/query/metrics-fixture`): `test_metric_query_runner.py`,
 * `test_metric_names_query_runner.py`, `test_metric_attributes.py`,
 * `test_metric_event_samples_query_runner.py`,
 * `test_metrics_overview_query_runner.py`, `test_has_metrics_query_runner.py`,
 * `test_metrics_query_runner.py` (the `MetricsQuery` node) and
 * `test_contracts.py`. Left out: team isolation (a deployment is one
 * project), PostHog's feature flags and access control, its caches, the
 * metrics2/metrics4 cut-over and the `metric_samples` variants of each runner
 * (one table here), points whose series row is missing (a point carries its
 * labels here), and patching the row limit and series cap (the cap is shown
 * by passing it). PostHog's `now` is a fixed instant here; its relative
 * anchors are kept.
 *
 * The request shapes are this API's: snake_case where PostHog's are camel,
 * `window` its `dateFrom` and `dateTo`, `metric_samples` a question where
 * PostHog's `samples/` is a POST of its own.
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG, Zone } from "@plovent/query";
import { metricsEngine, type Seed, seedMetric } from "@plovent/query/metrics-fixture";
import { type MetricRow, microsIso } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import {
	alignToInterval,
	evaluateFormula,
	histogramQuantile,
	parseFormula,
	pickInterval,
} from "./metrics.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;
interface Point {
	time: string;
	value: number | null;
}
interface Series {
	labels: Record<string, string>;
	points: Point[];
	metric_name: string | null;
	clause: string | null;
	unit: string | null;
}

const SECOND = 1_000_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** PostHog's `timezone.now()`, fixed: a time not on any minute. */
const NOW = Date.parse("2026-09-17T12:00:30.250Z");
const now = NOW * 1000;
const floor = (micros: number, unit: number) => Math.floor(micros / unit) * unit;
/** An instant as a window's bound, to the microsecond. */
const at = (micros: number) => microsIso(micros);
/** An answer's `time` as epoch microseconds. */
const timeOf = (time: string) => Date.parse(time) * 1000;

/** A project over these rows. */
function project(rows: MetricRow[]) {
	const { engine, done } = metricsEngine(rows);
	cleanups.push(done);
	const request = async (request: Request) => {
		const response = await handleApi(request, ENV, {
			tokens: new MemoryTokenStore(),
			flags: new MemoryFlagStore(),
			now: () => NOW,
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		});
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	const ask = (question: Json) =>
		request(
			new Request("https://example.com/v0/query", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify(question),
			}),
		);
	const get = (path: string, params: Record<string, string> = {}) => {
		const url = new URL(`https://example.com${path}`);
		for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
		return request(new Request(url, { headers: { authorization: `Bearer ${ADMIN}` } }));
	};
	const post = (path: string, body: unknown) =>
		request(
			new Request(`https://example.com${path}`, {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
	/** A `metrics` question's series; it must be answered. */
	const series = async (question: Json): Promise<Series[]> => {
		const answer = await ask({ kind: "metrics", ...question });
		expect(answer.status, JSON.stringify(answer.body).slice(0, 600)).toBe(200);
		return answer.body.results as Series[];
	};
	/** The values of an ungrouped question's one series: PostHog's runner's rows. */
	const values = async (question: Json) => {
		const [one, ...rest] = await series(question);
		expect(rest).toEqual([]);
		return (one as Series).points.map((point) => point.value);
	};
	/** A refusal's status and detail. */
	const refused = async (question: Json) => {
		const answer = await ask({ kind: "metrics", ...question });
		return [answer.status, (answer.body as { detail?: string }).detail];
	};
	return { ask, get, post, series, values, refused };
}

const seed = (...seeds: Seed[]) => seeds.flatMap((one) => seedMetric(one));
const empty = () => project([]);

describe("test_metric_query_runner.py: TestPickInterval", () => {
	const start = Date.parse("2026-09-15T00:00:00Z") * 1000;
	it.each([
		["1h_range_picks_minute", HOUR, "minute"],
		["1d_range_picks_hour", DAY, "hour"],
		["30d_range_picks_day", 30 * DAY, "day"],
	])("test_pick_interval %s", (_name, span, expected) => {
		expect(pickInterval({ from: start, to: start + span })).toBe(expected);
	});
});

describe("test_metric_query_runner.py: TestAlignToInterval", () => {
	// ClickHouse's `toStartOfInterval` of 2026-03-11 17:47:33.123456 UTC, by hand.
	const awkward = Date.parse("2026-03-11T17:47:33.123Z") * 1000 + 456;
	it.each([
		["UTC", "second", "2026-03-11T17:47:33Z"],
		["UTC", "minute", "2026-03-11T17:47:00Z"],
		["UTC", "minute_5", "2026-03-11T17:45:00Z"],
		["UTC", "minute_15", "2026-03-11T17:45:00Z"],
		["UTC", "hour", "2026-03-11T17:00:00Z"],
		["UTC", "hour_6", "2026-03-11T12:00:00Z"],
		["UTC", "day", "2026-03-11T00:00:00Z"],
		["UTC", "week", "2026-03-09T00:00:00Z"],
		// 23:17:33.123456 in Kolkata, half an hour off the hour.
		["Asia/Kolkata", "second", "2026-03-11T17:47:33Z"],
		["Asia/Kolkata", "minute", "2026-03-11T17:47:00Z"],
		["Asia/Kolkata", "minute_5", "2026-03-11T17:45:00Z"],
		["Asia/Kolkata", "minute_15", "2026-03-11T17:45:00Z"],
		["Asia/Kolkata", "hour", "2026-03-11T17:30:00Z"],
		["Asia/Kolkata", "hour_6", "2026-03-11T12:30:00Z"],
		["Asia/Kolkata", "day", "2026-03-10T18:30:00Z"],
		["Asia/Kolkata", "week", "2026-03-08T18:30:00Z"],
	] as const)("test_matches_clickhouse_bucket_boundaries %s %s", (zone, interval, expected) => {
		const aligned = alignToInterval(awkward, interval, Zone.of(zone));
		expect(aligned).toBe(Date.parse(expected) * 1000);
		expect(aligned).toBeLessThanOrEqual(awkward);
	});
});

describe.skipIf(!hasDuckDb())("test_metric_query_runner.py: TestMetricQueryRunner", () => {
	it("test_rejects_unsupported_aggregation, test_query_validates_aggregation_choice", async () => {
		const answer = await empty().ask({ kind: "metrics", metric_name: "x", aggregation: "median" });
		expect(answer.status).toBe(400);
	});

	it("test_rejects_inverted_date_range", async () => {
		expect(
			await empty().refused({ metric_name: "x", window: { from: at(now), to: at(now - HOUR) } }),
		).toEqual([400, "date_to must be after date_from"]);
	});

	it("test_rejects_too_wide_date_range", async () => {
		expect(
			await empty().refused({ metric_name: "x", window: { from: at(now - 32 * DAY) } }),
		).toEqual([400, "date range too wide; the maximum span is 31 days"]);
	});

	it("test_rejects_interval_exceeding_row_budget", async () => {
		expect(
			await empty().refused({
				metric_name: "x",
				window: { from: at(now - 2 * DAY) },
				interval: "second",
			}),
		).toEqual([
			400,
			"interval 'second' produces more than 10000 buckets over this range; use a coarser interval or a narrower range",
		]);
	});

	it("test_rejects_invalid_regex_filter", async () => {
		const [status, detail] = await empty().refused({
			metric_name: "x",
			window: { from: at(now - HOUR) },
			filters: [{ key: "container", op: "regex", value: "([" }],
		});
		expect(status).toBe(400);
		expect(detail).toMatch(/^Invalid regular expression for filter 'container': /);
	});

	it("test_returns_empty_for_no_data: one series, no points", async () => {
		expect(
			await empty().series({
				metric_name: "http.server.duration",
				window: { from: at(now - HOUR) },
			}),
		).toEqual([
			{ labels: {}, points: [], metric_name: "http.server.duration", clause: "a", unit: null },
		]);
	});

	it("test_aggregates_sum_per_bucket", async () => {
		const anchor = floor(now, SECOND);
		const values = await project(
			seed(
				{
					metric_name: "m1",
					points: [
						[anchor - 5 * MINUTE, 2],
						[anchor - 20 * MINUTE, 4],
					],
					labels: { pod: "a" },
				},
				{ metric_name: "m1", points: [[anchor - 5 * MINUTE, 3]], labels: { pod: "b" } },
				// Exclude a different metric.
				{ metric_name: "m2", points: [[anchor - 5 * MINUTE, 99]] },
			),
		).values({ metric_name: "m1", window: { from: at(anchor - HOUR), to: at(anchor) } });
		expect(values.reduce((sum: number, value) => sum + (value ?? 0), 0)).toBe(9);
	});

	it.each([
		// Raw samples sum to 66 and vary with scrape count.
		["sum", 33],
		// Sample-weighted average is 11.0.
		["avg", 16.5],
		// Raw samples count as 6.
		["count", 2],
		// Raw samples would select the stale value 1.0.
		["min", 3],
		["max", 30],
	])("test_aggregations_run_across_series_not_samples %s", async (aggregation, expected) => {
		const anchor = floor(now, MINUTE);
		const bucket = anchor - 5 * MINUTE;
		const rows = seed(
			...(
				[
					["a", [1, 2, 3]],
					["b", [10, 20, 30]],
				] as const
			).map(([pod, values]) => ({
				metric_name: "m_multi",
				points: values.map((value, i) => [bucket + 10 * i * SECOND, value] as const),
				labels: { pod },
			})),
		);
		expect(
			await project(rows).values({
				metric_name: "m_multi",
				aggregation,
				window: { from: at(anchor - HOUR), to: at(anchor) },
			}),
		).toEqual([expected]);
	});

	it("p95 across series is ClickHouse's `quantile(0.95)`: linear between the two nearest", async () => {
		const anchor = floor(now, MINUTE);
		const rows = seed(
			...[1, 2, 3, 4, 10].map((value, i) => ({
				metric_name: "m_p95",
				points: [[anchor - 5 * MINUTE, value] as const],
				labels: { pod: String(i) },
			})),
		);
		// 0.95 × 4 = 3.8: 4 × 0.2 + 10 × 0.8.
		const [value] = await project(rows).values({
			metric_name: "m_p95",
			aggregation: "p95",
			window: { from: at(anchor - HOUR), to: at(anchor) },
		});
		expect(value).toBeCloseTo(8.8, 12);
	});

	it("test_unaligned_date_from_reads_the_whole_first_bucket", async () => {
		const anchor = floor(now - 30 * MINUTE, MINUTE);
		const rows = seed(
			{ metric_name: "m1", points: [[anchor + 5 * SECOND, 3]], labels: { pod: "a" } },
			{ metric_name: "m1", points: [[anchor + 40 * SECOND, 4]], labels: { pod: "b" } },
		);
		const [one] = await project(rows).series({
			metric_name: "m1",
			window: { from: at(anchor + 20 * SECOND), to: at(anchor + MINUTE) },
			interval: "minute",
		});
		expect(one?.points.map((point) => point.value)).toEqual([7]);
		expect(timeOf(one?.points[0]?.time as string)).toBe(anchor);
	});

	it("test_first_bucket_is_whole_on_a_project_away_from_utc", async () => {
		// In a half-hour time zone, a UTC floor can drop the first bucket.
		const bucketStart = Date.parse("2026-09-17T07:30:00Z") * 1000;
		const rows = seed({ metric_name: "m1", points: [[bucketStart + 15 * MINUTE, 3]] });
		const [one] = await project(rows).series({
			metric_name: "m1",
			window: { from: at(bucketStart + 45 * MINUTE), to: at(bucketStart + HOUR) },
			interval: "hour",
			timezone: "Asia/Kolkata",
		});
		expect(one?.points).toEqual([{ time: "2026-09-17T13:00:00+05:30", value: 3 }]);
		expect(timeOf(one?.points[0]?.time as string)).toBe(bucketStart);
	});

	it("test_synthetic_original_timestamp_does_not_split_a_series", async () => {
		const anchor = floor(now, MINUTE);
		const bucket = anchor - 5 * MINUTE;
		const rows = seed(
			...[1, 2, 3].map((value, index) => ({
				metric_name: "m_skewed",
				points: [[bucket + 10 * index * SECOND, value] as const],
				labels: { pod: "a", $originalTimestamp: `2020-01-0${index + 1}T00:00:00+00:00` },
			})),
		);
		expect(
			await project(rows).values({
				metric_name: "m_skewed",
				window: { from: at(anchor - HOUR), to: at(anchor) },
			}),
		).toEqual([3]);
	});
});

describe.skipIf(!hasDuckDb())("test_metric_query_runner.py: TestMetricsQueryAPI", () => {
	it("test_query_rejects_top_level_metric_type_with_clauses", async () => {
		expect(
			await empty().refused({
				clauses: [{ name: "a", metric_name: "m1", aggregation: "sum" }],
				metric_type: "gauge",
			}),
		).toEqual([
			400,
			"`metric_type` applies to the single-clause shorthand; set it per clause instead",
		]);
	});

	it("test_query_validates_required_fields", async () => {
		expect(await empty().refused({ aggregation: "sum" })).toEqual([
			400,
			"Provide exactly one of `metric_name` or `clauses`",
		]);
	});

	it("test_query_returns_aggregated_points", async () => {
		const anchor = floor(now, SECOND);
		const rows = seed(
			{ metric_name: "m1", points: [[anchor - 10 * MINUTE, 1]], labels: { pod: "a" } },
			{ metric_name: "m1", points: [[anchor - 10 * MINUTE, 2]], labels: { pod: "b" } },
		);
		const answer = await project(rows).series({
			metric_name: "m1",
			aggregation: "sum",
			window: { from: at(anchor - HOUR), to: at(anchor) },
		});
		expect(answer).toHaveLength(1);
		expect(answer[0]).toMatchObject({ labels: {}, metric_name: "m1", clause: "a" });
		expect(answer[0]?.points.reduce((sum, point) => sum + (point.value ?? 0), 0)).toBe(3);
	});
});

describe.skipIf(!hasDuckDb())(
	"test_metric_query_runner.py: TestAttributeField, through group-by",
	() => {
		/** The label one series is grouped under: PostHog's `attribute_field`, selected. */
		const labelOf = async (rows: MetricRow[], key: string, scope?: string) => {
			const [one] = await project(rows).series({
				metric_name: rows[0]?.metric_name,
				window: { from: at(now - HOUR) },
				group_by: [{ key, ...(scope ? { scope } : {}) }],
			});
			return one?.labels[key];
		};
		const anchor = floor(now, SECOND) - MINUTE;

		it("test_rejects_unknown_scope", async () => {
			const answer = await empty().ask({
				kind: "metrics",
				metric_name: "x",
				group_by: [{ key: "container", scope: "bogus" }],
			});
			expect(answer.status).toBe(400);
		});

		it("test_resource_scope_reads_resource_attributes", async () => {
			const rows = seed({
				metric_name: "m_resource",
				points: [[anchor, 1]],
				resource_labels: { service_version: "1.2.3" },
			});
			expect(await labelOf(rows, "service_version", "resource")).toBe("1.2.3");
		});

		it.each(
			["service_name", "service.name"].flatMap((key) =>
				["auto", "resource", "attribute"].map((scope) => [key, scope] as const),
			),
		)("test_service_name_resolves_to_first_class_column %s %s", async (key, scope) => {
			const rows = seed({
				metric_name: "m_service",
				points: [[anchor, 1]],
				service_name: "logs-ingestion",
			});
			expect(await labelOf(rows, key, scope)).toBe("logs-ingestion");
		});

		it("test_attribute_scope_reads_attributes_via_alias", async () => {
			const rows = seed({
				metric_name: "m_attribute",
				points: [[anchor, 1]],
				labels: { http_method: "POST" },
			});
			expect(await labelOf(rows, "http_method", "attribute")).toBe("POST");
		});

		it("test_auto_scope_prefers_resource_when_present", async () => {
			const rows = seed({
				metric_name: "m_auto_resource",
				points: [[anchor, 1]],
				resource_labels: { container: "capture-logs" },
				labels: { container: "should-not-win" },
			});
			expect(await labelOf(rows, "container")).toBe("capture-logs");
		});

		it("test_auto_scope_falls_back_to_attribute_when_resource_empty", async () => {
			const rows = seed({
				metric_name: "m_auto_attribute",
				points: [[anchor, 1]],
				labels: { endpoint: "/api/projects/2/metrics/query" },
			});
			expect(await labelOf(rows, "endpoint")).toBe("/api/projects/2/metrics/query");
		});

		it("test_auto_scope_returns_empty_when_neither_present", async () => {
			const rows = seed({ metric_name: "m_auto_missing", points: [[anchor, 1]] });
			expect(await labelOf(rows, "nonexistent")).toBe("");
		});
	},
);

describe.skipIf(!hasDuckDb())("test_metric_query_runner.py: TestRunMetricQueryFacade", () => {
	const anchor = floor(now, SECOND);
	const window = { from: at(anchor - HOUR), to: at(anchor) };
	const unitOf = async (...seeds: Seed[]) => {
		const answer = await project(seed(...seeds)).series({ metric_name: "m1", window });
		expect(answer).toHaveLength(1);
		return answer[0]?.unit;
	};
	const point = (value: number) => [[anchor - 10 * MINUTE, value] as const];

	it("test_single_clause_returns_one_series_with_empty_labels", async () => {
		const answer = await project(
			seed(
				{ metric_name: "m1", points: point(1.5), service_name: "svc-a" },
				{ metric_name: "m1", points: point(2.5), service_name: "svc-b" },
			),
		).series({ metric_name: "m1", window });
		expect(answer).toHaveLength(1);
		expect(answer[0]).toMatchObject({ labels: {}, metric_name: "m1", clause: "a" });
		expect(answer[0]?.points.reduce((sum, p) => sum + (p.value ?? 0), 0)).toBe(4);
	});

	it("test_attaches_ingested_unit_to_series", async () => {
		expect(await unitOf({ metric_name: "m1", unit: "ms", points: point(1.5) })).toBe("ms");
	});

	it("test_inconsistent_units_across_merged_series_leave_unit_unset", async () => {
		expect(
			await unitOf(
				{ metric_name: "m1", unit: "ms", points: point(1.5), service_name: "svc-a" },
				{ metric_name: "m1", unit: "s", points: point(2.5), service_name: "svc-b" },
			),
		).toBeNull();
	});

	it("test_mixed_unit_and_unitless_merge_leaves_unit_unset", async () => {
		expect(
			await unitOf(
				{ metric_name: "m1", unit: "ms", points: point(1.5), service_name: "svc-a" },
				{ metric_name: "m1", points: point(2.5), service_name: "svc-b" },
			),
		).toBeNull();
	});

	it("test_consistent_units_across_merged_series_attach", async () => {
		expect(
			await unitOf(
				{ metric_name: "m1", unit: "ms", points: point(1.5), service_name: "svc-a" },
				{ metric_name: "m1", unit: "ms", points: point(2.5), service_name: "svc-b" },
			),
		).toBe("ms");
	});

	it("test_grouped_series_attach_their_own_unit", async () => {
		const answer = await project(
			seed(
				{ metric_name: "m1", unit: "ms", points: point(1.5), labels: { pod: "a" } },
				{ metric_name: "m1", unit: "s", points: point(2.5), labels: { pod: "b" } },
			),
		).series({ metric_name: "m1", window, group_by: [{ key: "pod" }] });
		expect(Object.fromEntries(answer.map((one) => [one.labels.pod, one.unit]))).toEqual({
			a: "ms",
			b: "s",
		});
	});

	it("test_series_without_unit_has_none", async () => {
		expect(await unitOf({ metric_name: "m1", points: point(1.5) })).toBeNull();
	});

	it("test_formula_series_carries_no_unit", async () => {
		const answer = await project(
			seed(
				{ metric_name: "m1", unit: "ms", points: point(2) },
				{ metric_name: "m2", unit: "s", points: point(4) },
			),
		).series({
			clauses: [
				{ name: "a", metric_name: "m1", aggregation: "sum" },
				{ name: "b", metric_name: "m2", aggregation: "sum" },
			],
			formula: "a / b",
			window,
		});
		expect(answer).toHaveLength(1);
		expect(answer[0]).toMatchObject({ clause: "formula", unit: null });
	});

	it("test_quantile_095_maps_to_p95", async () => {
		const answer = await project(seed({ metric_name: "m1", points: point(5) })).series({
			metric_name: "m1",
			aggregation: "p95",
			window,
		});
		expect(answer.map((one) => one.points.map((p) => p.value))).toEqual([[5]]);
	});
});

describe.skipIf(!hasDuckDb())("test_metric_query_runner.py: TestMetricFilters", () => {
	const anchor = floor(now, SECOND);
	const rows = seed(
		{
			metric_name: "req",
			points: [[anchor - 5 * MINUTE, 1]],
			labels: { env: "prod", path: "/api" },
			resource_labels: { "k8s.pod.name": "web-1" },
		},
		{
			metric_name: "req",
			points: [[anchor - 5 * MINUTE, 10]],
			labels: { env: "dev", path: "/web" },
			resource_labels: { "k8s.pod.name": "web-2" },
		},
	);
	const fixture = project(rows);
	const total = async (filters: Json[]) =>
		(
			await fixture.values({
				metric_name: "req",
				window: { from: at(anchor - HOUR), to: at(anchor) },
				filters,
			})
		).reduce((sum: number, value) => sum + (value ?? 0), 0);

	it.each([
		["eq_attribute", { key: "env", op: "eq", value: "prod" }, 1],
		["neq_attribute", { key: "env", op: "neq", value: "prod" }, 10],
		["regex", { key: "path", op: "regex", value: "^/a" }, 1],
		["not_regex", { key: "path", op: "not_regex", value: "^/a" }, 10],
		["eq_resource_scope", { key: "k8s.pod.name", op: "eq", value: "web-2", scope: "resource" }, 10],
		[
			"auto_scope_falls_back_to_attribute",
			{ key: "env", op: "eq", value: "dev", scope: "auto" },
			10,
		],
		["eq_no_match", { key: "env", op: "eq", value: "staging" }, 0],
		["neq_matches_rows_lacking_key", { key: "nonexistent", op: "neq", value: "x" }, 11],
	])("test_single_filter %s", async (_name, filter, expected) => {
		expect(await total([filter])).toBe(expected);
	});

	it("test_filters_are_anded", async () => {
		expect(
			await total([
				{ key: "env", op: "eq", value: "prod" },
				{ key: "path", op: "eq", value: "/api" },
			]),
		).toBe(1);
		expect(
			await total([
				{ key: "env", op: "eq", value: "prod" },
				{ key: "path", op: "eq", value: "/web" },
			]),
		).toBe(0);
	});

	it("test_window_keeps_a_series_with_samples_outside_the_range", async () => {
		const more = project([
			...rows,
			...seed({
				metric_name: "req",
				points: [
					[anchor - 6 * HOUR, 3],
					[anchor - 2 * HOUR - 30 * MINUTE, 4],
					[anchor - 5 * MINUTE, 5],
				],
				labels: { env: "staging", path: "/api" },
			}),
		]);
		const values = await more.values({
			metric_name: "req",
			window: { from: at(anchor - 3 * HOUR), to: at(anchor - 2 * HOUR) },
			filters: [{ key: "env", op: "eq", value: "staging" }],
		});
		expect(values.reduce((sum: number, value) => sum + (value ?? 0), 0)).toBe(4);
	});

	it("test_filters_via_api, test_filters_via_facade", async () => {
		expect(await total([{ key: "env", op: "eq", value: "prod" }])).toBe(1);
		const [one] = await fixture.series({
			clauses: [
				{
					name: "a",
					metric_name: "req",
					aggregation: "sum",
					filters: [{ key: "env", op: "eq", value: "dev" }],
				},
			],
			window: { from: at(anchor - HOUR), to: at(anchor) },
		});
		expect(one?.points.reduce((sum, p) => sum + (p.value ?? 0), 0)).toBe(10);
	});
});

describe.skipIf(!hasDuckDb())("test_metric_query_runner.py: TestGroupBy", () => {
	const anchor = floor(now, MINUTE);
	const rows = seed(
		{
			metric_name: "req",
			points: [
				[anchor - 10 * MINUTE, 1],
				[anchor - 5 * MINUTE, 2],
			],
			labels: { env: "prod" },
		},
		{ metric_name: "req", points: [[anchor - 5 * MINUTE, 10]], labels: { env: "dev" } },
	);
	const fixture = project(rows);
	const window = { from: at(anchor - HOUR), to: at(anchor) };
	const grouped = (question: Json = {}, over = fixture) =>
		over.series({
			metric_name: "req",
			aggregation: "sum",
			group_by: [{ key: "env" }],
			window,
			...question,
		});
	const sum = (one: Series | undefined) =>
		one?.points.reduce((total, p) => total + (p.value ?? 0), 0);

	it("test_one_series_per_group_with_shared_zero_filled_grid", async () => {
		const answer = await grouped();
		expect(answer).toHaveLength(2);
		const byEnv = Object.fromEntries(answer.map((one) => [one.labels.env ?? "", one] as const));
		expect(Object.keys(byEnv).sort()).toEqual(["dev", "prod"]);
		expect(byEnv.prod?.points.map((p) => p.time)).toEqual(byEnv.dev?.points.map((p) => p.time));
		expect(sum(byEnv.prod)).toBe(3);
		expect(sum(byEnv.dev)).toBe(10);
		// Zero-fill `dev` in the first bucket.
		expect(byEnv.dev?.points.map((p) => p.value)).toContain(0);
	});

	it("test_series_ordered_largest_first", async () => {
		expect((await grouped())[0]?.labels.env).toBe("dev");
	});

	it("test_explicit_interval_respected", async () => {
		const answer = await grouped({ interval: "minute_5" });
		const byEnv = Object.fromEntries(answer.map((one) => [one.labels.env ?? "", one] as const));
		expect(byEnv.prod?.points.length).toBe(byEnv.dev?.points.length);
		expect(byEnv.prod?.points.map((p) => p.value)).toEqual([1, 2]);
	});

	it("test_unknown_interval_raises", async () => {
		const answer = await fixture.ask({
			kind: "metrics",
			metric_name: "req",
			interval: "fortnight",
		});
		expect(answer.status).toBe(400);
	});

	it("test_group_by_resource_scope", async () => {
		const answer = await project(
			seed({
				metric_name: "req",
				points: [[anchor - 5 * MINUTE, 7]],
				resource_labels: { "k8s.pod.name": "web-1" },
			}),
		).series({
			metric_name: "req",
			group_by: [{ key: "k8s.pod.name", scope: "resource" }],
			window,
		});
		expect(answer[0]?.labels).toEqual({ "k8s.pod.name": "web-1" });
	});

	it("test_group_labels_survive_a_series_with_samples_outside_the_range", async () => {
		const more = project([
			...rows,
			...seed({
				metric_name: "req",
				points: [
					[anchor - 6 * HOUR, 5],
					[anchor - 2 * HOUR - 30 * MINUTE, 6],
					[anchor - 5 * MINUTE, 7],
				],
				labels: { env: "staging" },
			}),
		]);
		const answer = await grouped(
			{ window: { from: at(anchor - 3 * HOUR), to: at(anchor - 2 * HOUR) } },
			more,
		);
		expect(answer.map((one) => one.labels.env)).toEqual(["staging"]);
		expect(sum(answer[0])).toBe(6);
	});

	it("test_group_by_via_api", async () => {
		const answer = await grouped({ interval: "minute" });
		expect(new Set(answer.map((one) => one.labels.env))).toEqual(new Set(["prod", "dev"]));
	});

	it("test_series_cap_keeps_largest: the largest 100 of 101", async () => {
		const many = project(
			seed(
				...Array.from({ length: 101 }, (_, i) => ({
					metric_name: "req",
					points: [[anchor - 5 * MINUTE, i + 1] as const],
					labels: { env: `e${i}` },
				})),
			),
		);
		const answer = await grouped({}, many);
		expect(answer).toHaveLength(100);
		expect(answer[0]?.labels.env).toBe("e100");
		expect(answer.map((one) => one.labels.env)).not.toContain("e0");
	});
});

describe.skipIf(!hasDuckDb())("test_metric_query_runner.py: TestRateIncrease", () => {
	// A minute boundary, for stable bucket membership.
	const anchor = floor(now - 30 * MINUTE, MINUTE);
	const counter = (points: Array<readonly [number, number]>, more: Partial<Seed> = {}) =>
		seedMetric({
			metric_name: "requests_total",
			metric_type: "sum",
			is_monotonic: true,
			points: points.map(([offset, value]) => [anchor + offset, value] as const),
			...more,
		});
	const run = (rows: MetricRow[], aggregation: string, question: Json = {}) =>
		project(rows).series({
			metric_name: "requests_total",
			aggregation,
			window: { from: at(anchor - MINUTE), to: at(anchor + 2 * MINUTE) },
			interval: "minute",
			...question,
		});
	const valuesOf = async (rows: MetricRow[], aggregation: string, question: Json = {}) =>
		(await run(rows, aggregation, question))[0]?.points.map((p) => p.value);

	it("test_increase_diffs_cumulative_samples_and_ignores_first", async () => {
		const rows = counter([0, 15, 30, 45, 60, 75].map((s, i) => [s * SECOND, 100 + 5 * i] as const));
		// The first sample contributes zero.
		expect(await valuesOf(rows, "increase")).toEqual([15, 10]);
	});

	it.each([
		["increase", [10, 20]],
		["rate", [10 / 60, 20 / 60]],
	])(
		"test_first_bucket_diffs_against_the_sample_before_the_range %s",
		async (aggregation, expected) => {
			const rows = counter([
				[-90 * SECOND, 100],
				[-30 * SECOND, 110],
				[30 * SECOND, 130],
			]);
			const [one] = await run(rows, aggregation);
			expect(one?.points.map((p) => p.value)).toHaveLength(expected.length);
			one?.points.forEach((p, i) => expect(p.value).toBeCloseTo(expected[i] as number, 12));
			// The pre-range sample must not add a chart bucket.
			expect(timeOf(one?.points[0]?.time as string)).toBe(anchor - MINUTE);
		},
	);

	it.each([
		["increase", [20, 20, 20]],
		["rate", [20 / 60, 20 / 60, 20 / 60]],
	])(
		"test_unaligned_date_from_still_charts_a_complete_first_bucket %s",
		async (aggregation, expected) => {
			const points: Array<readonly [number, number]> = [];
			for (let s = -60; s <= 180; s += 15) points.push([s * SECOND, 100 + s / 3]);
			const [one] = await run(counter(points), aggregation, {
				window: { from: at(anchor + 20 * SECOND), to: at(anchor + 3 * MINUTE) },
			});
			expect(one?.points).toHaveLength(expected.length);
			one?.points.forEach((p, i) => expect(p.value).toBeCloseTo(expected[i] as number, 12));
			expect(timeOf(one?.points[0]?.time as string)).toBe(anchor);
		},
	);

	it("test_bucket_with_no_computable_increase_is_dropped_not_zero", async () => {
		const start = anchor - (Math.floor(anchor / MINUTE) % 5) * MINUTE;
		const rows = seedMetric({
			metric_name: "requests_total",
			metric_type: "sum",
			is_monotonic: true,
			points: [
				[start - 10 * MINUTE, 100],
				[start, 200],
				[start + 10 * MINUTE, 300],
				[start + 20 * MINUTE, 400],
			],
		});
		const [one] = await project(rows).series({
			metric_name: "requests_total",
			aggregation: "increase",
			window: { from: at(start), to: at(start + 30 * MINUTE) },
			interval: "minute_5",
		});
		expect(one?.points.map((p) => p.value)).toEqual([100, 100]);
		expect(timeOf(one?.points[0]?.time as string)).toBe(start + 10 * MINUTE);
	});

	it("test_rate_divides_by_bucket_seconds", async () => {
		expect(
			await valuesOf(
				counter([
					[0, 0],
					[30 * SECOND, 30],
				]),
				"rate",
			),
		).toEqual([0.5]);
	});

	it("test_counter_reset_counts_post_reset_value", async () => {
		const rows = counter([
			[0, 10],
			[15 * SECOND, 20],
			[30 * SECOND, 5],
			[45 * SECOND, 15],
		]);
		// The reset contributes its post-reset value.
		expect(await valuesOf(rows, "increase")).toEqual([25]);
	});

	it("test_delta_temporality_sums_samples_directly", async () => {
		const rows = counter(
			[
				[0, 3],
				[15 * SECOND, 4],
				[30 * SECOND, 5],
			],
			{ aggregation_temporality: "delta" },
		);
		expect(await valuesOf(rows, "increase")).toEqual([12]);
	});

	it("test_deltas_are_computed_per_underlying_series", async () => {
		const rows = [
			...counter(
				[
					[0, 1000],
					[30 * SECOND, 1010],
				],
				{ resource_labels: { "k8s.pod.name": "web-1" } },
			),
			...counter(
				[
					[15 * SECOND, 5],
					[45 * SECOND, 10],
				],
				{ resource_labels: { "k8s.pod.name": "web-2" } },
			),
		];
		expect(await valuesOf(rows, "increase")).toEqual([15]);
	});

	it("test_rate_composes_with_group_by", async () => {
		const rows = [
			...counter(
				[
					[0, 0],
					[30 * SECOND, 60],
				],
				{ resource_labels: { "k8s.pod.name": "web-1" } },
			),
			...counter(
				[
					[0, 0],
					[30 * SECOND, 6],
				],
				{ resource_labels: { "k8s.pod.name": "web-2" } },
			),
		];
		const answer = await run(rows, "increase", {
			group_by: [{ key: "k8s.pod.name", scope: "resource" }],
		});
		expect(
			Object.fromEntries(
				answer.map((one) => [one.labels["k8s.pod.name"], one.points.map((p) => p.value)]),
			),
		).toEqual({ "web-1": [60], "web-2": [6] });
	});

	it("test_rate_via_facade_and_api", async () => {
		const rows = counter([
			[0, 0],
			[30 * SECOND, 30],
		]);
		expect(await valuesOf(rows, "rate")).toEqual([0.5]);
		expect(await valuesOf(rows, "increase")).toEqual([30]);
	});
});

describe("test_metric_query_runner.py: TestHistogramQuantileInterpolation", () => {
	it.each([
		// p50 is 0.3 in the second bucket.
		["p50_mid_bucket", 0.5, [0.1, 0.5, 1.0], [10, 10, 10, 0], 0.3],
		// p25 is 0.075 in the first bucket.
		["p25_first_bucket", 0.25, [0.1, 0.5, 1.0], [10, 10, 10, 0], 0.075],
		// Clamp overflow ranks to the highest bound.
		["overflow_clamps", 0.99, [0.1, 0.5, 1.0], [1, 1, 1, 10], 1.0],
		["empty_counts", 0.5, [0.1, 0.5], [0, 0, 0], 0.0],
		["no_bounds", 0.5, [], [10], 0.0],
	])("test_interpolation %s", (_name, q, bounds, counts, expected) => {
		expect(Math.abs(histogramQuantile(q, bounds, counts) - expected)).toBeLessThan(1e-9);
	});
});

describe.skipIf(!hasDuckDb())("test_metric_query_runner.py: TestHistogramQuantileRunner", () => {
	const anchor = floor(now - 30 * MINUTE, MINUTE);
	const BOUNDS = [0.1, 0.5, 1.0];
	const histogram = (
		points: Array<readonly [number, number[]]>,
		temporality = "cumulative",
		more: Partial<Seed> = {},
	) =>
		points.flatMap(([offset, counts]) =>
			seedMetric({
				metric_name: "latency",
				metric_type: "histogram",
				aggregation_temporality: temporality,
				histogram_bounds: BOUNDS,
				histogram_counts: counts,
				points: [[anchor + offset, 0]],
				...more,
			}),
		);
	const run = (rows: MetricRow[], quantile: number | undefined, question: Json = {}) =>
		project(rows).ask({
			kind: "metrics",
			metric_name: "latency",
			aggregation: "histogram_quantile",
			...(quantile === undefined ? {} : { quantile }),
			window: { from: at(anchor - MINUTE), to: at(anchor + 2 * MINUTE) },
			interval: "minute",
			...question,
		});
	const pointsOf = async (rows: MetricRow[], quantile: number, question: Json = {}) => {
		const answer = await run(rows, quantile, question);
		expect(answer.status, JSON.stringify(answer.body).slice(0, 400)).toBe(200);
		return (answer.body.results as Series[])[0]?.points ?? [];
	};

	it("test_requires_quantile, test_histogram_quantile_via_api_requires_quantile", async () => {
		const rows = histogram([[0, [1, 1, 1, 0]]]);
		expect((await run(rows, undefined)).status).toBe(400);
		expect((await run(rows, 1.5)).status).toBe(400);
		expect((await run(rows, 1)).body.detail).toBe("quantile must be in (0, 1)");
		expect((await run(rows, undefined)).body.detail).toBe("histogram_quantile requires a quantile");
	});

	it("test_group_by_service_name_column", async () => {
		const rows = [
			...histogram([[0, [10, 0, 0, 0]]], "delta", { service_name: "svc-a" }),
			...histogram([[0, [0, 0, 10, 0]]], "delta", { service_name: "svc-b" }),
		];
		const answer = await run(rows, 0.5, { group_by: [{ key: "service_name" }] });
		expect((answer.body.results as Series[]).map((one) => one.labels.service_name).sort()).toEqual([
			"svc-a",
			"svc-b",
		]);
	});

	it("test_delta_histogram_p50", async () => {
		const points = await pointsOf(
			histogram(
				[
					[0, [10, 10, 10, 0]],
					[30 * SECOND, [10, 10, 10, 0]],
				],
				"delta",
			),
			0.5,
		);
		expect(points).toHaveLength(1);
		expect(points[0]?.value).toBeCloseTo(0.3, 12);
	});

	it("test_cumulative_histogram_diffs_per_series", async () => {
		const points = await pointsOf(
			histogram([
				[0, [100, 100, 100, 0]],
				[30 * SECOND, [110, 110, 110, 0]],
			]),
			0.5,
		);
		expect(points).toHaveLength(1);
		expect(points[0]?.value).toBeCloseTo(0.3, 12);
	});

	it("test_cumulative_lone_sample_emits_no_point", async () => {
		expect(await pointsOf(histogram([[0, [1, 1, 1, 0]]]), 0.95)).toEqual([]);
	});

	it("test_first_bucket_diffs_against_the_histogram_before_the_range", async () => {
		const points = await pointsOf(
			histogram([
				[-90 * SECOND, [100, 100, 100, 0]],
				[-30 * SECOND, [110, 110, 110, 0]],
			]),
			0.5,
		);
		expect(points).toHaveLength(1);
		expect(points[0]?.value).toBeCloseTo(0.3, 12);
		expect(timeOf(points[0]?.time as string)).toBe(anchor - MINUTE);
	});

	it("test_unaligned_date_from_keeps_the_first_buckets_full_distribution", async () => {
		const points = await pointsOf(
			histogram([
				[0, [100, 100, 100, 0]],
				[20 * SECOND, [110, 100, 100, 0]],
				[40 * SECOND, [110, 110, 100, 0]],
			]),
			0.5,
			{ window: { from: at(anchor + 30 * SECOND), to: at(anchor + MINUTE) } },
		);
		expect(points).toHaveLength(1);
		// The window p50 is in the first bucket.
		expect(points[0]?.value).toBeCloseTo(0.1, 12);
		expect(timeOf(points[0]?.time as string)).toBe(anchor);
	});

	it("test_mismatched_bounds_raise", async () => {
		const rows = [
			...histogram([[0, [1, 1, 1, 0]]], "delta"),
			...histogram([[10 * SECOND, [1, 1, 1, 0]]], "delta", {
				histogram_bounds: [0.2, 0.6, 2.0],
				resource_labels: { "k8s.pod.name": "other" },
			}),
		];
		const answer = await run(rows, 0.5);
		expect([answer.status, answer.body.detail]).toEqual([
			400,
			"histogram bounds differ across the selected series/time range; narrow the query with filters so all series share one bucket layout",
		]);
	});

	it("test_histogram_quantile_via_api", async () => {
		const points = await pointsOf(histogram([[0, [10, 10, 10, 0]]], "delta"), 0.5);
		expect(points).toHaveLength(1);
		expect(points[0]?.value).toBeCloseTo(0.3, 12);
	});

	it("a layout that changes, or a count that falls, is taken as it is", async () => {
		// The second point has a bucket more: its counts as they are, 0.5 in all.
		const changed = [
			...histogram([[0, [1, 1, 1, 0]]], "cumulative"),
			...histogram([[30 * SECOND, [0, 0, 0, 0, 4]]], "cumulative", { histogram_bounds: BOUNDS }),
		];
		const points = await pointsOf(changed, 0.5);
		expect(points.map((p) => p.value)).toEqual([1]);
	});
});

describe("test_metric_query_runner.py: TestFormulaParser", () => {
	it.each([
		["add", "a + b", { a: 3, b: 4 }, 7],
		["precedence", "a + b * 2", { a: 1, b: 2 }, 5],
		["parens", "(a - b) / a", { a: 10, b: 4 }, 0.6],
		["unary_minus", "-a + 5", { a: 2 }, 3],
		["division_by_zero_yields_zero", "a / b", { a: 5, b: 0 }, 0],
		["number_only_arithmetic", "a * 0 + 1.5", { a: 9 }, 1.5],
	])("test_evaluate %s", (_name, formula, values, expected) => {
		const node = parseFormula(formula, new Set(Object.keys(values)));
		expect(Math.abs(evaluateFormula(node, values) - expected)).toBeLessThan(1e-9);
	});

	it.each([
		["unknown_clause", "a + zz", ["a", "b"]],
		["unbalanced_parens", "(a + b", ["a", "b"]],
		["trailing_garbage", "a + b )", ["a", "b"]],
		["empty", "   ", ["a"]],
		["bad_char", "a ^ b", ["a", "b"]],
		["nesting_too_deep_parens", `${"(".repeat(40)}a${")".repeat(40)}`, ["a"]],
		["nesting_too_deep_unary", `${"-".repeat(40)}a`, ["a"]],
	])("test_rejects %s", (_name, formula, names) => {
		expect(() => parseFormula(formula, new Set(names))).toThrow();
	});

	it("says what is wrong as PostHog does", () => {
		expect(() => parseFormula("a + zz", new Set(["a", "b"]))).toThrow(
			"Unknown clause 'zz' in formula; available clauses: ['a', 'b']",
		);
		expect(() => parseFormula("a ^ b", new Set(["a", "b"]))).toThrow(
			"Unexpected character in formula: '^'",
		);
		expect(() => parseFormula("(a + b", new Set(["a", "b"]))).toThrow("Unexpected end of formula");
	});
});

describe.skipIf(!hasDuckDb())("test_metric_query_runner.py: TestMultiClauseAndFormulas", () => {
	const anchor = floor(now - 30 * MINUTE, MINUTE);
	const rows = seed(
		{
			metric_name: "errors",
			points: [
				[anchor + 10 * SECOND, 2],
				[anchor + 70 * SECOND, 4],
			],
		},
		{
			metric_name: "requests",
			points: [
				[anchor + 10 * SECOND, 10],
				[anchor + 70 * SECOND, 20],
			],
		},
	);
	const fixture = project(rows);
	const both = [
		{ name: "a", metric_name: "errors", aggregation: "sum" },
		{ name: "b", metric_name: "requests", aggregation: "sum" },
	];
	const question = (more: Json = {}, clauses: Json[] = both) => ({
		clauses,
		window: { from: at(anchor - MINUTE), to: at(anchor + 2 * MINUTE) },
		interval: "minute",
		...more,
	});

	it("test_multi_clause_returns_all_series_on_shared_grid", async () => {
		const answer = await fixture.series(question());
		expect(answer).toHaveLength(2);
		const byClause = Object.fromEntries(answer.map((one) => [one.clause ?? "", one] as const));
		expect(byClause.a?.points.map((p) => p.value)).toEqual([2, 4]);
		expect(byClause.b?.points.map((p) => p.value)).toEqual([10, 20]);
		expect(byClause.a?.points.map((p) => p.time)).toEqual(byClause.b?.points.map((p) => p.time));
	});

	it("test_formula_error_rate", async () => {
		const answer = await fixture.series(question({ formula: "a / b" }));
		expect(answer).toHaveLength(1);
		expect(answer[0]).toMatchObject({ clause: "formula", metric_name: null });
		expect(answer[0]?.points.map((p) => p.value)).toEqual([0.2, 0.2]);
	});

	it("test_formula_matches_grouped_series_by_label_set", async () => {
		const grouped = project(
			seed(
				...(
					[
						["prod", 1, 10],
						["dev", 3, 6],
					] as const
				).flatMap(([env, errors, requests]) => [
					{
						metric_name: "errors",
						points: [[anchor + 10 * SECOND, errors] as const],
						labels: { env },
					},
					{
						metric_name: "requests",
						points: [[anchor + 10 * SECOND, requests] as const],
						labels: { env },
					},
				]),
			),
		);
		const group = [{ key: "env" }];
		const answer = await grouped.series(
			question({ formula: "a / b" }, [
				{ name: "a", metric_name: "errors", aggregation: "sum", group_by: group },
				{ name: "b", metric_name: "requests", aggregation: "sum", group_by: group },
			]),
		);
		expect(
			Object.fromEntries(answer.map((one) => [one.labels.env, one.points.map((p) => p.value)])),
		).toEqual({
			prod: [0.1],
			dev: [0.5],
		});
	});

	it("test_formula_broadcasts_ungrouped_clause", async () => {
		const broadcast = project(
			seed(
				...(
					[
						["prod", 2],
						["dev", 6],
					] as const
				).map(([env, errors]) => ({
					metric_name: "errors",
					points: [[anchor + 10 * SECOND, errors] as const],
					labels: { env },
				})),
				{ metric_name: "requests", points: [[anchor + 10 * SECOND, 20]] },
			),
		);
		const answer = await broadcast.series(
			question({ formula: "a / b" }, [
				{ name: "a", metric_name: "errors", aggregation: "sum", group_by: [{ key: "env" }] },
				{ name: "b", metric_name: "requests", aggregation: "sum" },
			]),
		);
		expect(
			Object.fromEntries(answer.map((one) => [one.labels.env, one.points.map((p) => p.value)])),
		).toEqual({
			prod: [0.1],
			dev: [0.3],
		});
	});

	it("test_unknown_clause_in_formula_raises, test_generic_query_endpoint_rejects_unknown_formula_alias_with_400", async () => {
		expect(await fixture.refused(question({ formula: "a / zz" }))).toEqual([
			400,
			"Unknown clause 'zz' in formula; available clauses: ['a', 'b']",
		]);
	});

	it("test_clauses_and_formula_via_api", async () => {
		const answer = await fixture.series(question({ formula: "(b - a) / b" }));
		expect(answer[0]?.clause).toBe("formula");
		expect(answer[0]?.points.map((p) => p.value)).toEqual([0.8, 0.8]);
	});

	it("test_api_rejects_both_shorthand_and_clauses", async () => {
		expect(
			await fixture.refused({
				metric_name: "errors",
				clauses: [{ name: "a", metric_name: "errors" }],
			}),
		).toEqual([400, "Provide exactly one of `metric_name` or `clauses`"]);
	});

	it("a formula over clauses with no data at all: one empty formula series", async () => {
		expect(await empty().series(question({ formula: "a / b" }))).toEqual([
			{ labels: {}, points: [], metric_name: null, clause: "formula", unit: null },
		]);
	});
});

describe.skipIf(!hasDuckDb())("test_metric_query_runner.py: TestMetricTypeIsolation", () => {
	const anchor = floor(now - 30 * MINUTE, MINUTE);
	const rows = seed(
		{
			metric_name: "m_collide",
			points: [[anchor, 5]],
			metric_type: "sum",
			aggregation_temporality: "delta",
			is_monotonic: true,
		},
		{ metric_name: "m_collide", points: [[anchor, 42]], metric_type: "gauge" },
	);
	const window = { from: at(anchor - 5 * MINUTE), to: at(anchor + 5 * MINUTE) };
	const valuesOf = (over: MetricRow[], aggregation: string, metricType?: string, more: Json = {}) =>
		project(over).values({
			metric_name: "m_collide",
			aggregation,
			window,
			...(metricType ? { metric_type: metricType } : {}),
			...more,
		});

	it.each([
		["gauge_avg", "avg", "gauge", 42],
		["counter_sum", "sum", "sum", 5],
		["counter_increase", "increase", "sum", 5],
	])("test_type_filter_isolates_series %s", async (_name, aggregation, metricType, expected) => {
		expect(await valuesOf(rows, aggregation, metricType)).toEqual([expected]);
	});

	it("test_without_type_filter_all_rows_still_match", async () => {
		expect(await valuesOf(rows, "count")).toEqual([2]);
	});

	it("test_rejects_unknown_metric_type", async () => {
		const answer = await empty().ask({
			kind: "metrics",
			metric_name: "m_collide",
			metric_type: "flurble",
		});
		expect(answer.status).toBe(400);
	});

	it("test_histogram_quantile_ignores_same_named_non_histogram_rows", async () => {
		const withHistogram = [
			...rows,
			...seed({
				metric_name: "m_collide",
				points: [[anchor, 30]],
				metric_type: "histogram",
				aggregation_temporality: "delta",
				histogram_bounds: [10, 50, 100],
				histogram_counts: [0, 10, 0, 0],
			}),
		];
		const [value] = await valuesOf(withHistogram, "histogram_quantile", undefined, {
			quantile: 0.5,
		});
		// p50 interpolates to 30 in the `(10, 50]` bucket.
		expect(Math.abs((value as number) - 30)).toBeLessThan(1e-9);
	});

	it("test_api_accepts_metric_type", async () => {
		expect(await valuesOf(rows, "avg", "gauge")).toEqual([42]);
	});
});

describe.skipIf(!hasDuckDb())("test_metric_query_runner.py: TestNonFiniteAggregates", () => {
	const anchor = floor(now - 30 * MINUTE, MINUTE);
	const huge = (count: number) =>
		seed(
			...Array.from({ length: count }, (_, index) => ({
				metric_name: "m_huge",
				points: [[anchor, 1e308] as const],
				labels: { shard: String(index) },
			})),
		);
	const window = { from: at(anchor - 5 * MINUTE), to: at(anchor + 5 * MINUTE) };

	it.each([["sum"], ["avg"]])(
		"test_overflowing_bucket_returns_null_gap %s",
		async (aggregation) => {
			expect(await project(huge(2)).values({ metric_name: "m_huge", aggregation, window })).toEqual(
				[null],
			);
		},
	);

	it("test_large_finite_value_survives", async () => {
		expect(
			await project(huge(1)).values({ metric_name: "m_huge", aggregation: "avg", window }),
		).toEqual([1e308]);
	});

	it("test_formula_overflow_returns_null_gap", async () => {
		expect(
			await project(huge(1)).values({
				clauses: [{ name: "a", metric_name: "m_huge", aggregation: "avg" }],
				formula: "a * a",
				window,
			}),
		).toEqual([null]);
	});

	it("test_formula_propagates_clause_null_gap", async () => {
		expect(
			await project(huge(2)).values({
				clauses: [{ name: "a", metric_name: "m_huge", aggregation: "sum" }],
				formula: "a + 1",
				window,
			}),
		).toEqual([null]);
	});
});

describe.skipIf(!hasDuckDb())(
	"test_contracts.py and test_metrics_query_runner.py: the request",
	() => {
		it("test_quantile_aggregation_requires_quantile, test_quantile_must_be_in_open_unit_interval", async () => {
			expect(
				await empty().refused({ metric_name: "m", aggregation: "histogram_quantile" }),
			).toEqual([400, "histogram_quantile requires a quantile"]);
			expect(
				await empty().refused({ metric_name: "m", aggregation: "histogram_quantile", quantile: 0 }),
			).toEqual([400, "quantile must be in (0, 1)"]);
		});

		it("test_empty_name_rejected, test_requires_at_least_one_clause", async () => {
			expect(
				(await empty().ask({ kind: "metrics", clauses: [{ name: "", metric_name: "m" }] })).status,
			).toBe(400);
			expect((await empty().ask({ kind: "metrics", clauses: [] })).status).toBe(400);
		});

		it("test_rejects_duplicate_clause_names, test_rejects_too_many_clauses", async () => {
			expect(
				await empty().refused({
					clauses: [
						{ name: "a", metric_name: "m" },
						{ name: "a", metric_name: "n" },
					],
				}),
			).toEqual([400, "clause names must be unique"]);
			const eleven = Array.from({ length: 11 }, (_, i) => ({ name: `c${i}`, metric_name: "m" }));
			expect((await empty().ask({ kind: "metrics", clauses: eleven })).status).toBe(400);
		});

		it("test_default_date_range_is_last_24_hours", async () => {
			const answer = await empty().ask({ kind: "metrics", metric_name: "m" });
			const window = (answer.body.meta as { window: { from: string; to: string } }).window;
			expect(Date.parse(window.to) - Date.parse(window.from)).toBe(86_400_000);
		});

		it("`formula` requires `clauses`", async () => {
			expect(await empty().refused({ metric_name: "m", formula: "a" })).toEqual([
				400,
				"`formula` requires `clauses`",
			]);
		});
	},
);

describe.skipIf(!hasDuckDb())("test_metric_names_query_runner.py", () => {
	const anchor = floor(now, SECOND) - 5 * MINUTE;
	const names = async (
		rows: MetricRow[],
		params: Record<string, string> = {},
		path = "/v0/metrics/values",
	) => {
		const answer = await project(rows).get(path, params);
		expect(answer.status, JSON.stringify(answer.body).slice(0, 400)).toBe(200);
		return answer.body.results as Array<{
			name: string;
			metric_type: string;
			unit: string;
			last_seen: string | null;
			sparkline: number[];
		}>;
	};
	const point = (metric_name: string, value: number, timestamp: number, metric_type = "gauge") =>
		seedMetric({ metric_name, points: [[timestamp, value]], metric_type });

	it("test_rejects_out_of_range_limit, test_values_rejects_invalid_limit, test_invalid_limit_is_rejected_with_400", async () => {
		for (const limit of ["0", "10000", "1001", "not-a-number", "abc"]) {
			const answer = await empty().get("/v0/metrics/values", { limit });
			expect(answer.status, limit).toBe(400);
			expect((answer.body as { attr?: string }).attr).toBe("limit");
		}
	});

	it("test_returns_empty_for_no_data, test_values_returns_empty_for_no_data", async () => {
		expect(await names([])).toEqual([]);
	});

	it("test_returns_distinct_names_with_metric_type", async () => {
		const rows = [
			...point("http.server.duration", 1, anchor, "histogram"),
			// A distinct label set: a second series under the same name.
			...seedMetric({
				metric_name: "http.server.duration",
				points: [[anchor, 2]],
				metric_type: "histogram",
				labels: { route: "/checkout" },
			}),
			...point("queue.depth", 12, anchor),
		];
		const results = await names(rows);
		expect(Object.fromEntries(results.map((row) => [row.name, row.metric_type]))).toEqual({
			"http.server.duration": "histogram",
			"queue.depth": "gauge",
		});
	});

	it.each([
		["substring", "server", ["http.server.duration"]],
		// '_' and '%' are ILIKE wildcards, taken literally.
		["underscore_is_literal", "a_b", ["a_b"]],
		["percent_is_literal", "c%d", ["c%d"]],
	])("test_search_filters_by_substring %s", async (_name, search, expected) => {
		const rows = ["http.server.duration", "queue.depth", "a_b", "axb", "c%d", "cxxd"].flatMap(
			(name) => point(name, 1, anchor),
		);
		expect((await names(rows, { value: search })).map((row) => row.name)).toEqual(expected);
	});

	it("test_collapses_unmerged_series_parts_without_final", async () => {
		const rows = [10, 1].flatMap((offset) =>
			seedMetric({
				metric_name: "queue.depth",
				points: [[anchor - offset * MINUTE, 3]],
				metric_type: "gauge",
				aggregation_temporality: "cumulative",
			}),
		);
		expect(await names(rows, {}, "/v0/metrics/values")).toEqual([
			{
				name: "queue.depth",
				metric_type: "gauge",
				unit: "",
				last_seen: microsIso(anchor - MINUTE).replace(".000000Z", "Z"),
				// PostHog's test turns sparklines off; here both points are in one quarter hour.
				sparkline: [3],
			},
		]);
	});

	it("test_exact_match_floats_to_top", async () => {
		const rows = [
			...point("foo.bar", 1, floor(now, SECOND) - 10 * MINUTE),
			...point("bar", 2, floor(now, SECOND) - MINUTE),
		];
		expect((await names(rows, { value: "bar" }))[0]?.name).toBe("bar");
	});

	it.each([
		[
			"search ranks exact, prefix, suffix, then service count, then name",
			"HTTP",
			undefined,
			["http", "http.requests", "server.http", "b.http.x", "a.http.x", "c.http.x"],
		],
		[
			"no search ranks by service count, then name",
			"",
			undefined,
			["b.http.x", "a.http.x", "c.http.x", "http", "http.requests", "other", "server.http"],
		],
		[
			"service scope counts the selected services only",
			"",
			"web",
			["a.http.x", "b.http.x", "c.http.x", "http", "server.http"],
		],
	])("test_sort_order: %s", async (_name, search, service, expected) => {
		const rows = (
			[
				["c.http.x", ["web"]],
				["a.http.x", ["web"]],
				["b.http.x", ["web", "worker"]],
				["server.http", ["web"]],
				["http.requests", ["worker"]],
				["http", ["web"]],
				["other", ["worker"]],
			] as const
		).flatMap(([metric_name, services]) =>
			services.flatMap((service_name) =>
				seedMetric({ metric_name, points: [[anchor, 1]], service_name }),
			),
		);
		const params: Record<string, string> = { value: search, ...(service ? { service } : {}) };
		expect((await names(rows, params, "/v0/metrics/names")).map((row) => row.name)).toEqual(
			expected,
		);
	});

	it("test_lookback_excludes_old_data", async () => {
		const rows = [
			...point("old.metric", 1, floor(now, SECOND) - 2 * DAY),
			...point("recent.metric", 2, floor(now, SECOND) - HOUR),
		];
		const listed = (await names(rows)).map((row) => row.name);
		expect(listed).toContain("recent.metric");
		expect(listed).not.toContain("old.metric");
	});

	it("test_rejects_more_services_than_the_cap", async () => {
		const service = Array.from({ length: 51 }, (_, i) => `svc-${i}`).join(",");
		const answer = await empty().get("/v0/metrics/values", { service });
		expect([answer.status, (answer.body as { detail?: string }).detail]).toEqual([
			400,
			"at most 50 services may be selected",
		]);
	});

	const servicesAndAnOrphan = () =>
		(
			[
				["web", "http.duration"],
				["worker", "jobs.processed"],
				["", "orphan.metric"],
			] as const
		).flatMap(([service_name, metric_name]) =>
			seedMetric({ metric_name, points: [[anchor, 1]], service_name }),
		);

	it.each([
		["one service", "web", ["http.duration"]],
		["several services", "web,worker", ["http.duration", "jobs.processed"]],
		// An empty service name is a real group: senders without `service.name`.
		["the unnamed sender group", "", ["orphan.metric"]],
		["no scope", undefined, ["http.duration", "jobs.processed", "orphan.metric"]],
	])(
		"test_scopes_names_to_the_selected_services, test_values_service_param: %s",
		async (_name, service, expected) => {
			const params: Record<string, string> = service === undefined ? {} : { service };
			expect((await names(servicesAndAnOrphan(), params)).map((row) => row.name).sort()).toEqual(
				expected,
			);
		},
	);

	it("test_values_returns_metric_names, test_names_returns_picker_fields_only", async () => {
		const rows = [...point("m1", 1, anchor), ...point("m2", 2, anchor)];
		const catalog = await names(rows);
		expect(catalog.map((row) => row.name).sort()).toEqual(["m1", "m2"]);
		expect(catalog[0]).toHaveProperty("sparkline");
		expect(await names(point("m1", 1, anchor), {}, "/v0/metrics/names")).toEqual([
			{ name: "m1", metric_type: "gauge" },
		]);
	});

	it("test_values_batch_matches_exact_names_and_service", async () => {
		const rows = (
			[
				["queue.depth", "web"],
				["queue.depth.extra", "web"],
				["http.duration", "web"],
				["worker.count", "worker"],
			] as const
		).flatMap(([metric_name, service_name]) =>
			seedMetric({
				metric_name,
				points: [
					[anchor - 20 * MINUTE, 1],
					[anchor, 2],
				],
				service_name,
			}),
		);
		const answer = await project(rows).post("/v0/metrics/values", {
			names: ["queue.depth", "http.duration", "worker.count", "missing.metric"],
			service: "web",
			limit: 1,
		});
		expect(answer.status).toBe(200);
		const results = answer.body.results as Array<{ name: string; sparkline: number[] }>;
		expect(results.map((row) => row.name).sort()).toEqual(["http.duration", "queue.depth"]);
		for (const row of results) expect(row.sparkline).toEqual([1, 2]);
	});

	it.each([
		["empty", []],
		["too many", Array.from({ length: 21 }, (_, i) => `metric.${i}`)],
		["blank", [""]],
		["too long", ["a".repeat(256)]],
	])("test_values_rejects_invalid_names %s", async (_name, list) => {
		expect((await empty().post("/v0/metrics/values", { names: list })).status).toBe(400);
	});

	it("test_catalog_row_carries_unit_and_last_seen", async () => {
		const rows = seedMetric({
			metric_name: "http.server.duration",
			points: [[anchor, 1]],
			metric_type: "histogram",
			unit: "ms",
		});
		const [row] = await names(rows);
		expect(row?.unit).toBe("ms");
		expect(row?.last_seen).toContain("T");
	});

	it("test_sparkline_reflects_the_metric_shape, test_sparkline_draws_from_a_short_recent_run", async () => {
		const start = floor(now, SECOND) - 30 * MINUTE;
		const rows = seedMetric({
			metric_name: "queue.depth",
			points: Array.from({ length: 30 }, (_, i) => [start + i * MINUTE, i] as const),
		});
		const [row] = await names(rows);
		expect(row?.sparkline.length).toBeGreaterThan(1);
		expect((row?.sparkline[0] as number) < (row?.sparkline.at(-1) as number)).toBe(true);
	});

	it("test_sparkline_is_bounded", async () => {
		const start = floor(now, SECOND) - 120 * MINUTE;
		const rows = seedMetric({
			metric_name: "busy.metric",
			points: Array.from({ length: 120 }, (_, i) => [start + i * MINUTE, i % 7] as const),
		});
		const [row] = await names(rows);
		expect(row?.sparkline.length).toBeGreaterThan(1);
		expect(row?.sparkline.length).toBeLessThanOrEqual(24);
	});

	it("test_metric_with_no_samples_has_empty_sparkline", async () => {
		const rows = point("old.metric", 1, floor(now, SECOND) - 10 * HOUR);
		const [row] = await names(rows);
		expect(row?.name).toBe("old.metric");
		expect(row?.sparkline).toEqual([]);
	});

	it("test_sparkline_scoped_to_services, test_sparkline_excludes_other_services_series", async () => {
		const start = floor(now, SECOND) - 20 * MINUTE;
		const rows = [
			...seedMetric({
				metric_name: "shared.metric",
				points: Array.from({ length: 10 }, (_, i) => [start + i * MINUTE, 100] as const),
				service_name: "web",
			}),
			...seedMetric({
				metric_name: "shared.metric",
				points: Array.from({ length: 10 }, (_, i) => [start + i * MINUTE, 1] as const),
				service_name: "worker",
			}),
		];
		const [web] = await names(rows, { service: "web" });
		const [all] = await names(rows);
		expect(web?.sparkline.length).toBeGreaterThan(1);
		expect(all?.sparkline.length).toBeGreaterThan(1);
		expect(web?.sparkline.every((value) => value === 100)).toBe(true);
		expect(all?.sparkline.every((value) => value < 100)).toBe(true);
	});
});

describe.skipIf(!hasDuckDb())("test_metric_attributes.py", () => {
	const minute = floor(now, MINUTE);
	const rows = seed(
		{
			metric_name: "http_requests",
			service_name: "checkout",
			points: [2, 3, 4].map((m) => [minute - m * MINUTE, 1] as const),
			labels: { env: "prod", region: "us" },
			resource_labels: { "k8s.pod.name": "pod-1", region: "us" },
		},
		{
			metric_name: "http_requests",
			service_name: "billing",
			points: [[minute - 5 * MINUTE, 1]],
			labels: { env: "dev" },
		},
		// Outside a 1h window but inside the default lookback.
		{
			metric_name: "queue_depth",
			service_name: "checkout",
			points: [[minute - 3 * HOUR, 1]],
			labels: { stale_key: "old" },
		},
	);
	const fixture = project(rows);
	const get = async (path: string, params: Record<string, string> = {}) => {
		const answer = await fixture.get(path, params);
		expect(answer.status, JSON.stringify(answer.body).slice(0, 400)).toBe(200);
		return answer.body as { results: Array<Record<string, unknown>>; count?: number };
	};

	it("test_attributes_merges_datapoint_and_resource_keys", async () => {
		const body = await get("/v0/metrics/attributes");
		expect(body.results).toEqual([
			{ name: "env", value_count: 2 },
			{ name: "service_name", value_count: 2 },
			{ name: "k8s.pod.name", value_count: 1 },
			{ name: "region", value_count: 1 },
			{ name: "stale_key", value_count: 1 },
		]);
		expect(body.count).toBe(5);
	});

	it.each([
		["substring_of_attribute_key", "env", ["env"]],
		["substring_of_synthetic_service_name", "serv", ["service_name"]],
		["dotted_service_name", "service.name", ["service_name"]],
		["value_count_order", "e", ["env", "service_name", "k8s.pod.name", "region", "stale_key"]],
	])("test_attributes_search_filters_keys %s", async (_name, search, expected) => {
		expect((await get("/v0/metrics/attributes", { search })).results.map((r) => r.name)).toEqual(
			expected,
		);
	});

	it.each([
		["recent", 0],
		["historical", 10],
	])(
		"test_attributes_use_recent_metadata_without_enforcing_end_time %s",
		async (_name, endMinutesAgo) => {
			const body = await get("/v0/metrics/attributes", {
				from: at(minute - HOUR),
				to: at(minute - endMinutesAgo * MINUTE),
			});
			expect(body.results).toEqual([
				{ name: "env", value_count: 2 },
				{ name: "service_name", value_count: 2 },
				{ name: "k8s.pod.name", value_count: 1 },
				{ name: "region", value_count: 1 },
			]);
		},
	);

	it("test_attributes_metric_name_limits_keys_to_that_metric", async () => {
		expect((await get("/v0/metrics/attributes", { metric_name: "http_requests" })).results).toEqual(
			[
				{ name: "env", value_count: 2 },
				{ name: "service_name", value_count: 2 },
				{ name: "k8s.pod.name", value_count: 1 },
				{ name: "region", value_count: 1 },
			],
		);
	});

	it("test_attributes_without_recent_series_return_zero_service_values", async () => {
		expect(
			(await get("/v0/metrics/attributes", { metric_name: "missing_metric" })).results,
		).toEqual([{ name: "service_name", value_count: 0 }]);
	});

	it("test_attribute_values_returns_values_with_aggregated_counts", async () => {
		expect((await get("/v0/metrics/attribute_values", { key: "env" })).results).toEqual([
			{ id: "prod", name: "prod", count: 3 },
			{ id: "dev", name: "dev", count: 1 },
		]);
	});

	it("test_attribute_values_search_filters_values", async () => {
		expect(
			(await get("/v0/metrics/attribute_values", { key: "env", value: "pr" })).results.map(
				(r) => r.name,
			),
		).toEqual(["prod"]);
	});

	it.each([["service_name"], ["service.name"]])(
		"test_attribute_values_for_service_name_read_the_column %s",
		async (key) => {
			expect(
				(await get("/v0/metrics/attribute_values", { key })).results.map((r) => r.name),
			).toEqual(["checkout", "billing"]);
		},
	);

	it.each([
		["missing_key", "/v0/metrics/attribute_values", {}],
		["bad_limit", "/v0/metrics/attributes", { limit: "0" }],
		["non_numeric_limit", "/v0/metrics/attributes", { limit: "lots" }],
		["bad_date", "/v0/metrics/attributes", { from: "not-a-date" }],
	])("test_bad_params_are_400 %s", async (_name, path, params) => {
		expect((await fixture.get(path, params)).status).toBe(400);
	});

	it("test_attributes_count_distinct_values_with_grouping_scope_precedence", async () => {
		const distinct = project(
			seed(
				...(
					[
						[{ env: "prod", region: "ignored-a" }, { region: "us" }],
						[{ env: "prod", region: "ignored-b" }, { region: "us" }],
						[{ env: "prod", region: "eu" }, { region: "" }],
						[{ env: "prod", region: "" }, {}],
					] as const
				).map(([labels, resource], index) => ({
					metric_name: "distinct_values",
					service_name: "checkout",
					points: [[minute - 2 * MINUTE, 1] as const],
					labels: { ...labels, instance: String(index) },
					resource_labels: { ...resource },
				})),
			),
		);
		const answer = await distinct.get("/v0/metrics/attributes", { metric_name: "distinct_values" });
		expect(answer.body.results).toEqual([
			{ name: "instance", value_count: 4 },
			{ name: "region", value_count: 3 },
			{ name: "env", value_count: 1 },
			{ name: "service_name", value_count: 1 },
		]);
	});
});

describe.skipIf(!hasDuckDb())("test_metric_event_samples_query_runner.py", () => {
	const TRACE_A = "4EE9645D1C55A19919C83FDD657C88A4";
	const TRACE_B = "D1799CBA743417AAA74137AF8C4C1AFF";
	const SPAN_A = "F068A584A45A5EDA";
	const anchor = floor(now, SECOND);
	const window = { from: at(anchor - HOUR), to: at(anchor + HOUR) };
	const samples = async (rows: MetricRow[], question: Json) => {
		const answer = await project(rows).ask({ kind: "metric_samples", window, ...question });
		expect(answer.status, JSON.stringify(answer.body).slice(0, 400)).toBe(200);
		return answer.body.results as Array<Record<string, unknown>>;
	};
	const sum = (rows: Partial<Seed> & { metric_name: string; points: Seed["points"] }) =>
		seedMetric({ metric_type: "sum", ...rows });

	it.each([
		["empty_metric_name", { metric_name: "" }, 400],
		[
			"inverted_window",
			{ metric_name: "m", window: { from: at(anchor), to: at(anchor - HOUR) } },
			400,
		],
		["zero_limit", { metric_name: "m", limit: 0 }, 400],
		["oversized_limit", { metric_name: "m", limit: 1001 }, 400],
	])("test_runner_rejects_bad_input %s", async (_name, question, status) => {
		expect((await empty().ask({ kind: "metric_samples", window, ...question })).status).toBe(
			status,
		);
	});

	it("test_returns_empty_for_no_data", async () => {
		expect(await samples([], { metric_name: "absent" })).toEqual([]);
	});

	it("test_filters_by_trace_id: hex in, hex out", async () => {
		const rows = [
			...sum({ metric_name: "m", points: [[anchor, 1]], trace_id: TRACE_A, labels: { k: "a" } }),
			...sum({ metric_name: "m", points: [[anchor, 2]], trace_id: TRACE_B, labels: { k: "b" } }),
		];
		expect(await samples(rows, { metric_name: "m" })).toHaveLength(2);
		expect(
			(await samples(rows, { metric_name: "m", trace_id: TRACE_A.toLowerCase() })).map(
				(s) => s.trace_id,
			),
		).toEqual([TRACE_A]);
		// PostHog keeps ids as base64, and takes one that is not hex as that.
		const base64 = btoa(
			String.fromCharCode(...(TRACE_A.match(/../g) ?? []).map((h) => Number.parseInt(h, 16))),
		);
		expect(
			(await samples(rows, { metric_name: "m", trace_id: base64 })).map((s) => s.trace_id),
		).toEqual([TRACE_A]);
	});

	it("test_filters_by_span_id", async () => {
		const rows = [
			...sum({ metric_name: "m", points: [[anchor, 1]], trace_id: TRACE_A, span_id: SPAN_A }),
			...sum({ metric_name: "n", points: [[anchor, 2]], trace_id: TRACE_A }),
		];
		expect(
			(await samples(rows, { trace_id: TRACE_A, span_id: SPAN_A })).map((s) => [
				s.metric_name,
				s.span_id,
			]),
		).toEqual([["m", SPAN_A]]);
	});

	it("test_span_id_requires_trace_id, test_trace_only_query_rejects_series_constraints", async () => {
		const refused = async (question: Json) => {
			const answer = await empty().ask({ kind: "metric_samples", window, ...question });
			return [answer.status, (answer.body as { detail?: string }).detail];
		};
		expect(await refused({ metric_name: "m", span_id: SPAN_A })).toEqual([
			400,
			"span_id requires trace_id",
		]);
		expect(
			await refused({
				trace_id: TRACE_A,
				filters: [{ key: "env", op: "eq", value: "prod", scope: "attribute" }],
			}),
		).toEqual([400, "filters and metric_type require metric_name"]);
		expect(await refused({ trace_id: TRACE_A, metric_type: "gauge" })).toEqual([
			400,
			"filters and metric_type require metric_name",
		]);
		expect(await refused({})).toEqual([400, "metric_name or trace_id is required"]);
	});

	it("test_trace_only_query_spans_metric_names, test_samples_api_trace_only_query", async () => {
		const rows = [
			...sum({ metric_name: "http.duration", points: [[anchor, 1]], trace_id: TRACE_A }),
			...sum({ metric_name: "db.queries", points: [[anchor, 2]], trace_id: TRACE_A }),
			...sum({ metric_name: "http.duration", points: [[anchor, 3]], trace_id: TRACE_B }),
		];
		const found = await samples(rows, { trace_id: TRACE_A });
		expect(found.map((s) => s.metric_name).sort()).toEqual(["db.queries", "http.duration"]);
		expect(new Set(found.map((s) => s.trace_id))).toEqual(new Set([TRACE_A]));
	});

	it("test_maps_fields_and_orders_newest_first", async () => {
		const rows = [
			...seedMetric({
				metric_name: "latency",
				points: [[anchor - 5 * MINUTE, 10]],
				metric_type: "histogram",
				unit: "ms",
				service_name: "api",
				trace_id: TRACE_A,
				span_id: SPAN_A,
				labels: { route: "/x" },
				resource_labels: { "service.version": "1.2" },
				count: 40,
				aggregation_temporality: "cumulative",
				is_monotonic: true,
			}),
			...seedMetric({
				metric_name: "latency",
				points: [[anchor, 20]],
				metric_type: "histogram",
				service_name: "api",
			}),
		];
		const found = await samples(rows, { metric_name: "latency" });
		expect(found.map((s) => s.value)).toEqual([20, 10]);
		expect(found[1]).toEqual({
			timestamp: microsIso(anchor - 5 * MINUTE).replace(".000000Z", "Z"),
			metric_name: "latency",
			metric_type: "histogram",
			value: 10,
			count: 40,
			unit: "ms",
			aggregation_temporality: "cumulative",
			is_monotonic: true,
			service_name: "api",
			trace_id: TRACE_A,
			span_id: SPAN_A,
			attributes: { route: "/x" },
			resource_attributes: { "service.version": "1.2" },
		});
		// No trace context: empty ids, not garbage.
		expect([found[0]?.trace_id, found[0]?.span_id]).toEqual(["", ""]);
	});

	it("keeps a point's microseconds in its time, in the question's zone", async () => {
		const rows = sum({ metric_name: "m", points: [[anchor + 123_456, 1]] });
		const [one] = await samples(rows, { metric_name: "m", timezone: "Asia/Kolkata" });
		expect(one?.timestamp).toBe("2026-09-17T17:30:30.123456+05:30");
	});

	describe("TestMetricEventSampleFilters", () => {
		const base = [
			...sum({
				metric_name: "req",
				points: [[anchor - 5 * MINUTE, 1]],
				service_name: "api",
				labels: { env: "prod", path: "/api" },
				resource_labels: { "k8s.pod.name": "web-1" },
			}),
			...sum({
				metric_name: "req",
				points: [[anchor - 5 * MINUTE, 10]],
				service_name: "web",
				labels: { env: "dev", path: "/web" },
			}),
		];
		const valuesOf = async (rows: MetricRow[], question: Json = {}) =>
			(await samples(rows, { metric_name: "req", ...question })).map((s) => s.value);

		it.each([
			["eq_attribute", { key: "env", op: "eq", value: "prod" }, [1]],
			[
				"eq_resource_scope",
				{ key: "k8s.pod.name", op: "eq", value: "web-1", scope: "resource" },
				[1],
			],
			["eq_service_name_column", { key: "service.name", op: "eq", value: "web" }, [10]],
			["neq_matches_series_lacking_key", { key: "k8s.pod.name", op: "neq", value: "web-1" }, [10]],
		])("test_single_filter %s", async (_name, filter, expected) => {
			expect(await valuesOf(base, { filters: [filter] })).toEqual(expected);
		});

		it("test_filter_applies_before_the_limit", async () => {
			const rows = [
				...base,
				...sum({
					metric_name: "req",
					points: [1, 2, 3].map((m) => [anchor - m * MINUTE, 100] as const),
					service_name: "web",
					labels: { env: "dev", path: "/web" },
				}),
			];
			expect(
				await valuesOf(rows, { filters: [{ key: "env", op: "eq", value: "prod" }], limit: 1 }),
			).toEqual([1]);
		});

		it("test_metric_type_isolates_same_named_series, test_filters_and_metric_type_via_api", async () => {
			const rows = [
				...base,
				...seedMetric({
					metric_name: "req",
					points: [[anchor - 5 * MINUTE, 99]],
					metric_type: "gauge",
					service_name: "gauge-source",
					labels: { env: "prod", path: "/api" },
				}),
			];
			expect(await valuesOf(rows, { metric_type: "gauge" })).toEqual([99]);
			expect((await valuesOf(rows, { metric_type: "sum" })).sort()).toEqual([1, 10]);
			expect(
				await valuesOf(rows, {
					metric_type: "sum",
					filters: [{ key: "k8s.pod.name", op: "eq", value: "web-1", scope: "resource" }],
				}),
			).toEqual([1]);
		});
	});
});

describe.skipIf(!hasDuckDb())("test_metrics_overview_query_runner.py", () => {
	const anchor = floor(now, SECOND) - 5 * MINUTE;
	const overview = async (rows: MetricRow[]) => {
		const answer = await project(rows).get("/v0/metrics/overview");
		expect(answer.status).toBe(200);
		return answer.body as {
			last_seen: string | null;
			metric_names: number;
			series: number;
			lookback_seconds: number;
			services: Array<{
				service_name: string;
				metric_names: number;
				series: number;
				last_seen: string;
			}>;
		};
	};

	it("test_returns_empty_overview_for_no_data, test_overview_returns_empty_shape_for_no_data", async () => {
		const body = await overview([]);
		expect(body).toMatchObject({
			last_seen: null,
			metric_names: 0,
			series: 0,
			lookback_seconds: 86_400,
			services: [],
		});
	});

	it("test_rolls_up_services_within_the_window", async () => {
		const rows = seed(
			{ metric_name: "http.duration", points: [[anchor, 1]], service_name: "api" },
			{
				metric_name: "http.duration",
				points: [[anchor - MINUTE, 2]],
				labels: { route: "/checkout" },
				service_name: "api",
			},
			{ metric_name: "queue.depth", points: [[anchor, 3]], service_name: "api" },
			{ metric_name: "jobs.processed", points: [[anchor, 4]], service_name: "worker" },
		);
		const body = await overview(rows);
		expect([body.metric_names, body.series]).toEqual([3, 4]);
		expect(timeOf(body.last_seen as string)).toBe(anchor);
		expect(body.services.map((s) => s.service_name)).toEqual(["api", "worker"]);
		expect(body.services[0]).toMatchObject({ metric_names: 2, series: 3 });
		expect(timeOf(body.services[0]?.last_seen as string)).toBe(anchor);
	});

	it("test_quiet_project_keeps_overall_last_seen_but_lists_no_services", async () => {
		const stale = floor(now, SECOND) - 3 * DAY;
		const body = await overview(
			seed({ metric_name: "http.duration", points: [[stale, 1]], service_name: "api" }),
		);
		expect(timeOf(body.last_seen as string)).toBe(stale);
		expect([body.metric_names, body.series, body.services]).toEqual([0, 0, []]);
	});

	it("test_window_excludes_stale_services", async () => {
		const body = await overview(
			seed(
				{ metric_name: "fresh.metric", points: [[anchor, 1]], service_name: "fresh" },
				{
					metric_name: "old.metric",
					points: [[floor(now, SECOND) - 3 * DAY, 1]],
					service_name: "stale",
				},
			),
		);
		expect(body.services.map((s) => s.service_name)).toEqual(["fresh"]);
		expect([body.metric_names, body.series]).toEqual([1, 1]);
	});

	it("test_dedupes_replacing_merge_tree_parts_without_final", async () => {
		const rows = [10, 1].flatMap((offset) =>
			seedMetric({
				metric_name: "queue.depth",
				points: [[anchor - offset * MINUTE, 3]],
				metric_type: "gauge",
				service_name: "api",
			}),
		);
		const body = await overview(rows);
		expect([body.series, body.metric_names]).toEqual([1, 1]);
		expect(body.services.map((s) => [s.service_name, s.series])).toEqual([["api", 1]]);
	});
});

describe.skipIf(!hasDuckDb())("test_has_metrics_query_runner.py", () => {
	it("test_has_metrics_returns_false_when_no_metrics, …true_when_metrics_exist", async () => {
		expect((await empty().get("/v0/metrics/has_metrics")).body).toEqual({ has_metrics: false });
		const rows = seedMetric({
			metric_name: "test.metric",
			points: [[Date.parse("2026-09-18T00:00:00Z") * 1000, 1]],
		});
		expect((await project(rows).get("/v0/metrics/has_metrics")).body).toEqual({
			has_metrics: true,
		});
	});
});
