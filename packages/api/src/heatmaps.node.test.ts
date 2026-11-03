/**
 * Heatmaps (API.md §5.17), held to PostHog's `test_heatmaps_api.py` at
 * `6e7cc9f`: its `_create_heatmap_event` rows, stored as its helper stores
 * them, each coordinate over 16 by Python's `round`, and its requests asked
 * as `heatmap`, `scroll_depth` and `heatmap_events` questions. Its capture
 * allowlist's cases are left out with the allowlist (§5.17), and so is its
 * check of another team's rows, which a deployment of one project has not.
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG, pythonRound } from "@plovent/query";
import { type Made, type MadeHeatmap, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

interface Options {
	events?: Made[];
	settings?: Json;
	/** PostHog's tests' frozen clock: 2025-03-31 unless said. */
	now?: string;
}

/** Asks the API a question of these rows. */
async function ask(
	rows: MadeHeatmap[],
	question: Json,
	options: Options = {},
): Promise<{ status: number; body: Json }> {
	const { engine, done } = madeEngine(options.events ?? [], [], [], rows);
	cleanups.push(done);
	const flags = new MemoryFlagStore();
	const now = Date.parse(options.now ?? "2025-03-31T00:00:00Z");
	// PostHog's queries leave test accounts in unless asked, as its tests' project does here (§5.16).
	await flags.changeProjectSettings(
		{ test_account_filters_default_checked: false, ...options.settings },
		now,
	);
	const response = await handleApi(
		new Request("https://example.com/v0/query", {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify(question),
		}),
		ENV,
		{
			tokens: new MemoryTokenStore(),
			flags,
			now: () => now,
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		},
	);
	if (!response) throw new Error("not an API path");
	return { status: response.status, body: (await response.json()) as Json };
}

interface Point {
	count: number;
	pointer_y: number;
	pointer_relative_x: number | null;
	pointer_target_fixed: boolean;
}

interface HeatmapResults {
	rows: Point[];
	fold: Json;
	has_more: boolean;
}

async function heatmap(rows: MadeHeatmap[], question: Json = {}, options: Options = {}) {
	const answer = await ask(rows, { kind: "heatmap", ...question }, options);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body.results as HeatmapResults;
}

/** PostHog's `_assert_heatmap_single_result_count`. */
async function single(rows: MadeHeatmap[], question: Json, count: number, options: Options = {}) {
	const got = await heatmap(rows, question, options);
	expect(got.rows).toHaveLength(1);
	expect(got.rows[0]?.count).toBe(count);
}

/** PostHog's `_create_heatmap_event`, its defaults, its rows as its helper stores them. */
function point(
	session: string,
	type: string,
	at = "2023-03-08T09:00:00",
	given: {
		viewport_width?: number;
		viewport_height?: number;
		x?: number;
		y?: number;
		current_url?: string;
		distinct_id?: string;
		pointer_target_fixed?: boolean;
	} = {},
): MadeHeatmap {
	return {
		session_id: session,
		distinct_id: given.distinct_id ?? "user_distinct_id",
		at,
		x: pythonRound((given.x ?? 10) / 16),
		y: pythonRound((given.y ?? 20) / 16),
		scale_factor: 16,
		viewport_width: pythonRound((given.viewport_width ?? 100) / 16),
		viewport_height: pythonRound((given.viewport_height ?? 100) / 16),
		pointer_target_fixed: given.pointer_target_fixed ?? true,
		current_url: given.current_url ?? "http://posthog.com",
		type,
	};
}

/** PostHog's `create_event`: an event in a session, `$pageview` unless said. */
const event = (session: string, at: string, properties: Json, name = "$pageview"): Made => ({
	person: "12345",
	event: name,
	at,
	session,
	properties,
});

const result = (relative_x: number, count: number): Point => ({
	count,
	pointer_relative_x: relative_x,
	pointer_target_fixed: true,
	pointer_y: 16,
});

const byX = (rows: Point[]) =>
	[...rows].sort((a, b) => (a.pointer_relative_x ?? 0) - (b.pointer_relative_x ?? 0));

