/**
 * Web analytics over a weighted project (`weights.fixture.ts`): the
 * overview's figures and every breakdown of the stats table are the ones
 * its people copied give — visitors, views, sessions and conversions
 * counted as the copies are, durations and bounce rates their means, and
 * the time on a page their 90th percentile.
 */

import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import type { FilterNode } from "./filters.ts";
import { FIXTURE_FROM, type Fixture, type FixtureEvent, makeFixture } from "./questions.fixture.ts";
import type { TimeWindow } from "./types.ts";
import {
	readWebOverview,
	readWebStats,
	type WebBreakdown,
	type WebOverviewQuery,
	webOverviewQuery,
	type WebStatsQuery,
	webStatsQuery,
} from "./web.ts";
import { weightedAndClonedSessions } from "./weights-sessions.fixture.ts";

const DAY_MS = 86_400_000;
const given = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

const pick = <T>(items: readonly T[], n: number): T => items[n % items.length] as T;

/**
 * The fixture with what web analytics reads: each view's page, host and
 * place, its language and screen, the page before it and how long it was
 * on; the first view of some sessions from a referrer or a campaign; and
 * now and then a rage click, a dead click or an error on a page.
 */
function withPages(fixture: Fixture): Fixture {
	const events: FixtureEvent[] = [];
	fixture.events.forEach((event, i) => {
		const path = event.url === null ? null : `/${event.url.split("/").slice(3).join("/")}`;
		const page =
			path === null
				? {}
				: {
						$current_url: event.url,
						$pathname: path,
						$host: "ex.com",
						...(i % 3 === 0
							? {
									$prev_pageview_pathname: pick(["/docs", "/pricing", "/"], i),
									$prev_pageview_duration: (i * 37) % 600,
								}
							: {}),
					};
		events.push({
			...event,
			properties: {
				...event.properties,
				...page,
				$browser_language: pick(["en-US", "en-GB", "nl", "fr-FR", "nl-BE"], i),
				$geoip_country_code: pick(["US", "GB", "NL"], i),
				$geoip_subdivision_1_code: pick(["CA", "NY", "ENG"], i),
				$geoip_city_name: pick(["Amsterdam", "London", "Boston", "Utrecht"], i),
				$os: pick(["Mac OS X", "Windows", "iOS"], i),
				$device_type: pick(["Desktop", "Mobile"], i),
				$viewport_width: pick([1280, 390, 1920], i),
				$viewport_height: pick([800, 844, 1080], i),
				$timezone_offset: pick([-60, 0, 300], i),
				$screen_name: pick(["Home", "Settings", null], i),
				...(i % 4 === 0 ? { $referring_domain: pick(["google.com", "t.co"], i) } : {}),
				...(i % 5 === 0 ? { utm_source: "news", utm_medium: "email", utm_campaign: "fall" } : {}),
				...(i % 6 === 0 ? { $external_click_url: "https://elsewhere.com/x" } : {}),
			},
		});
		if (i % 5 === 2 && path !== null) {
			events.push({
				...event,
				event_id: `f-${i}`,
				event: pick(["$rageclick", "$dead_click", "$exception"], i),
				properties: { $pathname: path },
			});
		}
	});
	return { ...fixture, events };
}

const WINDOW: TimeWindow = {
	from: new Date(FIXTURE_FROM),
	to: new Date(FIXTURE_FROM + 7 * DAY_MS),
};
const PREVIOUS: TimeWindow = {
	from: new Date(FIXTURE_FROM - 7 * DAY_MS),
	to: new Date(FIXTURE_FROM),
};
const SESSION_FILTER: FilterNode = {
	type: "session",
	key: "$session_duration",
	operator: "gt",
	value: 60,
};

const OVERVIEWS: Array<[string, WebOverviewQuery]> = [
	["the window", { window: WINDOW }],
	["against the week before", { window: WINDOW, previous: PREVIOUS }],
	["of long sessions", { window: WINDOW, previous: PREVIOUS, filters: SESSION_FILTER }],
	["with a goal", { window: WINDOW, previous: PREVIOUS, goal: { event: "signup" } }],
	[
		"with a goal, of long sessions",
		{ window: WINDOW, previous: PREVIOUS, goal: { event: "signup" }, filters: SESSION_FILTER },
	],
];

const BREAKDOWNS: WebBreakdown[] = [
	"page",
	"initial_page",
	"exit_page",
	"exit_click",
	"previous_page",
	"screen_name",
	"initial_channel_type",
	"initial_referring_domain",
	"initial_utm_source",
	"initial_utm_source_medium_campaign",
	"browser",
	"os",
	"device_type",
	"country",
	"region",
	"city",
	"viewport",
	"language",
	"timezone",
	"frustration_metrics",
];

