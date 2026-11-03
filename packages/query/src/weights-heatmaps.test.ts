/**
 * Heatmaps over a weighted project (`weights.fixture.ts`): each point stands
 * for as many as its visitor, so a heatmap's places, the fold, scroll depth
 * and the count of the events behind points are the ones its people copied
 * give — points counted as the copies' are, people as the copies are, the
 * fold's share of them and its median viewport height the copies'. And the
 * weighted SQL as Basin SQL takes it, in its engine, as DuckDB answers it.
 */

import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import {
	comparable,
	datafusionWith,
	type FusionTable,
	hasDuckDb,
	hasUv,
	projectTable,
} from "./engines.fixture.ts";
import {
	anchorUrlPattern,
	type HeatmapAggregation,
	heatmapEventsCountQuery,
	heatmapFoldQuery,
	type HeatmapPoint,
	type HeatmapScope,
	pageHeatmapQuery,
	readHeatmapFold,
	readPageHeatmap,
	readScrollDepth,
	scrollDepthQuery,
} from "./heatmaps.ts";
import { type Made, type MadeHeatmap, madeEngine, madeFusionTables } from "./made.fixture.ts";
import {
	FIXTURE_FROM,
	FIXTURE_TO,
	type Fixture,
	type FixtureHeatmap,
	makeFixture,
} from "./questions.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { cloned, pointKey, weighted, weightedAndCloned } from "./weights.fixture.ts";

const DAY_MS = 86_400_000;
const given = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

const pick = <T>(items: readonly T[], n: number): T => items[n % items.length] as T;

/**
 * The fixture with heatmap points: on each event's page, as its visitor,
 * a click, rage click, dead click or resting mouse in one of a few cells, so
 * people share them, some fixed and some below the viewport; and on every
 * third a page view's deepest scroll.
 */
function withPoints(fixture: Fixture): Fixture {
	const heatmaps: FixtureHeatmap[] = [];
	fixture.events.forEach((event, i) => {
		if (event.url === null) return;
		const point = {
			session_id: event.session_id ?? "",
			distinct_id: `d-${event.person_key}`,
			timestamp: event.timestamp,
			scale_factor: 16,
			viewport_width: pick([80, 24, 120], i),
			viewport_height: pick([50, 53, 68], i),
			current_url: event.url,
		};
		heatmaps.push({
			...point,
			x: pick([0, 8, 20, 40, 64], i * 7),
			y: pick([0, 3, 10, 40, 70, 120], i * 3),
			pointer_target_fixed: i % 7 === 0,
			type: pick(["click", "click", "rageclick", "mousemove", "deadclick"], i),
		});
		if (i % 3 === 0) {
			heatmaps.push({
				...point,
				x: 0,
				y: pick([0, 20, 45, 90, 150], i),
				pointer_target_fixed: false,
				type: "scrolldepth",
			});
		}
	});
	return { ...fixture, heatmaps };
}

const BASE = {
	from: new Date(FIXTURE_FROM - 3 * DAY_MS),
	through: new Date(FIXTURE_TO),
	type: "click",
};

/** What a heatmap is asked: each kind of point, then each predicate that narrows the points. */
const SCOPES: Array<[string, Omit<HeatmapScope, "aggregation">]> = [
	...["click", "rageclick", "deadclick", "mousemove"].map(
		(type): [string, Omit<HeatmapScope, "aggregation">] => [`${type}s`, { ...BASE, type }],
	),
	["clicks off the origin", { ...BASE, hide_zero: true }],
	["one page's clicks", { ...BASE, url: { exact: "https://ex.com/pricing/" } }],
	["a pattern's clicks", { ...BASE, url: { pattern: anchorUrlPattern("https://ex.com/*") } }],
	["wide viewports' clicks", { ...BASE, viewport: { min: 30 } }],
	[
		"test accounts' clicks left out",
		{
			...BASE,
			tests: { type: "event", key: "client", operator: "not_icontains", value: ["Fire"] },
		},
	],
	["clicks of sessions that signed up", { ...BASE, events: [{ event: "signup" }] }],
];

const AGGREGATIONS: HeatmapAggregation[] = ["total_count", "unique_visitors"];