describe.skipIf(!hasDuckDb())("a heatmap, as PostHog's heatmaps API answers", () => {
	it("is empty, and so is its fold: test_can_get_empty_response", async () => {
		expect(await heatmap([], { window: { from: "2024-05-03" } })).toEqual({
			rows: [],
			fold: {
				total_count: 0,
				below_fold_count: 0,
				pct_below_fold: 0,
				median_viewport_height: null,
			},
			has_more: false,
		});
	});

	it("counts every point in the window: test_can_get_all_data_response", async () => {
		await single(
			[point("session_1", "click"), point("session_2", "click")],
			{ window: { from: "2023-03-08" } },
			2,
		);
	});

	it("says how many unfixed points were below the fold: test_returns_below_the_fold_summary", async () => {
		const rows = [
			point("s1", "click", undefined, {
				viewport_height: 640,
				y: 320,
				pointer_target_fixed: false,
			}),
			point("s2", "click", undefined, {
				viewport_height: 640,
				y: 960,
				pointer_target_fixed: false,
			}),
			point("s3", "click", undefined, {
				viewport_height: 640,
				y: 1280,
				pointer_target_fixed: false,
			}),
			point("s4", "click", undefined, { viewport_height: 640, y: 960, pointer_target_fixed: true }),
		];
		expect((await heatmap(rows, { window: { from: "2023-03-08" }, type: "click" })).fold).toEqual({
			total_count: 3,
			below_fold_count: 2,
			pct_below_fold: 66.7,
			median_viewport_height: 640,
		});
	});

	it("reads from the start of its first day: test_can_get_filter_by_date_from", async () => {
		const rows = [
			point("session_1", "click", "2023-03-07T07:00:00"),
			point("session_2", "click", "2023-03-08T08:00:00"),
		];
		await single(rows, { window: { from: "2023-03-08" } }, 1);
	});

	it("reads days, relative ones too: test_can_get_filter_by_relative_date", async () => {
		const rows = [
			point("session_1", "click", "2023-03-07T07:00:00"),
			point("session_2", "click", "2023-03-08T08:00:00"),
		];
		const now = { now: "2023-03-15T09:00:00Z" };
		await single(rows, { window: { from: "-7d", to: "-1d" } }, 1, now);
		expect((await heatmap(rows, { window: { from: "dStart", to: "dEnd" } }, now)).rows).toEqual([]);
	});

	it("reads one kind of point: test_can_get_filter_by_click", async () => {
		const rows = [
			point("session_1", "click", "2023-03-08T07:00:00"),
			point("session_2", "rageclick", "2023-03-08T08:00:00"),
			point("session_2", "rageclick", "2023-03-08T08:01:00"),
		];
		await single(rows, { window: { from: "2023-03-08" }, type: "click" }, 1);
		await single(rows, { window: { from: "2023-03-08" }, type: "rageclick" }, 2);
	});

	it.each([
		["default_returns_all", undefined, undefined, [3, 2, 1], false],
		["limit_zero_is_unbounded", 0, undefined, [3, 2, 1], false],
		["limit_truncates_hottest_first", 2, undefined, [3, 2], true],
		["limit_equal_to_total", 3, undefined, [3, 2, 1], false],
		["offset_pages_into_cooler_points", 2, 1, [2, 1], false],
		["offset_past_end_returns_empty", 2, 5, [], false],
	] as const)(
		"pages hottest first: test_limit_and_offset_page_hottest_first, %s",
		async (_name, limit, offset, counts, more) => {
			const rows = [
				point("s3", "click", "2023-03-08T08:00:00", { x: 80 }),
				...[1, 2].map(() => point("s2", "click", "2023-03-08T08:00:00", { x: 48 })),
				...[1, 2, 3].map(() => point("s1", "click", "2023-03-08T08:00:00", { x: 16 })),
			];
			const got = await heatmap(rows, {
				window: { from: "2023-03-08" },
				type: "click",
				...(limit === undefined ? {} : { limit }),
				...(offset === undefined ? {} : { offset }),
			});
			expect(got.rows.map((row) => row.count)).toEqual(counts);
			expect(got.has_more).toBe(more);
		},
	);

	it("reads a page, trailing slashes aside: test_can_filter_by_exact_url", async () => {
		const rows = [
			point("session_1", "rageclick", "2023-03-08T08:00:00", { current_url: "http://example.com" }),
			point("session_2", "rageclick", "2023-03-08T08:01:00", {
				current_url: "http://example.com/about",
			}),
			point("session_3", "rageclick", "2023-03-08T08:01:00", {
				current_url: "http://example.com/about",
			}),
		];
		const asked = (url_exact: string) => ({
			window: { from: "2023-03-08" },
			url_exact,
			type: "rageclick",
		});
		await single(rows, asked("http://example.com"), 1);
		await single(rows, asked("http://example.com/about"), 2);
	});

	it.each([
		["http://example.com", "http://example.com"],
		["http://example.com", "http://example.com/"],
		["http://example.com/", "http://example.com"],
		["http://example.com/", "http://example.com/"],
	])("test_url_exact_normalizes_trailing_slash: %s for %s", async (asked, stored) => {
		await single(
			[point("session_1", "click", "2023-03-08T08:00:00", { current_url: stored })],
			{ window: { from: "2023-03-08" }, url_exact: asked, type: "click" },
			1,
		);
	});

	it("anchors a pattern's end: test_can_filter_by_url_pattern_where_end_is_anchored", async () => {
		const rows = [
			point("session_2", "rageclick", "2023-03-08T08:01:00", { current_url: "http://example.com" }),
			point("session_1", "rageclick", "2023-03-08T08:00:00", {
				current_url: "http://example.com/",
			}),
		];
		await single(
			rows,
			{ window: { from: "2023-03-08" }, url_pattern: "http://example.com", type: "rageclick" },
			1,
		);
	});

	describe("pages by a pattern: test_can_filter_by_url_pattern", () => {
		const rows = [
			point("session_2", "rageclick", "2023-03-08T08:01:00", {
				current_url: "http://example.com/",
			}),
			point("session_1", "rageclick", "2023-03-08T08:00:00", {
				current_url: "http://example.com/products/12345/reviews/4567",
			}),
			point("session_1", "rageclick", "2023-03-08T08:00:00", {
				current_url: "http://example.com/products/3456/reviews/defg",
			}),
			point("session_1", "rageclick", "2023-03-08T08:00:00", {
				current_url: "http://example.com/products/3456/reviews/",
			}),
			point("session_3", "rageclick", "2023-03-08T08:01:00", {
				current_url: "http://example.com/products/12345/parts/abcd",
			}),
			point("session_3", "rageclick", "2023-03-08T08:01:00", {
				current_url: "http://example.com/products/3456/parts/abcd",
			}),
		];
		const asked = (url_pattern: string) => ({
			window: { from: "2023-03-08" },
			url_pattern,
			type: "rageclick",
		});

		it("matches nothing without its trailing slash", async () => {
			expect((await heatmap(rows, asked("http://example.com"))).rows).toEqual([]);
		});

		it.each([
			["http://example.com*", 6],
			["http://example.com/products*", 5],
			["http://example.com/products/1*", 2],
			["http://example.com/products/*/reviews/*", 2],
			["http://example.com/products/*/parts/*", 2],
			["http://example.com/products/1*/parts/*", 1],
			["http\\:\\/\\/example\\.com\\/products\\/*\\/parts\\/*", 2],
			["^http\\:\\/\\/example\\.com\\/?(\\?.*)?(#.*)?$", 1],
		])("%s", async (pattern, count) => {
			await single(rows, asked(pattern), count);
		});
	});

	it.each([
		[
			"min_150",
			{ viewport_width_min: 150 },
			[result(0.08, 1), result(0.09, 1), result(0.1, 2), result(0.11, 2)],
		],
		["min_161", { viewport_width_min: 161 }, [result(0.08, 1), result(0.09, 1), result(0.1, 2)]],
		["min_177", { viewport_width_min: 177 }, [result(0.08, 1), result(0.09, 1)]],
		["min_201", { viewport_width_min: 201 }, []],
		[
			"min_161_and_max_192",
			{ viewport_width_min: 161, viewport_width_max: 192 },
			[result(0.08, 1), result(0.09, 1), result(0.1, 2)],
		],
	])(
		"reads the viewports asked: test_can_filter_by_viewport, %s",
		async (_name, viewport, want) => {
			const rows = [
				point("session_1", "click", "2023-03-08T08:00:00", { viewport_width: 150 }),
				point("session_2", "click", "2023-03-08T08:00:00", { viewport_width: 151 }),
				point("session_3", "click", "2023-03-08T08:01:00", { viewport_width: 152 }),
				point("session_4", "click", "2023-03-08T08:01:00", { viewport_width: 161 }),
				point("session_3", "click", "2023-03-08T08:01:00", { viewport_width: 177 }),
				point("session_3", "click", "2023-03-08T08:01:00", { viewport_width: 193 }),
			];
			expect(
				byX((await heatmap(rows, { window: { from: "2023-03-08" }, ...viewport })).rows),
			).toEqual(want);
		},
	);

	const HOST_TEST = {
		test_account_filters: [
			{ key: "$host", value: "127.0.0.1", operator: "not_icontains", type: "event" },
		],
	};

	it("leaves out test accounts' sessions: test_can_filter_by_test_accounts", async () => {
		const rows = [
			point("session_1", "click", "2023-03-08T08:00:00", { x: 5, y: 10 }),
			point("session_2", "click", "2023-03-08T08:00:00", { x: 5, y: 10 }),
			point("session_3", "click", "2023-03-08T08:01:00", { x: 100, y: 10 }),
		];
		const events = [
			event("session_1", "2023-03-08T08:00:00", { $host: "127.0.0.1" }),
			event("session_2", "2023-03-08T08:00:00", { $host: "127.0.0.1" }),
			event("session_3", "2023-03-08T08:01:00", { $host: "posthog.com" }),
		];
		const options = { events, settings: HOST_TEST };
		expect(
			byX(
				(
					await heatmap(
						rows,
						{ window: { from: "2023-03-08" }, filter_test_accounts: true },
						options,
					)
				).rows,
			),
		).toEqual([result(1, 1)]);
		expect(byX((await heatmap(rows, { window: { from: "2023-03-08" } }, options)).rows)).toEqual([
			result(0, 2),
			result(1, 1),
		]);
	});

	it.each([
		["explicit_same_day", { from: "2023-03-08", to: "2023-03-08" }],
		["relative_today", { from: "dStart" }],
		["relative_today_start_end", { from: "dStart", to: "dEnd" }],
	])(
		"reads test accounts over one day: test_filter_test_accounts_returns_data_for_single_day_range, %s",
		async (_name, window) => {
			const got = await heatmap(
				[point("session_1", "click", "2023-03-08T09:00:00", { x: 5, y: 10 })],
				{ window, filter_test_accounts: true },
				{
					now: "2023-03-08T13:00:00Z",
					settings: HOST_TEST,
					events: [event("session_1", "2023-03-08T09:00:00", { $host: "posthog.com" })],
				},
			);
			expect(got.rows).toEqual([result(0, 1)]);
		},
	);

	it("counts points, or the people behind them: test_can_get_count_by_aggregation", async () => {
		const rows = [
			point("session_1", "click", undefined, { distinct_id: "12345" }),
			point("session_2", "click", undefined, { distinct_id: "12345" }),
			point("session_3", "click", undefined, { distinct_id: "54321" }),
		];
		await single(rows, { window: { from: "2023-03-08" } }, 3);
		await single(rows, { window: { from: "2023-03-08" }, aggregation: "unique_visitors" }, 2);
	});

	it("leaves out the origin's cell unless asked: test_hide_zero_coordinates_*", async () => {
		const rows = [
			point("session_1", "click", undefined, { x: 0, y: 0 }),
			point("session_2", "click"),
		];
		await single(rows, { window: { from: "2023-03-08" }, hide_zero_coordinates: true }, 1);
		await single(rows, { window: { from: "2023-03-08" } }, 1);
		expect(
			(await heatmap(rows, { window: { from: "2023-03-08" }, hide_zero_coordinates: false })).rows,
		).toHaveLength(2);
	});

	describe("by the events of their sessions, as PostHog's event filter", () => {
		const THREE = [
			point("session_1", "click", "2023-03-08T09:00:00", { x: 5, y: 10 }),
			point("session_2", "click", "2023-03-08T09:00:00", { x: 50, y: 10 }),
			point("session_3", "click", "2023-03-08T09:00:00", { x: 100, y: 10 }),
		];
		const xs = async (question: Json, events: Made[]) =>
			(await heatmap(THREE, { window: { from: "2023-03-08" }, ...question }, { events })).rows
				.map((row) => row.pointer_relative_x)
				.sort();

		it("each of them: test_event_filter_narrows_to_sessions_containing_every_selected_event", async () => {
			const events = [
				event("session_1", "2023-03-08T09:00:00", {}, "purchase"),
				event("session_1", "2023-03-08T09:00:00", {}, "signed_up"),
				event("session_2", "2023-03-08T09:00:00", {}, "purchase"),
				event("session_3", "2023-03-08T09:00:00", {}, "signed_up"),
			];
			expect(await xs({ events: [{ event: "purchase" }] }, events)).toEqual([0, 0.5]);
			expect(await xs({ events: [{ event: "purchase" }, { event: "signed_up" }] }, events)).toEqual(
				[0],
			);
		});

		it("with its own properties: test_event_filter_applies_the_property_filters_carried_by_an_event", async () => {
			const events = [
				event("session_1", "2023-03-08T09:00:00", { plan: "pro" }, "purchase"),
				event("session_2", "2023-03-08T09:00:00", { plan: "free" }, "purchase"),
			];
			const filters = [{ key: "plan", value: "pro", operator: "exact", type: "event" }];
			expect(await xs({ events: [{ event: "purchase", filters }] }, events)).toEqual([0]);
		});

		it("a day before the window: test_event_filter_keeps_a_session_whose_event_landed_before_the_window", async () => {
			const got = await heatmap(
				[point("session_1", "click", "2023-03-08T00:30:00", { x: 5, y: 10 })],
				{ window: { from: "2023-03-08" }, events: [{ event: "purchase" }] },
				{ events: [event("session_1", "2023-03-07T23:50:00", {}, "purchase")] },
			);
			expect(got.rows.map((row) => row.pointer_relative_x)).toEqual([0]);
		});

		it("refuses a filter of another kind than an event's or an element's", async () => {
			const refused = await ask(THREE, {
				kind: "heatmap",
				events: [{ event: "purchase", filters: [{ type: "person", key: "email", value: "a" }] }],
			});
			expect(refused.status).toBe(400);
			expect(refused.body).toMatchObject({ attr: "events[0].filters" });
		});
	});
});

