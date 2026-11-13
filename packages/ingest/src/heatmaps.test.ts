/**
 * Heatmap points, held to PostHog's `extract-heatmap-data-step.test.ts` at
 * `6e7cc9f` and to its capture's split (`rust/capture/src/events/
 * analytics.rs`, `test_has_heatmap_data` and the redirect tests), then
 * routed through `ingest`.
 */

import type { Event, HeatmapRow } from "@plovent/schema";
import type { WirePayload } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import { carriesHeatmapData, type HeatmapSource, heatmapRows } from "./heatmaps.ts";
import { ingest } from "./pipeline.ts";
import type { IngestDeps, PersonRef, Tenant } from "./ports.ts";
import { keepsVisitor } from "./sampling.ts";

/** PostHog's `createTestEvent`: a mouse move and a click on one page. */
const source = (
	properties: Record<string, unknown> = {},
	overrides: Partial<HeatmapSource> = {},
): HeatmapSource => ({
	project_id: "1",
	event_id: "018eebf3-cb48-750b-bfad-36409ea6f2b2",
	distinct_id: "018eebf3-79b1-7082-a7c6-eeb56a36002f",
	timestamp: Date.parse("2024-04-17T12:06:46.861Z"),
	properties: {
		$current_url: "http://localhost:3000/",
		$host: "localhost:3000",
		$pathname: "/",
		$viewport_height: 1328,
		$viewport_width: 1071,
		$device_id: "018eebf3-79b1-7082-a7c6-eeb56a36002f",
		$session_id: "018eebf3-79cd-70da-895f-b6cf352bd688",
		$window_id: "018eebf3-79cd-70da-895f-b6d09add936a",
		$heatmap_data: {
			"http://localhost:3000/": [
				{ x: 1020, y: 363, target_fixed: false, type: "mousemove" },
				{ x: 634, y: 460, target_fixed: false, type: "click" },
			],
		},
		...properties,
	},
	...overrides,
});

const rowsOf = (event: HeatmapSource): HeatmapRow[] => {
	const got = heatmapRows(event);
	if (!("rows" in got)) throw new Error(`dropped: ${got.dropped}`);
	return got.rows;
};

