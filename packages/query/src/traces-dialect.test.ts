/**
 * The traces SQL as Basin SQL takes it, and run in DataFusion, its engine,
 * over the sample spans of two projects, with the answers DuckDB gives.
 * PostHog's own cases are the API's (`traces.node.test.ts`).
 */

import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import type { FilterNode } from "./filters.ts";
import {
	logAttributeKeysQuery,
	logAttributeValueMatchesQuery,
	logAttributeValuesQuery,
	logsInterval,
	readMicros,
} from "./logs.ts";
import { type Made, madeFusionTables } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import {
	hasSpansQuery,
	spanNamesQuery,
	spanServicesQuery,
	type SpansScope,
	spansCountQuery,
	spansDurationHistogramQuery,
	spansQuery,
	spansSparklineQuery,
	traceAiEventsQuery,
	tracesPageQuery,
	tracesSpansQuery,
	traceSpansQuery,
} from "./traces.ts";
import {
	micros,
	sampleSpans,
	spanHex,
	traceHex,
	tracesEngine,
	tracesFusionTables,
} from "./traces.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const HOUR: SpansScope["window"] = {
	from: micros("2026-06-02 07:00:00"),
	to: micros("2026-06-02 09:00:00"),
};

/** AI events on the first trace: by its hex id, its UUID form, and another trace's. */
const AI_EVENTS: Made[] = [
	{
		person: "user-1",
		event: "$ai_generation",
		at: "2026-06-02 08:00:00.05",
		properties: { $ai_trace_id: traceHex(1).toLowerCase() },
	},
	{
		person: "user-1",
		event: "$ai_span",
		at: "2026-06-02 08:00:00.06",
		properties: { $ai_trace_id: "00000000-0000-0000-0000-000000000001" },
	},
	{
		person: "user-1",
		event: "$ai_generation",
		at: "2026-06-02 08:00:00.07",
		properties: { $ai_trace_id: traceHex(2).toLowerCase() },
	},
	{
		person: "user-1",
		event: "$ai_feedback",
		at: "2026-06-02 08:00:00.08",
		properties: { $ai_trace_id: traceHex(1).toLowerCase() },
	},
];

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	const filters: FilterNode = {
		all: [
			{ type: "span_attribute", key: "http.method", operator: "exact", value: ["GET"] },
			{ type: "span", key: "status_code", operator: "is_not", value: ["2"], numeric: true },
			{
				type: "span_resource_attribute",
				key: "k8s.pod.name",
				operator: "icontains",
				value: ["web"],
			},
		],
	};
	const filtered: SpansScope = { window: HOUR, filters };
	const numbers: SpansScope = {
		window: HOUR,
		filters: {
			any: [
				{ type: "span_attribute", key: "code.lineno", operator: "gt", value: 40 },
				{ type: "span", key: "duration_nanos", operator: "between", value: [1_000_000, 4_000_000] },
			],
		},
	};
	return [
		[
			"spans, filtered, newest first",
			spansQuery(filtered, { orderBy: "timestamp", order: "desc", limit: 5 }, given),
		],
		[
			"spans, the longest first, after a cursor, without the maps",
			spansQuery(
				{ window: HOUR, services: ["web", "api"] },
				{
					orderBy: "duration",
					order: "desc",
					limit: 3,
					after: { value: 120_000_000, uuid: "z" },
					excludeAttributes: true,
				},
				given,
			),
		],
		[
			"spans by numbers, oldest first",
			spansQuery(numbers, { orderBy: "timestamp", order: "asc", limit: 10 }, given),
		],
		[
			"a page of traces by their roots",
			tracesPageQuery(
				{ window: HOUR },
				{ orderBy: "timestamp", order: "desc", limit: 4, rootSpans: true },
				given,
			),
		],
		[
			"the next page of traces by any span, the longest first, of a status",
			tracesPageQuery(
				{ window: HOUR, statusCodes: [0, 2] },
				{
					orderBy: "duration",
					order: "desc",
					limit: 3,
					rootSpans: false,
					after: { value: 5_000_000_000, traceId: traceHex(4) },
				},
				given,
			),
		],
		[
			"the spans of a page's traces, three each",
			tracesSpansQuery(
				{ window: HOUR, services: ["web"] },
				{
					orderBy: "timestamp",
					order: "desc",
					rootSpans: true,
					traces: [traceHex(1), traceHex(2), traceHex(3)],
					prefetch: 3,
				},
				given,
			),
		],
		[
			"the spans of a page's traces by duration, without the maps",
			tracesSpansQuery(
				{ window: HOUR },
				{
					orderBy: "duration",
					order: "asc",
					rootSpans: false,
					traces: [traceHex(1), traceHex(3)],
					prefetch: 2,
					excludeAttributes: true,
				},
				given,
			),
		],
		["a count, filtered", spansCountQuery(filtered, given)],
		["a count of everything", spansCountQuery({ window: HOUR }, given)],
		[
			"a sparkline of spans",
			spansSparklineQuery(
				{ window: HOUR },
				{ interval: logsInterval(HOUR, 50), rootSpans: false },
				given,
			),
		],
		[
			"a sparkline of traces, by a service",
			spansSparklineQuery(
				{ window: HOUR, services: ["web", "cache"] },
				{ interval: 300, rootSpans: true },
				given,
			),
		],
		[
			"a duration histogram of roots",
			spansDurationHistogramQuery({ window: HOUR }, { rootSpans: true }, given),
		],
		[
			"a duration histogram of every span named so",
			spansDurationHistogramQuery(
				{
					window: HOUR,
					filters: { type: "span", key: "name", operator: "exact", value: ["db query", "redis"] },
				},
				{ rootSpans: false },
				given,
			),
		],
		["has spans", hasSpansQuery(given)],
		["services", spanServicesQuery(HOUR, undefined, given)],
		["services, searched", spanServicesQuery(HOUR, "e", given)],
		["span names, searched", spanNamesQuery(HOUR, "get", given)],
		[
			"one trace, in a window",
			traceSpansQuery({ traceId: traceHex(1), window: HOUR, limit: 100 }, given),
		],
		[
			"one trace, anywhere, without the maps",
			traceSpansQuery(
				{ traceId: traceHex(3), window: null, limit: 100, excludeAttributes: true },
				given,
			),
		],
		[
			"span attribute keys, searched",
			logAttributeKeysQuery({ window: HOUR }, { type: "span", search: "http" }, given),
		],
		[
			"span resource keys by their values",
			logAttributeValueMatchesQuery(
				{ window: HOUR },
				{ type: "span_resource", search: "7f9c" },
				given,
			),
		],
		[
			"a span attribute's values",
			logAttributeValuesQuery({ window: HOUR }, { type: "span", key: "http.method" }, given),
		],
		[
			"the AI events on a trace",
			traceAiEventsQuery(
				{
					traceIds: [traceHex(1).toLowerCase(), "00000000-0000-0000-0000-000000000001"],
					window: {
						from: new Date("2026-06-02T07:50:00Z"),
						to: new Date("2026-06-02T08:10:00Z"),
					},
				},
				given,
			),
		],
	];
}

