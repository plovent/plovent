/**
 * A findings digest's read (API.md §5.58): each period's sessions,
 * conversions, revenue and visitors, whole and by channel, entry page,
 * device and country, the least common values `$other`. Its SQL as Basin
 * SQL takes it, run in DataFusion, its engine, and in DuckDB, with the same
 * answers; a revenue event's properties over Basin SQL's 2,000-byte JSON
 * cap read past it.
 */

import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { findingsCellsQuery, readFindingsCells, weeklyPeriods } from "./findings.ts";
import { type Made, madeEngine, madeFusionTables, sessionId } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const view = (
	person: string,
	at: string,
	session: string,
	path: string,
	extra: Record<string, unknown> = {},
	person_properties?: Record<string, unknown>,
): Made => ({
	person,
	event: "$pageview",
	at,
	session,
	properties: {
		$pathname: path,
		$current_url: `https://shop.test${path}`,
		$host: "shop.test",
		...extra,
	},
	...(person_properties ? { person_properties } : {}),
});

/** A purchase, its properties far over the 2,000-byte cap, as a cart's are. */
const purchase = (
	person: string,
	at: string,
	session: string,
	amount: number,
	id?: string,
): Made => ({
	person,
	event: "purchase",
	at,
	session,
	properties: {
		amount,
		items: Array.from({ length: 60 }, (_, i) => ({
			sku: `sku-${i}`,
			name: `Item number ${i}`,
			qty: 1,
		})),
	},
	...(id ? { id } : {}),
});

const DESKTOP_US = { $device_type: "Desktop", $geoip_country_code: "US" };
const MOBILE_GB = { $device_type: "Mobile", $geoip_country_code: "GB" };
const DIRECT = { $referring_domain: "$direct" };

const S = (n: number, day: string) => sessionId(n, day);

const EVENTS: Made[] = [
	// The window read: 15 to 21 January.
	view("u1", "2020-01-16 09:00:00", S(1, "2020-01-16"), "/pricing/", {
		...DESKTOP_US,
		utm_source: "google",
		utm_medium: "cpc",
		$referring_domain: "www.google.com",
	}),
	purchase("u1", "2020-01-16 09:05:00", S(1, "2020-01-16"), 50, "p1"),
	// The same purchase stored twice counts once.
	purchase("u1", "2020-01-16 09:05:00", S(1, "2020-01-16"), 50, "p1"),
	view("u2", "2020-01-17 10:00:00", S(2, "2020-01-17"), "/", { ...MOBILE_GB, ...DIRECT }),
	// A visitor kept one in four: four sessions, conversions and revenues of each.
	{
		...view("u3", "2020-01-18 11:00:00", S(3, "2020-01-18"), "/", { ...MOBILE_GB, ...DIRECT }),
		sample_interval: 4,
	},
	{ ...purchase("u3", "2020-01-18 11:10:00", S(3, "2020-01-18"), 10), sample_interval: 4 },
	// u2 again: a visitor once a week, however many sessions. Its first view's device is its own.
	view("u2", "2020-01-20 10:00:00", S(10, "2020-01-20"), "/", {
		...DESKTOP_US,
		$geoip_country_code: "GB",
		...DIRECT,
	}),
	view("u2", "2020-01-20 10:05:00", S(10, "2020-01-20"), "/pricing", { ...MOBILE_GB, ...DIRECT }),
	// A test account's session, left out where the filters say.
	view(
		"u6",
		"2020-01-19 12:00:00",
		S(9, "2020-01-19"),
		"/",
		{ ...DESKTOP_US, ...DIRECT },
		{
			email: "staff@shop.test",
		},
	),
	// The week before: 8 to 14 January.
	view("u1", "2020-01-09 09:00:00", S(4, "2020-01-09"), "/", { ...DESKTOP_US, ...DIRECT }),
	view("u4", "2020-01-10 09:00:00", S(5, "2020-01-10"), "/blog", {
		$device_type: "Desktop",
		$geoip_country_code: "DE",
		$referring_domain: "news.ycombinator.com",
	}),
	purchase("u4", "2020-01-10 09:20:00", S(5, "2020-01-10"), 20),
	// Two weeks before: 1 to 7 January.
	view("u5", "2020-01-02 09:00:00", S(6, "2020-01-02"), "/", {
		$device_type: "Mobile",
		$geoip_country_code: "US",
		...DIRECT,
	}),
	// Before and after every period.
	view("u7", "2019-12-30 09:00:00", S(7, "2019-12-30"), "/", DIRECT),
	view("u8", "2020-01-22 09:00:00", S(8, "2020-01-22"), "/", DIRECT),
];

const PERIODS = weeklyPeriods(new Date("2020-01-22T00:00:00Z"), 2);
const GOAL = { event: "purchase" };
const REVENUE = { event: "purchase", property: "amount" };
const NO_STAFF = { type: "person" as const, key: "email", operator: "is_not_set" as const };

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		[
			"a digest's, goal and revenue, test accounts left out",
			findingsCellsQuery(
				{ periods: PERIODS, goal: GOAL, revenue: REVENUE, filters: NO_STAFF, per_dimension: 5 },
				given,
			),
		],
		[
			"sessions alone, one value a dimension",
			findingsCellsQuery({ periods: PERIODS, per_dimension: 1 }, given),
		],
		[
			"two windows of any length",
			findingsCellsQuery(
				{
					periods: [
						{ from: new Date("2020-01-15T00:00:00Z"), to: new Date("2020-01-22T00:00:00Z") },
						{ from: new Date("2020-01-01T00:00:00Z"), to: new Date("2020-01-15T00:00:00Z") },
					],
					goal: GOAL,
					per_dimension: 3,
				},
				given,
			),
		],
	];
}

