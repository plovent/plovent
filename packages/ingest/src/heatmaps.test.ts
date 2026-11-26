/**
 * Heatmap points, held to PostHog's `extract-heatmap-data-step.test.ts` at
 * `6e7cc9f` and to its capture's split (`rust/capture/src/events/
 * analytics.rs`, `test_has_heatmap_data` and the redirect tests), then
 * routed through `ingest`.
 */

import type { Event, HeatmapRow, IngestionWarning } from "@plovent/schema";
import type { WirePayload } from "@plovent/wire-posthog";
import { describe, expect, it, vi } from "vitest";
import {
	carriesHeatmapData,
	HEATMAP_POINTS_MAX,
	HEATMAP_ROWS_MAX_BYTES,
	type HeatmapSource,
	heatmapRowBytes,
	heatmapRows,
} from "./heatmaps.ts";
import { ingest } from "./pipeline.ts";
import type { IngestDeps, PersonRef, Tenant, UsageRecord } from "./ports.ts";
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
		const nothing = { rows: [], warnings: [], bytes: 0 };
		expect(heatmapRows({ ...source(), properties: none })).toEqual(nothing);
		expect(heatmapRows(source({ $heatmap_data: null }))).toEqual(nothing);
		expect(heatmapRows(source({ $heatmap_data: {} }))).toEqual(nothing);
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
			exposures: null,
		});
		// The event is not changed.
		expect(Object.keys(event.properties.$heatmap_data as object)).toEqual([
			"http://localhost:3000/",
		]);
	});

	it("files every point under the experiment arms its event names, and counts their bytes", () => {
		const plain = heatmapRows(source());
		const event = source({
			$feature_variants: { hero: "b" },
			"$feature/hero": { slot: "hero", props: { headline: "Ship" } },
		});
		const rows = rowsOf(event);
		expect(rows.map((row) => row.exposures)).toEqual(['{"hero":"b"}', '{"hero":"b"}']);
		const extracted = heatmapRows(event);
		if (!("rows" in extracted) || !("rows" in plain)) throw new Error("no rows");
		// Each row's room counts its arms, as the request's room is held to.
		expect(extracted.bytes - plain.bytes).toBe(2 * '{"hero":"b"}'.length);
		expect(extracted.rows.reduce((sum, row) => sum + heatmapRowBytes(row), 0)).toBe(
			extracted.bytes,
		);
		// A bot's points are in no arm.
		expect(
			rowsOf(source({ "$feature/hero": "test", $browser_type: "bot" })).map((row) => row.exposures),
		).toEqual([null, null]);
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
			bytes: 0,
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
			bytes: 0,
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
			bytes: 0,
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

describe("the points taken from one event", () => {
	const clicks = (n: number, type = "click") =>
		Array.from({ length: n }, (_, i) => ({ x: i, y: i, target_fixed: false, type }));
	const extracted = (data: Record<string, unknown>, room?: number) => {
		const out = heatmapRows(source({ $heatmap_data: data }), room);
		if (!("rows" in out)) throw new Error("dropped");
		return out;
	};
	const PAGE = "http://localhost:3000/";

	it("are five hundred at most: all of that many, and the first five hundred of one more, with a warning of the rest", () => {
		expect(HEATMAP_POINTS_MAX).toBe(500);
		const all = extracted({ [PAGE]: clicks(500) });
		expect(all.rows).toHaveLength(500);
		expect(all.warnings).toEqual([]);

		const over = extracted({ [PAGE]: clicks(501) });
		expect(over.rows).toHaveLength(500);
		expect(over.rows.at(-1)).toMatchObject({ x: Math.round(499 / 16) });
		expect(over.warnings).toEqual([
			{
				type: "rejecting_heatmap_data_over_limit",
				details: {
					eventUuid: "018eebf3-cb48-750b-bfad-36409ea6f2b2",
					distinctId: "018eebf3-79b1-7082-a7c6-eeb56a36002f",
					session_id: "018eebf3-79cd-70da-895f-b6cf352bd688",
					kept: 500,
					left_out: 1,
				},
			},
		]);
	});

	it("names its event and its session in the warning by their first 200 characters, however long they were sent", () => {
		const long = "s".repeat(10_000);
		const over = heatmapRows(
			source(
				{ $session_id: long, $heatmap_data: { [PAGE]: clicks(501) } },
				{ event_id: "e".repeat(5_000) },
			),
		);
		if (!("rows" in over)) throw new Error("dropped");
		const details = over.warnings[0]?.details as Record<string, string>;
		expect(details.session_id).toBe("s".repeat(200));
		expect(details.eventUuid).toBe("e".repeat(200));
		// The rows keep the session as it was sent, as an event's row does.
		expect(over.rows[0]?.session_id).toBe(long);
	});

	it("are counted over all its pages, in their order, and the pages after counted without being read", () => {
		const over = extracted({
			"http://localhost:3000/a": clicks(300),
			"http://localhost:3000/b": clicks(300),
			"http://localhost:3000/c": clicks(50),
			"": clicks(7),
		});
		expect(over.rows).toHaveLength(500);
		expect(over.rows.filter((row) => row.current_url.endsWith("/b"))).toHaveLength(200);
		expect(over.rows.some((row) => row.current_url.endsWith("/c"))).toBe(false);
		// One warning, of the cap: a page after it is not read, a blank one's among them.
		expect(over.warnings).toHaveLength(1);
		expect(over.warnings[0]?.details).toMatchObject({ kept: 500, left_out: 100 + 50 + 7 });
		// What is no point takes none of the five hundred.
		const mixed = extracted({ [PAGE]: [...clicks(499), null, { x: "1" }, ...clicks(1)] });
		expect(mixed.rows).toHaveLength(500);
		expect(mixed.warnings).toEqual([]);
	});

	it("leaves a page's own event as it was: a visitor's five seconds, a few points and a few hundred bytes", () => {
		const usual = heatmapRows(source());
		if (!("rows" in usual)) throw new Error("dropped");
		expect(usual.rows).toHaveLength(2);
		expect(usual.warnings).toEqual([]);
		// The page's URL, the visitor's id, the session's and the point's type, and 250 for the rest.
		expect(usual.rows.map(heatmapRowBytes)).toEqual([
			22 + 36 + 36 + 9 + 250,
			22 + 36 + 36 + 5 + 250,
		]);
		expect(usual.bytes).toBe(353 + 349);
	});

	it("are taken while their rows fit in what their request has left, each row counted with its page's URL", () => {
		// A kilobyte of a URL: each of its points is a row that carries it whole.
		const long = `http://localhost:3000/${"p".repeat(1_000 - 22)}`;
		const each = 1_000 + 36 + 36 + 5 + 250;
		const whole = extracted({ [long]: clicks(100) });
		expect(whole.bytes).toBe(100 * each);
		expect(whole.rows.reduce((sum, row) => sum + heatmapRowBytes(row), 0)).toBe(whole.bytes);
		// Room for ten of them exactly, and a byte short of ten.
		const ten = extracted({ [long]: clicks(100) }, 10 * each);
		expect(ten.rows).toHaveLength(10);
		expect(ten.bytes).toBe(10 * each);
		expect(ten.warnings[0]).toMatchObject({
			type: "rejecting_heatmap_data_over_limit",
			details: { kept: 10, left_out: 90 },
		});
		expect(extracted({ [long]: clicks(100) }, 10 * each - 1).rows).toHaveLength(9);
		// With none left, none: said, and the event not dropped for it.
		const none = extracted({ [long]: clicks(3) }, 0);
		expect(none).toMatchObject({ rows: [], bytes: 0 });
		expect(none.warnings[0]?.details).toMatchObject({ kept: 0, left_out: 3 });
	});
});

// ---------------------------------------------------------------------------
// Through `ingest`.

const NOW = Date.parse("2026-09-17T12:00:00.000Z");
const TOKEN = "phc_test";

function setup(tenant: Partial<Tenant> = {}, withSink = true) {
	const emitted: Event[] = [];
	const rows: HeatmapRow[] = [];
	const usage: UsageRecord[] = [];
	const warned: { project: string; type: string; details: Record<string, unknown> }[] = [];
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
		meter: { record: (_project, record) => void usage.push(record) },
		warn: (project, warnings: IngestionWarning[]) => {
			for (const warning of warnings) {
				const details = JSON.parse(warning.details) as Record<string, unknown>;
				warned.push({ project, type: warning.type, details });
			}
		},
		clock: { now: () => NOW },
	};
	return { deps, emitted, rows, usage, warned };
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
	it("keeps no router's route (`plv_rt`, API.md §5.62) in a point's page, the rest of its address kept", async () => {
		const ctx = setup({ heatmaps_opt_in: true });
		const click = { x: 100, y: 200, target_fixed: false, type: "click" };
		const routed = "https://example.com/pricing?plan=pro&plv_rt=40%3Dbrand.brand_hero";
		await ingest(
			payload([
				{
					...POINTS,
					properties: {
						...POINTS.properties,
						$heatmap_data: {
							[routed]: [click],
							// The same page without it: one page's points, both kept.
							"https://example.com/pricing?plan=pro": [{ ...click, type: "rageclick" }],
							"https://example.com/landing?plv_rt=40%3Dbrand.~h": [click],
						},
					},
				},
				{
					...PAGEVIEW,
					properties: {
						...PAGEVIEW.properties,
						$current_url: "https://example.com/next?plv_rt=40%3Dbrand.brand_hero",
						$heatmap_data: { [routed]: [click] },
					},
				},
			]),
			ctx.deps,
		);
		expect(JSON.stringify(ctx.rows)).not.toContain("plv_rt");
		expect(JSON.stringify(ctx.emitted)).not.toContain("plv_rt");
		expect(ctx.rows.map((row) => `${row.type} ${row.current_url}`).sort()).toEqual([
			"click https://example.com/landing",
			"click https://example.com/pricing?plan=pro",
			"click https://example.com/pricing?plan=pro",
			"rageclick https://example.com/pricing?plan=pro",
			"scrolldepth https://example.com/old",
		]);
	});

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

	it("takes the first five hundred of an event's points, however many it carries, and records what it left, once an hour a project", async () => {
		const log = vi.spyOn(console, "warn").mockImplementation(() => {});
		// A project of its own: an isolate says a project's warning of a type once an hour.
		const ctx = setup({ heatmaps_opt_in: true, project_id: "proj_cap" });
		// A few megabytes of a request: every one was a row, and spread into one push they threw.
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
		const sent = [many(POINTS, "http://localhost:3000/"), many(PAGEVIEW, "https://example.com/")];
		const result = await ingest(payload(sent), ctx.deps);
		expect(result.outcomes.get(POINTS.uuid)).toBe("stored");
		// The page view stored without them; each event's first five hundred kept.
		expect(ctx.emitted.map((event) => event.event)).toEqual(["$pageview"]);
		expect(ctx.rows).toHaveLength(2 * HEATMAP_POINTS_MAX);
		expect(ctx.rows.filter((row) => row.current_url === "http://localhost:3000/")).toHaveLength(
			500,
		);
		// One ingestion warning for the request: its first event cut, and how many were.
		expect(ctx.warned).toEqual([
			{
				project: "proj_cap",
				type: "rejecting_heatmap_data_over_limit",
				details: {
					eventUuid: POINTS.uuid,
					distinctId: "user_1",
					session_id: "session-1",
					kept: 500,
					left_out: 149_500,
					events: 2,
					category: "size",
					severity: "error",
					pipelineStep: "heatmaps",
				},
			},
		]);
		expect(log).toHaveBeenCalledTimes(1);
		// Again within the hour: cut as before, and nothing more said.
		const again = sent.map((event) => ({ ...event, uuid: crypto.randomUUID() }));
		await ingest(payload(again), ctx.deps);
		expect(ctx.rows).toHaveLength(4 * HEATMAP_POINTS_MAX);
		expect(ctx.warned).toHaveLength(1);
		expect(log).toHaveBeenCalledTimes(1);
		log.mockRestore();
	});

	it("counts the rows its points make where a stored event's are counted: the meter's, and the result's for the address", async () => {
		const ctx = setup({ heatmaps_opt_in: true });
		const result = await ingest(payload([POINTS, PAGEVIEW]), ctx.deps);
		// The click, and the page view's click and scroll depth: three rows.
		const bytes = ctx.rows.reduce((sum, row) => sum + heatmapRowBytes(row), 0);
		expect(ctx.rows).toHaveLength(3);
		expect(bytes).toBe(22 + 20 + 23 + 3 * (6 + 9 + 250) + 5 + 5 + 11);
		expect(result.heatmap_bytes).toBe(bytes);
		// Beside the page view's own row, its properties and its person's.
		const stored = ctx.emitted[0] as Event;
		expect(ctx.usage[0]?.row_bytes).toBe(
			bytes + stored.properties.length + stored.person_properties.length,
		);
		// A project that keeps none counts none.
		const off = setup({ heatmaps_opt_in: false });
		expect((await ingest(payload([POINTS, PAGEVIEW]), off.deps)).heatmap_bytes).toBe(0);
		expect(off.usage[0]?.row_bytes).toBe(
			(off.emitted[0] as Event).properties.length +
				(off.emitted[0] as Event).person_properties.length,
		);
	});

	it("holds one request's points to 8 MB of rows between its events, the points past it left out and said", async () => {
		const log = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(HEATMAP_ROWS_MAX_BYTES).toBe(8_000_000);
		const ctx = setup({ heatmaps_opt_in: true, project_id: "proj_room" });
		// Ten kilobytes of a URL, five hundred points an event: 5 MB of rows from each 30 KB of request.
		const long = `http://localhost:3000/${"p".repeat(10_000 - 22)}`;
		const each = 10_000 + 6 + 9 + 5 + 250;
		const clicks = Array.from({ length: 500 }, (_, i) => ({
			x: i,
			y: i,
			target_fixed: false,
			type: "click",
		}));
		const heavy = (n: number) => ({
			...POINTS,
			uuid: `018eebf3-cb48-750b-bfad-36409ea6f2${String(n).padStart(2, "0")}`,
			properties: { ...POINTS.properties, $heatmap_data: { [long]: clicks } },
		});
		const result = await ingest(payload([heavy(0), heavy(1), heavy(2), PAGEVIEW]), ctx.deps);
		// The first whole, the second while its rows fit, the third none; and the page
		// view's two, some 300 bytes each, in the few kilobytes still left.
		const kept = Math.floor(HEATMAP_ROWS_MAX_BYTES / each);
		expect(kept).toBe(778);
		expect(ctx.rows.filter((row) => row.current_url === long)).toHaveLength(kept);
		expect(ctx.rows).toHaveLength(kept + 2);
		expect(result.heatmap_bytes).toBe(kept * each + 290 + 299);
		expect(result.heatmap_bytes).toBeLessThanOrEqual(HEATMAP_ROWS_MAX_BYTES);
		expect(ctx.usage[0]?.row_bytes).toBeGreaterThanOrEqual(result.heatmap_bytes);
		// Each event answered as taken all the same, and the page view stored.
		expect([0, 1, 2].map((n) => result.outcomes.get(heavy(n).uuid))).toEqual([
			"stored",
			"stored",
			"stored",
		]);
		expect(ctx.emitted.map((event) => event.event)).toEqual(["$pageview"]);
		// Said once: the first event cut, the second of the request, and that two were.
		expect(ctx.warned.map((warning) => warning.details)).toEqual([
			expect.objectContaining({ eventUuid: heavy(1).uuid, kept: 278, left_out: 222, events: 2 }),
		]);
		log.mockRestore();
	});

	it("takes no points for a project past its day, of events or of bytes, and counts none", async () => {
		const ctx = setup({
			heatmaps_opt_in: true,
			quota: { events_remaining: 0, over_limit: true },
		});
		const result = await ingest(payload([POINTS, PAGEVIEW]), ctx.deps);
		expect(result).toMatchObject({ over_limit: true, heatmap_bytes: 0 });
		expect(ctx.rows).toEqual([]);
		expect(ctx.usage).toEqual([]);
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
		// Nor are their rows counted: they are, when the batch comes again and they are kept.
		expect(result.heatmap_bytes).toBe(0);
		expect(ctx.usage[0]?.row_bytes).toBeUndefined();
	});

	it("sends an event's points the once it is stored: none when it is handed back to come again, all when it comes", async () => {
		const ctx = setup({ heatmaps_opt_in: true });
		// Its person not asked this time: the page view is handed back, the other event stored.
		const unasked = new Set(["user_1"]);
		ctx.deps.people.process = async (_p, id, steps) =>
			unasked.has(id)
				? { results: [], cached: false, later: true }
				: {
						results: steps.map(() => ({
							person_id: `person_${id}`,
							properties: {},
							created_at: NOW,
						})),
						cached: false,
					};
		const view = { ...PAGEVIEW, uuid: "018eebf3-cb48-750b-bfad-36409ea6f2c1" };
		const other = {
			...PAGEVIEW,
			uuid: "018eebf3-cb48-750b-bfad-36409ea6f2c2",
			properties: { ...PAGEVIEW.properties, distinct_id: "user_2" },
		};
		const first = await ingest(payload([view, other, POINTS]), ctx.deps);
		expect(first).toMatchObject({ accepted: 1, too_many: 1 });
		// The other's click and scroll depth, and the `$$heatmap`'s click: none of the one handed back.
		expect(ctx.rows.map((row) => [row.distinct_id, row.type])).toEqual([
			["user_1", "click"],
			["user_2", "click"],
			["user_2", "scrolldepth"],
		]);
		expect(ctx.rows[0]?.current_url).toBe("http://localhost:3000/");
		expect(first.heatmap_bytes).toBe(ctx.rows.reduce((sum, row) => sum + heatmapRowBytes(row), 0));
		// It comes again with the points it came with, and they are kept then, once.
		expect(first.again).toHaveLength(1);
		expect(first.again[0]?.properties?.$heatmap_data).toEqual(PAGEVIEW.properties.$heatmap_data);
		unasked.clear();
		const before = ctx.rows.length;
		const second = await ingest(payload(first.again), ctx.deps);
		expect(second).toMatchObject({ accepted: 1, too_many: 0 });
		const mine = ctx.rows.slice(before);
		expect(mine.map((row) => [row.distinct_id, row.type])).toEqual([
			["user_1", "click"],
			["user_1", "scrolldepth"],
		]);
		expect(second.heatmap_bytes).toBe(mine.reduce((sum, row) => sum + heatmapRowBytes(row), 0));
		// One page view each stored, without its points.
		expect(ctx.emitted.map((event) => event.distinct_id).sort()).toEqual(["user_1", "user_2"]);
		expect(ctx.emitted.every((event) => !event.properties.includes("$heatmap_data"))).toBe(true);
		expect(ctx.usage.map((record) => record.row_bytes ?? 0).every((bytes) => bytes > 0)).toBe(true);
	});

	it("hands an event with no uuid back with its points too", async () => {
		const ctx = setup({ heatmaps_opt_in: true });
		let asked = false;
		ctx.deps.people.process = async (_p, id, steps) =>
			asked
				? {
						results: steps.map(() => ({
							person_id: `person_${id}`,
							properties: {},
							created_at: NOW,
						})),
						cached: false,
					}
				: { results: [], cached: false, later: true };
		const first = await ingest(payload([PAGEVIEW]), ctx.deps);
		expect(first).toMatchObject({ accepted: 0, too_many: 1, heatmap_bytes: 0 });
		expect(ctx.rows).toEqual([]);
		expect(first.again[0]?.properties?.$heatmap_data).toEqual(PAGEVIEW.properties.$heatmap_data);
		asked = true;
		await ingest(payload(first.again), ctx.deps);
		expect(ctx.rows.map((row) => row.type)).toEqual(["click", "scrolldepth"]);
	});

	it("keeps the points of an exception sent without a uuid, which error tracking gives one: stored, or handed back with them", async () => {
		const exception = {
			event: "$exception",
			properties: {
				...PAGEVIEW.properties,
				$exception_list: [{ type: "Error", value: "boom" }],
			},
		};
		const processing = (ctx: ReturnType<typeof setup>) => {
			ctx.deps.exceptions = {
				process: async (_project, events) =>
					events.map((one) => ({ kind: "processed" as const, properties: one.properties })),
			};
			return ctx;
		};
		// Stored: its click and its scroll depth kept with it.
		const kept = processing(setup({ heatmaps_opt_in: true }));
		const stored = await ingest(payload([exception]), kept.deps);
		expect(stored).toMatchObject({ accepted: 1, too_many: 0 });
		expect(kept.rows.map((row) => row.type)).toEqual(["click", "scrolldepth"]);
		expect(stored.heatmap_bytes).toBe(
			kept.rows.reduce((sum, row) => sum + heatmapRowBytes(row), 0),
		);
		expect(kept.emitted[0]?.properties.includes("$heatmap_data")).toBe(false);

		// Handed back: under the uuid error tracking gave it, with its points, none sent yet.
		const back = processing(setup({ heatmaps_opt_in: true }));
		let asked = false;
		back.deps.people.process = async (_p, id, steps) =>
			asked
				? {
						results: steps.map(() => ({
							person_id: `person_${id}`,
							properties: {},
							created_at: NOW,
						})),
						cached: false,
					}
				: { results: [], cached: false, later: true };
		const first = await ingest(payload([exception]), back.deps);
		expect(first).toMatchObject({ accepted: 0, too_many: 1, heatmap_bytes: 0 });
		expect(back.rows).toEqual([]);
		expect(typeof first.again[0]?.uuid).toBe("string");
		expect(first.again[0]?.properties?.$heatmap_data).toEqual(PAGEVIEW.properties.$heatmap_data);
		asked = true;
		const second = await ingest(payload(first.again), back.deps);
		expect(second).toMatchObject({ accepted: 1 });
		expect(back.emitted[0]?.event_id).toBe(first.again[0]?.uuid);
		expect(back.rows.map((row) => row.type)).toEqual(["click", "scrolldepth"]);
	});

	it("keeps each event's own points where two of a request come under one uuid", async () => {
		const ctx = setup({ heatmaps_opt_in: true });
		const of = (id: string, page: string, points: number) => ({
			...PAGEVIEW,
			uuid: "same",
			properties: {
				...PAGEVIEW.properties,
				distinct_id: id,
				$prev_pageview_pathname: undefined,
				$heatmap_data: {
					[page]: Array.from({ length: points }, (_, i) => ({
						x: i,
						y: i,
						target_fixed: false,
						type: "click",
					})),
				},
			},
		});
		await ingest(
			payload([of("user_1", "https://example.com/a", 2), of("user_2", "https://example.com/b", 3)]),
			ctx.deps,
		);
		expect(ctx.emitted).toHaveLength(2);
		expect(ctx.rows.map((row) => row.current_url).sort()).toEqual([
			"https://example.com/a",
			"https://example.com/a",
			"https://example.com/b",
			"https://example.com/b",
			"https://example.com/b",
		]);
	});

	it("sends only the stored events' points where the stream took part of a batch that a deduplicator holds", async () => {
		const ctx = setup({ heatmaps_opt_in: true });
		ctx.deps.dedupe = {
			claim: async () => ({ copies: new Set<number>(), settle: async () => {} }),
		};
		// The stream takes the first event and no more.
		ctx.deps.sink = {
			emit: async (events) => {
				ctx.emitted.push(...events.slice(0, 1));
				throw Object.assign(new Error("down"), { delivered: 1 });
			},
		};
		const of = (id: string, uuid: string) => ({
			...PAGEVIEW,
			uuid,
			properties: { ...PAGEVIEW.properties, distinct_id: id },
		});
		const result = await ingest(
			payload([
				of("user_1", "018eebf3-cb48-750b-bfad-36409ea6f2d1"),
				of("user_2", "018eebf3-cb48-750b-bfad-36409ea6f2d2"),
			]),
			ctx.deps,
		);
		expect(result).toMatchObject({ accepted: 1, unsent: 1 });
		// The stored one's two points; the other's come with it when it is sent again.
		expect(ctx.rows.map((row) => row.distinct_id)).toEqual(["user_1", "user_1"]);
		expect(result.heatmap_bytes).toBe(ctx.rows.reduce((sum, row) => sum + heatmapRowBytes(row), 0));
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
