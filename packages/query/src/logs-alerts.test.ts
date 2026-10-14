/**
 * Logs alerts' checks (API.md §5.41), through DuckDB over PostHog's own logs
 * fixture (`@plovent/query/logs-fixture`) and records made as its tests make
 * them: `products/logs/backend/test/test_alert_check_query.py` and
 * `test_alert_hoisting_sweep.py`, of `alert_check_query.py`, PostHog at
 * `019dfc5109`. Their SQL as Basin SQL takes it, and in DataFusion, is
 * `logs-alerts-dialect.test.ts`'s.
 *
 * PostHog checks an alert alone (`AlertCheckQuery`) or in a cohort
 * (`BatchedAlertCheckQuery`); here every check is a cohort's query
 * (`logsAlertCountsQuery`), an alert alone its cohort of one. So where
 * PostHog holds a cohort to each alert alone, this holds it to the alert
 * alone as the simulation counts it (`logsAlertBucketsQuery`, by the
 * minute): SQL of another shape. `execute()` is one window, `execute_periods`
 * windows a period apart (`logsAlertRanges`, the period its cadence), and a
 * cohort's `execute_bucketed` its windows a bucket wide. A filter is
 * PostHog's `filterGroup` leaf as `logFiltersOf` (`packages/api/src/logs.ts`)
 * reads it; a nested `OR` group is an `any`. Each class has its own records,
 * as each has its own team, and a service of its own where PostHog's tests
 * reuse one. The random cases, and the sweep's hypothesis property, are
 * seeded loops of this file's generator, not Python's; the property runs
 * over the sweep's records, not none. The sweep's operators also say how
 * many records each matches, worked out by hand.
 *
 * Left out: projection eligibility (`TestIsProjectionEligible`, 9 cases; the
 * projection paths are counted here as scans), the Kafka checkpoint
 * (`TestFetchLiveLogsCheckpoint`, 4: the newest committed arrival stands in,
 * `newest-arrival.test.ts` in `@plovent/iceberg`), a timeout and a failed
 * query (2), and ClickHouse's planner: `EXPLAIN` and `indexHint` (2). A
 * team's checks are the project's, so the two team mismatches become every
 * read keeping to the project. The `date_to` clamp's bound is 10 minutes,
 * PostHog's 5: logs land here on a five-minute roll. And plovent's own: the
 * simulation's empty buckets filled, as PostHog's `_fill_empty_buckets`
 * (`presentation/views/alerts_api.py`) fills them.
 */

import type { LogRow } from "@plovent/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { hasDuckDb } from "./engines.fixture.ts";
import type { FilterNode, PropertyFilter } from "./filters.ts";
import {
	countOf,
	LOGS_ALERT_MAX_STALENESS_MS,
	logsAlertBuckets,
	logsAlertBucketsQuery,
	logsAlertCounts,
	logsAlertCountsQuery,
	logsAlertLookbackMinutes,
	logsAlertRanges,
	type LogsAlertScope,
	type LogsWindow,
	microsSql,
	newestArrival,
	resolveLogsAlertDateTo,
} from "./logs.ts";
import { logRowOf, logsEngine, micros, postHogLogs } from "./logs.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const SECOND = 1_000_000;
const MINUTE = 60 * SECOND;
const DUCK: BuildOptions = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" };

type Rows = Array<Record<string, unknown>>;
type Run = (plan: QueryPlan) => Promise<Rows>;

interface Alert {
	scope: LogsAlertScope;
	ranges: readonly LogsWindow[];
}

interface Bucket {
	start: number;
	count: number;
}

const between = (from: string, to: string): LogsWindow => ({ from: micros(from), to: micros(to) });

// ---------------------------------------------------------------------------
// Records, as PostHog's tests insert them.

/** A DuckDB engine over these records, made before a class's tests and dropped after. */
function engineOver(rows: () => LogRow[]): Run {
	let made: ReturnType<typeof logsEngine> | undefined;
	beforeAll(() => {
		made = logsEngine(rows());
	});
	afterAll(() => made?.done());
	return async (plan) => {
		if (!made) throw new Error("the engine is made before the tests run");
		return (await made.engine.run(plan)).rows;
	};
}

/** PostHog's `_log_row`: a service's record at a time, its attribute keys without their `__str`. */
function logRow(
	uuid: string,
	timestamp: string,
	service: string,
	given: Partial<
		Pick<LogRow, "severity_text" | "body" | "attributes" | "resource_attributes">
	> = {},
): LogRow {
	return logRowOf({ uuid, timestamp: micros(timestamp), service_name: service, ...given });
}

/** A service's records at these times. */
const rowsAt = (prefix: string, service: string, times: readonly string[]) =>
	times.map((time, i) => logRow(`${prefix}-${i}`, time, service));

/** PostHog's `_seed_log_rows`: each minute's records from its tenth second on, a second apart. */
function seedRows(
	service: string,
	base: number,
	perMinute: readonly number[],
	prefix: string,
): LogRow[] {
	const rows: LogRow[] = [];
	for (const [minute, n] of perMinute.entries()) {
		for (let i = 0; i < n; i++) {
			rows.push(
				logRowOf({
					uuid: `${prefix}-${String(minute).padStart(3, "0")}-${String(i).padStart(3, "0")}`,
					timestamp: base + minute * MINUTE + (10 + i) * SECOND,
					service_name: service,
				}),
			);
		}
	}
	return rows;
}

/** A service's record on each minute, on the minute, for `minutes` from `base`. */
const everyMinute = (prefix: string, service: string, base: number, minutes: number) =>
	Array.from({ length: minutes }, (_, m) =>
		logRowOf({ uuid: `${prefix}-${m}`, timestamp: base + m * MINUTE, service_name: service }),
	);

/** mulberry32, standing in for Python's `random.Random(seed)`: the same draws everywhere, not Python's. */
function seeded(seed: number) {
	let state = seed >>> 0;
	const random = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		random,
		/** Both ends included, as Python's. */
		randint: (low: number, high: number) => low + Math.floor(random() * (high - low + 1)),
		choice: <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T,
	};
}

// ---------------------------------------------------------------------------
// Filters, as the API reads PostHog's.

type LeafType = "log" | "log_attribute" | "log_resource_attribute";

/** The record columns a `log` filter's key reads, as `logFiltersOf` maps them. */
const LOG_COLUMNS: Readonly<Record<string, string>> = {
	message: "body",
	severity_level: "severity_text",
	service_name: "service_name",
	trace_id: "trace_id",
};