describe("a findings read's SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
	it("reads only the events it counts, by name", () => {
		const plan = findingsCellsQuery(
			{ periods: PERIODS, goal: GOAL, revenue: REVENUE, per_dimension: 5 },
			{ project: "test" },
		);
		expect(plan.scans?.[0]?.names).toEqual(["$pageview", "$screen", "purchase"]);
	});
	it("takes one to nine periods", () => {
		expect(() =>
			findingsCellsQuery({ periods: [], per_dimension: 1 }, { project: "test" }),
		).toThrow();
		expect(() =>
			findingsCellsQuery(
				{ periods: weeklyPeriods(new Date(), 9), per_dimension: 1 },
				{ project: "test" },
			),
		).toThrow();
	});
	it("makes a digest's periods the last seven days and each week before, newest first", () => {
		expect(
			PERIODS.map((one) => [
				one.from.toISOString().slice(0, 10),
				one.to.toISOString().slice(0, 10),
			]),
		).toEqual([
			["2020-01-15", "2020-01-22"],
			["2020-01-08", "2020-01-15"],
			["2020-01-01", "2020-01-08"],
		]);
	});
});

describe.skipIf(!hasDuckDb())("a findings read, in DuckDB", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const given = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

	it("counts each period's sessions, conversions, revenue and visitors, whole and four ways", async () => {
		expect(JSON.stringify(EVENTS[1]?.properties).length).toBeGreaterThan(2000);
		const rows = (
			await engine.run(
				findingsCellsQuery(
					{ periods: PERIODS, goal: GOAL, revenue: REVENUE, filters: NO_STAFF, per_dimension: 5 },
					given,
				),
			)
		).rows;
		const cells = readFindingsCells(rows, 3);
		expect(cells.total).toEqual([
			// S1, S2, S10, and S3 standing for four; S1's purchase once, S3's four times.
			{ sessions: 7, conversions: 5, revenue: 90 },
			{ sessions: 2, conversions: 1, revenue: 20 },
			{ sessions: 1, conversions: 0, revenue: 0 },
		]);
		expect(cells.visitors).toEqual([6, 2, 1]);
		const z = { sessions: 0, conversions: 0, revenue: 0 };
		expect(cells.segments.channel).toEqual([
			{
				value: "Direct",
				periods: [
					{ sessions: 6, conversions: 4, revenue: 40 },
					{ sessions: 1, conversions: 0, revenue: 0 },
					{ sessions: 1, conversions: 0, revenue: 0 },
				],
			},
			// Hacker News is a social site in PostHog's table.
			{ value: "Organic Social", periods: [z, { sessions: 1, conversions: 1, revenue: 20 }, z] },
			{ value: "Paid Search", periods: [{ sessions: 1, conversions: 1, revenue: 50 }, z, z] },
		]);
		expect(
			cells.segments.page.map((one) => [one.value, one.periods.map((p) => p.sessions)]),
		).toEqual([
			["/", [6, 1, 1]],
			["/blog", [0, 1, 0]],
			["/pricing", [1, 0, 0]],
		]);
		expect(
			cells.segments.device.map((one) => [one.value, one.periods.map((p) => p.sessions)]),
		).toEqual([
			["Mobile", [5, 0, 1]],
			["Desktop", [2, 2, 0]],
		]);
		expect(
			cells.segments.country.map((one) => [one.value, one.periods.map((p) => p.sessions)]),
		).toEqual([
			["GB", [6, 0, 0]],
			["US", [1, 1, 1]],
			["DE", [0, 1, 0]],
		]);
		// Every dimension sums to the whole, each period.
		for (const dimension of ["channel", "page", "device", "country"] as const) {
			for (let p = 0; p < 3; p++) {
				const sum = cells.segments[dimension].reduce(
					(x, one) => x + (one.periods[p]?.sessions ?? 0),
					0,
				);
				expect(sum, `${dimension} ${p}`).toBe(cells.total[p]?.sessions);
			}
		}
	});

	it("sums every value past the most common as $other, so a dimension still sums to the whole", async () => {
		const rows = (
			await engine.run(findingsCellsQuery({ periods: PERIODS, per_dimension: 1 }, given))
		).rows;
		const cells = readFindingsCells(rows, 3);
		// The test account counted: no filters.
		expect(cells.total.map((one) => one.sessions)).toEqual([8, 2, 1]);
		expect(
			cells.segments.channel.map((one) => [one.value, one.periods.map((p) => p.sessions)]),
		).toEqual([
			["Direct", [7, 1, 1]],
			["$other", [1, 1, 0]],
		]);
		expect(cells.total.map((one) => one.conversions)).toEqual([0, 0, 0]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("a findings read, in both engines", () => {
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
