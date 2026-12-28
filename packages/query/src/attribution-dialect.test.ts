/**
 * Conversions credited across sessions (`attribution`, API.md §5.70): its
 * SQL as Basin SQL takes it, run in DataFusion, its engine, and in DuckDB,
 * with the same answers, for every breakdown, both ways of counting
 * conversions, both exclusions and a project's own channel rules.
 */

import { afterAll, describe, expect, it } from "vitest";
import {
	ATTRIBUTION_BREAKDOWNS,
	type AttributionQuery,
	attributionQuery,
	readAttribution,
} from "./attribution.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { type Made, madeEngine, madeFusionTables, sessionId } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

let sessions = 0;

function view(
	person: string,
	at: string,
	sid: string,
	path: string,
	properties: Record<string, unknown> = {},
): Made {
	return {
		person,
		event: "$pageview",
		at,
		session: sid,
		properties: {
			$current_url: `https://shop.test${path}`,
			$pathname: path,
			$host: "shop.test",
			$referring_domain: "$direct",
			...properties,
		},
	};
}

/** A session of one or two views, the first carrying what it arrived by. */
function visit(
	person: string,
	at: string,
	path: string,
	properties: Record<string, unknown> = {},
): Made[] {
	const sid = sessionId(++sessions, at);
	return [
		view(person, at, sid, path, properties),
		view(person, at.replace(":00:00", ":05:00"), sid, "/pricing"),
	];
}

const buy = (person: string, at: string, revenue: number, currency = "USD"): Made => ({
	person,
	event: "purchase",
	at,
	properties: { revenue, currency },
});

const paid = { utm_source: "google", utm_medium: "cpc", utm_campaign: "spring", gclid: "g1" };
const mail = {
	utm_source: "newsletter",
	utm_medium: "email",
	utm_campaign: "launch",
	utm_term: "t",
	utm_content: "c",
};

const EVENTS: Made[] = [
	// Three touches, then two conversions.
	...visit("u1", "2020-01-05 09:00:00", "/landing", {
		...paid,
		$current_url: "https://shop.test/landing?plv_l=spring",
	}),
	...visit("u1", "2020-01-08 09:00:00", "/blog", mail),
	...visit("u1", "2020-01-09 09:00:00", "/"),
	buy("u1", "2020-01-10 09:00:00", 100),
	buy("u1", "2020-01-11 09:00:00", 40, "EUR"),
	// One touch from a search engine, before the window.
	...visit("u2", "2019-12-30 10:00:00", "/docs", { $referring_domain: "www.google.com" }),
	buy("u2", "2020-01-02 10:00:00", 60),
	// A visitor who never converts, and one with no referrer at all.
	...visit("u3", "2020-01-10 11:00:00", "/landing", paid),
	...visit("u4", "2020-01-10 12:00:00", "/", { $referring_domain: null }),
	// A conversion with no touch in the lookback.
	...visit("u5", "2019-11-01 12:00:00", "/old", mail),
	buy("u5", "2020-01-10 12:00:00", 20),
	// No session: no touch.
	view("u6", "2020-01-09 12:00:00", "", "/"),
	buy("u6", "2020-01-10 12:00:00", 10),
];

const WINDOW = { from: new Date("2020-01-01T00:00:00Z"), to: new Date("2020-01-15T00:00:00Z") };

const QUERY: AttributionQuery = {
	window: WINDOW,
	goal: { event: "purchase" },
	breakdown: "channel_type",
	lookback_days: 7,
	conversions: "all",
	value_property: "revenue",
	order_by: { model: "last_touch", field: "conversions" },
	limit: 50,
	offset: 0,
};

const RULES = [
	{
		id: "r1",
		channel_type: "Launch",
		combiner: "AND" as const,
		items: [{ key: "utm_campaign" as const, op: "exact" as const, value: "launch" }],
	},
];

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		...ATTRIBUTION_BREAKDOWNS.map((breakdown): [string, QueryPlan] => [
			`by ${breakdown}`,
			attributionQuery({ ...QUERY, breakdown }, given),
		]),
		["each person's first conversion", attributionQuery({ ...QUERY, conversions: "first" }, given)],
		[
			"one requested link after attribution",
			attributionQuery({ ...QUERY, breakdown: "link", link_keys: ["spring"] }, given),
		],
		[
			"a link with no visits",
			attributionQuery({ ...QUERY, breakdown: "link", link_keys: ["missing"] }, given),
		],
		["without direct traffic", attributionQuery({ ...QUERY, exclude_direct: true }, given)],
		[
			"without direct traffic, by campaign",
			attributionQuery({ ...QUERY, breakdown: "utm_campaign", exclude_direct: true }, given),
		],
		[
			"without what names nothing",
			attributionQuery({ ...QUERY, breakdown: "utm_campaign", exclude_unattributed: true }, given),
		],
		["without unknown channels", attributionQuery({ ...QUERY, exclude_unattributed: true }, given)],
		["no value", attributionQuery({ ...QUERY, value_property: null }, given)],
		[
			"ordered by a model's value, a page in",
			attributionQuery(
				{
					...QUERY,
					breakdown: "utm_source",
					order_by: { model: "time_decay", field: "value" },
					limit: 1,
					offset: 1,
				},
				given,
			),
		],
		[
			"a filter on both sides",
			attributionQuery(
				{
					...QUERY,
					filters: { type: "event", key: "$host", operator: "is_not", value: ["other.test"] },
				},
				given,
			),
		],
		["a project's own channel rules", attributionQuery(QUERY, { ...given, channel_rules: RULES })],
	];
}

describe("attribution's SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb())("attribution over the events of two weeks", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const given = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

	it("credits each channel, and says what it could not", async () => {
		const read = readAttribution(QUERY, (await engine.run(attributionQuery(QUERY, given))).rows);
		expect(read.totals).toEqual({
			conversions: 5,
			attributed: 3,
			unattributed: 2,
			unlinked: 0,
			value: 230,
			attributed_value: 200,
			currencies: 2,
		});
		expect(
			read.rows.map((row) => [row.breakdown_value, row.visitors, row.last_touch.conversions]),
		).toEqual([
			["Direct", 1, 2],
			["Organic Search", 1, 1],
			["Paid Search", 2, 0],
			["Email", 1, 0],
			["Unknown", 1, 0],
		]);
		const paidSearch = read.rows.find((row) => row.breakdown_value === "Paid Search");
		expect(paidSearch?.influenced_conversions).toBe(2);
		expect(paidSearch?.first_touch).toEqual({ conversions: 2, value: 140, conversion_rate: 1 });
	});

	it("a project's own rule names its channel first", async () => {
		const read = readAttribution(
			QUERY,
			(await engine.run(attributionQuery(QUERY, { ...given, channel_rules: RULES }))).rows,
		);
		expect(read.rows.map((row) => row.breakdown_value)).toContain("Launch");
		expect(read.rows.map((row) => row.breakdown_value)).not.toContain("Email");
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("attribution, in both engines", () => {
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
			expect(duck.length, "rows").toBeGreaterThan(1);
			expect(fusion).toEqual(duck);
		});
	}
});
