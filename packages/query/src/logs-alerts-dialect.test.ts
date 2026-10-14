/**
 * Logs alerts' checks as Basin SQL takes them, and run in DataFusion, its
 * engine, with the counts DuckDB gives: every operator and shape of PostHog's
 * sweep (`products/logs/backend/test/test_alert_hoisting_sweep.py` at
 * `019dfc5109`) in a cohort, over its records and over none; a cohort over
 * PostHog's own logs fixture, rolling and a period apart; the windows' edges;
 * and the simulation's buckets. PostHog's cases are `logs-alerts.test.ts`'s.
 */

import type { LogRow } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import type { FilterNode, PropertyFilter } from "./filters.ts";
import {
	logsAlertBucketsQuery,
	logsAlertCountsQuery,
	logsAlertRanges,
	type LogsAlertScope,
	type LogsWindow,
} from "./logs.ts";
import { logRowOf, logsEngine, logsFusionTables, micros, postHogLogs } from "./logs.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const MINUTE = 60_000_000;

const between = (from: string, to: string): LogsWindow => ({ from: micros(from), to: micros(to) });

const row = (
	uuid: string,
	timestamp: string,
	service: string,
	given: Partial<
		Pick<LogRow, "severity_text" | "body" | "attributes" | "resource_attributes">
	> = {},
): LogRow => logRowOf({ uuid, timestamp: micros(timestamp), service_name: service, ...given });

// The sweep's records and leaves, as `logFiltersOf` reads PostHog's.
const SERVICE = "sweep_payments_api";
const NCA = micros("2026-03-05 10:05:00");
const prod = { "deployment.environment": "production" };

const SWEEP_ROWS: LogRow[] = [
	row("sweep-1", "2026-03-05 10:01:10", SERVICE, {
		severity_text: "error",
		body: "task_crashed",
		attributes: { job_kind: "usage-rollup", logtag: "F", retry_count: "3" },
		resource_attributes: prod,
	}),
	row("sweep-2", "2026-03-05 10:02:20", SERVICE, {
		severity_text: "error",
		body: "nightly export failed: connection reset",
		attributes: { job_kind: "cleanup" },
		resource_attributes: prod,
	}),
	row("sweep-3", "2026-03-05 10:03:30", SERVICE, {
		severity_text: "error",
		body: "routine heartbeat",
		resource_attributes: { "deployment.environment": "staging" },
	}),
	row("sweep-4", "2026-03-05 10:04:40", SERVICE, {
		severity_text: "info",
		body: "export failed: retrying",
		attributes: { job_kind: "usage-rollup" },
		resource_attributes: prod,
	}),
	row("sweep-5", "2026-03-05 10:01:50", "sweep_background_jobs", {
		severity_text: "error",
		body: "task_crashed",
		attributes: { job_kind: "usage-rollup" },
		resource_attributes: prod,
	}),
];

const body = (operator: string, value: string[]) =>
	({ type: "log", key: "body", operator, value }) as PropertyFilter;
const attribute = (key: string, operator: string, value?: string[] | number) =>
	({
		type: "log_attribute",
		key,
		operator,
		...(value === undefined ? {} : { value }),
	}) as PropertyFilter;
const resource = (operator: string, value: string[]) =>
	({
		type: "log_resource_attribute",
		key: "deployment.environment",
		operator,
		value,
	}) as PropertyFilter;
const NESTED_OR: FilterNode = {
	any: [attribute("job_kind", "exact", ["usage-rollup"]), attribute("logtag", "exact", ["F"])],
};

/** Every operator of PostHog's `OPERATOR_CATALOG`, and how many of the sweep's records each matches. */
const OPERATORS: Array<[FilterNode, number]> = [
	[body("exact", ["task_crashed"]), 1],
	[body("exact", ["task_crashed", "never_logged"]), 1],
	[body("is_not", ["task_crashed"]), 2],
	[body("icontains", ["export failed"]), 1],
	[body("not_icontains", ["export failed"]), 2],
	[body("regex", ["export failed|task_crashed"]), 2],
	[body("not_regex", ["task_crashed"]), 2],
	[attribute("job_kind", "exact", ["usage-rollup"]), 1],
	[attribute("job_kind", "exact", ["usage-rollup", "never-set"]), 1],
	[attribute("retry_count", "gt", 2), 1],
	[attribute("job_kind", "icontains", ["rollup"]), 1],
	[attribute("job_kind", "regex", ["usage-.*"]), 1],
	[attribute("job_kind", "is_set"), 2],
	[attribute("job_kind", "is_not_set"), 1],
	[resource("exact", ["production"]), 2],
	[resource("exact", ["production"]), 2],
	[resource("is_not", ["staging"]), 2],
	[resource("icontains", ["prod"]), 2],
	[{ type: "log", key: "severity_text", operator: "exact", value: ["error"] }, 3],
	[
		{
			type: "log",
			key: "trace_id",
			operator: "exact",
			value: ["0123456789ABCDEF0123456789ABCDEF"],
		},
		0,
	],
	[NESTED_OR, 1],
];