/** Each breakdown, then the page's strategies and the options that change what is counted. */
function statsCases(): Array<[string, WebStatsQuery]> {
	const base = { window: WINDOW, limit: 1000, offset: 0 };
	return [
		...BREAKDOWNS.flatMap((breakdown): Array<[string, WebStatsQuery]> => [
			[breakdown, { ...base, breakdown, include_bounce_rate: true }],
			[`${breakdown}, against the week before`, { ...base, breakdown, previous: PREVIOUS }],
		]),
		[
			"pages' bounce rates",
			{ ...base, breakdown: "page", include_bounce_rate: true, previous: PREVIOUS },
		],
		["pages' times", { ...base, breakdown: "page", include_avg_time_on_page: true }],
		[
			"pages' times, against the week before",
			{ ...base, breakdown: "page", include_avg_time_on_page: true, previous: PREVIOUS },
		],
		["browsers' traffic", { ...base, breakdown: "browser", include_traffic_metrics: true }],
		["browsers' conversions", { ...base, breakdown: "browser", goal: { event: "signup" } }],
		[
			"countries' conversions and traffic, against the week before",
			{
				...base,
				breakdown: "country",
				goal: { event: "purchase" },
				include_traffic_metrics: true,
				previous: PREVIOUS,
			},
		],
		["long sessions' pages", { ...base, breakdown: "page", filters: SESSION_FILTER }],
	];
}

/** Values to 9 digits, in one order: each engine sums in its own. */
function settled(rows: ReadonlyArray<unknown>): string[] {
	const round = (value: unknown): unknown =>
		typeof value === "number"
			? Number(value.toPrecision(9))
			: Array.isArray(value)
				? value.map(round)
				: value && typeof value === "object"
					? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, round(v)]))
					: value;
	return rows.map((row) => JSON.stringify(round(row))).sort();
}

describe.skipIf(!hasDuckDb())("web analytics over a weighted project", () => {
	const { weighted, cloned } = weightedAndClonedSessions(withPages(makeFixture()));

	for (const [name, query] of OVERVIEWS) {
		it(`answers the overview of ${name} as the copies do`, async () => {
			const plan = webOverviewQuery(query, given);
			const w = readWebOverview(query, (await weighted.run(plan)).rows);
			const c = readWebOverview(query, (await cloned.run(plan)).rows);
			expect(c.some((item) => (item.value ?? 0) > 0)).toBe(true);
			expect(settled(w)).toEqual(settled(c));
		});
	}

	for (const [name, query] of statsCases()) {
		it(`answers the stats table by ${name} as the copies do`, async () => {
			const plan = webStatsQuery(query, given);
			const w = readWebStats(query, (await weighted.run(plan)).rows);
			const c = readWebStats(query, (await cloned.run(plan)).rows);
			expect(c.rows.length).toBeGreaterThan(0);
			expect(settled(w.rows)).toEqual(settled(c.rows));
		});
	}
});

/**
 * The weighted shapes as Basin SQL takes them: a distinct one's first
 * weight, ranked by its value, and a time copied by its weight; run in its
 * engine, as DuckDB runs them.
 */
describe.skipIf(!hasUv())("web analytics' weighted SQL in Basin SQL's engine", () => {
	const r2 = { project: "test", dialect: "r2sql" } as const;
	for (const [name, query] of OVERVIEWS) {
		it(`takes the overview of ${name}`, () => {
			expect(checkDialect(webOverviewQuery(query, r2).sql)).toEqual([]);
		});
	}
	for (const [name, query] of statsCases()) {
		it(`takes the stats table by ${name}`, () => {
			expect(checkDialect(webStatsQuery(query, r2).sql)).toEqual([]);
		});
	}

	it("counts each distinct one's weight once and copies times by weight", () => {
		const rows = [
			{ b: "x", person: "a", w: 2, t: 10 },
			{ b: "x", person: "a", w: 2, t: 30 },
			{ b: "x", person: "b", w: 3, t: 20 },
			{ b: "x", person: null, w: 1, t: 40 },
			{ b: "y", person: "a", w: 2, t: 50 },
		];
		const sql = `WITH ranked AS (
    SELECT *, CASE WHEN (person) IS NOT NULL AND row_number() OVER (PARTITION BY b, (person) ORDER BY w DESC) = 1 THEN w ELSE 0 END AS first_0
    FROM t
), copies AS (SELECT b, t, unnest(range(0, w)) AS copy FROM t)
SELECT r.b, r.visitors, c.middle FROM (SELECT b, sum(first_0) AS visitors FROM ranked GROUP BY b) r
JOIN (SELECT b, approx_percentile_cont(t, 0.5) AS middle FROM copies GROUP BY b) c ON c.b = r.b
ORDER BY r.b`;
		const fusion = datafusionWith(sql, {
			t: {
				columns: { b: "string", person: "string", w: "int", t: "double" },
				rows,
			},
		});
		// x: a's 2 and b's 3; its times 10, 10, 30, 30, 20, 20, 20, 40 have their median at 20.
		expect(fusion).toEqual([
			{ b: "x", visitors: 5, middle: 20 },
			{ b: "y", visitors: 2, middle: 50 },
		]);
	});
});
