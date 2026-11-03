/**
 * The heatmaps' SQL: what Basin SQL runs, checked, and run by DataFusion,
 * its engine, over the same rows DuckDB answers from, with the same
 * answers. PostHog's own cases are the API's (`heatmaps.node.test.ts`).
 */

import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import {
	datafusionWith,
	type FusionTable,
	hasDuckDb,
	hasUv,
	projectTable,
} from "./engines.fixture.ts";
import {
	anchorUrlPattern,
	type HeatmapEventsQuery,
	heatmapEventsCountQuery,
	heatmapEventsQuery,
	heatmapFoldQuery,
	type HeatmapScope,
	type PageHeatmapQuery,
	pageHeatmapQuery,
	scrollDepthQuery,
} from "./heatmaps.ts";
import { type Made, type MadeHeatmap, madeEngine } from "./made.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

describe("anchorUrlPattern, as PostHog's", () => {
	it.each([
		["http://example.com", "^http://example.com$"],
		["http://example.com*", "^http://example.com.+$"],
		["^http://a.com/.*$", "^http://a.com/.*$"],
		["http://example.com/products/*/parts/*", "^http://example.com/products/.+/parts/.+$"],
	])("%s is %s", (given, want) => {
		expect(anchorUrlPattern(given)).toBe(want);
	});
});

const day = (at: string) => new Date(`${at}T00:00:00Z`);

const SCOPE: HeatmapScope = {
	from: day("2023-03-08"),
	through: day("2023-03-09"),
	type: "click",
	url: { pattern: anchorUrlPattern("http://example.com/*") },
	viewport: { min: 6, max: 100 },
	aggregation: "total_count",
	hide_zero: true,
	tests: { type: "event", key: "$host", operator: "not_icontains", value: ["127.0.0.1"] },
	events: [{ event: "purchase" }],
};

const POINTS: PageHeatmapQuery = { ...SCOPE, limit: 2, offset: 0 };
const EVENTS_AT: HeatmapEventsQuery = {
	...SCOPE,
	points: [{ x: 0, y: 16, fixed: true }],
	limit: 10,
	offset: 0,
};

const plans = (given: BuildOptions): Array<[string, QueryPlan]> => [
	["points", pageHeatmapQuery(POINTS, given)],
	["fold", heatmapFoldQuery(SCOPE, given)],
	["scroll depth", scrollDepthQuery(SCOPE, given)],
	["events", heatmapEventsQuery(EVENTS_AT, given)],
	["count", heatmapEventsCountQuery(EVENTS_AT, given)],
];

describe("the heatmaps' SQL", () => {
	it.each(plans({ project: "test", dialect: "r2sql" }))(
		"%s is SQL Basin SQL runs",
		(_name, plan) => {
			expect(checkDialect(plan.sql)).toEqual([]);
		},
	);

	it("reads only the window's files", () => {
		const plan = pageHeatmapQuery(POINTS, { project: "test", dialect: "r2sql" });
		const heatmaps = plan.scans?.find((scan) => scan.table === "heatmaps");
		expect(heatmaps?.ingest?.from.getTime()).toBeLessThan(day("2023-03-08").getTime());
		expect(plan.tables).toEqual(expect.arrayContaining(["heatmaps", "events"]));
	});
});

const point = (session: string, at: string, given: Partial<MadeHeatmap> = {}): MadeHeatmap => ({
	session_id: session,
	distinct_id: `d-${session}`,
	at,
	x: 0,
	y: 1,
	scale_factor: 16,
	viewport_width: 6,
	viewport_height: 62,
	pointer_target_fixed: true,
	current_url: "http://example.com/a",
	type: "click",
	...given,
});

const HEATMAPS: MadeHeatmap[] = [
	point("s1", "2023-03-08T08:00:00"),
	point("s2", "2023-03-08T08:00:00"),
	point("s3", "2023-03-08T08:01:00", { x: 6 }),
	point("s3", "2023-03-08T08:02:00", { x: 3, y: 80, pointer_target_fixed: false }),
	point("s4", "2023-03-08T09:00:00", { current_url: "http://other.com/" }),
	point("s3", "2023-03-09T00:00:00", { x: 1 }),
	point("s3", "2023-03-08T10:00:00", { type: "scrolldepth", y: 40 }),
];