describe("heatmap points, as PostHog extracts them", () => {
	it("none without points or a scroll depth, null and missing alike", () => {
		const { $heatmap_data: _, ...none } = source().properties;
		expect(heatmapRows({ ...source(), properties: none })).toEqual({ rows: [], warnings: [] });
		expect(heatmapRows(source({ $heatmap_data: null }))).toEqual({ rows: [], warnings: [] });
		expect(heatmapRows(source({ $heatmap_data: {} }))).toEqual({ rows: [], warnings: [] });
	});

	it("each point a 16-pixel cell, and the viewport too: extracts and queues heatmap data", () => {
		const event = source();
		const rows = rowsOf(event);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toEqual({
			project_id: "1",
			type: "mousemove",
			x: 64,
			y: 23,
			pointer_target_fixed: false,
			viewport_height: 83,
			viewport_width: 67,
			current_url: "http://localhost:3000/",
			session_id: "018eebf3-79cd-70da-895f-b6cf352bd688",
			scale_factor: 16,
			timestamp: Date.parse("2024-04-17T12:06:46.861Z"),
			distinct_id: "018eebf3-79b1-7082-a7c6-eeb56a36002f",
			sample_interval: null,
		});
		// The event is not changed.
		expect(Object.keys(event.properties.$heatmap_data as object)).toEqual([
			"http://localhost:3000/",
		]);
	});

	it("handles multiple URLs in heatmap data", () => {
		const rows = rowsOf(
			source({
				$heatmap_data: {
					"http://localhost:3000/": [{ x: 100, y: 200, target_fixed: false, type: "click" }],
					"http://localhost:3000/about": [
						{ x: 300, y: 400, target_fixed: true, type: "mousemove" },
					],
				},
			}),
		);
		expect(rows.map((row) => row.current_url)).toEqual([
			"http://localhost:3000/",
			"http://localhost:3000/about",
		]);
	});

	it("the previous page's deepest scroll, on its page: extracts scroll depth data from previous pageview", () => {
		const event = source({ $prev_pageview_pathname: "/test", $prev_pageview_max_scroll: 225 });
		const rows = rowsOf(event);
		expect(rows).toHaveLength(3);
		expect(rows.find((row) => row.type === "scrolldepth")).toMatchObject({
			type: "scrolldepth",
			x: 0,
			y: 14,
			current_url: "http://localhost:3000/test",
			pointer_target_fixed: false,
		});
		expect(Object.keys(event.properties.$heatmap_data as object)).toHaveLength(1);
	});

	it("extracts scroll depth data from $pageleave event WITHOUT $heatmap_data", () => {
		const { $heatmap_data: _, ...rest } = source().properties;
		const rows = rowsOf({
			...source(),
			properties: { ...rest, $prev_pageview_pathname: "/about", $prev_pageview_max_scroll: 500 },
		});
		expect(rows).toEqual([
			expect.objectContaining({
				type: "scrolldepth",
				x: 0,
				y: 31,
				current_url: "http://localhost:3000/about",
				pointer_target_fixed: false,
			}),
		]);
	});

	it("keeps the page's query and hash, and the previous page's path", () => {
		const rows = rowsOf(
			source({
				$heatmap_data: null,
				$current_url: "https://example.com/next?a=1#top",
				$prev_pageview_pathname: "/before",
				$prev_pageview_max_scroll: 32,
			}),
		);
		expect(rows.map((row) => row.current_url)).toEqual(["https://example.com/before?a=1#top"]);
	});

	it("drops the event for a distinct id that is none, or no one's: invalid and illegal distinct_id", () => {
		expect(heatmapRows(source({}, { distinct_id: "" }))).toEqual({
			dropped: "heatmap_invalid_distinct_id",
		});
		expect(heatmapRows(source({}, { distinct_id: "distinct_id" }))).toEqual({
			dropped: "heatmap_invalid_distinct_id",
		});
	});

	it("drops the event without a viewport: invalid and missing viewport dimensions", () => {
		expect(heatmapRows(source({ $viewport_height: Number.NaN }))).toEqual({
			dropped: "heatmap_invalid_viewport_dimensions",
		});
		const { $viewport_height: _, ...rest } = source().properties;
		expect(heatmapRows({ ...source(), properties: rest })).toEqual({
			dropped: "heatmap_invalid_viewport_dimensions",
		});
	});

	it("warns of a page that is blank, and of points that are not a list", () => {
		const session = "018eebf3-79cd-70da-895f-b6cf352bd688";
		expect(
			heatmapRows(
				source({
					$heatmap_data: { "   ": [{ x: 100, y: 200, target_fixed: false, type: "click" }] },
				}),
			),
		).toEqual({
			rows: [],
			warnings: [
				{
					type: "rejecting_heatmap_data_with_invalid_url",
					details: { heatmapUrl: "   ", session_id: session },
				},
			],
		});
		expect(
			heatmapRows(source({ $heatmap_data: { "http://localhost:3000/": "not an array" } })),
		).toEqual({
			rows: [],
			warnings: [
				{
					type: "rejecting_heatmap_data_with_invalid_items",
					details: { heatmapUrl: "http://localhost:3000/", session_id: session },
				},
			],
		});
	});

	it("filters out invalid heatmap items silently", () => {
		const rows = rowsOf(
			source({
				$heatmap_data: {
					"http://localhost:3000/": [
						{ x: 100, y: 200, target_fixed: false, type: "click" },
						{ x: "invalid", y: 200, target_fixed: false, type: "click" },
						{ x: 100, y: Number.NaN, target_fixed: false, type: "click" },
						{ x: 100, y: 200, target_fixed: "not boolean", type: "click" },
						{ x: 100, y: 200, target_fixed: false, type: "   " },
						{ x: 300, y: 400, target_fixed: true, type: "mousemove" },
					],
				},
			}),
		);
		expect(rows.map((row) => row.type)).toEqual(["click", "mousemove"]);
	});

	it("gives nothing, and a warning, for a page that is no URL, as PostHog's error handling does", () => {
		expect(
			heatmapRows(source({ $current_url: "not a url", $prev_pageview_pathname: "/x" })),
		).toEqual({
			rows: [],
			warnings: [
				{
					type: "invalid_heatmap_data",
					details: { eventUuid: "018eebf3-cb48-750b-bfad-36409ea6f2b2" },
				},
			],
		});
	});

	it("applies scale factor correctly to coordinates, rounding halves up", () => {
		const [row] = rowsOf(
			source({
				$heatmap_data: {
					"http://localhost:3000/": [{ x: 160, y: 320, target_fixed: false, type: "click" }],
				},
				$viewport_height: 1600,
				$viewport_width: 1280,
			}),
		);
		expect(row).toMatchObject({
			x: 10,
			y: 20,
			viewport_height: 100,
			viewport_width: 80,
			scale_factor: 16,
		});
		// JavaScript's Math.round, as PostHog's ingestion rounds: 1000/16 is 62.5, so 63.
		const [half] = rowsOf(source({ $viewport_height: 1000 }));
		expect(half?.viewport_height).toBe(63);
	});

	it("has no session where the event has none", () => {
		const { $session_id: _, ...rest } = source().properties;
		expect(rowsOf({ ...source(), properties: rest })[0]?.session_id).toBe("");
	});

	it("carries data as PostHog's capture splits it: test_has_heatmap_data", () => {
		expect(carriesHeatmapData({ $heatmap_data: {} })).toBe(true);
		expect(carriesHeatmapData({ $prev_pageview_pathname: "/a", $current_url: "x" })).toBe(true);
		expect(
			carriesHeatmapData({ $heatmap_data: {}, $prev_pageview_pathname: "/a", $current_url: "x" }),
		).toBe(true);
		expect(carriesHeatmapData({ $prev_pageview_pathname: "/a" })).toBe(false);
		expect(carriesHeatmapData({ $current_url: "x" })).toBe(false);
		expect(carriesHeatmapData({})).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Through `ingest`.

const NOW = Date.parse("2026-09-17T12:00:00.000Z");
const TOKEN = "phc_test";

function setup(tenant: Partial<Tenant> = {}, withSink = true) {
	const emitted: Event[] = [];
	const rows: HeatmapRow[] = [];
	const person = (id: string): PersonRef => ({
		person_id: `person_${id}`,
		properties: {},
		created_at: NOW,
	});
	const deps: IngestDeps = {
		tenants: {
			byToken: async () => ({ project_id: "proj_1", enabled: true, quota: null, ...tenant }),
		},
		people: {
			touches: 0,
			process: async (_p, id, steps) => ({ results: steps.map(() => person(id)), cached: true }),
			lookup: async () => null,
		},
		sink: { emit: async (events) => void emitted.push(...events) },
		...(withSink ? { heatmaps: { emit: async (given) => void rows.push(...given) } } : {}),
		meter: { record: () => {} },
		clock: { now: () => NOW },
	};
	return { deps, emitted, rows };
}

const payload = (events: WirePayload["events"]): WirePayload => ({
	token: TOKEN,
	events,
	sent_at: null,
	bytes: 512,
});

const POINTS = {
	event: "$$heatmap",
	uuid: "018eebf3-cb48-750b-bfad-36409ea6f2b2",
	properties: {
		distinct_id: "user_1",
		$session_id: "session-1",
		$viewport_width: 1024,
		$viewport_height: 768,
		$heatmap_data: {
			"http://localhost:3000/": [{ x: 100, y: 200, target_fixed: false, type: "click" }],
		},
	},
};

const PAGEVIEW = {
	event: "$pageview",
	properties: {
		distinct_id: "user_1",
		$session_id: "session-1",
		$viewport_width: 1440,
		$viewport_height: 900,
		$current_url: "https://example.com",
		$prev_pageview_pathname: "/old",
		$prev_pageview_max_scroll: 640,
		$heatmap_data: {
			"https://example.com/": [{ x: 100, y: 200, target_fixed: false, type: "click" }],
		},
	},
};

describe("heatmap points, through ingest", () => {
	it("makes a $$heatmap rows, never an event: extracts heatmap data from $$heatmap events", async () => {
		const ctx = setup({ heatmaps_opt_in: true });
		const result = await ingest(payload([POINTS]), ctx.deps);
		expect(ctx.emitted).toEqual([]);
		expect(ctx.rows).toEqual([
			expect.objectContaining({
				type: "click",
				session_id: "session-1",
				distinct_id: "user_1",
				x: 6,
				y: 13,
			}),
		]);
		expect(result.outcomes.get(POINTS.uuid)).toBe("stored");
		expect(result.accepted).toBe(0);
	});

	it("keeps every point of an event, however many: more than one call takes as arguments", async () => {
		const ctx = setup({ heatmaps_opt_in: true });
		let kept = 0;
		ctx.deps.heatmaps = { emit: async (given) => void (kept += given.length) };
		// A few megabytes of a request. Spread into one push, they threw, and its batch with them.
		const points = Array.from({ length: 150_000 }, (_, i) => ({
			x: i % 1_000,
			y: i,
			target_fixed: false,
			type: "click",
		}));
		const many = (event: typeof POINTS | typeof PAGEVIEW, url: string) => ({
			...event,
			properties: { ...event.properties, $heatmap_data: { [url]: points } },
		});
		const result = await ingest(
			payload([many(POINTS, "http://localhost:3000/"), many(PAGEVIEW, "https://example.com/")]),
			ctx.deps,
		);
		expect(result.outcomes.get(POINTS.uuid)).toBe("stored");
		// The page view stored without them, and its points kept with the page before's scroll.
		expect(ctx.emitted.map((event) => event.event)).toEqual(["$pageview"]);
		expect(kept).toBe(300_001);
	});

	it("stores a page view without its points, and keeps them, with the page before's scroll: test_process_events_creates_heatmap_redirect", async () => {
		const ctx = setup({ heatmaps_opt_in: true });
		await ingest(payload([PAGEVIEW]), ctx.deps);
		expect(ctx.emitted).toHaveLength(1);
		const stored = JSON.parse(ctx.emitted[0]?.properties ?? "{}");
		expect(stored.$heatmap_data).toBeUndefined();
		// Web analytics reads these: they stay.
		expect(stored.$prev_pageview_pathname).toBe("/old");
		expect(ctx.emitted[0]?.url).toBe("https://example.com");
		expect(ctx.rows.map((row) => [row.type, row.current_url, row.y])).toEqual([
			["click", "https://example.com/", 13],
			["scrolldepth", "https://example.com/old", 40],
		]);
	});

	it("keeps none for a project that has not opted in, and drops its $$heatmap: drops $$heatmap events when the team has opted out", async () => {
		for (const tenant of [{}, { heatmaps_opt_in: false }]) {
			const ctx = setup(tenant);
			const result = await ingest(payload([POINTS, PAGEVIEW]), ctx.deps);
			expect(ctx.rows).toEqual([]);
			expect(ctx.emitted.map((event) => event.event)).toEqual(["$pageview"]);
			expect(JSON.parse(ctx.emitted[0]?.properties ?? "{}").$heatmap_data).toBeUndefined();
			expect(result.outcomes.get(POINTS.uuid)).toBe("dropped");
		}
	});

	it("keeps none without the table, whatever the project says", async () => {
		const ctx = setup({ heatmaps_opt_in: true }, false);
		await ingest(payload([POINTS]), ctx.deps);
		expect(ctx.emitted).toEqual([]);
	});

	it("sends no points from a batch the client must send again", async () => {
		const ctx = setup({ heatmaps_opt_in: true });
		ctx.deps.sink = {
			emit: async () => {
				throw Object.assign(new Error("down"), { delivered: 0 });
			},
		};
		const result = await ingest(payload([POINTS, PAGEVIEW]), ctx.deps);
		expect(result.unsent).toBe(1);
		expect(ctx.rows).toEqual([]);
	});

	it("writes no person for a $$heatmap", async () => {
		const ctx = setup({ heatmaps_opt_in: true });
		let processed = 0;
		ctx.deps.people.process = async (_p, id, steps) => {
			processed++;
			return {
				results: steps.map(() => ({ person_id: `person_${id}`, properties: {}, created_at: NOW })),
				cached: true,
			};
		};
		await ingest(
			payload([{ ...POINTS, properties: { ...POINTS.properties, $set: { plan: "pro" } } }]),
			ctx.deps,
		);
		expect(processed).toBe(0);
		expect(ctx.rows).toHaveLength(1);
	});

	it("keeps a sampled project's points of the visitors it keeps, each weighted as their events are", async () => {
		const ids = Array.from({ length: 40 }, (_, i) => `v${i}`);
		const kept = ids.filter((id) => keepsVisitor("proj_1", id, 4));
		const of = (id: string) => [
			{ ...POINTS, uuid: undefined, properties: { ...POINTS.properties, distinct_id: id } },
			{ ...PAGEVIEW, properties: { ...PAGEVIEW.properties, distinct_id: id } },
		];
		const ctx = setup({ heatmaps_opt_in: true, sample: 4 });
		await ingest(payload(ids.flatMap(of)), ctx.deps);
		expect(kept.length).toBeGreaterThan(0);
		expect(kept.length).toBeLessThan(ids.length);
		expect(new Set(ctx.rows.map((row) => row.distinct_id))).toEqual(new Set(kept));
		// Each kept visitor's click, and their page view's click and scroll depth.
		expect(ctx.rows).toHaveLength(kept.length * 3);
		expect(ctx.rows.every((row) => row.sample_interval === 4)).toBe(true);
		expect(ctx.emitted.every((event) => event.sample_interval === 4)).toBe(true);

		const whole = setup({ heatmaps_opt_in: true, sample: 1 });
		await ingest(payload(ids.flatMap(of)), whole.deps);
		expect(whole.rows).toHaveLength(ids.length * 3);
		expect(whole.rows.every((row) => row.sample_interval === null)).toBe(true);
	});
});
