/**
 * Web analytics, through DuckDB, held to PostHog's cases in
 * `products/web_analytics/backend/hogql_queries/test/` at 6e7cc9f:
 * `test_web_overview.py` and `test_web_stats_table.py`.
 */

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { type Made, madeEngine, sessionId } from "./made.fixture.ts";
import { readTrend, type TrendQuery, trendQuery } from "./trends.ts";
import type { TimeWindow } from "./types.ts";
import {
	readWebOverview,
	readWebStats,
	type WebOverviewItem,
	type WebOverviewQuery,
	webOverviewQuery,
	type WebGoal,
	type WebStatsQuery,
	webStatsQuery,
} from "./web.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/** PostHog's dates, both days included, as the API reads them. */
function days(from: string, to: string): TimeWindow {
	const end = new Date(`${to}T00:00:00Z`);
	end.setUTCDate(end.getUTCDate() + 1);
	return { from: new Date(`${from}T00:00:00Z`), to: end };
}

/** The period before, as long, ending where the window begins. */
function before(window: TimeWindow): TimeWindow {
	const length = window.to.getTime() - window.from.getTime();
	return { from: new Date(window.from.getTime() - length), to: window.from };
}

/** PostHog's `_create_events`: a person's pageviews, each a time, a session and a URL. */
function pageviews(
	data: Array<[string, Array<[string, string, (string | null)?, Record<string, unknown>?]>]>,
	event = "$pageview",
): Made[] {
	return data.flatMap(([person, views]) =>
		views.map(([at, session, url, properties]) => ({
			person,
			event,
			at,
			session,
			properties: { $current_url: url ?? null, ...properties },
		})),
	);
}

async function overview(events: Made[], query: WebOverviewQuery): Promise<WebOverviewItem[]> {
	expect(checkDialect(webOverviewQuery(query, { project: "test" }).sql)).toEqual([]);
	const { engine, done } = madeEngine(events);
	try {
		const plan = webOverviewQuery(query, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
		});
		return readWebOverview(query, (await engine.run(plan)).rows);
	} finally {
		done();
	}
}

const figures = (items: WebOverviewItem[]) =>
	Object.fromEntries(
		items.map((item) => [
			item.key,
			[
				item.value === null ? null : Math.round(item.value * 100) / 100,
				item.previous,
				item.change_from_previous_pct,
			],
		]),
	);

