/**
 * Each page's sessions and those that converted (`web_vitals`, API.md
 * §5.50): its SQL as Basin SQL takes it, run in DataFusion, its engine, and
 * in DuckDB, with the same answers.
 */

import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import { pageConversionsQuery, readPageConversions } from "./page-conversions.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const S1 = "01936e7f-d7ff-7314-b2d4-7627981e34f0";
const S2 = "01936e80-5e69-7e70-b837-871f5cdad28b";
const S3 = "01936e80-aa51-746f-aec4-cdf16a5c5332";

const view = (person: string, at: string, session: string, path: string): Made => ({
	person,
	event: "$pageview",
	at,
	session,
	properties: { $pathname: path, $host: "shop.test", $current_url: `https://shop.test${path}` },
});

const EVENTS: Made[] = [
	view("u1", "2020-01-10 09:00:00", S1, "/"),
	view("u1", "2020-01-10 09:01:00", S1, "/checkout"),
	view("u1", "2020-01-10 09:02:00", S1, "/checkout"),
	{ person: "u1", event: "purchased", at: "2020-01-10 09:03:00", session: S1 },
	view("u2", "2020-01-10 10:00:00", S2, "/"),
	view("u3", "2020-01-10 11:00:00", S3, "/checkout"),
	// No session: not a page's session, never counted.
	view("u4", "2020-01-10 12:00:00", "", "/"),
];

const WINDOW = { from: new Date("2020-01-10T00:00:00Z"), to: new Date("2020-01-11T00:00:00Z") };

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		["views alone", pageConversionsQuery({ window: WINDOW, limit: 10 }, given)],
		[
			"with a goal",
			pageConversionsQuery({ window: WINDOW, limit: 10, goal: { event: "purchased" } }, given),
		],
	];
}

describe("each page's conversions' SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb())("each page's sessions, and those that converted", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const given = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

	it("credits a conversion to every page its session saw", async () => {
		const query = { window: WINDOW, limit: 10, goal: { event: "purchased" } };
		const read = readPageConversions(
			query,
			(await engine.run(pageConversionsQuery(query, given))).rows,
		);
		expect(read).toEqual({
			rows: [
				{
					path: "/checkout",
					views: 3,
					sessions: 2,
					visitors: 2,
					converted_sessions: 1,
					converters: 1,
					conversion_rate: 0.5,
				},
				{
					path: "/",
					views: 2,
					sessions: 2,
					visitors: 2,
					converted_sessions: 1,
					converters: 1,
					conversion_rate: 0.5,
				},
			],
			has_more: false,
		});
	});

	it("answers views alone without a goal, at most its limit", async () => {
		const query = { window: WINDOW, limit: 1 };
		const read = readPageConversions(
			query,
			(await engine.run(pageConversionsQuery(query, given))).rows,
		);
		expect(read.has_more).toBe(true);
		expect(read.rows).toEqual([
			{
				path: "/checkout",
				views: 3,
				sessions: 2,
				visitors: 2,
				converted_sessions: null,
				converters: null,
				conversion_rate: null,
			},
		]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("each page's conversions, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = madeFusionTables(EVENTS);
	for (const [i, [name, plan]] of duckPlans.entries()) {
		it(name, async () => {
			const duck = comparable((await engine.run(plan)).rows);
			const fusion = comparable(
				datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables),
			);
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(fusion).toEqual(duck);
		});
	}
});