const SHAPES: FilterNode[] = [
	body("icontains", ["export failed"]),
	attribute("job_kind", "exact", ["usage-rollup"]),
	resource("exact", ["production"]),
	resource("is_not", ["staging"]),
	NESTED_OR,
];

const sweepScope = (leaves: FilterNode[]): LogsAlertScope => ({
	services: [SERVICE],
	severities: ["error", "fatal"],
	filters: leaves.length === 1 ? (leaves[0] as FilterNode) : { all: leaves },
});

/** Every pair, then every triple, of the shapes: PostHog's interaction grid. */
function shapeCombinations(): FilterNode[][] {
	const out: FilterNode[][] = [];
	for (let i = 0; i < SHAPES.length; i++) {
		for (let j = i + 1; j < SHAPES.length; j++) {
			out.push([SHAPES[i], SHAPES[j]] as FilterNode[]);
		}
	}
	for (let i = 0; i < SHAPES.length; i++) {
		for (let j = i + 1; j < SHAPES.length; j++) {
			for (let k = j + 1; k < SHAPES.length; k++) {
				out.push([SHAPES[i], SHAPES[j], SHAPES[k]] as FilterNode[]);
			}
		}
	}
	return out;
}

const EDGE_ROWS: LogRow[] = [
	row("sub-0", "2025-12-16 10:04:59.999999", "subsecond_test"),
	row("sub-1", "2025-12-16 10:05:00.000000", "subsecond_test"),
	row("sub-2", "2025-12-16 10:05:00.000001", "subsecond_test"),
	row("bnd-0", "2025-12-16 10:09:59.999999", "boundary_test"),
	row("bnd-1", "2025-12-16 10:10:00.000000", "boundary_test"),
	row("mid-0", "2025-12-16 23:55:00.000000", "midnight_test"),
	row("mid-1", "2025-12-16 23:59:59.999999", "midnight_test"),
	row("mid-2", "2025-12-17 00:00:00.000000", "midnight_test"),
	row("mid-3", "2025-12-17 00:04:59.999999", "midnight_test"),
	row("mid-4", "2025-12-17 00:05:00.000000", "midnight_test"),
];

const ROWS = {
	sweep: SWEEP_ROWS,
	none: [] as LogRow[],
	fixture: postHogLogs(),
	edges: EDGE_ROWS,
};

type RowsName = keyof typeof ROWS;

interface Case {
	name: string;
	rows: RowsName;
	plan: (given: BuildOptions) => QueryPlan;
	/** What DuckDB answers, its counts added up: so neither engine agrees with the other on nothing. */
	total: number;
}

const FIXTURE_WINDOW = between("2025-12-16 09:00:00", "2025-12-16 10:33:00");
const COHORT: LogsAlertScope[] = [
	{},
	{ services: ["argo-rollouts"] },
	{ filters: attribute("log.iostream", "exact", ["stderr"]) },
	{ services: ["no-such-service"] },
];
const TEN = between("2025-12-16 10:00:00", "2025-12-16 10:10:00");
const fiveMinutes = (window: LogsWindow) =>
	Array.from({ length: (window.to - window.from) / (5 * MINUTE) }, (_, i) => ({
		from: window.from + i * 5 * MINUTE,
		to: window.from + (i + 1) * 5 * MINUTE,
	}));

const operatorsTotal = OPERATORS.reduce((sum, [, n]) => sum + n, 0);