describe.skipIf(!hasDuckDb())("the web overview, as PostHog's tests have it", () => {
	const s1a = sessionId(1, "2023-12-02");
	const s1b = sessionId(2, "2023-12-12");
	const s2 = sessionId(3, "2023-12-11");
	const d1 = pageviews([
		[
			"p1",
			[
				["2023-12-02", s1a],
				["2023-12-03", s1a],
				["2023-12-12", s1b],
			],
		],
		["p2", [["2023-12-11", s2]]],
	]);
	const changed = {
		visitors: [2, 1, 100],
		views: [2, 2, 0],
		sessions: [2, 1, 100],
		"session duration": [0, 86_400, -100],
		"bounce rate": [100, 0, null],
	};

	it("credits each session to the period it began in: test_increase_in_users", async () => {
		const window = days("2023-12-08", "2023-12-15");
		expect(figures(await overview(d1, { window, previous: before(window) }))).toEqual(changed);
	});

	it("counts screens as views: test_increase_in_users_using_mobile", async () => {
		const window = days("2023-12-08", "2023-12-15");
		const screens = d1.map((made) => ({ ...made, event: "$screen" }));
		expect(figures(await overview(screens, { window, previous: before(window) }))).toEqual(changed);
	});

	it("over all time, with nothing to compare: test_all_time", async () => {
		const items = await overview(d1, { window: days("2023-11-01", "2023-12-15") });
		expect(figures(items)).toEqual({
			visitors: [2, null, null],
			views: [4, null, null],
			sessions: [3, null, null],
			"session duration": [28_800, null, null],
			"bounce rate": [66.67, null, null],
		});
	});

	it("against the period before: test_comparison", async () => {
		const window = days("2023-12-06", "2023-12-13");
		expect(figures(await overview(d1, { window, previous: before(window) }))).toEqual(changed);
	});

	it("leaves out who a filter leaves out: test_filter_test_accounts", async () => {
		const s1 = sessionId(1, "2023-12-02");
		const events = pageviews([
			[
				"test",
				[
					["2023-12-02", s1],
					["2023-12-03", s1],
				],
			],
		]).map((made) => ({ ...made, person_properties: { email: "test@posthog.com" } }));
		const window = days("2023-12-01", "2023-12-03");
		const filtered = await overview(events, {
			window,
			previous: before(window),
			filters: { type: "person", key: "email", operator: "not_icontains", value: ["@posthog.com"] },
		});
		expect(figures(filtered)).toEqual({
			visitors: [0, 0, null],
			views: [0, 0, null],
			sessions: [0, 0, null],
			"session duration": [null, null, null],
			"bounce rate": [null, null, null],
		});
		const all = await overview(events, { window, previous: before(window) });
		expect(all[0]?.value).toBe(1);
	});

	it("counts a long session's every view: test_correctly_counts_pageviews_in_long_running_session", async () => {
		const s1 = sessionId(1, "2023-12-01");
		const events = pageviews([
			[
				"p1",
				[
					["2023-12-01", s1],
					["2023-12-02", s1],
					["2023-12-03", s1],
				],
			],
		]);
		const items = await overview(events, { window: days("2023-12-01", "2023-12-03") });
		expect(items.slice(0, 3).map((item) => item.value)).toEqual([1, 3, 1]);
	});

	it("answers zeros for no events: test_no_crash_when_no_data", async () => {
		const items = await overview([], { window: days("2023-12-01", "2023-12-03") });
		expect(items.map((item) => [item.key, item.value])).toEqual([
			["visitors", 0],
			["views", 0],
			["sessions", 0],
			["session duration", null],
			["bounce rate", null],
		]);
	});

	it("leaves out events in no session", async () => {
		const s1 = sessionId(1, "2025-01-10");
		const s2 = sessionId(2, "2025-01-11");
		const s3 = sessionId(3, "2025-01-12");
		const url = "https://example.com/";
		const events = pageviews([
			[
				"user_a",
				[
					["2025-01-10T10:00:00", s1, url],
					["2025-01-10T10:05:00", s1, url],
					["2025-01-10T10:20:00", s1, url],
					["2025-01-11T09:00:00", s2, url],
				],
			],
			[
				"user_b",
				[
					["2025-01-12T12:00:00", s3, url],
					["2025-01-12T12:00:30", s3, url],
				],
			],
		]);
		events.push({
			person: "user_b",
			event: "$pageview",
			at: "2025-01-12T13:00:00",
			properties: { $current_url: url },
		});
		expect(figures(await overview(events, { window: days("2025-01-08", "2025-01-15") }))).toEqual({
			visitors: [2, null, null],
			views: [6, null, null],
			sessions: [3, null, null],
			"session duration": [410, null, null],
			"bounce rate": [33.33, null, null],
		});
	});

	describe("conversion goals", () => {
		const foo = "https://www.example.com/foo";
		const bar = "https://www.example.com/bar";
		const s1 = sessionId(1, "2023-12-01");
		const s2 = sessionId(2, "2023-12-01");
		const s3 = sessionId(3, "2023-12-01");
		const visited = pageviews([
			[
				"p1",
				[
					["2023-12-01", s1, foo],
					["2023-12-01", s1, foo],
				],
			],
			[
				"p2",
				[
					["2023-12-01", s2, foo],
					["2023-12-01", s2, bar],
				],
			],
			["p3", [["2023-12-01", s3, bar]]],
		]);
		const visitedFoo = {
			event: "$pageview",
			filters: { type: "event", key: "$current_url", operator: "regex", value: [foo] as string[] },
		} as const;

		it("counts a goal's events and people: test_conversion_rate", async () => {
			const window = days("2023-12-01", "2023-12-03");
			const items = await overview(visited, { window, previous: before(window), goal: visitedFoo });
			expect(items.map((item) => item.key)).toEqual([
				"visitors",
				"total conversions",
				"unique conversions",
				"conversion rate",
			]);
			expect(items.slice(0, 3).map((item) => item.value)).toEqual([3, 3, 2]);
			expect(items[3]?.value).toBeCloseTo((100 * 2) / 3, 9);
		});

		it("with nothing to compare: test_no_previous_when_comparison_disabled", async () => {
			const items = await overview(visited, {
				window: days("2023-12-01", "2023-12-03"),
				goal: visitedFoo,
			});
			expect(items.map((item) => [item.previous, item.change_from_previous_pct])).toEqual([
				[null, null],
				[null, null],
				[null, null],
				[null, null],
			]);
		});

		it("by a custom event: test_conversion_goal_one_custom_event_conversion", async () => {
			const s = sessionId(1, "2023-12-01");
			const events = [
				...pageviews([["p1", [["2023-12-01", s, foo]]]]),
				...pageviews([["p1", [["2023-12-01", s]]]], "custom_event"),
			];
			const items = await overview(events, {
				window: days("2023-12-01", "2023-12-03"),
				goal: { event: "custom_event" },
			});
			expect(items.map((item) => item.value)).toEqual([1, 1, 1, 100]);
		});

		it("with its own filters: test_goal_properties_preserve_visitors_and_deduplicate_customers", async () => {
			const a = sessionId(1, "2023-12-01");
			const b = sessionId(2, "2023-12-02");
			const events = [
				...pageviews([
					["p1", [["2023-12-01", a, "https://example.com"]]],
					["p2", [["2023-12-02", b, "https://example.com"]]],
				]),
				...pageviews(
					[
						[
							"p1",
							[
								["2023-12-01", a, null, { plan: "paid" }],
								["2023-12-01", a, null, { plan: "paid" }],
							],
						],
						["p2", [["2023-12-02", b, null, { plan: "free" }]]],
					],
					"customer_created",
				),
			];
			const items = await overview(events, {
				window: days("2023-12-01", "2023-12-03"),
				goal: {
					event: "customer_created",
					filters: { type: "event", key: "plan", operator: "exact", value: ["paid"] },
				},
			});
			expect(Object.fromEntries(items.map((item) => [item.key, item.value]))).toEqual({
				visitors: 2,
				"total conversions": 2,
				"unique conversions": 1,
				"conversion rate": 50,
			});
		});
	});

	it("filters by a session's properties", async () => {
		const window = days("2023-12-08", "2023-12-15");
		const google = sessionId(9, "2023-12-12");
		const events = [
			...d1,
			...pageviews([
				[
					"p3",
					[["2023-12-12", google, "https://ex.com/", { $referring_domain: "www.google.com" }]],
				],
			]),
		];
		const items = await overview(events, {
			window,
			filters: {
				type: "session",
				key: "$channel_type",
				operator: "exact",
				value: ["Organic Search"],
			},
		});
		expect(items.slice(0, 3).map((item) => item.value)).toEqual([1, 1, 1]);
		const long = await overview(events, {
			window: days("2023-11-01", "2023-12-15"),
			filters: { type: "session", key: "$session_duration", operator: "gt", value: 60 },
		});
		expect(long.slice(0, 3).map((item) => item.value)).toEqual([1, 2, 1]);
	});
});