describe.skipIf(!hasDuckDb())("scroll depth, as PostHog's heatmaps API answers it", () => {
	const scroll = async (rows: MadeHeatmap[], question: Json = {}) => {
		const answer = await ask(rows, { kind: "scroll_depth", ...question });
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return (answer.body.results as { rows: Json[] }).rows;
	};
	const depth = (session: string, at: string, y: number, distinct_id?: string) =>
		point(session, "scrolldepth", at, {
			y,
			viewport_height: 1000,
			...(distinct_id ? { distinct_id } : {}),
		});

	it("by bucket, and from each bucket down: test_can_get_scrolldepth_counts", async () => {
		const rows = [
			depth("session_1", "2023-03-08T07:00:00", 10),
			depth("session_2", "2023-03-08T08:00:00", 100),
			depth("session_3", "2023-03-08T08:01:00", 200),
			depth("session_4", "2023-03-08T08:01:00", 300),
			depth("session_5", "2023-03-08T08:01:00", 400),
			depth("session_6", "2023-03-08T08:01:00", 500),
			depth("session_7", "2023-03-08T08:01:00", 900),
			depth("session_8", "2023-03-08T08:01:00", 900),
		];
		expect(await scroll(rows, { window: { from: "2023-03-06" } })).toEqual([
			{ bucket_count: 2, cumulative_count: 8, scroll_depth_bucket: 1000 },
			{ bucket_count: 1, cumulative_count: 6, scroll_depth_bucket: 1100 },
			{ bucket_count: 1, cumulative_count: 5, scroll_depth_bucket: 1200 },
			{ bucket_count: 1, cumulative_count: 4, scroll_depth_bucket: 1300 },
			{ bucket_count: 1, cumulative_count: 3, scroll_depth_bucket: 1400 },
			{ bucket_count: 2, cumulative_count: 2, scroll_depth_bucket: 1800 },
		]);
	});

	it("by the people who scrolled: test_can_get_scrolldepth_counts_by_visitor", async () => {
		const rows = [
			depth("session_1", "2023-03-08T07:00:00", 100, "12345"),
			depth("session_2", "2023-03-08T08:00:00", 100, "34567"),
			depth("session_3", "2023-03-08T08:01:00", 200, "12345"),
		];
		expect(
			await scroll(rows, { window: { from: "2023-03-06" }, aggregation: "unique_visitors" }),
		).toEqual([
			{ bucket_count: 2, cumulative_count: 3, scroll_depth_bucket: 1000 },
			{ bucket_count: 1, cumulative_count: 1, scroll_depth_bucket: 1100 },
		]);
	});

	it("every bucket, the origin's too: test_scrolldepth_ignores_limit_and_has_no_has_more, test_hide_zero_coordinates_not_applied_to_scrolldepth", async () => {
		const rows = [100, 200, 300, 400].map((y, i) =>
			depth(`session_${i}`, "2023-03-08T08:00:00", y),
		);
		expect((await scroll(rows, { window: { from: "2023-03-08" } })).length).toBeGreaterThan(1);
		const zero = await scroll([point("session_1", "scrolldepth", undefined, { x: 0, y: 0 })], {
			window: { from: "2023-03-08" },
		});
		expect(zero).toHaveLength(1);
	});
});