const EVENTS: Made[] = [
	{
		person: "p1",
		event: "$pageview",
		at: "2023-03-08T08:00:00",
		session: "s1",
		properties: { $host: "127.0.0.1" },
	},
	{
		person: "p1",
		event: "purchase",
		at: "2023-03-08T08:00:00",
		session: "s1",
		properties: { $host: "127.0.0.1" },
	},
	{
		person: "p2",
		event: "purchase",
		at: "2023-03-07T23:30:00",
		session: "s2",
		properties: { $host: "a.com" },
	},
	{
		person: "p3",
		event: "$pageview",
		at: "2023-03-08T08:00:00",
		session: "s3",
		properties: { $host: "a.com" },
	},
	{
		person: "p3",
		event: "purchase",
		at: "2023-03-08T08:00:00",
		session: "s3",
		properties: { $host: "a.com" },
	},
];

/** The rows as DataFusion takes them: the columns the plans read. */
function fusionTables(): Record<string, FusionTable> {
	const iso = (at: string) => at.replace("T", " ");
	const plus = (at: string) =>
		new Date(Date.parse(`${at}Z`) + 1000).toISOString().replace("T", " ").replace("Z", "");
	return {
		heatmaps: projectTable({
			columns: {
				session_id: "string",
				distinct_id: "string",
				timestamp: "timestamp",
				x: "int",
				y: "int",
				scale_factor: "int",
				viewport_width: "int",
				viewport_height: "int",
				pointer_target_fixed: "bool",
				current_url: "string",
				type: "string",
				sample_interval: "int",
				__ingest_ts: "timestamp",
			},
			rows: HEATMAPS.map(({ at, ...row }) => ({
				...row,
				timestamp: iso(at),
				__ingest_ts: plus(at),
				// No one sampled: every point 1, as `madeEngine` writes them.
				sample_interval: null,
			})),
		}),
		events: projectTable({
			columns: {
				session_id: "string",
				event: "string",
				timestamp: "timestamp",
				person_key: "string",
				host: "string",
				__ingest_ts: "timestamp",
			},
			rows: EVENTS.map((made) => ({
				session_id: made.session,
				event: made.event,
				timestamp: iso(made.at),
				person_key: made.person,
				host: made.properties?.$host ?? null,
				__ingest_ts: plus(made.at),
			})),
		}),
		person_overrides: projectTable({
			columns: {
				from_person_key: "string",
				person_key: "string",
				version: "int",
				__ingest_ts: "timestamp",
			},
			rows: [],
		}),
	};
}

describe.skipIf(!hasDuckDb() || !hasUv())("the heatmaps' SQL, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS, [], [], HEATMAPS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });

	it("answers alike", async () => {
		const tables = fusionTables();
		const normal = (rows: Array<Record<string, unknown>>) =>
			rows.map((row) =>
				Object.fromEntries(
					Object.entries(row).map(([key, value]) => [
						key,
						key === "timestamp"
							? String(value).slice(0, 19)
							: typeof value === "string" && /^\d+$/.test(value)
								? Number(value)
								: value,
					]),
				),
			);
		for (const [i, [name, plan]] of duckPlans.entries()) {
			const duck = normal((await engine.run(plan)).rows);
			const fusion = normal(datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables));
			expect(fusion, name).toEqual(duck);
		}
	});

	it("keeps only the sessions the filters keep, with the window's last instant", async () => {
		const rows = (await engine.run((duckPlans[0] as [string, QueryPlan])[1])).rows;
		// s1 is a test account's, s2 has no event in the window to pass the test
		// filters with, and s4's page is another site's: s3's points alone, the
		// one at the window's last instant among them. A page of two, and one more.
		expect(
			rows.map((row) => [Number(row.pointer_relative_x), Number(row.pointer_y), Number(row.cnt)]),
		).toEqual([
			[0.17, 16, 1],
			[1, 16, 1],
			[0.5, 1280, 1],
		]);
	});
});