// ---------------------------------------------------------------------------
// The stats table.

type Row = Array<unknown>;

/** The table's rows as PostHog's tests write them: value, each figure's pair, fill. */
async function stats(
	events: Made[],
	given: Partial<WebStatsQuery> & { window: TimeWindow },
): Promise<{ rows: Row[]; more: boolean }> {
	const query: WebStatsQuery = { breakdown: "page", limit: 100, offset: 0, ...given };
	expect(checkDialect(webStatsQuery(query, { project: "test" }).sql)).toEqual([]);
	const { engine, done } = madeEngine(events);
	try {
		const plan = webStatsQuery(query, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
		});
		const read = readWebStats(query, (await engine.run(plan)).rows);
		const rows = read.rows.map((row) => {
			const out: Row = [row.breakdown_value, row.visitors];
			for (const field of [
				"views",
				"sessions",
				"total_conversions",
				"unique_conversions",
				"conversion_rate",
				"avg_time_on_page",
				"bounce_rate",
			] as const) {
				if (row[field] !== undefined) out.push(row[field]);
			}
			out.push(row.fill);
			return out;
		});
		return { rows, more: read.has_more };
	} finally {
		done();
	}
}

/** PostHog's `_create_pageviews`: one session of views, each with the one before's path and time, then a pageleave. */
function pageviewsOf(
	person: string,
	views: Array<{ path: string; at: string; duration?: number }>,
): Made[] {
	const session = sessionId(views[0]?.at.length ?? 1, views[0]?.at.slice(0, 10));
	const out: Made[] = [];
	let before: (typeof views)[number] | undefined;
	for (const view of views) {
		out.push({
			person,
			event: "$pageview",
			at: view.at,
			session,
			properties: {
				$pathname: view.path,
				$current_url: `http://www.example.com${view.path}`,
				$prev_pageview_pathname: before?.path ?? null,
				$prev_pageview_duration: before?.duration ?? null,
			},
		});
		before = view;
	}
	if (before) {
		out.push({
			person,
			event: "$pageleave",
			at: before.at,
			session,
			properties: {
				$pathname: before.path,
				$current_url: `http://www.example.com${before.path}`,
				$prev_pageview_pathname: before.path,
				$prev_pageview_duration: before.duration ?? null,
			},
		});
	}
	return out;
}

/** PostHog's `_create_events` for the table: `$pathname` and `$current_url` both the path. */
function paths(
	data: Array<[string, Array<[string, string, string, Record<string, unknown>?]>]>,
): Made[] {
	return data.flatMap(([person, views]) =>
		views.map(([at, session, path, properties]) => ({
			person,
			event: "$pageview",
			at,
			session,
			properties: { $pathname: path, $current_url: path, ...properties },
		})),
	);
}