describe.skipIf(!hasDuckDb())(
	"the events behind points, as PostHog's `events` endpoint lists them",
	() => {
		it("of the sessions the heatmap reads: test_event_filter_also_narrows_the_interaction_drill_down", async () => {
			const rows = [
				point("session_1", "click", "2023-03-08T09:00:00", { x: 5, y: 10 }),
				point("session_2", "click", "2023-03-08T09:00:00", { x: 5, y: 10 }),
			];
			const answer = await ask(
				rows,
				{
					kind: "heatmap_events",
					window: { from: "2023-03-08" },
					points: [{ x: 0, y: 16, target_fixed: true }],
					events: [{ event: "purchase" }],
				},
				{ events: [event("session_1", "2023-03-08T09:00:00", {}, "purchase")] },
			);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			const results = answer.body.results as {
				rows: Json[];
				total_count: number;
				has_more: boolean;
			};
			expect(results.rows.map((row) => row.session_id)).toEqual(["session_1"]);
			expect(results).toMatchObject({ total_count: 1, has_more: false });
			expect(results.rows[0]).toMatchObject({
				distinct_id: "user_distinct_id",
				pointer_relative_x: 0,
				pointer_y: 16,
				current_url: "http://posthog.com",
				type: "click",
				timestamp: "2023-03-08T09:00:00Z",
			});
		});

		it("newest first, a page at a time, the total beside", async () => {
			const rows = ["09:00", "09:01", "09:02"].map((at, i) =>
				point(`session_${i}`, "click", `2023-03-08T${at}:00`, { x: 5, y: 10 }),
			);
			const answer = await ask(rows, {
				kind: "heatmap_events",
				window: { from: "2023-03-08" },
				points: [{ x: 0, y: 16, target_fixed: true }],
				limit: 2,
			});
			const results = answer.body.results as {
				rows: Json[];
				total_count: number;
				has_more: boolean;
			};
			expect(results.rows.map((row) => row.session_id)).toEqual(["session_2", "session_1"]);
			expect(results).toMatchObject({ total_count: 3, has_more: true });
		});

		it("of a sampled project, the total what the points stand for, the pages of those kept (§3.10)", async () => {
			const rows = ["09:00", "09:01"].map((at, i) => ({
				...point(`session_${i}`, "click", `2023-03-08T${at}:00`, { x: 5, y: 10 }),
				sample_interval: 4,
			}));
			const asked = (limit: number) =>
				ask(rows, {
					kind: "heatmap_events",
					window: { from: "2023-03-08" },
					points: [{ x: 0, y: 16, target_fixed: true }],
					limit,
				});
			const results = (answer: { body: Json }) =>
				answer.body.results as { rows: Json[]; total_count: number; has_more: boolean };
			const all = results(await asked(2));
			expect(all.rows).toHaveLength(2);
			expect(all).toMatchObject({ total_count: 8, has_more: false });
			expect(results(await asked(1))).toMatchObject({ total_count: 8, has_more: true });
			// The heatmap's own count of the place is the same.
			const map = await heatmap(rows, { window: { from: "2023-03-08" } });
			expect(map.rows[0]?.count).toBe(8);
		});
	},
);