/** Times as microseconds: the engines write their fractions apart, DuckDB without trailing zeros. */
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

describe("the traces SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
	it("one trace without a window reads every file, and says so to the estimate", () => {
		const plan = traceSpansQuery(
			{ traceId: traceHex(1), window: null, limit: 10 },
			{ project: "test", dialect: "r2sql" },
		);
		expect(plan.scans?.[0]?.ingest).toBeUndefined();
		expect(plan.sql).not.toContain("__ingest_ts");
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("the traces SQL, in both engines", () => {
	const rows = sampleSpans();
	const { engine, done } = tracesEngine(rows, AI_EVENTS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = { ...tracesFusionTables(rows), ...madeFusionTables(AI_EVENTS) };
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

	it("a span stored twice is one row of its trace, and the other project's spans are none", async () => {
		const plan = tracesSpansQuery(
			{ window: HOUR },
			{
				orderBy: "timestamp",
				order: "desc",
				rootSpans: true,
				traces: [traceHex(3)],
				prefetch: 10,
			},
			{ ...local, dialect: "duckdb" },
		);
		const found = (await engine.run(plan)).rows;
		expect(found.map((row) => row.uuid)).toEqual([
			`${traceHex(3).toLowerCase()}-${spanHex(31).toLowerCase()}`,
		]);
	});

	it("the 1-2-5 buckets, by digits", async () => {
		const plan = spansDurationHistogramQuery(
			{ window: HOUR, services: ["flags", "worker", "api"] },
			{ rootSpans: true },
			{ ...local, dialect: "duckdb" },
		);
		const found = (await engine.run(plan)).rows.map((row) => [
			Number(row.bucket_ns),
			row.service,
			Number(row.count),
		]);
		// 5 s; 1.5 ms; and 700 ms, stored twice, with a root of 512 ms: rows, counted as PostHog's are.
		expect(found).toContainEqual([5_000_000_000, "flags", 1]);
		expect(found).toContainEqual([1_000_000, "worker", 1]);
		expect(found).toContainEqual([500_000_000, "api", 3]);
		expect(found).toContainEqual([2_000_000_000, "api", 1]);
	});
});