describe.skipIf(!hasDuckDb())("heatmaps over a weighted project", () => {
	const { weighted: w, cloned: c, fixture } = weightedAndCloned(withPoints(makeFixture()));
	const both = async (plan: QueryPlan) =>
		[(await w.run(plan)).rows, (await c.run(plan)).rows] as const;

	it("holds as many points as the copies: each weighted by its visitor, copied as many times", () => {
		const points = fixture.heatmaps ?? [];
		const weights = weighted(fixture).heatmaps ?? [];
		const copies = cloned(fixture).heatmaps ?? [];
		expect(new Set(weights.map((point) => point.sample_interval ?? 1))).toEqual(new Set([1, 2, 3]));
		expect(weights.reduce((n, point) => n + (point.sample_interval ?? 1), 0)).toBe(copies.length);
		expect(copies.length).toBeGreaterThan(points.length);
		// A copy's point is its copy's: the distinct id its events carry.
		expect(copies.some((point) => pointKey(point).includes("~"))).toBe(true);
	});

	for (const [name, scope] of SCOPES) {
		for (const aggregation of AGGREGATIONS) {
			it(`answers the places of ${name}, by ${aggregation}, as the copies do`, async () => {
				const query = { ...scope, aggregation, limit: 0, offset: 0 };
				const [wRows, cRows] = await both(pageHeatmapQuery(query, given));
				const answer = readPageHeatmap(query, cRows);
				expect(answer.results.length).toBeGreaterThan(0);
				expect(readPageHeatmap(query, wRows)).toEqual(answer);
			});
		}

		it(`answers the fold of ${name} as the copies do`, async () => {
			const [wRows, cRows] = await both(
				heatmapFoldQuery({ ...scope, aggregation: "total_count" }, given),
			);
			const fold = readHeatmapFold(cRows);
			expect(fold.total_count).toBeGreaterThan(0);
			expect(readHeatmapFold(wRows)).toEqual(fold);
		});

		it(`counts the events behind ${name}' hottest places as the copies do`, async () => {
			const scoped = { ...scope, aggregation: "total_count" as const };
			const hottest = readPageHeatmap(
				{ limit: 3 },
				(await c.run(pageHeatmapQuery({ ...scoped, limit: 3, offset: 0 }, given))).rows,
			).results;
			const points: HeatmapPoint[] = hottest.map((place) => ({
				x: Math.round((place.pointer_relative_x ?? 0) * 100),
				y: place.pointer_y,
				fixed: place.pointer_target_fixed,
			}));
			const [wRows, cRows] = await both(
				heatmapEventsCountQuery({ ...scoped, points, limit: 10, offset: 0 }, given),
			);
			const total = Number(cRows[0]?.total);
			expect(total).toBeGreaterThan(0);
			expect(Number(wRows[0]?.total)).toBe(total);
			// The rows a page is of are the points kept: fewer than they stand for.
			expect(Number(wRows[0]?.kept)).toBeLessThan(total);
		});
	}

	for (const aggregation of AGGREGATIONS) {
		it(`answers scroll depth by ${aggregation} as the copies do`, async () => {
			const [wRows, cRows] = await both(scrollDepthQuery({ ...BASE, aggregation }, given));
			const depths = readScrollDepth(cRows);
			expect(depths.length).toBeGreaterThan(1);
			expect(readScrollDepth(wRows)).toEqual(depths);
		});

		it(`answers one page's scroll depth by ${aggregation}, of sessions that signed up, as the copies do`, async () => {
			const scope: HeatmapScope = {
				...BASE,
				aggregation,
				url: { pattern: anchorUrlPattern("https://ex.com/docs") },
				events: [{ event: "signup" }],
			};
			const [wRows, cRows] = await both(scrollDepthQuery(scope, given));
			expect(cRows.length).toBeGreaterThan(0);
			expect(readScrollDepth(wRows)).toEqual(readScrollDepth(cRows));
		});
	}
});

// ---------------------------------------------------------------------------
// In Basin SQL's engine.

const day = (at: string) => new Date(`${at}T00:00:00Z`);

/** Each visitor's weight, by distinct id: one kept whole, the rest one in two and one in three. */
const WEIGHT: Record<string, number | null> = { "d-s1": null, "d-s2": 2, "d-s3": 3 };

const point = (session: string, at: string, more: Partial<MadeHeatmap> = {}): MadeHeatmap => {
	const weight = WEIGHT[`d-${session}`] ?? null;
	return {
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
		...(weight === null ? {} : { sample_interval: weight }),
		...more,
	};
};

const HEATMAPS: MadeHeatmap[] = [
	point("s1", "2023-03-08T08:00:00"),
	point("s1", "2023-03-08T08:00:30"),
	point("s2", "2023-03-08T08:00:00"),
	point("s2", "2023-03-08T08:00:10"),
	point("s3", "2023-03-08T08:00:00", { x: 6 }),
	point("s3", "2023-03-08T08:02:00", { x: 3, y: 80, pointer_target_fixed: false }),
	point("s2", "2023-03-08T08:03:00", { x: 3, y: 90, pointer_target_fixed: false }),
	point("s1", "2023-03-08T08:04:00", { y: 70, viewport_height: 40, pointer_target_fixed: false }),
	point("s1", "2023-03-08T10:00:00", { type: "scrolldepth", y: 40 }),
	point("s2", "2023-03-08T10:00:00", { type: "scrolldepth", y: 40 }),
	point("s3", "2023-03-08T10:00:00", { type: "scrolldepth", y: 90 }),
];