const CASES: Case[] = [
	{
		name: "every operator of the sweep, a cohort",
		rows: "sweep",
		plan: (given) =>
			logsAlertCountsQuery(
				OPERATORS.map(([leaf]) => ({
					scope: sweepScope([leaf]),
					ranges: logsAlertRanges(NCA, 5, 3),
				})),
				given,
			),
		total: operatorsTotal,
	},
	{
		name: "every operator of the sweep, over no records",
		rows: "none",
		plan: (given) =>
			logsAlertCountsQuery(
				OPERATORS.map(([leaf]) => ({
					scope: sweepScope([leaf]),
					ranges: logsAlertRanges(NCA, 5, 3),
				})),
				given,
			),
		total: 0,
	},
	{
		name: "the sweep's shapes, each, paired and tripled",
		rows: "sweep",
		plan: (given) =>
			logsAlertCountsQuery(
				[...SHAPES.map((one) => [one]), ...shapeCombinations()].map((leaves) => ({
					scope: sweepScope(leaves),
					ranges: logsAlertRanges(NCA, 5, 3),
				})),
				given,
			),
		// The shapes alone match 7 records between them, the pairs 9, the triples 5.
		total: 7 + 9 + 5,
	},
	{
		name: "a cohort over PostHog's fixture: everything, a service, an attribute, nothing",
		rows: "fixture",
		plan: (given) =>
			logsAlertCountsQuery(
				COHORT.map((scope) => ({ scope, ranges: logsAlertRanges(FIXTURE_WINDOW.to, 5, 3) })),
				given,
			),
		total: -1,
	},
	{
		name: "the same cohort, a period apart",
		rows: "fixture",
		plan: (given) =>
			logsAlertCountsQuery(
				COHORT.map((scope) => ({
					scope,
					ranges: logsAlertRanges(FIXTURE_WINDOW.from + 15 * MINUTE, 5, 3, 5),
				})),
				given,
			),
		total: -1,
	},
	{
		name: "a cohort at the windows' edges: a microsecond, the end, midnight",
		rows: "edges",
		plan: (given) =>
			logsAlertCountsQuery(
				[
					{ scope: { services: ["subsecond_test"] }, ranges: fiveMinutes(TEN) },
					{ scope: { services: ["boundary_test"] }, ranges: fiveMinutes(TEN) },
					{
						scope: { services: ["midnight_test"] },
						ranges: fiveMinutes(between("2025-12-16 23:50:00", "2025-12-17 00:10:00")),
					},
				],
				given,
			),
		total: 3 + 1 + 5,
	},
	{
		name: "the simulation's buckets, a service's",
		rows: "fixture",
		plan: (given) =>
			logsAlertBucketsQuery({ services: ["argo-rollouts"] }, FIXTURE_WINDOW, 5, given),
		total: -1,
	},
	{
		name: "the simulation's buckets, a body searched",
		rows: "fixture",
		plan: (given) =>
			logsAlertBucketsQuery(
				{
					services: ["argo-rollouts"],
					filters: body("icontains", ["Argo Rollouts Dashboard"]),
				},
				FIXTURE_WINDOW,
				10,
				given,
			),
		total: -1,
	},
	{
		name: "the simulation's buckets across midnight",
		rows: "edges",
		plan: (given) =>
			logsAlertBucketsQuery(
				{ services: ["midnight_test"] },
				between("2025-12-16 23:50:00", "2025-12-17 00:10:00"),
				5,
				given,
			),
		total: 5,
	},
	{
		name: "the simulation's buckets, the sweep's regex",
		rows: "sweep",
		plan: (given) =>
			logsAlertBucketsQuery(
				sweepScope([body("regex", ["export failed|task_crashed"])]),
				{ from: NCA - 15 * MINUTE, to: NCA },
				5,
				given,
			),
		total: 2,
	},
];

const local = { project: "test", catalog: LOCAL_CATALOG } as const;

/** Every count in an answer, added up; a bucket's start is not one. */
const counted = (rows: Array<Record<string, unknown>>) =>
	rows.reduce(
		(sum, one) =>
			sum +
			Object.entries(one)
				.filter(([key]) => key !== "bucket")
				.reduce((each, [, value]) => each + Number(value ?? 0), 0),
		0,
	);

describe("logs alerts' checks, as Basin SQL takes them", () => {
	for (const { name, plan } of CASES) {
		it(name, () => {
			const built = plan({ project: "test", dialect: "r2sql" });
			expect(checkDialect(built.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(built)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("logs alerts' checks, in both engines", () => {
	const engines = new Map<RowsName, ReturnType<typeof logsEngine>>();
	const engineOf = (name: RowsName) => {
		const known = engines.get(name);
		if (known) return known.engine;
		const made = logsEngine(ROWS[name]);
		engines.set(name, made);
		return made.engine;
	};
	afterAll(() => {
		for (const made of engines.values()) made.done();
	});

	for (const { name, rows, plan, total } of CASES) {
		it(name, async () => {
			const duck = (await engineOf(rows).run(plan({ ...local, dialect: "duckdb" }))).rows;
			const fusion = datafusionWith(
				plan({ ...local, dialect: "r2sql" }).sql,
				logsFusionTables(ROWS[rows]),
			);
			if (total >= 0) expect(counted(duck)).toBe(total);
			else expect(counted(duck)).toBeGreaterThan(0);
			expect(comparable(fusion)).toEqual(comparable(duck));
		});
	}
});