/** The API's `pythonFloat`: whether PostHog compares a log attribute's value as a number. */
function readsAsNumber(text: string): boolean {
	const t = text.trim();
	return (
		/^[+-]?(?:(?:\d(?:_?\d)*)(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/.test(
			t,
		) && Number.isFinite(Number(t.replaceAll("_", "")))
	);
}

/**
 * PostHog's `_leaf`, as `logFiltersOf` reads it: a `message` is the body, a
 * `severity_level` the severity, a trace id upper-case hex; a log
 * attribute's values that all read as numbers compared as numbers.
 */
function leaf(
	key: string,
	operator: string,
	value: string | string[] | null,
	type: LeafType = "log",
): PropertyFilter {
	let values = value === null ? [] : [value].flat();
	let column = key;
	let chosen = operator;
	if (type === "log") {
		column = LOG_COLUMNS[key] ?? key;
		if (key === "severity_level") chosen = operator === "is_not" ? "is_not" : "exact";
		if (key === "trace_id") values = values.map((one) => one.toUpperCase());
	}
	if (chosen === "is_set" || chosen === "is_not_set") {
		return { type, key: column, operator: chosen } as PropertyFilter;
	}
	if (chosen === "gt" || chosen === "gte" || chosen === "lt" || chosen === "lte") {
		return { type, key: column, operator: chosen, value: Number(values[0]) } as PropertyFilter;
	}
	if (
		type === "log_attribute" &&
		(chosen === "exact" || chosen === "is_not") &&
		values.every(readsAsNumber)
	) {
		const numbers = values.map((one) => String(Number(one.trim().replaceAll("_", ""))));
		return { type, key: column, operator: chosen, value: numbers, numeric: true } as PropertyFilter;
	}
	return { type, key: column, operator: chosen, value: values } as PropertyFilter;
}

/** PostHog's `_filters`: its leaves, all to hold, and its services and severities. */
function filtersOf(
	leaves: readonly FilterNode[],
	services?: string[],
	severities?: string[],
): LogsAlertScope {
	return {
		...(services ? { services } : {}),
		...(severities ? { severities } : {}),
		...(leaves.length === 0
			? {}
			: { filters: leaves.length === 1 ? (leaves[0] as FilterNode) : { all: [...leaves] } }),
	};
}

/** PostHog's `_attribute_filters`: one log attribute, exact. */
const attributeFilters = (key: string, value: string, services?: string[], severities?: string[]) =>
	filtersOf([leaf(key, "exact", value, "log_attribute")], services, severities);

// ---------------------------------------------------------------------------
// Checks, and an alert alone.

/** A check: a cohort's one query, each alert's records in each of its windows, oldest first. */
async function checks(run: Run, alerts: readonly Alert[]): Promise<number[][]> {
	return logsAlertCounts((await run(logsAlertCountsQuery(alerts, DUCK)))[0], alerts);
}

/** PostHog's `execute()`: an alert's records in one window, a cohort of one. */
async function count(run: Run, scope: LogsAlertScope, window: LogsWindow): Promise<number> {
	const [[records]] = (await checks(run, [{ scope, ranges: [window] }])) as [[number]];
	return records;
}

/** PostHog's `execute_bucketed`: the buckets with records, oldest first, as the simulation reads them. */
async function bucketsOf(
	run: Run,
	scope: LogsAlertScope,
	window: LogsWindow,
	interval: number,
	limit?: number,
): Promise<Bucket[]> {
	const rows = await run(logsAlertBucketsQuery(scope, window, interval, DUCK, limit));
	return rows.map((row) => ({ start: countOf(row.bucket) * SECOND, count: countOf(row.records) }));
}

const spanOf = (ranges: readonly LogsWindow[]): LogsWindow => ({
	from: Math.min(...ranges.map((range) => range.from)),
	to: Math.max(...ranges.map((range) => range.to)),
});

/**
 * An alert alone, as PostHog's `AlertCheckQuery` stands beside a cohort: its
 * records a minute at a time by the simulation's query, SQL of another
 * shape than a check's, summed over each of its windows, which are on whole
 * minutes.
 */
async function alone(
	run: Run,
	scope: LogsAlertScope,
	ranges: readonly LogsWindow[],
): Promise<number[]> {
	if (ranges.some((range) => range.from % MINUTE !== 0 || range.to % MINUTE !== 0)) {
		throw new Error("an alert alone is counted by the minute: its windows are on whole minutes");
	}
	const minutes = await bucketsOf(run, scope, spanOf(ranges), 1);
	return ranges.map((range) =>
		total(
			minutes
				.filter((one) => one.start >= range.from && one.start < range.to)
				.map((one) => one.count),
		),
	);
}

/** PostHog's `_assert_batched_matches_per_alert`: a cohort's checks are each alert's alone; their totals. */
async function cohortMatchesAlone(run: Run, alerts: readonly Alert[]): Promise<number[]> {
	const cohort = await checks(run, alerts);
	const each = await Promise.all(alerts.map((alert) => alone(run, alert.scope, alert.ranges)));
	expect(cohort).toEqual(each);
	return each.map(total);
}

/**
 * PostHog's batched `execute_bucketed`: a cohort's windows a bucket wide,
 * cut from midnight UTC within `window`; each alert's every bucket, 0 where
 * it has no records.
 */
async function cohortBuckets(
	run: Run,
	scopes: readonly LogsAlertScope[],
	window: LogsWindow,
	interval: number,
): Promise<Bucket[][]> {
	const step = interval * MINUTE;
	const starts: number[] = [];
	for (let start = Math.floor(window.from / step) * step; start < window.to; start += step) {
		starts.push(start);
	}
	const ranges = starts.map((start) => ({
		from: Math.max(start, window.from),
		to: Math.min(start + step, window.to),
	}));
	const counts = await checks(
		run,
		scopes.map((scope) => ({ scope, ranges })),
	);
	return counts.map((each) => each.map((n, i) => ({ start: starts[i] as number, count: n })));
}

/** PostHog's `_period_ranges`: `n` windows of `period` minutes, back to back from `from`. */
const periods = (from: number, period: number, n: number) =>
	logsAlertRanges(from + n * period * MINUTE, period, n, period);

const total = (counts: readonly number[]) => counts.reduce((sum, n) => sum + n, 0);
const nonZero = (buckets: readonly Bucket[]) => buckets.filter((bucket) => bucket.count > 0);
const countsOf = (buckets: readonly Bucket[]) => buckets.map((bucket) => bucket.count);
const at = (start: string, n: number): Bucket => ({ start: micros(start), count: n });

// ---------------------------------------------------------------------------
// test_alert_check_query.py

const FIXTURE_WINDOW = between("2025-12-16 09:00:00", "2025-12-16 10:33:00");
const ARGO = { services: ["argo-rollouts"] };
const ARGO_DASHBOARD = leaf("message", "icontains", "Argo Rollouts Dashboard");

const HISTOGRAM = (() => {
	// deterministic seed; trial output reproducible
	const rng = seeded(42);
	const base = micros("2025-12-16 09:00:00");
	const trials: Array<{ service: string; offsets: number[]; bucket: number }> = [];
	for (let trial = 0; trial < 15; trial++) {
		const n = rng.randint(5, 200);
		const offsets = Array.from({ length: n }, () => rng.randint(0, 2 * 3600 - 1));
		const bucket = rng.choice([1, 5, 10, 15, 30]);
		trials.push({ service: `hist_stress_test_${trial}`, offsets, bucket });
	}
	return { base, trials };
})();

const CHECK_ROWS: LogRow[] = [
	...postHogLogs(),
	...rowsAt("placement", "bucket_placement_test", [
		"2025-12-16 10:00:30", // bucket [10:00, 10:05)
		"2025-12-16 10:01:00", // bucket [10:00, 10:05)
		"2025-12-16 10:04:59", // bucket [10:00, 10:05)
		"2025-12-16 10:05:00", // bucket [10:05, 10:10)
		"2025-12-16 10:09:59", // bucket [10:05, 10:10)
	]),
	...HISTOGRAM.trials.flatMap(({ service, offsets }, trial) =>
		offsets.map((offset, i) =>
			logRowOf({
				uuid: `hist-${trial}-${i}`,
				timestamp: HISTOGRAM.base + offset * SECOND,
				service_name: service,
			}),
		),
	),
	...rowsAt("mid", "midnight_test", [
		"2025-12-16 23:55:00.000000", // bucket [23:55, 24:00)
		"2025-12-16 23:59:59.999999", // bucket [23:55, 24:00)
		"2025-12-17 00:00:00.000000", // bucket [00:00, 00:05)
		"2025-12-17 00:04:59.999999", // bucket [00:00, 00:05)
		"2025-12-17 00:05:00.000000", // bucket [00:05, 00:10)
	]),
	...rowsAt("sub", "subsecond_test", [
		"2025-12-16 10:04:59.999999", // bucket [10:00, 10:05)
		"2025-12-16 10:05:00.000000", // bucket [10:05, 10:10)
		"2025-12-16 10:05:00.000001", // bucket [10:05, 10:10)
	]),
	...rowsAt("bnd", "boundary_test", [
		"2025-12-16 10:09:59.999999", // included
		"2025-12-16 10:10:00.000000", // exactly date_to → excluded
	]),
	...rowsAt("sparse", "sparse_test", [
		"2025-12-16 09:00:00.000000", // bucket [09:00, 09:05)
		"2025-12-16 09:25:00.000000", // bucket [09:25, 09:30)
		"2025-12-16 09:45:00.000000", // bucket [09:45, 09:50)
	]),
];

describe.skipIf(!hasDuckDb())("TestAlertCheckQuery", () => {
	const run = engineOver(() => CHECK_ROWS);
	/** The window's records that `keep` holds of, counted here. */
	const expected = (keep: (row: LogRow) => boolean) =>
		CHECK_ROWS.filter(
			(row) =>
				row.timestamp >= FIXTURE_WINDOW.from && row.timestamp < FIXTURE_WINDOW.to && keep(row),
		).length;

	it("test_projection_path_service_severity_only", async () => {
		const records = await count(run, { ...ARGO, severities: ["info"] }, FIXTURE_WINDOW);
		// argo-rollouts has 100 logs, some are info severity
		expect(records).toBeGreaterThan(0);
		expect(records).toBe(
			expected((row) => row.service_name === "argo-rollouts" && row.severity_text === "info"),
		);
	});

	it("test_projection_path_service_only", async () => {
		// And not the other project's copy of each, which the table holds beside them.
		expect(await count(run, { services: ["billing"] }, FIXTURE_WINDOW)).toBe(100);
	});

	it("test_empty_filters_returns_all_logs", async () => {
		const records = await count(run, {}, FIXTURE_WINDOW);
		expect(records).toBeGreaterThan(0);
		expect(records).toBe(expected(() => true));
	});

	it("test_null_filter_values_treated_as_empty", async () => {
		// PostHog's explicit `null` lists, read as none: here empty lists.
		const records = await count(run, { services: [], severities: [] }, FIXTURE_WINDOW);
		expect(records).toBeGreaterThan(0);
		expect(records).toBe(expected(() => true));
	});

	it("test_raw_scan_path_body_filter", async () => {
		const records = await count(run, { ...ARGO, filters: ARGO_DASHBOARD }, FIXTURE_WINDOW);
		expect(records).toBeGreaterThan(0);
		expect(records).toBe(
			expected(
				(row) =>
					row.service_name === "argo-rollouts" &&
					row.body.toLowerCase().includes("argo rollouts dashboard"),
			),
		);
	});

	it("test_raw_scan_path_resource_attribute_filter", async () => {
		const filters = leaf(
			"k8s.container.name",
			"icontains",
			"argo-rollouts-dashboard",
			"log_resource_attribute",
		);
		const records = await count(run, { filters }, FIXTURE_WINDOW);
		expect(records).toBeGreaterThan(0);
		expect(records).toBe(
			expected((row) =>
				(row.resource_attributes["k8s.container.name"] ?? "")
					.toLowerCase()
					.includes("argo-rollouts-dashboard"),
			),
		);
	});

	it("test_raw_scan_path_log_attribute_filter", async () => {
		const filters = leaf("log.iostream", "exact", "stderr", "log_attribute");
		const records = await count(run, { filters }, FIXTURE_WINDOW);
		expect(records).toBeGreaterThan(0);
		expect(records).toBe(expected((row) => row.attributes["log.iostream"] === "stderr"));
	});

	it("test_empty_results_return_zero", async () => {
		expect(await count(run, { services: ["nonexistent-service"] }, FIXTURE_WINDOW)).toBe(0);
	});

	it("test_bucketed_output", async () => {
		const result = await bucketsOf(run, ARGO, FIXTURE_WINDOW, 5);
		expect(result.length).toBeGreaterThan(0);
		for (const item of result) expect(item.count).toBeGreaterThan(0);
		// buckets should be sorted by timestamp
		const starts = result.map((item) => item.start);
		expect(starts).toEqual([...starts].sort((a, b) => a - b));
	});

	it("test_bucketed_empty_results", async () => {
		expect(await bucketsOf(run, { services: ["nonexistent-service"] }, FIXTURE_WINDOW, 5)).toEqual(
			[],
		);
	});

	it("test_bucketed_output_with_body_filter", async () => {
		const result = await bucketsOf(run, { ...ARGO, filters: ARGO_DASHBOARD }, FIXTURE_WINDOW, 10);
		expect(total(countsOf(result))).toBeGreaterThan(0);
	});

	it("test_bucketed_projection_path", async () => {
		const result = await bucketsOf(run, { ...ARGO, severities: ["info"] }, FIXTURE_WINDOW, 5);
		expect(result.length).toBeGreaterThan(0);
	});

	it("test_bucketed_raw_scan_path", async () => {
		const result = await bucketsOf(run, { ...ARGO, filters: ARGO_DASHBOARD }, FIXTURE_WINDOW, 5);
		expect(result.length).toBeGreaterThan(0);
	});

	it("test_bucketed_count_placement", async () => {
		// Five logs across two 5-minute buckets: a timezone or boundary slip
		// would move counts a bucket while keeping their total.
		const result = await bucketsOf(
			run,
			{ services: ["bucket_placement_test"] },
			between("2025-12-16 10:00:00", "2025-12-16 10:10:00"),
			5,
		);
		expect(result).toEqual([at("2025-12-16 10:00:00", 3), at("2025-12-16 10:05:00", 2)]);
	});

	it("test_bucketed_sum_equals_single_count", async () => {
		// Same scope, same window, grouped in one path: a row falling through a
		// bucket's edge would part the two.
		const single = await count(run, ARGO, FIXTURE_WINDOW);
		const bucketed = await bucketsOf(run, ARGO, FIXTURE_WINDOW, 5);
		expect(total(countsOf(bucketed))).toBe(single);
	});

	it("test_bucketed_count_matches_python_histogram_across_random_inputs", async () => {
		const range = { from: HISTOGRAM.base, to: HISTOGRAM.base + 2 * 3600 * SECOND };
		for (const { service, offsets, bucket } of HISTOGRAM.trials) {
			const result = await bucketsOf(run, { services: [service] }, range, bucket, 10_000);
			const step = bucket * MINUTE;
			const histogram = new Map<number, number>();
			for (const offset of offsets) {
				const start = Math.floor((HISTOGRAM.base + offset * SECOND) / step) * step;
				histogram.set(start, (histogram.get(start) ?? 0) + 1);
			}
			const wanted = [...histogram]
				.sort(([a], [b]) => a - b)
				.map(([start, n]) => ({ start, count: n }));
			expect(
				result,
				`service=${service} n_logs=${offsets.length} bucket_minutes=${bucket}`,
			).toEqual(wanted);
		}
	});

	it("test_bucketed_count_correct_across_midnight_boundary", async () => {
		// Buckets are cut from midnight UTC: those across the day's turn land in their slot.
		const result = await bucketsOf(
			run,
			{ services: ["midnight_test"] },
			between("2025-12-16 23:50:00", "2025-12-17 00:10:00"),
			5,
		);
		expect(result).toEqual([
			at("2025-12-16 23:55:00", 2),
			at("2025-12-17 00:00:00", 2),
			at("2025-12-17 00:05:00", 1),
		]);
	});

	it("test_bucketed_subsecond_precision_at_boundaries", async () => {
		const result = await bucketsOf(
			run,
			{ services: ["subsecond_test"] },
			between("2025-12-16 10:00:00", "2025-12-16 10:10:00"),
			5,
		);
		expect(result).toEqual([at("2025-12-16 10:00:00", 1), at("2025-12-16 10:05:00", 2)]);
	});

	it("test_bucketed_excludes_log_at_exact_date_to", async () => {
		// Half open: a log exactly at date_to is out.
		const result = await bucketsOf(
			run,
			{ services: ["boundary_test"] },
			between("2025-12-16 10:00:00", "2025-12-16 10:10:00"),
			5,
		);
		expect(result).toEqual([at("2025-12-16 10:05:00", 1)]);
	});

	it("test_bucketed_sparse_data_returns_only_populated_buckets", async () => {
		const result = await bucketsOf(
			run,
			{ services: ["sparse_test"] },
			between("2025-12-16 09:00:00", "2025-12-16 09:50:00"),
			5,
		);
		// Only 3 populated buckets returned, not 10. Each has count=1.
		expect(result).toEqual([
			at("2025-12-16 09:00:00", 1),
			at("2025-12-16 09:25:00", 1),
			at("2025-12-16 09:45:00", 1),
		]);
	});

	it("test_team_mismatch_raises", async () => {
		// A check is its project's: every read keeps to it, and another
		// project's check of the same alert counts none of these records.
		const scope = { services: ["billing"] };
		expect(unkept(logsAlertCountsQuery([{ scope, ranges: [FIXTURE_WINDOW] }], DUCK))).toEqual([]);
		expect(unkept(logsAlertBucketsQuery(scope, FIXTURE_WINDOW, 5, DUCK))).toEqual([]);
		const elsewhere = logsAlertCountsQuery([{ scope, ranges: [FIXTURE_WINDOW] }], {
			...DUCK,
			project: "nobody",
		});
		expect(logsAlertCounts((await run(elsewhere))[0], [{ ranges: [FIXTURE_WINDOW] }])).toEqual([
			[0],
		]);
	});
});

describe.skipIf(!hasDuckDb())("TestEvaluatorWindowAccuracy", () => {
	const run = engineOver(() =>
		everyMinute("window", "window_accuracy_test", micros("2025-12-16 10:00:00"), 180),
	);
	const scope = { services: ["window_accuracy_test"] };
	const noon = micros("2025-12-16 12:00:00");

	it.each([
		["offset_0_clock_aligned", 0],
		["offset_5", 5],
		["offset_10", 10],
		["offset_15", 15],
		["offset_20", 20],
		["offset_30", 30],
		["offset_45", 45],
		["offset_55", 55],
	] as const)(
		"test_m_equals_1_full_window_count_is_independent_of_nca_offset %s",
		async (_name, offset) => {
			// 1 log/min × 60-min window = 60.
			const nca = noon + offset * MINUTE;
			const [result] = await checks(run, [{ scope, ranges: periods(nca - 60 * MINUTE, 60, 1) }]);
			expect(result).toEqual([60]);
		},
	);

	it.each([
		["offset_0_clock_aligned", 0],
		["offset_5", 5],
		["offset_10", 10],
		["offset_25", 25],
		["offset_55", 55],
	] as const)("test_m_of_n_each_period_reports_full_window_count %s", async (_name, offset) => {
		// 1 log/min × 3 × 20-min periods = 20 each.
		const nca = noon + offset * MINUTE;
		const [result] = (await checks(run, [
			{ scope, ranges: periods(nca - 60 * MINUTE, 20, 3) },
		])) as [number[]];
		expect(result, `offset ${offset}min: per-period counts`).toEqual([20, 20, 20]);
		expect(total(result)).toBe(60);
	});

	it("test_m_equals_1_steady_rate_does_not_oscillate_across_hour", async () => {
		const byOffset = new Map<number, number>();
		for (const offset of [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]) {
			const nca = noon + offset * MINUTE;
			byOffset.set(offset, await count(run, scope, { from: nca - 60 * MINUTE, to: nca }));
		}
		expect(new Set(byOffset.values()), JSON.stringify([...byOffset])).toEqual(new Set([60]));
	});

	it("test_m_of_n_steady_rate_does_not_oscillate_across_hour", async () => {
		for (const offset of [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]) {
			const nca = noon + offset * MINUTE;
			const [counts] = await checks(run, [{ scope, ranges: periods(nca - 60 * MINUTE, 20, 3) }]);
			expect(counts, `NCA offset ${offset}min`).toEqual([20, 20, 20]);
		}
	});
});

const ROLLING = "rolling_checks_test";
const NOON = micros("2025-12-16 12:00:00");

describe.skipIf(!hasDuckDb())("TestExecuteRollingChecks", () => {
	const spike = Array.from({ length: 60 }, (_, m) => (m >= 8 && m < 13 ? 40 : 0));
	const run = engineOver(() => [
		...seedRows(`${ROLLING}-m1`, NOON, [1, 1, 1, 1, 1], "rc-m1"),
		...seedRows(`${ROLLING}-m3`, NOON, Array(60).fill(1), "rc-m3"),
		...seedRows(`${ROLLING}-spike`, NOON, spike, "rc-spike"),
		...seedRows(
			`${ROLLING}-offset`,
			micros("2025-12-16 10:00:00"),
			Array(180).fill(1),
			"rc-offset",
		),
		...seedRows(`${ROLLING}-cadence`, NOON, Array(60).fill(1), "rc-cadence"),
	]);
	const rolling = async (
		service: string,
		nca: number,
		window: number,
		cadence: number,
		m: number,
	) => {
		const ranges = logsAlertRanges(nca, window, m, cadence);
		const [counts] = (await checks(run, [{ scope: { services: [service] }, ranges }])) as [
			number[],
		];
		return { ranges, counts };
	};

	it("test_m_equals_1_returns_single_latest_window_count", async () => {
		const { ranges, counts } = await rolling(
			`${ROLLING}-m1`,
			micros("2025-12-16 12:15:00"),
			15,
			5,
			1,
		);
		expect(counts).toEqual([5]);
		expect(ranges.map((range) => range.from)).toEqual([micros("2025-12-16 12:00:00")]);
	});

	it("test_m_equals_3_overlapping_windows_each_count_includes_shared_data", async () => {
		const { ranges, counts } = await rolling(
			`${ROLLING}-m3`,
			micros("2025-12-16 12:30:00"),
			15,
			5,
			3,
		);
		expect(counts).toEqual([15, 15, 15]);
		expect(ranges.map((range) => range.from)).toEqual([
			micros("2025-12-16 12:05:00"),
			micros("2025-12-16 12:10:00"),
			micros("2025-12-16 12:15:00"),
		]);
	});

	it("test_spike_is_visible_in_all_windows_that_contain_it", async () => {
		const { counts } = await rolling(`${ROLLING}-spike`, micros("2025-12-16 12:30:00"), 15, 5, 5);
		expect(counts).toEqual([80, 200, 200, 120, 0]);
	});

	it.each([
		["offset_0", 0],
		["offset_1", 1],
		["offset_5", 5],
		["offset_7", 7],
		["offset_13", 13],
		["offset_17", 17],
		["offset_22", 22],
		["offset_30", 30],
		["offset_47", 47],
		["offset_55", 55],
		["offset_59", 59],
	] as const)("test_count_is_invariant_to_nca_clock_offset %s", async (_name, offset) => {
		const { counts } = await rolling(`${ROLLING}-offset`, NOON + offset * MINUTE, 15, 5, 3);
		expect(counts).toEqual([15, 15, 15]);
	});

	it("test_cadence_other_than_5min_works", async () => {
		const { counts } = await rolling(
			`${ROLLING}-cadence`,
			micros("2025-12-16 12:40:00"),
			15,
			10,
			3,
		);
		expect(counts).toEqual([15, 15, 15]);
	});

	it("test_empty_results_returns_zero_for_each_period", async () => {
		const { counts } = await rolling("nonexistent", micros("2025-12-16 12:30:00"), 15, 5, 3);
		expect(counts).toEqual([0, 0, 0]);
	});
});

describe.skipIf(!hasDuckDb())("TestExecuteRollingChecksBatched", () => {
	const A = "rolling_batch_a";
	const B = "rolling_batch_b";
	const run = engineOver(() => [
		...seedRows(`${A}-pair`, NOON, Array(60).fill(3), "rcb-a-pair"),
		...seedRows(`${B}-pair`, NOON, Array(60).fill(7), "rcb-b-pair"),
		...seedRows(`${A}-alone`, NOON, Array(60).fill(5), "rcb-a-alone"),
		...seedRows(`${A}-m1`, NOON, Array(60).fill(2), "rcb-a-m1"),
	]);
	const nca = micros("2025-12-16 12:30:00");

	it("test_per_alert_counts_match_single_alert_query", async () => {
		const ranges = logsAlertRanges(nca, 15, 3, 5);
		const alerts = [`${A}-pair`, `${B}-pair`].map((service) => ({
			scope: { services: [service] },
			ranges,
		}));
		expect(await cohortMatchesAlone(run, alerts)).toEqual([135, 315]);
	});

	it("test_single_alert_cohort_matches_per_alert_path", async () => {
		const alert = { scope: { services: [`${A}-alone`] }, ranges: logsAlertRanges(nca, 15, 3, 5) };
		expect(await cohortMatchesAlone(run, [alert])).toEqual([225]);
	});

	it("test_m_equals_1_returns_single_period_per_alert", async () => {
		const ranges = logsAlertRanges(nca, 15, 1, 5);
		expect(await checks(run, [{ scope: { services: [`${A}-m1`] }, ranges }])).toEqual([[30]]);
	});
});

const MAX_ALERT_COHORT_SIZE = 50;
const CAP_SAMPLED = [0, MAX_ALERT_COHORT_SIZE / 2, MAX_ALERT_COHORT_SIZE - 1];

const BATCHED_EQUIV = (() => {
	// The batched query must give each alert what it gives alone: logs at
	// random times, half of them with an attribute, an alert a service, every
	// other one filtering on the attribute too.
	const rng = seeded(7);
	const base = micros("2025-12-16 09:00:00");
	const values = ["alpha", "beta", "gamma"];
	const rows: LogRow[] = [];
	const services: string[] = [];
	for (let trial = 0; trial < 6; trial++) {
		const service = `batched_equiv_test_${trial}`;
		services.push(service);
		// include 0 so we exercise sparse alerts
		const n = rng.randint(0, 150);
		for (let i = 0; i < n; i++) {
			const offset = rng.randint(0, 2 * 3600 - 1);
			const attributes: Record<string, string> =
				rng.random() < 0.5 ? { job_kind: rng.choice(values) } : {};
			rows.push(
				logRowOf({
					uuid: `batched-equiv-${trial}-${i}`,
					timestamp: base + offset * SECOND,
					service_name: service,
					attributes,
				}),
			);
		}
	}
	const scopes = services.map((service, trial) =>
		trial % 2 === 0
			? { services: [service] }
			: attributeFilters("job_kind", values[trial % values.length] as string, [service]),
	);
	return { rows, scopes, window: { from: base, to: base + 2 * 3600 * SECOND } };
})();

describe.skipIf(!hasDuckDb())("TestBatchedAlertCheckQuery", () => {
	const minuteOf = (h: number, m: number, s: number) =>
		micros("2025-12-16 11:00:00") + (h * 60 + m) * MINUTE + s * SECOND;
	const indexing: LogRow[] = [];
	for (let h = 0; h < 3; h++) {
		for (let m = 0; m < 60; m++) {
			// service_a: 1 log/min. service_b: 2 logs/min (a 'left' and a 'right' variant).
			indexing.push(
				logRowOf({
					uuid: `a-${h}-${m}`,
					timestamp: minuteOf(h, m, 0),
					service_name: "batched_window_a",
				}),
				logRowOf({
					uuid: `b1-${h}-${m}`,
					timestamp: minuteOf(h, m, 10),
					service_name: "batched_window_b",
				}),
				logRowOf({
					uuid: `b2-${h}-${m}`,
					timestamp: minuteOf(h, m, 40),
					service_name: "batched_window_b",
				}),
			);
		}
	}
	const placement = (
		[
			["2025-12-16 10:00:30", "info"],
			["2025-12-16 10:01:00", "warn"],
			["2025-12-16 10:04:59", "info"],
			["2025-12-16 10:05:00", "info"],
			["2025-12-16 10:09:59", "warn"],
		] as const
	).map(([time, severity], i) =>
		logRow(`placement-${i}`, time, "batched_placement", { severity_text: severity }),
	);
	const capFrom = micros("2025-12-16 12:15:00");
	const run = engineOver(() => [
		...postHogLogs(),
		...indexing,
		...BATCHED_EQUIV.rows,
		...rowsAt("busy", "batched_busy", [
			"2025-12-16 10:00:30",
			"2025-12-16 10:01:00",
			"2025-12-16 10:05:30",
		]),
		...rowsAt("bnd", "batched_boundary", [
			"2025-12-16 10:09:59.999999",
			"2025-12-16 10:10:00.000000",
		]),
		...rowsAt("mid", "batched_midnight", [
			"2025-12-16 23:55:00.000000",
			"2025-12-16 23:59:59.999999",
			"2025-12-17 00:00:00.000000",
			"2025-12-17 00:04:59.999999",
			"2025-12-17 00:05:00.000000",
		]),
		...rowsAt("sub", "batched_subsecond", [
			"2025-12-16 10:04:59.999999",
			"2025-12-16 10:05:00.000000",
			"2025-12-16 10:05:00.000001",
		]),
		...placement,
		...CAP_SAMPLED.flatMap((i) =>
			seedRows(`batched_cap_${i}`, capFrom, Array(15).fill(1), `cap-${i}`),
		),
	]);
	const BILLING_INFO = { services: ["billing"], severities: ["info"] };
	const TEN = between("2025-12-16 10:00:00", "2025-12-16 10:10:00");

	it("test_returns_per_alert_buckets", async () => {
		const result = await cohortBuckets(run, [ARGO, { services: ["billing"] }], FIXTURE_WINDOW, 5);
		// One list an alert, each the cohort's every bucket.
		expect(result).toHaveLength(2);
		for (const buckets of result) expect(buckets).toHaveLength(19);
	});

	it("test_per_alert_counts_match_single_alert_query", async () => {
		// Equivalence: each alert's buckets in the cohort are what it has alone.
		const scopes = [ARGO, BILLING_INFO];
		const batched = await cohortBuckets(run, scopes, FIXTURE_WINDOW, 5);
		for (const [i, scope] of scopes.entries()) {
			const single = await bucketsOf(run, scope, FIXTURE_WINDOW, 5);
			// The cohort has a bucket an alert has no records in, as 0; alone, it has none.
			expect(nonZero(batched[i] as Bucket[]), `alert=${i}`).toEqual(single);
		}
	});

	it("test_single_alert_cohort_is_supported", async () => {
		const [buckets] = (await cohortBuckets(run, [ARGO], FIXTURE_WINDOW, 5)) as [Bucket[]];
		expect(nonZero(buckets).length).toBeGreaterThan(0);
	});

	it("test_empty_alerts_raises", () => {
		expect(() => logsAlertCountsQuery([], DUCK)).toThrow(/at least one alert/);
	});

	it("test_team_mismatch_raises", () => {
		// A cohort is its project's: every read keeps to it.
		const alerts = [ARGO, BILLING_INFO].map((scope) => ({
			scope,
			ranges: logsAlertRanges(FIXTURE_WINDOW.to, 5, 3),
		}));
		expect(unkept(logsAlertCountsQuery(alerts, DUCK))).toEqual([]);
	});

	it("test_mixed_projection_eligibility_drops_to_raw_scan", async () => {
		// A cohort of a service's alert and one on its bodies: both counted.
		const scopes = [ARGO, { ...ARGO, filters: ARGO_DASHBOARD }];
		const result = await cohortBuckets(run, scopes, FIXTURE_WINDOW, 5);
		expect(result).toHaveLength(2);
		for (const [i, scope] of scopes.entries()) {
			expect(nonZero(result[i] as Bucket[])).toEqual(
				await bucketsOf(run, scope, FIXTURE_WINDOW, 5),
			);
		}
	});

	it("test_no_matching_logs_returns_zero_counts", async () => {
		const result = await cohortBuckets(
			run,
			[{ services: ["nonexistent-a"] }, { services: ["nonexistent-b"] }],
			FIXTURE_WINDOW,
			5,
		);
		for (const buckets of result) expect(nonZero(buckets)).toEqual([]);
	});

	it("test_buckets_in_ascending_order", async () => {
		const scopes = [ARGO, { services: ["billing"] }];
		const result = await cohortBuckets(run, scopes, FIXTURE_WINDOW, 5);
		for (const [i, scope] of scopes.entries()) {
			const starts = (result[i] as Bucket[]).map((bucket) => bucket.start);
			expect(starts, `alert=${i}`).toEqual([...starts].sort((a, b) => a - b));
			expect(nonZero(result[i] as Bucket[])).toEqual(
				await bucketsOf(run, scope, FIXTURE_WINDOW, 5),
			);
		}
	});

	it.each([
		["offset_0_clock_aligned", 0],
		["offset_5", 5],
		["offset_25", 25],
		["offset_55", 55],
	] as const)(
		"test_execute_periods_per_alert_per_period_indexing_is_correct %s",
		async (_name, offset) => {
			// service_a: 1 log/min. service_b: 2 logs/min. A=[20,20,20], B=[40,40,40] for any NCA offset.
			const nca = micros("2025-12-16 13:00:00") + offset * MINUTE;
			const ranges = periods(nca - 60 * MINUTE, 20, 3);
			const result = await checks(run, [
				{ scope: { services: ["batched_window_a"] }, ranges },
				{ scope: { services: ["batched_window_b"] }, ranges },
			]);
			expect(result, `NCA offset ${offset}min`).toEqual([
				[20, 20, 20],
				[40, 40, 40],
			]);
		},
	);

	it("test_per_alert_results_match_single_query_across_random_inputs", async () => {
		const { scopes, window } = BATCHED_EQUIV;
		for (const bucket of [1, 5, 15, 30]) {
			const batched = await cohortBuckets(run, scopes, window, bucket);
			for (const [i, scope] of scopes.entries()) {
				const single = await bucketsOf(run, scope, window, bucket, 10_000);
				expect(nonZero(batched[i] as Bucket[]), `alert=${i} bucket_minutes=${bucket}`).toEqual(
					single,
				);
			}
		}
	});

	it("test_sparse_alert_in_busy_cohort_returns_zero_counts", async () => {
		const [busy, sparse] = (await cohortBuckets(
			run,
			[{ services: ["batched_busy"] }, { services: ["batched_sparse_no_data"] }],
			TEN,
			5,
		)) as [Bucket[], Bucket[]];
		// busy's counts sum to the inserted log count, sparse's are all zero.
		expect(total(countsOf(busy))).toBe(3);
		expect(sparse.length, "the cohort's buckets covering busy's records").toBeGreaterThan(0);
		expect(nonZero(sparse)).toEqual([]);
		expect(busy.map((bucket) => bucket.start)).toEqual(sparse.map((bucket) => bucket.start));
	});

	it("test_excludes_log_at_exact_date_to", async () => {
		const [buckets] = (await cohortBuckets(run, [{ services: ["batched_boundary"] }], TEN, 5)) as [
			Bucket[],
		];
		// Only the .999999 log is counted; the .000000 log at date_to is excluded.
		expect(nonZero(buckets)).toEqual([at("2025-12-16 10:05:00", 1)]);
	});

	it("test_buckets_correct_across_midnight_boundary", async () => {
		const [buckets] = (await cohortBuckets(
			run,
			[{ services: ["batched_midnight"] }],
			between("2025-12-16 23:50:00", "2025-12-17 00:10:00"),
			5,
		)) as [Bucket[]];
		expect(nonZero(buckets)).toEqual([
			at("2025-12-16 23:55:00", 2),
			at("2025-12-17 00:00:00", 2),
			at("2025-12-17 00:05:00", 1),
		]);
	});

	it("test_subsecond_precision_at_boundaries", async () => {
		const [buckets] = (await cohortBuckets(run, [{ services: ["batched_subsecond"] }], TEN, 5)) as [
			Bucket[],
		];
		expect(nonZero(buckets)).toEqual([at("2025-12-16 10:00:00", 1), at("2025-12-16 10:05:00", 2)]);
	});

	it("test_bucket_placement_matches_single_query", async () => {
		const scopes = [
			{ services: ["batched_placement"] },
			{ services: ["batched_placement"], severities: ["info"] },
		];
		const batched = await cohortBuckets(run, scopes, TEN, 5);
		for (const [i, scope] of scopes.entries()) {
			expect(nonZero(batched[i] as Bucket[]), `alert=${i}`).toEqual(
				await bucketsOf(run, scope, TEN, 5),
			);
		}
		expect(batched.map((buckets) => countsOf(buckets))).toEqual([
			[3, 2],
			[2, 1],
		]);
	});

	it.each([["bucketed"], ["periods"], ["rolling"]])(
		"test_heterogeneous_cohort_matches_single_alert_results %s",
		async (path) => {
			// A cohort of an alert matching everything, a service's, an
			// attribute's and one matching nothing: the union in the WHERE must
			// not be simplified away when one of its arms is always true.
			const scopes: LogsAlertScope[] = [
				{},
				ARGO,
				attributeFilters("log.iostream", "stderr"),
				{ services: ["no-such-service"] },
			];
			if (path === "bucketed") {
				const batched = await cohortBuckets(run, scopes, FIXTURE_WINDOW, 5);
				for (const [i, scope] of scopes.entries()) {
					expect(nonZero(batched[i] as Bucket[]), `alert=${i}`).toEqual(
						await bucketsOf(run, scope, FIXTURE_WINDOW, 5),
					);
				}
				return;
			}
			const ranges =
				path === "periods"
					? periods(FIXTURE_WINDOW.from, 5, 3)
					: logsAlertRanges(FIXTURE_WINDOW.to, 5, 3, 5);
			const totals = await cohortMatchesAlone(
				run,
				scopes.map((scope) => ({ scope, ranges })),
			);
			expect(totals[0]).toBeGreaterThan(0);
		},
	);

	it("test_max_cohort_size_query_builds_and_matches", async () => {
		// A full cohort carries every predicate twice, in its count and in the
		// union: it still builds and runs, and its sampled alerts are right.
		const nca = micros("2025-12-16 12:30:00");
		const alerts = Array.from({ length: MAX_ALERT_COHORT_SIZE }, (_, i) => ({
			scope: { services: [`batched_cap_${i}`] },
			ranges: logsAlertRanges(nca, 5, 3, 5),
		}));
		const batched = await checks(run, alerts);
		expect(batched).toHaveLength(MAX_ALERT_COHORT_SIZE);
		for (const i of CAP_SAMPLED) {
			const alert = alerts[i] as Alert;
			const single = await alone(run, alert.scope, alert.ranges);
			expect(batched[i], `alert index ${i}`).toEqual(single);
			expect(total(single)).toBeGreaterThan(0);
		}
	});
});

const HOIST = {
	attrKey: "job_kind",
	attrValue: "usage-rollup",
	target: "hoist_usage_reporter",
	noisy: ["hoist_noisy_api", "hoist_noisy_worker", "hoist_noisy_web"],
	nca: micros("2026-02-03 10:05:00"),
};

const HOIST_BOUNDARIES = [
	[
		"midnight_boundary",
		["2026-02-02 23:59:59.999999", "2026-02-03 00:00:00.000000"],
		"2026-02-02 23:50:00",
		"2026-02-03 00:10:00",
		2,
	],
	[
		"subsecond_bucket_edge",
		["2026-02-02 10:04:59.999999", "2026-02-02 10:05:00.000000"],
		"2026-02-02 10:00:00",
		"2026-02-02 10:10:00",
		2,
	],
	[
		"exact_date_to_excluded",
		["2026-02-02 10:09:59.999999", "2026-02-02 10:10:00.000000"],
		"2026-02-02 10:00:00",
		"2026-02-02 10:10:00",
		1,
	],
] as const;

/** The SQL after the outer `WHERE`: the counts are before it. */
function outerWhere(sql: string): string {
	const [, where] = sql.split("\nWHERE ");
	if (where === undefined) throw new Error(`no WHERE clause in: ${sql}`);
	return where.split(/\n(?:GROUP BY|ORDER BY|LIMIT) /)[0] as string;
}

describe.skipIf(!hasDuckDb())("TestBatchedQueryPredicateHoisting", () => {
	const { attrKey, attrValue, target, nca } = HOIST;
	// Most of the project's volume is from services the alert does not match,
	// as in the incident.
	const attrs = { [attrKey]: attrValue };
	const prod = { "deployment.environment": "production" };
	const run = engineOver(() => [
		...HOIST.noisy.flatMap((service) =>
			seedRows(service, micros("2026-02-03 09:50:00"), Array(15).fill(3), `hoist-noise-${service}`),
		),
		logRow("hoist-target-1", "2026-02-03 10:01:10", target, {
			severity_text: "error",
			attributes: attrs,
		}),
		logRow("hoist-target-2", "2026-02-03 10:02:20", target, {
			severity_text: "error",
			attributes: attrs,
		}),
		// Same service and attribute but wrong severity: excluded by the severity leg.
		logRow("hoist-target-3", "2026-02-03 10:03:30", target, {
			severity_text: "info",
			attributes: attrs,
		}),
		// Same service and severity but no attribute: excluded by the attribute leg.
		logRow("hoist-target-4", "2026-02-03 10:04:40", target, { severity_text: "error" }),
		logRow("hoist-body-1", "2026-02-03 10:01:15", target, {
			severity_text: "error",
			body: "task_crashed",
			resource_attributes: prod,
		}),
		logRow("hoist-body-2", "2026-02-03 10:02:25", target, {
			severity_text: "error",
			body: "nightly export failed: connection reset by peer",
			resource_attributes: prod,
		}),
		// Wrong severity: excluded by the severity leg.
		logRow("hoist-body-3", "2026-02-03 10:03:35", target, {
			severity_text: "info",
			body: "nightly export failed: retrying",
			resource_attributes: prod,
		}),
		...HOIST_BOUNDARIES.flatMap(([name, times]) => [
			...times.map((time, i) =>
				logRow(`bnd-${name}-${i}`, time, `hoist_bnd_${name}`, { attributes: attrs }),
			),
			// A row without the attribute keeps the attribute leg from holding of everything.
			logRow(`bnd-${name}-decoy`, times[0], `hoist_bnd_${name}`),
		]),
	]);
	const incident = (value: string) =>
		attributeFilters(attrKey, value, [target], ["error", "fatal"]);
	const bodyFilters = (operator: string, value: string, ...more: PropertyFilter[]) =>
		filtersOf([leaf("message", operator, value), ...more], [target], ["error", "fatal"]);
	const ranges = logsAlertRanges(nca, 5, 3, 5);
	const window = { from: nca - 15 * MINUTE, to: nca };

	it.each([
		["matches_rows", "usage-rollup", 2],
		["matches_nothing", "no-such-kind", 0],
	] as const)(
		"test_single_alert_attribute_filter_cohort_matches_per_alert_path %s",
		async (_name, value, wanted) => {
			// The incident's shape: a cohort of one filtering on a log attribute,
			// three rolling 5-minute windows, other services the bulk of the volume.
			expect(await cohortMatchesAlone(run, [{ scope: incident(value), ranges }])).toEqual([wanted]);
		},
	);

	it.each([["bucketed"], ["count_per_range"]])(
		"test_alert_predicates_hoisted_into_outer_where %s",
		(builder) => {
			// Without the union in the outer WHERE every count is still right and
			// the scan quietly reads the whole window: pin where the predicates are.
			const service = { services: [HOIST.noisy[0] as string] };
			const plan =
				builder === "bucketed"
					? logsAlertBucketsQuery(incident(attrValue), window, 5, DUCK)
					: logsAlertCountsQuery(
							[
								{ scope: service, ranges },
								{ scope: incident(attrValue), ranges },
							],
							DUCK,
						);
			const where = outerWhere(plan.sql);
			expect(where).toContain("l.service_name");
			expect(where).toContain("l.attributes");
			// And the lookback, PostHog's `timestamp >= date_from AND timestamp < date_to`.
			expect(where).toContain(`l.timestamp >= ${microsSql(window.from)}`);
			expect(where).toContain(`l.timestamp < ${microsSql(window.to)}`);
		},
	);

	it("test_single_alert_outer_where_has_bare_predicate", () => {
		// A cohort of one has the WHERE an alert alone has: its predicate, not a union of one.
		const plan = logsAlertCountsQuery([{ scope: { services: [target] }, ranges }], DUCK);
		const where = outerWhere(plan.sql);
		expect(where).toContain("l.service_name");
		expect(where).not.toMatch(/\bOR\b/i);
	});

	it.each(HOIST_BOUNDARIES)(
		"test_boundary_rows_with_attribute_filter %s",
		async (name, _times, from, to, wanted) => {
			// An attribute's predicate and the window's edges meet in the WHERE.
			const scope = attributeFilters(attrKey, attrValue, [`hoist_bnd_${name}`]);
			const edges = between(from, to);
			const [batched] = (await cohortBuckets(run, [scope], edges, 5)) as [Bucket[]];
			const single = await bucketsOf(run, scope, edges, 5);
			expect(nonZero(batched)).toEqual(single);
			expect(total(countsOf(single))).toBe(wanted);
		},
	);

	it.each([
		["exact", "exact", "task_crashed", 1],
		["icontains", "icontains", "export failed", 1],
		["regex", "regex", "connection reset|task_crashed", 2],
	] as const)(
		"test_body_filter_alert_matches_per_alert_path %s",
		async (_name, operator, value, wanted) => {
			const scope = bodyFilters(operator, value);
			expect(await cohortMatchesAlone(run, [{ scope, ranges }])).toEqual([wanted]);
			const [batched] = (await cohortBuckets(run, [scope], window, 5)) as [Bucket[]];
			expect(nonZero(batched)).toEqual(await bucketsOf(run, scope, window, 5));
		},
	);

	it("test_body_and_resource_attribute_filter_matches_per_alert_path", async () => {
		const scope = bodyFilters(
			"icontains",
			"export failed",
			leaf("deployment.environment", "exact", "production", "log_resource_attribute"),
		);
		expect(await cohortMatchesAlone(run, [{ scope, ranges }])).toEqual([1]);
	});
});

describe.skipIf(!hasDuckDb())("TestBatchedQueryPredicateHoistingEmptyScan", () => {
	// No records: a scan of nothing still counts every window, as none.
	const run = engineOver(() => []);

	it("test_body_and_resource_filter_with_no_matching_logs", async () => {
		const scope = filtersOf(
			[
				leaf("message", "icontains", "export failed"),
				leaf("deployment.environment", "exact", "production", "log_resource_attribute"),
			],
			["quiet_service"],
			["error", "fatal"],
		);
		const ranges = logsAlertRanges(micros("2026-02-03 10:05:00"), 5, 3, 5);
		expect(await checks(run, [{ scope, ranges }])).toEqual([[0, 0, 0]]);
	});
});

describe("TestResolveAlertDateTo", () => {
	const NEXT_CHECK_AT = Date.parse("2025-01-01T12:00:00Z");
	// PostHog's 5 minutes over its Kafka checkpoint; 10 here, over the newest committed arrival.
	const STALENESS = 10 * 60_000;

	it("test_none_checkpoint_returns_next_check_at", () => {
		expect(resolveLogsAlertDateTo(NEXT_CHECK_AT, null)).toBe(NEXT_CHECK_AT);
	});

	it("test_fresh_checkpoint_in_past_is_used", () => {
		const checkpoint = NEXT_CHECK_AT - 30_000;
		expect(resolveLogsAlertDateTo(NEXT_CHECK_AT, checkpoint)).toBe(checkpoint);
	});

	it("test_checkpoint_equal_to_next_check_at_is_used", () => {
		expect(resolveLogsAlertDateTo(NEXT_CHECK_AT, NEXT_CHECK_AT)).toBe(NEXT_CHECK_AT);
	});

	it("test_future_checkpoint_is_clamped_to_next_check_at", () => {
		const checkpoint = NEXT_CHECK_AT + 60_000;
		expect(resolveLogsAlertDateTo(NEXT_CHECK_AT, checkpoint)).toBe(NEXT_CHECK_AT);
	});

	it("test_stale_checkpoint_beyond_threshold_falls_back_to_next_check_at", () => {
		// A quiet writer must not strand a spike elsewhere in the past.
		expect(LOGS_ALERT_MAX_STALENESS_MS).toBe(STALENESS);
		const checkpoint = NEXT_CHECK_AT - STALENESS - 1000;
		expect(resolveLogsAlertDateTo(NEXT_CHECK_AT, checkpoint)).toBe(NEXT_CHECK_AT);
	});

	it("test_checkpoint_exactly_at_threshold_is_still_used", () => {
		const checkpoint = NEXT_CHECK_AT - STALENESS;
		expect(resolveLogsAlertDateTo(NEXT_CHECK_AT, checkpoint)).toBe(checkpoint);
	});
});

describe("TestRollingCheckRanges", () => {
	const NCA = micros("2026-05-03 06:00:00");
	const range = (from: string, to: string) =>
		between(`2026-05-03 ${from}:00`, `2026-05-03 ${to}:00`);

	it("test_m_equals_1_returns_single_latest_window", () => {
		expect(logsAlertRanges(NCA, 15, 1, 5)).toEqual([{ from: NCA - 15 * MINUTE, to: NCA }]);
	});

	it("test_m_equals_3_window_15_cadence_5", () => {
		expect(logsAlertRanges(NCA, 15, 3, 5)).toEqual([
			range("05:35", "05:50"),
			range("05:40", "05:55"),
			range("05:45", "06:00"),
		]);
	});

	it("test_m_equals_3_window_30_cadence_5", () => {
		expect(logsAlertRanges(NCA, 30, 3, 5)).toEqual([
			range("05:20", "05:50"),
			range("05:25", "05:55"),
			range("05:30", "06:00"),
		]);
	});

	it("test_cadence_equals_window_produces_non_overlapping_back_to_back", () => {
		expect(logsAlertRanges(NCA, 15, 3, 15)).toEqual([
			range("05:15", "05:30"),
			range("05:30", "05:45"),
			range("05:45", "06:00"),
		]);
	});

	it("test_cadence_greater_than_window_produces_gaps", () => {
		expect(logsAlertRanges(NCA, 5, 3, 10)).toEqual([
			range("05:35", "05:40"),
			range("05:45", "05:50"),
			range("05:55", "06:00"),
		]);
	});

	it("test_oldest_first_ordering", () => {
		const starts = logsAlertRanges(NCA, 15, 5, 5).map((one) => one.from);
		expect(starts).toEqual([...starts].sort((a, b) => a - b));
	});

	it.each([
		["M1", 1],
		["M2", 2],
		["M3", 3],
		["M5", 5],
		["M10", 10],
	] as const)("test_newest_range_ends_exactly_at_nca %s", (_name, m) => {
		expect(logsAlertRanges(NCA, 15, m, 5).at(-1)?.to).toBe(NCA);
	});

	it("test_total_lookback_matches_window_plus_m_minus_1_times_cadence", () => {
		const [oldest] = logsAlertRanges(NCA, 15, 3, 5) as [LogsWindow];
		expect(NCA - oldest.from).toBe((15 + (3 - 1) * 5) * MINUTE);
		// And the lookback a check's scan is priced over.
		expect(logsAlertLookbackMinutes(15, 5, 3)).toBe(25);
	});

	it.each([
		["M1_w15_c5", 1, 15, 5],
		["M2_w15_c5", 2, 15, 5],
		["M3_w15_c5", 3, 15, 5],
		["M5_w30_c5", 5, 30, 5],
		["M10_w60_c5", 10, 60, 5],
		["M3_w5_c1", 3, 5, 1],
	] as const)("test_each_range_is_exactly_window_minutes_wide %s", (_name, m, window, cadence) => {
		for (const one of logsAlertRanges(NCA, window, m, cadence)) {
			expect(one.to - one.from).toBe(window * MINUTE);
		}
	});

	it.each([
		["M2_w15_c5", 2, 15, 5],
		["M3_w15_c5", 3, 15, 5],
		["M5_w30_c5", 5, 30, 5],
	] as const)("test_adjacent_ranges_offset_by_cadence %s", (_name, m, window, cadence) => {
		const ranges = logsAlertRanges(NCA, window, m, cadence);
		for (let i = 0; i < ranges.length - 1; i++) {
			const [one, next] = [ranges[i], ranges[i + 1]] as [LogsWindow, LogsWindow];
			expect(next.from - one.from).toBe(cadence * MINUTE);
			expect(next.to - one.to).toBe(cadence * MINUTE);
		}
	});
});

// ---------------------------------------------------------------------------
// test_alert_hoisting_sweep.py

const SWEEP = {
	nca: micros("2026-03-05 10:05:00"),
	service: "sweep_payments_api",
	other: "sweep_background_jobs",
	bodyNeedle: "export failed",
	bodyExact: "task_crashed",
	attrKey: "job_kind",
	attrValue: "usage-rollup",
	numKey: "retry_count",
	resourceKey: "deployment.environment",
	resourceValue: "production",
};
const SWEEP_RANGES = logsAlertRanges(SWEEP.nca, 5, 3, 5);
const SWEEP_WINDOW = { from: SWEEP.nca - 15 * MINUTE, to: SWEEP.nca };

const NESTED_OR: FilterNode = {
	any: [
		leaf(SWEEP.attrKey, "exact", SWEEP.attrValue, "log_attribute"),
		leaf("logtag", "exact", "F", "log_attribute"),
	],
};

/**
 * Every operator the filter builder exposes, a leaf a case; whether the
 * seeded records must match it, against a sweep of all zeros; and how many
 * they match, worked out by hand.
 */
const OPERATOR_CATALOG: ReadonlyArray<[string, FilterNode, boolean, number]> = [
	["body_exact", leaf("message", "exact", SWEEP.bodyExact), true, 1],
	["body_exact_list", leaf("message", "exact", [SWEEP.bodyExact, "never_logged"]), true, 1],
	["body_is_not", leaf("message", "is_not", SWEEP.bodyExact), true, 2],
	["body_icontains", leaf("message", "icontains", SWEEP.bodyNeedle), true, 1],
	["body_not_icontains", leaf("message", "not_icontains", SWEEP.bodyNeedle), true, 2],
	["body_regex", leaf("message", "regex", "export failed|task_crashed"), true, 2],
	["body_not_regex", leaf("message", "not_regex", "task_crashed"), true, 2],
	["attr_exact", leaf(SWEEP.attrKey, "exact", SWEEP.attrValue, "log_attribute"), true, 1],
	[
		"attr_exact_list",
		leaf(SWEEP.attrKey, "exact", [SWEEP.attrValue, "never-set"], "log_attribute"),
		true,
		1,
	],
	["attr_numeric_gt", leaf(SWEEP.numKey, "gt", "2", "log_attribute"), true, 1],
	["attr_icontains", leaf(SWEEP.attrKey, "icontains", "rollup", "log_attribute"), true, 1],
	["attr_regex", leaf(SWEEP.attrKey, "regex", "usage-.*", "log_attribute"), true, 1],
	["attr_is_set", leaf(SWEEP.attrKey, "is_set", null, "log_attribute"), true, 2],
	["attr_is_not_set", leaf(SWEEP.attrKey, "is_not_set", null, "log_attribute"), true, 1],
	[
		"resource_exact",
		leaf(SWEEP.resourceKey, "exact", SWEEP.resourceValue, "log_resource_attribute"),
		true,
		2,
	],
	[
		"resource_exact_list",
		leaf(SWEEP.resourceKey, "exact", [SWEEP.resourceValue], "log_resource_attribute"),
		true,
		2,
	],
	[
		"resource_is_not",
		leaf(SWEEP.resourceKey, "is_not", "staging", "log_resource_attribute"),
		true,
		2,
	],
	[
		"resource_icontains",
		leaf(SWEEP.resourceKey, "icontains", "prod", "log_resource_attribute"),
		true,
		2,
	],
	["severity_level_leaf", leaf("severity_level", "exact", ["error"]), true, 3],
	["trace_id_exact", leaf("trace_id", "exact", "0123456789abcdef0123456789abcdef"), false, 0],
	["nested_or_attr_group", NESTED_OR, true, 1],
];

/** One of each shape of predicate, crossed by the interaction sweep. */
const SHAPE_CLASSES: Readonly<Record<string, FilterNode>> = {
	body_index_hint: leaf("message", "icontains", SWEEP.bodyNeedle),
	attr_map: leaf(SWEEP.attrKey, "exact", SWEEP.attrValue, "log_attribute"),
	resource_subquery_in: leaf(
		SWEEP.resourceKey,
		"exact",
		SWEEP.resourceValue,
		"log_resource_attribute",
	),
	resource_subquery_not_in: leaf(SWEEP.resourceKey, "is_not", "staging", "log_resource_attribute"),
	nested_or_group: NESTED_OR,
};

/** Python's `itertools.combinations` of the sorted shape names. */
function combinations(size: number): string[][] {
	const names = Object.keys(SHAPE_CLASSES).sort();
	const out: string[][] = [];
	const pick = (from: number, chosen: string[]) => {
		if (chosen.length === size) {
			out.push(chosen);
			return;
		}
		for (let i = from; i < names.length; i++) pick(i + 1, [...chosen, names[i] as string]);
	};
	pick(0, []);
	return out;
}

const SHAPE_PAIRS = combinations(2).map((pair): [string, string[]] => [pair.join("_"), pair]);
const SHAPE_TRIPLES = combinations(3).map((triple): [string, string[]] => [
	triple.join("_"),
	triple,
]);
const shape = (name: string) => SHAPE_CLASSES[name] as FilterNode;

/** An alert of the sweep: these leaves, the service, error and fatal. */
const sweepAlert = (leaves: readonly FilterNode[]): Alert => ({
	scope: filtersOf(leaves, [SWEEP.service], ["error", "fatal"]),
	ranges: SWEEP_RANGES,
});

function sweepRows(): LogRow[] {
	const prod = { [SWEEP.resourceKey]: SWEEP.resourceValue };
	const staging = { [SWEEP.resourceKey]: "staging" };
	return [
		logRow("sweep-1", "2026-03-05 10:01:10", SWEEP.service, {
			severity_text: "error",
			body: SWEEP.bodyExact,
			// The number the numeric leaf compares.
			attributes: { [SWEEP.attrKey]: SWEEP.attrValue, logtag: "F", [SWEEP.numKey]: "3" },
			resource_attributes: prod,
		}),
		logRow("sweep-2", "2026-03-05 10:02:20", SWEEP.service, {
			severity_text: "error",
			body: `nightly ${SWEEP.bodyNeedle}: connection reset`,
			attributes: { [SWEEP.attrKey]: "cleanup" },
			resource_attributes: prod,
		}),
		logRow("sweep-3", "2026-03-05 10:03:30", SWEEP.service, {
			severity_text: "error",
			body: "routine heartbeat",
			resource_attributes: staging,
		}),
		logRow("sweep-4", "2026-03-05 10:04:40", SWEEP.service, {
			severity_text: "info",
			body: `${SWEEP.bodyNeedle}: retrying`,
			attributes: { [SWEEP.attrKey]: SWEEP.attrValue },
			resource_attributes: prod,
		}),
		logRow("sweep-5", "2026-03-05 10:01:50", SWEEP.other, {
			severity_text: "error",
			body: SWEEP.bodyExact,
			attributes: { [SWEEP.attrKey]: SWEEP.attrValue },
			resource_attributes: prod,
		}),
	];
}

describe.skipIf(!hasDuckDb())("TestHoistedOperatorSweepSeeded", () => {
	const run = engineOver(sweepRows);

	it.each(OPERATOR_CATALOG)("test_operator_leaf %s", async (name, filter, matches, wanted) => {
		const alert = sweepAlert([filter]);
		const [totals] = await cohortMatchesAlone(run, [alert]);
		if (matches) {
			expect(totals, `vacuous case: ${name} matched nothing in the seeded window`).toBeGreaterThan(
				0,
			);
		}
		expect(totals).toBe(wanted);
		const [batched] = (await cohortBuckets(run, [alert.scope], SWEEP_WINDOW, 5)) as [Bucket[]];
		expect(nonZero(batched)).toEqual(await bucketsOf(run, alert.scope, SWEEP_WINDOW, 5));
	});
});

describe.skipIf(!hasDuckDb())("TestHoistedOperatorSweepEmptyScan", () => {
	// No records anywhere: the scan selects nothing.
	const run = engineOver(() => []);

	it.each(OPERATOR_CATALOG)("test_operator_leaf %s", async (_name, filter) => {
		expect(await cohortMatchesAlone(run, [sweepAlert([filter])])).toEqual([0]);
	});
});

describe.skipIf(!hasDuckDb())("TestHoistedShapeInteractionsSeeded", () => {
	const run = engineOver(sweepRows);

	it.each(SHAPE_PAIRS)("test_shape_pair_same_alert %s", async (_name, pair) => {
		await cohortMatchesAlone(run, [sweepAlert(pair.map(shape))]);
	});

	it.each(SHAPE_PAIRS)("test_shape_pair_across_cohort %s", async (_name, pair) => {
		// The outer WHERE is the union of the two alerts' predicates, so shapes
		// meet across alerts too, not only within one alert's AND.
		await cohortMatchesAlone(
			run,
			pair.map((name) => sweepAlert([shape(name)])),
		);
	});
});

describe.skipIf(!hasDuckDb())("TestHoistedShapeInteractionsEmptyScan", () => {
	const run = engineOver(() => []);
	const allZero = (totals: number[]) => expect(totals.every((n) => n === 0)).toBe(true);

	it.each(SHAPE_PAIRS)("test_shape_pair_same_alert %s", async (_name, pair) => {
		allZero(await cohortMatchesAlone(run, [sweepAlert(pair.map(shape))]));
	});

	it.each(SHAPE_PAIRS)("test_shape_pair_across_cohort %s", async (_name, pair) => {
		allZero(
			await cohortMatchesAlone(
				run,
				pair.map((name) => sweepAlert([shape(name)])),
			),
		);
	});

	it.each(SHAPE_TRIPLES)("test_shape_triple_same_alert %s", async (_name, triple) => {
		allZero(await cohortMatchesAlone(run, [sweepAlert(triple.map(shape))]));
	});

	it("test_random_cohort_compositions", async () => {
		// Seeded cohorts the pair and triple grids do not enumerate: sizes
		// mixed, shapes repeated, alerts with and without a service or severity.
		const rng = seeded(2026);
		const names = Object.keys(SHAPE_CLASSES).sort();
		for (let trial = 0; trial < 12; trial++) {
			const alerts: Alert[] = [];
			const size = rng.randint(1, 3);
			for (let i = 0; i < size; i++) {
				const leaves = Array.from({ length: rng.randint(1, 3) }, () => shape(rng.choice(names)));
				const services = rng.random() < 0.7 ? [SWEEP.service] : undefined;
				const severities = rng.random() < 0.7 ? ["error", "fatal"] : undefined;
				alerts.push({ scope: filtersOf(leaves, services, severities), ranges: SWEEP_RANGES });
			}
			const totals = await cohortMatchesAlone(run, alerts);
			expect(
				totals.every((n) => n === 0),
				`trial ${trial}`,
			).toBe(true);
		}
	});
});

/** Text of any characters but NUL, PostHog's `_value_text`: quotes, escapes, patterns, wide ones. */
const TRICKY = [
	..."abcdefABCDEF0179 _-.,;:/%*+?^$|()[]{}'\"\\\n\t".split(""),
	"é",
	"ß",
	"İ",
	"日本",
	"😀",
	"--",
	"/*",
];

/** PostHog's `_safe_regex` alphabet: a pattern of these may not be one. */
const PATTERN = "abcdef.*|+?()[]\\^$".split("");

describe.skipIf(!hasDuckDb())("TestHoistedConfigProperties", () => {
	const run = engineOver(sweepRows);

	it("test_hoisted_batched_behaves_like_per_alert", async () => {
		// Property: for any filters a customer can write, a cohort and each
		// alert alone both succeed alike, or both fail. 100 seeded examples.
		const rng = seeded(94);
		const text = () =>
			Array.from({ length: rng.randint(1, 40) }, () => rng.choice(TRICKY)).join("");
		const pattern = () =>
			Array.from({ length: rng.randint(1, 20) }, () => rng.choice(PATTERN)).join("");
		const leafOf = (): PropertyFilter => {
			const kind = rng.choice(["body", "attr", "resource"]);
			if (kind === "body") {
				const operator = rng.choice([
					"exact",
					"is_not",
					"icontains",
					"not_icontains",
					"regex",
					"not_regex",
				]);
				return leaf("message", operator, operator.includes("regex") ? pattern() : text());
			}
			if (kind === "attr") {
				const operator = rng.choice([
					"exact",
					"is_not",
					"icontains",
					"regex",
					"is_set",
					"is_not_set",
				]);
				const value = operator.includes("set") ? null : operator === "regex" ? pattern() : text();
				return leaf(SWEEP.attrKey, operator, value, "log_attribute");
			}
			const operator = rng.choice(["exact", "is_not", "icontains"]);
			return leaf(SWEEP.resourceKey, operator, text(), "log_resource_attribute");
		};
		let failed = 0;
		for (let example = 0; example < 100; example++) {
			const alerts = Array.from({ length: rng.randint(1, 3) }, () => ({
				scope: filtersOf(
					Array.from({ length: rng.randint(1, 3) }, leafOf),
					rng.choice([undefined, [SWEEP.service]]),
					rng.choice([undefined, ["error", "fatal"]]),
				),
				ranges: SWEEP_RANGES,
			}));
			const singles: number[][] = [];
			let refused: unknown = null;
			for (const alert of alerts) {
				try {
					singles.push(await alone(run, alert.scope, alert.ranges));
				} catch (error) {
					refused = error;
					break;
				}
			}
			// An alert refused alone is refused in its cohort; one refused only
			// in a cohort is the cohort's fault.
			if (refused !== null) {
				failed++;
				await expect(checks(run, alerts), `example ${example}`).rejects.toThrow();
				continue;
			}
			expect(await checks(run, alerts), `example ${example}`).toEqual(singles);
		}
		// Some patterns are not patterns: both refuse them.
		expect(failed).toBeGreaterThan(0);
		expect(failed).toBeLessThan(100);
	});
});

// ---------------------------------------------------------------------------
// plovent's own: the simulation's empty buckets filled, as `_fill_empty_buckets`.

describe("the simulation's buckets, filled", () => {
	const T = micros("2025-12-16 10:00:00");
	const row = (start: number, records: number) => ({ bucket: start / SECOND, records });

	it("fills the empty buckets between those with records", () => {
		// Two points ten minutes apart, on a five-minute cadence.
		const rows = [row(T, 50), row(T + 10 * MINUTE, 200)];
		expect(logsAlertBuckets(rows, { from: T, to: T + 10 * MINUTE }, 5)).toEqual([
			{ start: T, count: 50 },
			{ start: T + 5 * MINUTE, count: 0 },
			{ start: T + 10 * MINUTE, count: 200 },
		]);
	});

	it("has the bucket the window ends at, as PostHog's has", () => {
		// PostHog's count of them: the window over the interval, and one.
		expect(logsAlertBuckets([], { from: T, to: T + 10 * MINUTE }, 5)).toEqual([
			{ start: T, count: 0 },
			{ start: T + 5 * MINUTE, count: 0 },
			{ start: T + 10 * MINUTE, count: 0 },
		]);
	});

	it("leaves out the bucket the window starts inside, before its start, unless it has records", () => {
		const window = { from: T + 2 * MINUTE, to: T + 10 * MINUTE };
		expect(logsAlertBuckets([], window, 5)).toEqual([
			{ start: T + 5 * MINUTE, count: 0 },
			{ start: T + 10 * MINUTE, count: 0 },
		]);
		expect(logsAlertBuckets([row(T, 4)], window, 5)).toEqual([
			{ start: T, count: 4 },
			{ start: T + 5 * MINUTE, count: 0 },
			{ start: T + 10 * MINUTE, count: 0 },
		]);
	});

	describe.skipIf(!hasDuckDb())("over the simulation's query", () => {
		const run = engineOver(() =>
			rowsAt("sparse", "sparse_test", [
				"2025-12-16 09:00:00",
				"2025-12-16 09:25:00",
				"2025-12-16 09:45:00",
			]),
		);

		it("fills a sparse service's buckets", async () => {
			const window = between("2025-12-16 09:00:00", "2025-12-16 09:50:00");
			const scope = { services: ["sparse_test"] };
			const rows = await run(logsAlertBucketsQuery(scope, window, 5, DUCK));
			expect(countsOf(logsAlertBuckets(rows, window, 5))).toEqual([
				1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0,
			]);
		});
	});
});

// The newest arrival a check's windows may end at (plovent's own, standing
// in for PostHog's four Kafka checkpoint tests); the manifests' bounds it
// reads are pinned in `@plovent/iceberg`'s `newest-arrival.test.ts`.
describe("a table's newest arrival", () => {
	const DAY_MS = 86_400_000;
	const DAY = 20_721;
	const at = (hour: number) => DAY * DAY_MS + hour * 3_600_000;
	const file = (content: 0 | 1 | 2, ingest: { min: number; max: number } | null) => ({
		content,
		ingest,
	});

	it("is the latest a data file holds", () => {
		const files = [
			file(0, { min: at(9), max: at(10) }),
			file(0, { min: at(11), max: at(12) - 1 }),
			file(0, { min: at(10), max: at(11) }),
		];
		expect(newestArrival({ files })).toBe(at(12) - 1);
	});

	it("leaves out delete files, whose partition's day stands in for bounds they lack", () => {
		const files = [
			file(0, { min: at(9), max: at(10) }),
			// An equality delete has no bounds of its own: its day's end would be hours ahead.
			file(2, { min: DAY * DAY_MS, max: (DAY + 1) * DAY_MS - 1 }),
			file(1, { min: at(13), max: at(14) }),
		];
		expect(newestArrival({ files })).toBe(at(10));
	});

	it("is none for a table never written", () => {
		expect(newestArrival({ files: [] })).toBeNull();
	});

	it("is none where no data file says when its rows arrived", () => {
		const files = [file(0, null), file(2, { min: at(1), max: at(2) })];
		expect(newestArrival({ files })).toBeNull();
	});
});