describe.skipIf(!hasDuckDb())("the web stats table, as PostHog's tests have it", () => {
	const s1a = sessionId(1, "2023-12-02");
	const s1b = sessionId(2, "2023-12-13");
	const s2 = sessionId(3, "2023-12-10");
	const d2 = paths([
		[
			"p1",
			[
				["2023-12-02", s1a, "/"],
				["2023-12-03", s1a, "/login"],
				["2023-12-13", s1b, "/docs"],
			],
		],
		["p2", [["2023-12-10", s2, "/"]]],
	]);

	it("answers nothing for no events: test_no_crash_when_no_data", async () => {
		expect((await stats([], { window: days("2023-12-08", "2023-12-15") })).rows).toEqual([]);
	});

	it("counts each page's visitors and views: test_increase_in_users", async () => {
		expect((await stats(d2, { window: days("2023-12-01", "2023-12-11") })).rows).toEqual([
			["/", [2, null], [2, null], 2 / 3],
			["/login", [1, null], [1, null], 1 / 3],
		]);
	});

	it("over all time: test_all_time", async () => {
		expect((await stats(d2, { window: days("2023-11-01", "2023-12-15") })).rows).toEqual([
			["/", [2, null], [2, null], 2 / 4],
			["/docs", [1, null], [1, null], 1 / 4],
			["/login", [1, null], [1, null], 1 / 4],
		]);
	});

	it("against the period before, by when each session began: test_comparison", async () => {
		const window = days("2023-12-06", "2023-12-13");
		expect((await stats(d2, { window, previous: before(window) })).rows).toEqual([
			["/", [1, 1], [1, 1], 1 / 2],
			["/docs", [1, 0], [1, 0], 1 / 2],
			["/login", [0, 1], [0, 1], 0],
		]);
	});

	it("pages, with the share of all rows: test_limit", async () => {
		const a = sessionId(1, "2023-12-02");
		const b = sessionId(2, "2023-12-10");
		const events = paths([
			[
				"p1",
				[
					["2023-12-02", a, "/"],
					["2023-12-03", a, "/login"],
				],
			],
			["p2", [["2023-12-10", b, "/"]]],
		]);
		const window = days("2023-11-01", "2023-12-15");
		expect(await stats(events, { window, limit: 1 })).toEqual({
			rows: [["/", [2, null], [2, null], 2 / 3]],
			more: true,
		});
		expect(await stats(events, { window, limit: 2 })).toEqual({
			rows: [
				["/", [2, null], [2, null], 2 / 3],
				["/login", [1, null], [1, null], 1 / 3],
			],
			more: false,
		});
	});

	it("cleans paths, rule by rule: test_path_cleaning_filters", async () => {
		const events = paths([
			["p1", [["2023-12-02", sessionId(1, "2023-12-02"), "/cleaned/123/path/456"]]],
			["p2", [["2023-12-10", sessionId(2, "2023-12-10"), "/cleaned/123"]]],
			["p3", [["2023-12-10", sessionId(3, "2023-12-10"), "/cleaned/456"]]],
			["p4", [["2023-12-11", sessionId(4, "2023-12-11"), "/not-cleaned"]]],
			["p5", [["2023-12-11", sessionId(5, "2023-12-11"), "/thing_a"]]],
		]);
		const rows = await stats(events, {
			window: days("2023-11-01", "2023-12-15"),
			path_cleaning: [
				{ regex: "\\/cleaned\\/\\d+", alias: "/cleaned/:id" },
				{ regex: "\\/path\\/\\d+", alias: "/path/:id" },
				{ regex: "thing_a", alias: "thing_b" },
				{ regex: "thing_b", alias: "thing_c" },
			],
		});
		expect(rows.rows).toEqual([
			["/cleaned/:id", [2, null], [2, null], 2 / 5],
			["/cleaned/:id/path/:id", [1, null], [1, null], 1 / 5],
			["/not-cleaned", [1, null], [1, null], 1 / 5],
			["/thing_c", [1, null], [1, null], 1 / 5],
		]);
	});

	it("with a backreference: test_path_cleaning_with_capture_group_backreference", async () => {
		const events = paths([
			["p1", [["2023-12-02", sessionId(1, "2023-12-02"), "/item/123/detail/456"]]],
			["p2", [["2023-12-02", sessionId(2, "2023-12-02"), "/item/123/detail/789"]]],
			["p3", [["2023-12-02", sessionId(3, "2023-12-02"), "/item/999/detail/111"]]],
			["p4", [["2023-12-02", sessionId(4, "2023-12-02"), "/other/1/path"]]],
		]);
		const rows = await stats(events, {
			window: days("2023-11-01", "2023-12-15"),
			path_cleaning: [{ regex: "\\/item\\/(\\d+)\\/detail\\/\\d+", alias: "/item/\\1" }],
		});
		expect(rows.rows.map((row) => [row[0], (row[1] as number[])[0]])).toEqual([
			["/item/123", 2],
			["/item/999", 1],
			["/other/1/path", 1],
		]);
	});

	const threeViews = pageviewsOf("p1", [
		{ path: "/a", at: "2023-12-02T12:00:00" },
		{ path: "/b", at: "2023-12-02T12:00:01" },
		{ path: "/c", at: "2023-12-02T12:00:02" },
	]);
	const bouncing = [
		...threeViews,
		...pageviewsOf("p2", [
			{ path: "/a", at: "2023-12-02T12:00:00" },
			{ path: "/a", at: "2023-12-02T12:00:01" },
			{ path: "/b", at: "2023-12-02T12:00:02" },
			{ path: "/c", at: "2023-12-02T12:00:03" },
		]).map((made) => ({ ...made, session: sessionId(20, "2023-12-02") })),
		...pageviewsOf("p3", [{ path: "/a", at: "2023-12-02T12:00:00" }]).map((made) => ({
			...made,
			session: sessionId(30, "2023-12-02"),
		})),
	];
	const allTime = days("2023-11-01", "2023-12-15");

	it("bounces each entry page's sessions: test_bounce_rate_one_user", async () => {
		expect((await stats(threeViews, { window: allTime, include_bounce_rate: true })).rows).toEqual([
			["/a", [1, 0], [1, 0], [0, null], 1 / 3],
			["/b", [1, 0], [1, 0], [null, null], 1 / 3],
			["/c", [1, 0], [1, 0], [null, null], 1 / 3],
		]);
	});

	it("over people: test_bounce_rate", async () => {
		expect((await stats(bouncing, { window: allTime, include_bounce_rate: true })).rows).toEqual([
			["/a", [3, 0], [4, 0], [1 / 3, null], 3 / 7],
			["/b", [2, 0], [2, 0], [null, null], 2 / 7],
			["/c", [2, 0], [2, 0], [null, null], 2 / 7],
		]);
	});

	it("whatever the path filter: test_bounce_rate_with_property", async () => {
		const rows = await stats(bouncing, {
			window: allTime,
			include_bounce_rate: true,
			filters: { type: "event", key: "$pathname", operator: "exact", value: ["/a"] },
		});
		expect(rows.rows).toEqual([["/a", [3, 0], [4, 0], [1 / 3, null], 1]]);
	});

	it("by entry page: test_entry_bounce_rate_one_user, test_entry_bounce_rate", async () => {
		expect(
			(
				await stats(threeViews, {
					window: allTime,
					breakdown: "initial_page",
					include_bounce_rate: true,
				})
			).rows,
		).toEqual([["/a", [1, null], [3, null], [0, null], 1]]);
		expect(
			(
				await stats(bouncing, {
					window: allTime,
					breakdown: "initial_page",
					include_bounce_rate: true,
				})
			).rows,
		).toEqual([["/a", [3, null], [8, null], [1 / 3, null], 1]]);
		const filtered = await stats(bouncing, {
			window: allTime,
			breakdown: "initial_page",
			include_bounce_rate: true,
			filters: { type: "event", key: "$pathname", operator: "exact", value: ["/a"] },
		});
		expect(filtered.rows).toEqual([["/a", [3, null], [4, null], [1 / 3, null], 1]]);
	});

	it("with several paths filtered: test_bounce_rate_with_multiple_pathname_filters", async () => {
		const events = [
			...pageviewsOf("user1", [
				{ path: "/onboarding/portfolio-selection", at: "2023-12-02T12:00:00" },
				{ path: "/", at: "2023-12-02T12:00:30" },
			]),
			...pageviewsOf("user2", [{ path: "/", at: "2023-12-02T12:00:00" }]).map((m) => ({
				...m,
				session: sessionId(2, "2023-12-02"),
			})),
			...pageviewsOf("user3", [
				{ path: "/onboarding/portfolio-selection", at: "2023-12-02T12:00:00" },
			]).map((m) => ({
				...m,
				session: sessionId(3, "2023-12-02"),
			})),
			...pageviewsOf("user4", [
				{ path: "/onboarding/goals", at: "2023-12-02T12:00:30" },
				{ path: "/onboarding/funding", at: "2023-12-02T12:01:00" },
			]).map((m) => ({ ...m, session: sessionId(4, "2023-12-02") })),
		];
		const rows = await stats(events, {
			window: allTime,
			include_bounce_rate: true,
			filters: {
				type: "event",
				key: "$pathname",
				operator: "exact",
				value: ["/onboarding/portfolio-selection", "/"],
			},
		});
		const bounce = Object.fromEntries(rows.rows.map((row) => [row[0], (row[3] as number[])[0]]));
		expect(bounce).toEqual({ "/onboarding/portfolio-selection": 0.5, "/": 1 });
	});

	it("orders by bounce rate, ties in the same direction: test_sorting_by_bounce_rate", async () => {
		const events = [
			...pageviewsOf("p1", [{ path: "/path1", at: "2023-12-02T12:00:00" }]),
			...pageviewsOf("p2", [
				{ path: "/path2", at: "2023-12-02T12:00:00" },
				{ path: "/path2", at: "2023-12-02T12:00:01" },
			]).map((m) => ({ ...m, session: sessionId(2, "2023-12-02") })),
			...pageviewsOf("p3", [
				{ path: "/path3", at: "2023-12-02T12:00:00" },
				{ path: "/path3", at: "2023-12-02T12:00:01" },
				{ path: "/path3", at: "2023-12-02T12:00:02" },
			]).map((m) => ({ ...m, session: sessionId(3, "2023-12-02") })),
		];
		for (const [direction, order] of [
			["ASC", ["/path2", "/path3", "/path1"]],
			["DESC", ["/path1", "/path3", "/path2"]],
		] as const) {
			const rows = await stats(events, {
				window: allTime,
				include_bounce_rate: true,
				order_by: { field: "bounce_rate", direction },
			});
			expect(rows.rows.map((row) => row[0])).toEqual(order);
		}
	});

	it("times each page as PostHog's p90: test_avg_time_on_page_one_user, test_time_on_page_caps_at_24_hours", async () => {
		const durations = (list: number[]) =>
			pageviewsOf(
				"p1",
				list.map((duration, i) => ({
					path: "/a",
					at: `2023-12-02T12:00:${String(i * 10).padStart(2, "0")}`,
					duration,
				})),
			);
		expect(
			(await stats(durations([10, 5, 30, 60]), { window: allTime, include_avg_time_on_page: true }))
				.rows,
		).toEqual([["/a", [1, 0], [4, 0], [51, 0], [0, 0], 1]]);
		const capped = await stats(durations([60, 100_000, 120]), {
			window: allTime,
			include_avg_time_on_page: true,
		});
		// The p90 of 60, 86,400 (the cap) and 120: 120 + 0.8 × (86,400 − 120).
		expect(capped.rows).toEqual([["/a", [1, 0], [3, 0], [69_144, 0], [0, 0], 1]]);
	});

	it("times each period apart: test_avg_time_can_compare", async () => {
		const events = [
			...pageviewsOf("p1", [{ path: "/a", at: "2023-12-03", duration: 30 }]),
			...pageviewsOf("p2", [{ path: "/a", at: "2023-12-13", duration: 120 }]).map((m) => ({
				...m,
				session: sessionId(2, "2023-12-13"),
			})),
		];
		const window = days("2023-12-06", "2023-12-13");
		expect(
			(await stats(events, { window, previous: before(window), include_avg_time_on_page: true }))
				.rows,
		).toEqual([["/a", [1, 1], [1, 1], [120, 30], [1, 1], 1]]);
	});

	it("joins source, medium and campaign: test_source_medium_campaign", async () => {
		const events: Made[] = [
			{
				person: "d1",
				event: "$pageview",
				at: "2024-06-26",
				session: sessionId(1, "2024-06-26"),
				properties: { utm_source: "google", $referring_domain: "google.com" },
			},
			{
				person: "d2",
				event: "$pageview",
				at: "2024-06-26",
				session: sessionId(2, "2024-06-26"),
				properties: { $referring_domain: "news.ycombinator.com", utm_medium: "referral" },
			},
		];
		expect(
			(
				await stats(events, {
					window: days("2024-06-01", "2024-06-27"),
					breakdown: "initial_utm_source_medium_campaign",
				})
			).rows,
		).toEqual([
			["google / (none) / (none)", [1, null], [1, null], 1 / 2],
			["referrer:news.ycombinator.com / referral / (none)", [1, null], [1, null], 1 / 2],
		]);
	});

	const tagged: Made[] = [
		{
			person: "d1",
			event: "$pageview",
			at: "2024-06-26",
			session: sessionId(1, "2024-06-26"),
			properties: { utm_source: "google" },
		},
		{ person: "d2", event: "$pageview", at: "2024-06-26", session: sessionId(2, "2024-06-26") },
	];
	it("keeps the null value: test_null_in_utm_tags", async () => {
		expect(
			(
				await stats(tagged, {
					window: days("2024-06-01", "2024-06-27"),
					breakdown: "initial_utm_source",
				})
			).rows,
		).toEqual([
			["google", [1, null], [1, null], 1 / 2],
			[null, [1, null], [1, null], 1 / 2],
		]);
	});

	it("filters what is not set: test_is_not_set_filter", async () => {
		const rows = await stats(tagged, {
			window: days("2024-06-01", "2024-06-27"),
			breakdown: "initial_utm_source",
			filters: { type: "event", key: "utm_source", operator: "is_not_set" },
		});
		expect(rows.rows).toEqual([[null, [1, null], [1, null], 1]]);
	});

	it("counts a person once, however many sessions: test_same_user_multiple_sessions", async () => {
		const events: Made[] = [1, 2].map((n) => ({
			person: "d1",
			event: "$pageview",
			at: "2024-07-30",
			session: sessionId(n, "2024-07-30"),
			properties: { utm_source: "google", $pathname: "/path" },
		}));
		const window = days("2024-07-01", "2024-07-31");
		expect((await stats(events, { window, breakdown: "initial_utm_source" })).rows).toEqual([
			["google", [1, null], [2, null], 1],
		]);
		expect((await stats(events, { window })).rows).toEqual([["/path", [1, null], [2, null], 1]]);
		expect((await stats(events, { window, include_bounce_rate: true })).rows).toEqual([
			["/path", [1, 0], [2, 0], [null, null], 1],
		]);
	});

	it("counts events in no session by page, not by session: test_no_session_id", async () => {
		const events: Made[] = [
			{
				person: "d1",
				event: "$pageview",
				at: "2024-07-30",
				properties: { utm_source: "google", $pathname: "/path" },
			},
		];
		const window = days("2024-07-01", "2024-07-31");
		expect((await stats(events, { window, breakdown: "initial_channel_type" })).rows).toEqual([]);
		expect((await stats(events, { window, breakdown: "initial_page" })).rows).toEqual([]);
		expect((await stats(events, { window })).rows).toEqual([["/path", [1, null], [1, null], 1]]);
	});

	it("by time zone, in hours: test_timezone_filter_general", async () => {
		const events: Made[] = [0, -330, 240, 180].flatMap((offset, idx) => [
			{
				person: String(offset),
				event: "$pageview",
				at: "2024-07-14",
				session: sessionId(idx + 1, "2024-07-14"),
				properties: { $pathname: "/path/landing", $timezone_offset: offset },
			},
			...Array.from({ length: idx + 1 }, (_, i): Made => ({
				person: String(offset),
				event: "$pageview",
				at: "2024-07-16",
				session: sessionId(idx + 11, "2024-07-16"),
				properties: { $pathname: `/path${i}`, $timezone_offset: offset },
			})),
		]);
		expect(
			(await stats(events, { window: days("2024-07-15", "2024-07-20"), breakdown: "timezone" }))
				.rows,
		).toEqual([
			[-3, [1, null], [4, null], 1 / 4],
			[-4, [1, null], [3, null], 1 / 4],
			[5.5, [1, null], [2, null], 1 / 4],
			[0, [1, null], [1, null], 1 / 4],
		]);
	});

	it("by language, named with its commonest region: test_language_filter", async () => {
		const at = (person: string, session: number, path: string, language: string): Made => ({
			person,
			event: "$pageview",
			at: "2024-07-30",
			session: sessionId(session, "2024-07-30"),
			properties: { $pathname: path, $browser_language: language },
		});
		const events = [
			at("d1", 1, "/path1", "en-US"),
			at("d1", 1, "/path2", "en-US"),
			at("d1", 1, "/path3", "en-GB"),
			at("d2", 2, "/path2", "pt-BR"),
			at("d2", 2, "/path3", "pt-BR"),
			at("d2", 2, "/path4", "nl"),
		];
		// PostHog asserts the languages alone, its `topK` being a sketch; this, every row.
		expect(
			(await stats(events, { window: days("2024-07-01", "2024-07-31"), breakdown: "language" }))
				.rows,
		).toEqual([
			["en-US", [1, null], [3, null], null],
			["pt-BR", [1, null], [2, null], null],
			["nl-", [1, null], [1, null], null],
		]);
	});

	describe("conversion goals", () => {
		const foo = "https://www.example.com/foo";
		const bar = "https://www.example.com/bar";
		const visitedFoo = {
			event: "$pageview",
			filters: { type: "event", key: "$current_url", operator: "regex", value: [foo] as string[] },
		} as const;

		it("with none converted: test_conversion_goal_no_conversions", async () => {
			const events = paths([["p1", [["2023-12-01", sessionId(1, "2023-12-01"), foo]]]]);
			const rows = await stats(events, {
				window: days("2023-12-01", "2023-12-03"),
				goal: { ...visitedFoo, filters: { ...visitedFoo.filters, value: [bar] } },
			});
			expect(rows.rows).toEqual([[foo, [1, null], [0, null], [0, null], [0, null], null]]);
		});

		it("by page: test_conversion_rate", async () => {
			const a = sessionId(1, "2023-12-01");
			const b = sessionId(2, "2023-12-01");
			const c = sessionId(3, "2023-12-01");
			const events = paths([
				[
					"p1",
					[
						["2023-12-01", a, foo],
						["2023-12-01", a, foo],
					],
				],
				[
					"p2",
					[
						["2023-12-01", b, foo],
						["2023-12-01", b, bar],
					],
				],
				["p3", [["2023-12-01", c, bar]]],
			]);
			expect(
				(await stats(events, { window: days("2023-12-01", "2023-12-03"), goal: visitedFoo })).rows,
			).toEqual([
				[foo, [2, null], [3, null], [2, null], [1, null], 1],
				[bar, [2, null], [0, null], [0, null], [0, null], 0],
			]);
		});

		it("by channel, and the traffic's own figures: test_goal_properties_preserve_visitors_and_deduplicate_customers", async () => {
			const a = sessionId(1, "2023-12-01");
			const b = sessionId(2, "2023-12-02");
			const events: Made[] = [
				...pageviews([
					["p1", [["2023-12-01", a, "https://example.com"]]],
					["p2", [["2023-12-02", b, "https://example.com"]]],
				]),
				...pageviews(
					[
						[
							"p1",
							[
								["2023-12-01", a, null, { plan: "paid" }],
								["2023-12-01", a, null, { plan: "paid" }],
							],
						],
						["p2", [["2023-12-02", b, null, { plan: "free" }]]],
						...[0, 1, 2].map(
							(i): [string, Array<[string, string, null, Record<string, unknown>]>] => [
								`goal_only_${i}`,
								[["2023-12-02", sessionId(10 + i, "2023-12-02"), null, { plan: "paid" }]],
							],
						),
					],
					"customer_created",
				),
			];
			const goal: WebGoal = {
				event: "customer_created",
				filters: { type: "event", key: "plan", operator: "exact", value: ["paid"] },
			};
			const window = days("2023-12-01", "2023-12-03");
			const traffic = await stats(events, {
				window,
				breakdown: "initial_channel_type",
				goal,
				include_traffic_metrics: true,
			});
			// Visitors, views, sessions, total and unique conversions, and the rate.
			const [row] = traffic.rows;
			expect([row?.[1], row?.[2], row?.[3], row?.[5], row?.[6]]).toEqual([
				[2, null],
				[2, null],
				[2, null],
				[4, null],
				[2, null],
			]);
			const plain = await stats(events, { window, breakdown: "initial_channel_type", goal });
			const [first] = plain.rows;
			expect([first?.[1], first?.[3], first?.[4]]).toEqual([
				[5, null],
				[4, null],
				[0.8, null],
			]);
		});
	});

	it("joins host and path where asked: test_include_host_concatenates_host_and_path", async () => {
		const at = (n: number) => sessionId(n, `2023-12-0${n + 1}`);
		const events = paths([
			[
				"p1",
				[
					[
						"2023-12-02 10:00:00",
						at(1),
						"/landing",
						{ $host: "example.com", $current_url: "https://example.com/landing" },
					],
					[
						"2023-12-02 10:01:00",
						at(1),
						"/features",
						{ $host: "example.com", $current_url: "https://example.com/features" },
					],
				],
			],
			[
				"p2",
				[
					[
						"2023-12-03 10:00:00",
						at(2),
						"/landing",
						{
							$host: "subdomain.example.com",
							$current_url: "https://subdomain.example.com/landing",
						},
					],
					[
						"2023-12-03 10:01:00",
						at(2),
						"/pricing",
						{
							$host: "subdomain.example.com",
							$current_url: "https://subdomain.example.com/pricing",
						},
					],
				],
			],
			[
				"p3",
				[
					[
						"2023-12-04 10:00:00",
						at(3),
						"/pricing",
						{ $host: "example.com", $current_url: "https://example.com/pricing" },
					],
				],
			],
		]);
		const values = async (breakdown: WebStatsQuery["breakdown"], include_host: boolean) =>
			(await stats(events, { window: allTime, breakdown, include_host })).rows
				.map((row) => row[0])
				.sort();
		expect(await values("page", true)).toEqual([
			"example.com/features",
			"example.com/landing",
			"example.com/pricing",
			"subdomain.example.com/landing",
			"subdomain.example.com/pricing",
		]);
		expect(await values("initial_page", true)).toEqual([
			"example.com/landing",
			"example.com/pricing",
			"subdomain.example.com/landing",
		]);
		expect(await values("exit_page", true)).toEqual([
			"example.com/features",
			"example.com/pricing",
			"subdomain.example.com/pricing",
		]);
		expect(await values("page", false)).toContain("/landing");
	});

	it("by channel type: test_breakdown_channel_type_doesnt_throw", async () => {
		expect(
			(
				await stats(d2, {
					window: days("2023-12-01", "2023-12-03"),
					breakdown: "initial_channel_type",
				})
			).rows,
		).toEqual([["Unknown", [1, null], [2, null], 1]]);
	});
});