const EVENTS: Made[] = ["s1", "s2", "s3"].flatMap((session, i): Made[] => [
	{ person: `p${i + 1}`, event: "$pageview", at: "2023-03-08T08:00:00", session },
	{ person: `p${i + 1}`, event: "purchase", at: "2023-03-08T08:00:00", session },
]);

const SCOPE = (aggregation: HeatmapAggregation): HeatmapScope => ({
	from: day("2023-03-08"),
	through: day("2023-03-09"),
	type: "click",
	url: { pattern: anchorUrlPattern("http://example.com/*") },
	aggregation,
	events: [{ event: "purchase" }],
});

const PLANS = (options: BuildOptions): Array<[string, QueryPlan]> =>
	AGGREGATIONS.flatMap((aggregation): Array<[string, QueryPlan]> => [
		[
			`points by ${aggregation}`,
			pageHeatmapQuery({ ...SCOPE(aggregation), limit: 0, offset: 0 }, options),
		],
		[`scroll depth by ${aggregation}`, scrollDepthQuery(SCOPE(aggregation), options)],
	]).concat([
		["the fold", heatmapFoldQuery(SCOPE("total_count"), options)],
		[
			"the events' count",
			heatmapEventsCountQuery(
				{
					...SCOPE("total_count"),
					points: [{ x: 0, y: 16, fixed: true }],
					limit: 10,
					offset: 0,
				},
				options,
			),
		],
	]);

/** The points as DataFusion takes them, each with its weight; the events as `madeEngine` writes them. */
function fusionTables(): Record<string, FusionTable> {
	const iso = (at: string) => at.replace("T", " ");
	const plus = (at: string) =>
		new Date(Date.parse(`${at}Z`) + 1000).toISOString().replace("T", " ").replace("Z", "");
	return {
		...madeFusionTables(EVENTS),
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
				sample_interval: row.sample_interval ?? null,
				timestamp: iso(at),
				__ingest_ts: plus(at),
			})),
		}),
	};
}

describe("heatmaps' weighted SQL, as Basin SQL takes it", () => {
	it.each(PLANS({ project: "test", dialect: "r2sql" }))("%s is all R2 SQL allows", (_, plan) => {
		expect(checkDialect(plan.sql)).toEqual([]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("heatmaps' weighted SQL, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS, [], [], HEATMAPS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duck = PLANS({ ...local, dialect: "duckdb" });
	const fusion = PLANS({ ...local, dialect: "r2sql" });
	const tables = fusionTables();

	it.each(duck.map(([name], i) => [name, i] as const))(
		"%s answers the same in DataFusion as in DuckDB",
		async (_, i) => {
			const rows = comparable((await engine.run((duck[i] as [string, QueryPlan])[1])).rows);
			expect(rows.length).toBeGreaterThan(0);
			expect(comparable(datafusionWith((fusion[i] as [string, QueryPlan])[1].sql, tables))).toEqual(
				rows,
			);
		},
	);

	it("weighs each point by its visitor, and each visitor by their least", async () => {
		const rows = (await engine.run((duck[0] as [string, QueryPlan])[1])).rows;
		const read = readPageHeatmap({ limit: 0 }, rows).results;
		// The origin's cell: s1's two points, s2's two weighted 2: 6; and its three visitors, 1 + 2.
		expect(read[0]).toMatchObject({ count: 6, pointer_relative_x: 0, pointer_y: 16 });
		const visitors = readPageHeatmap(
			{ limit: 0 },
			(await engine.run((duck[2] as [string, QueryPlan])[1])).rows,
		).results;
		expect(visitors[0]).toMatchObject({ count: 3, pointer_relative_x: 0, pointer_y: 16 });
	});

	it("takes the fold's median as the points repeated", async () => {
		const plan = (duck.find(([name]) => name === "the fold") as [string, QueryPlan])[1];
		// Unfixed, and each below the fold: s1's, s2's weighted 2 and s3's weighted 3. Every
		// viewport 62 × 16 but s1's one 40 × 16, which weighs 1 of the 15 the points stand for.
		expect(readHeatmapFold((await engine.run(plan)).rows)).toEqual({
			total_count: 6,
			below_fold_count: 6,
			pct_below_fold: 100,
			median_viewport_height: 992,
		});
	});
});