// ---------------------------------------------------------------------------
// The web analytics graph: a trend whose math is of sessions.

describe.skipIf(!hasDuckDb())("a trend of a session property", () => {
	const s1a = sessionId(1, "2023-12-02");
	const s1b = sessionId(2, "2023-12-12");
	const s2 = sessionId(3, "2023-12-11");
	const events: Made[] = [
		...pageviews([
			[
				"p1",
				[
					["2023-12-02", s1a],
					["2023-12-03", s1a],
					["2023-12-12", s1b],
				],
			],
			["p2", [["2023-12-11", s2]]],
		]),
		// Sessionless: one group of its own, its duration 0, as PostHog's join leaves it.
		{ person: "p3", event: "$pageview", at: "2023-12-12T06:00:00" },
	];

	async function trend(key: string): Promise<{ values: number[]; total: number | null }> {
		const query: TrendQuery = {
			window: days("2023-12-01", "2023-12-13"),
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			series: [{ event: "$pageview", math: "avg", property: { type: "session", key } }],
		};
		expect(checkDialect(trendQuery(query, { project: "test" }).sql)).toEqual([]);
		const { engine, done } = madeEngine(events);
		try {
			const plan = trendQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
			});
			const [line] = readTrend(query, (await engine.run(plan)).rows).lines;
			return { values: line?.values ?? [], total: line?.total ?? null };
		} finally {
			done();
		}
	}

	it("averages each session once a period, and once over the window", async () => {
		const duration = await trend("$session_duration");
		// 12-02 and 12-03: the session spanning both, a day long. 12-11: one of
		// none. 12-12: one of none, and the sessionless group's 0.
		expect(duration.values.slice(1, 3)).toEqual([86_400, 86_400]);
		expect(duration.values.slice(10, 12)).toEqual([0, 0]);
		expect(duration.total).toBe(86_400 / 4);
		const bounce = await trend("$is_bounce");
		expect(bounce.values.slice(1, 3)).toEqual([0, 0]);
		expect(bounce.values.slice(10, 12)).toEqual([1, 1]);
		expect(bounce.total).toBeCloseTo(2 / 3, 9);
	});
});

describe("the frustration metrics' SQL", () => {
	const window = { from: new Date("2024-01-08T00:00:00Z"), to: new Date("2024-01-15T00:00:00Z") };
	const previous = { from: new Date("2024-01-01T00:00:00Z"), to: new Date("2024-01-08T00:00:00Z") };
	it.each([
		["alone", {}],
		["against the period before", { previous }],
		[
			"cleaned and filtered by a session",
			{
				path_cleaning: [{ regex: "\\/user\\/\\d+", alias: "/user/:id" }],
				filters: {
					type: "session" as const,
					key: "$channel_type",
					operator: "exact" as const,
					value: ["Direct"],
				},
			},
		],
	])("is SQL Basin SQL runs: %s", (_name, extra) => {
		const query: WebStatsQuery = {
			breakdown: "frustration_metrics",
			window,
			limit: 10,
			offset: 0,
			...extra,
		};
		const plan = webStatsQuery(query, { project: "test" });
		expect(checkDialect(plan.sql)).toEqual([]);
		// Only the three events are read, besides a comparison's sessions.
		expect(plan.scans?.find((scan) => scan.names)?.names).toEqual([
			"$rageclick",
			"$dead_click",
			"$exception",
		]);
	});
});
