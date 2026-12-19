/**
 * Heatmaps as posthog-js records them, replayed through Plovent (API.md
 * §5.17): posthog-js in headless Chrome (`adapters/chrome/posthog-heatmaps.js`),
 * its heatmaps turned on by Plovent's own remote config, clicking at known
 * places on an element that scrolls with the page and one fixed to the
 * viewport, rage clicking, resting the pointer, scrolling, and leaving a page
 * for another, then that one for a third by the History API.
 *
 * Each request goes through Plovent's router as sent, at the time it was
 * sent, and what is kept is held to PostHog. The points posthog-js sent are
 * first held to what the page did, as posthog-js works a point out
 * (`Heatmaps._getProperties` and `_onClick` in its `heatmaps.ts`, the rage by
 * its `RageClick`'s defaults). Then each is a row of the `heatmaps` table as
 * PostHog's ingestion makes one
 * (`nodejs/src/ingestion/pipelines/heatmaps/extract-heatmap-data-step.ts` at
 * `6e7cc9f`), never an event: each coordinate and the viewport over 16,
 * rounded as JavaScript rounds; a page view's or page leave's
 * `$prev_pageview_max_scroll` a `scrolldepth` point at the page before. And
 * the heatmap and scroll depth questions answer them as PostHog's heatmaps
 * API does (`products/web_analytics/backend/api/heatmaps_api.py` at
 * `6e7cc9f`: `DEFAULT_QUERY`, `FOLD_SUMMARY_QUERY` and `SCROLL_DEPTH_QUERY`).
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryHeatmapSink, MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { handleApi, MemoryTokenStore } from "../packages/api/src/index.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import { MemoryFlagStore } from "../packages/flags/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import { LOCAL_CATALOG } from "../packages/query/src/index.ts";
import { type Made, type MadeHeatmap, madeEngine } from "../packages/query/src/made.fixture.ts";

const DIR = join(import.meta.dirname, "heatmaps");
const ADMIN = "admin-secret-for-tests";
const HOST = "https://ingest.example.test";
// The project `madeEngine` writes its events and points as.
const PROJECT = "test";
/** PostHog's `SCALE_FACTOR`: a point is a 16-pixel cell. */
const SCALE = 16;

interface Click {
	page: string;
	selector: string;
	clientX: number;
	clientY: number;
	scrollX: number;
	scrollY: number;
	fixed: boolean;
	times: number;
}

interface Recorded {
	sdk: { name: string; version: string };
	recorded_at: number;
	token: string;
	did: {
		viewport: { width: number; height: number };
		pages: string[];
		clicks: Click[];
		rests: Array<Omit<Click, "selector" | "fixed" | "times">>;
		scrolled: Record<string, number>;
	};
	requests: Array<{
		at: number;
		method: string;
		path: string;
		query: string;
		headers: Record<string, string>;
		body?: string;
		answer: { status: number; body?: string };
	}>;
}

interface Point {
	x: number;
	y: number;
	target_fixed: boolean;
	type: string;
}

interface WireEvent {
	uuid: string;
	event: string;
	timestamp: string;
	properties: Record<string, unknown> & { $heatmap_data?: Record<string, Point[]> };
}

/** The posthog-js the adapters install: its heatmaps are recorded again when it moves. */
const VERSION = (
	JSON.parse(readFileSync(join(import.meta.dirname, "adapters", "package.json"), "utf8")) as {
		dependencies: Record<string, string>;
	}
).dependencies["posthog-js"];

const recorded = JSON.parse(
	readFileSync(join(DIR, `posthog-js@${VERSION}.json`), "utf8"),
) as Recorded;

/** A request's events as posthog-js put them on the wire: gzipped, or a beacon's base64 form. */
function eventsOf(body: Buffer): { events: WireEvent[]; sentAt: string | null } {
	let text = (body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body).toString("utf8");
	if (text.startsWith("data=")) {
		text = Buffer.from(decodeURIComponent(text.slice("data=".length)), "base64").toString("utf8");
	}
	const json = JSON.parse(text) as WireEvent[] | { batch?: WireEvent[]; sent_at?: string };
	if (Array.isArray(json)) return { events: json, sentAt: null };
	return {
		events: json.batch ?? [json as unknown as WireEvent],
		sentAt: json.sent_at ?? null,
	};
}

const captures = recorded.requests
	.filter((request) => request.body !== undefined)
	.map((request) => {
		const body = Buffer.from(request.body as string, "base64");
		return { request, body, ...eventsOf(body) };
	});
const sentEvents = captures.flatMap(({ events }) => events);
const origin = new URL(sentEvents[0]?.properties.$current_url as string).origin;
const pageUrl = (pathname: string) => `${origin}${pathname}`;

/** Every point posthog-js sent, by page, in the order it sent them. */
function pointsSent(): Map<string, Point[]> {
	const pages = new Map<string, Point[]>();
	for (const event of sentEvents) {
		for (const [url, points] of Object.entries(event.properties.$heatmap_data ?? {})) {
			pages.set(url, [...(pages.get(url) ?? []), ...points]);
		}
	}
	return pages;
}

/**
 * The rows PostHog's ingestion makes of an event (`extractScrollDepthHeatmapData`):
 * its `$heatmap_data`, with its previous page view's deepest scroll added as a
 * `scrolldepth` point at that page, each coordinate and the viewport over 16.
 */
function posthogRows(event: WireEvent, timestamp: number) {
	const p = event.properties;
	const data: Record<string, Point[]> = { ...p.$heatmap_data };
	if (p.$prev_pageview_pathname && p.$current_url) {
		const previous = new URL(p.$current_url as string);
		previous.pathname = p.$prev_pageview_pathname as string;
		const url = previous.toString();
		data[url] = [
			...(data[url] ?? []),
			{
				x: 0,
				y: p.$prev_pageview_max_scroll as number,
				target_fixed: false,
				type: "scrolldepth",
			},
		];
	}
	return Object.entries(data).flatMap(([url, points]) =>
		points.map((point) => ({
			project_id: PROJECT,
			session_id: String(p.$session_id),
			distinct_id: p.distinct_id as string,
			timestamp,
			x: Math.round(point.x / SCALE),
			y: Math.round(point.y / SCALE),
			scale_factor: SCALE,
			viewport_width: Math.round((p.$viewport_width as number) / SCALE),
			viewport_height: Math.round((p.$viewport_height as number) / SCALE),
			pointer_target_fixed: point.target_fixed,
			current_url: url,
			type: point.type,
			sample_interval: null,
			exposures: null,
		})),
	);
}

/** A deployment that keeps heatmaps, in memory, for a project that has opted in or not. */
function deployment(optedIn = true) {
	let now = 0;
	const sink = new MemorySink();
	const heatmaps = new MemoryHeatmapSink();
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === recorded.token
					? { project_id: PROJECT, enabled: true, quota: null, heatmaps_opt_in: optedIn }
					: null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink,
		heatmaps,
		meter: new NoopMeter(),
		clock: { now: () => now },
	};
	const send = (at: number, request: Request) => {
		now = at;
		return handleRequest(request, { deps });
	};
	return { sink, heatmaps, send };
}

async function replayed(optedIn = true) {
	const deployed = deployment(optedIn);
	const answers = [];
	for (const { request, body } of captures) {
		const response = await deployed.send(
			request.at,
			new Request(`${HOST}/posthog${request.path}${request.query}`, {
				method: request.method,
				headers: request.headers,
				body,
			}),
		);
		answers.push({ status: response.status, body: await response.text() });
	}
	return { ...deployed, answers };
}

/** The config remote config gives posthog-js, from `config.js` as it was answered. */
function configIn(script: string): Record<string, unknown> {
	const match = /config: (\{.*\}),\n/.exec(script);
	if (!match) throw new Error("no config in the script");
	return JSON.parse(match[1] as string) as Record<string, unknown>;
}

/** PostHog's `build_heatmaps_config` for an organisation without limits (API.md §5.17). */
const HEATMAPS_ON = { captureMode: "all", urlAllowlist: [], urlAllowlistEnforced: false };

describe(`${recorded.sdk.name}@${recorded.sdk.version}, recording heatmaps in Chrome`, () => {
	it("was turned on by Plovent's remote config, as posthog-js reads it, and then sent its points", async () => {
		const config = recorded.requests.find((request) =>
			/^\/array\/[^/]+\/config\.js$/.test(request.path),
		);
		expect(config?.answer.status).toBe(200);
		// `Heatmaps.onRemoteConfig`: on where `response.heatmaps` is truthy.
		expect(configIn(config?.answer.body as string).heatmaps).toEqual(HEATMAPS_ON);
		expect(sentEvents.some((event) => event.event === "$$heatmap")).toBe(true);

		// The router answers so now, and says off for a project that has not opted in.
		for (const [optedIn, heatmaps] of [
			[true, HEATMAPS_ON],
			[false, false],
		] as const) {
			const { send } = deployment(optedIn);
			const answer = await send(
				recorded.recorded_at,
				new Request(`${HOST}/posthog/array/${recorded.token}/config`),
			);
			expect(((await answer.json()) as { heatmaps: unknown }).heatmaps).toEqual(heatmaps);
		}
	});

	it("sent each click and rest where the page had them, as posthog-js works a point out", () => {
		const sent = pointsSent();
		// `_getProperties`: the viewport's place, plus the page's scroll unless the element,
		// or one it is in, is fixed or sticky.
		const at = (one: Omit<Click, "selector" | "times" | "fixed">, fixed: boolean) => ({
			x: one.clientX + (fixed ? 0 : one.scrollX),
			y: one.clientY + (fixed ? 0 : one.scrollY),
			target_fixed: fixed,
		});
		for (const page of new Set(recorded.did.clicks.map((click) => click.page))) {
			const expected = recorded.did.clicks
				.filter((click) => click.page === page)
				.flatMap((click) =>
					Array.from({ length: click.times }, (_, i) => [
						// `RageClick`'s defaults: the third click within a second and 30 pixels
						// is a rage, its point captured before the click's own.
						...(i === 2 ? [{ ...at(click, click.fixed), type: "rageclick" }] : []),
						{ ...at(click, click.fixed), type: "click" },
					]).flat(),
				);
			const clicks = (sent.get(pageUrl(page)) ?? []).filter(
				(point) => point.type === "click" || point.type === "rageclick",
			);
			expect(clicks, page).toEqual(expected);
		}
		for (const rest of recorded.did.rests) {
			// `_onMouseMove`: a point half a second after the pointer stops.
			expect(sent.get(pageUrl(rest.page))).toContainEqual({
				...at(rest, false),
				type: "mousemove",
			});
		}
		// And dead clicks, which posthog-js's heatmaps always look for.
		expect([...sent.values()].flat().some((point) => point.type === "deadclick")).toBe(true);
	});

	it("is answered as PostHog's capture answers, every request", async () => {
		const { answers } = await replayed();
		expect(answers).toEqual(captures.map(() => ({ status: 200, body: '{"status":"Ok"}' })));
	});

	it("keeps every point as a row, as PostHog's ingestion makes them, and never as an event", async () => {
		const { heatmaps, sink } = await replayed();
		// Each event's time as PostHog's capture corrects it for the client's clock:
		// when it arrived, less how long before `sent_at` it was taken.
		const expected = captures.flatMap(({ request, events, sentAt }) =>
			events.flatMap((event) =>
				posthogRows(
					event,
					request.at - (Date.parse(sentAt as string) - Date.parse(event.timestamp)),
				),
			),
		);
		expect(heatmaps.rows).toEqual(expected);
		const sentPoints = [...pointsSent().values()].flat().length;
		const pageViews = sentEvents.filter((event) => event.properties.$prev_pageview_pathname);
		expect(heatmaps.rows).toHaveLength(sentPoints + pageViews.length);
		expect(sink.events.filter((event) => event.event === "$$heatmap")).toEqual([]);
	});

	it("keeps each page's deepest scroll at that page, from the next page view or page leave", async () => {
		const { heatmaps } = await replayed();
		const depths = heatmaps.rows
			.filter((row) => row.type === "scrolldepth")
			.map((row) => [new URL(row.current_url).pathname, row.y * SCALE]);
		// The first page left by a link, the second for a third by the History API,
		// and the third left as the tab went elsewhere, as deep as the second.
		const deepest = (page: string) =>
			Math.round((recorded.did.scrolled[page] as number) / SCALE) * SCALE;
		expect(depths).toEqual([
			["/", deepest("/")],
			["/second", deepest("/second")],
			["/second/next", deepest("/second")],
		]);
	});

	it("stores the page views and page leaves, without their points and with their scroll", async () => {
		const { sink } = await replayed();
		expect(sink.events.map((event) => event.event)).toEqual(
			sentEvents.filter((event) => event.event !== "$$heatmap").map((event) => event.event),
		);
		for (const event of sink.events) {
			const properties = JSON.parse(event.properties) as Record<string, unknown>;
			expect(properties).not.toHaveProperty("$heatmap_data");
			const sent = sentEvents.find((one) => one.uuid === event.event_id);
			expect(properties.$prev_pageview_max_scroll).toEqual(
				sent?.properties.$prev_pageview_max_scroll,
			);
		}
	});

	it("keeps none of them for a project that has not opted in, as PostHog's ingestion would", async () => {
		// Plovent's documented difference (API.md §5.17): off at ingest too.
		const { heatmaps, answers } = await replayed(false);
		expect(heatmaps.rows).toEqual([]);
		expect(answers.every((answer) => answer.status === 200)).toBe(true);
	});
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** ClickHouse's `round(x, 2)` of a float: half to even. */
function round2(value: number): number {
	const hundredths = value * 100;
	const floor = Math.floor(hundredths);
	const rest = hundredths - floor;
	const rounded = rest > 0.5 ? floor + 1 : rest < 0.5 ? floor : floor % 2 === 0 ? floor : floor + 1;
	return rounded / 100;
}

type Row = ReturnType<typeof posthogRows>[number];

/** PostHog's `DEFAULT_QUERY` and `FOLD_SUMMARY_QUERY`, with `hide_zero_coordinates`, of one type's rows. */
function posthogHeatmap(rows: Row[], type: string) {
	const ofType = rows.filter((row) => row.type === type && !(row.x === 0 && row.y === 0));
	const cells = new Map<
		string,
		{ count: number; pointer_y: number; pointer_relative_x: number; pointer_target_fixed: boolean }
	>();
	for (const row of ofType) {
		const cell = {
			pointer_target_fixed: row.pointer_target_fixed,
			pointer_relative_x: round2(row.x / row.viewport_width),
			pointer_y: row.y * row.scale_factor,
		};
		const key = JSON.stringify(cell);
		const seen = cells.get(key) ?? { ...cell, count: 0 };
		seen.count += 1;
		cells.set(key, seen);
	}
	const unfixed = ofType.filter((row) => !row.pointer_target_fixed);
	const below = unfixed.filter((row) => row.y > row.viewport_height).length;
	const heights = ofType.map((row) => row.viewport_height * row.scale_factor).sort((a, b) => a - b);
	return {
		rows: [...cells.values()],
		fold: {
			total_count: unfixed.length,
			below_fold_count: below,
			pct_below_fold: unfixed.length ? Math.round((1000 * below) / unfixed.length) / 10 : 0,
			median_viewport_height: heights[Math.floor(heights.length / 2)],
		},
	};
}

/** PostHog's `SCROLL_DEPTH_QUERY`: 100-pixel buckets of each view's deepest viewport bottom, shallowest first. */
function posthogScrollDepth(rows: Row[]) {
	const buckets = new Map<number, number>();
	for (const row of rows.filter((one) => one.type === "scrolldepth")) {
		const bucket = Math.floor(((row.y + row.viewport_height) * row.scale_factor) / 100) * 100;
		buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);
	}
	const ordered = [...buckets.entries()].sort(([a], [b]) => a - b);
	return ordered.map(([bucket, count]) => ({
		scroll_depth_bucket: bucket,
		bucket_count: count,
		cumulative_count: ordered
			.filter(([deeper]) => deeper >= bucket)
			.reduce((sum, [, n]) => sum + n, 0),
	}));
}

interface HeatmapAnswer {
	rows: Array<Record<string, unknown>>;
	fold?: Record<string, unknown>;
	has_more?: boolean;
}

describe.skipIf(!hasDuckDb())(
	`${recorded.sdk.name}@${recorded.sdk.version}'s heatmaps, asked through the API`,
	() => {
		it("answers the heatmap and scroll depth questions as PostHog's heatmaps API", async () => {
			const { sink, heatmaps } = await replayed();
			const made: Made[] = sink.events.map((event) => ({
				person: event.distinct_id,
				event: event.event,
				at: new Date(event.timestamp).toISOString(),
				session: event.session_id,
				properties: {
					...(JSON.parse(event.properties) as Record<string, unknown>),
					...(event.url === null ? {} : { $current_url: event.url }),
					...(event.host === null ? {} : { $host: event.host }),
					...(event.pathname === null ? {} : { $pathname: event.pathname }),
				},
			}));
			const points: MadeHeatmap[] = heatmaps.rows.map((row) => ({
				session_id: row.session_id,
				distinct_id: row.distinct_id,
				at: new Date(row.timestamp).toISOString(),
				x: row.x,
				y: row.y,
				scale_factor: row.scale_factor,
				viewport_width: row.viewport_width,
				viewport_height: row.viewport_height,
				pointer_target_fixed: row.pointer_target_fixed,
				current_url: row.current_url,
				type: row.type,
			}));
			const { engine, done } = madeEngine(made, [], [], points);
			cleanups.push(done);

			const now = recorded.recorded_at;
			const window = { from: day(now - 86_400_000), to: day(now + 86_400_000) };
			const flags = new MemoryFlagStore();
			// The page is served from localhost, a test host the project's
			// questions leave out by default (API.md §5.16): count it here.
			await flags.changeProjectSettings({ test_account_filters_default_checked: false }, now);
			const ask = async (question: Record<string, unknown>) => {
				const response = await handleApi(
					new Request(`${HOST}/v0/query`, {
						method: "POST",
						headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
						body: JSON.stringify(question),
					}),
					{ ADMIN_TOKEN: ADMIN, PROJECT_ID: PROJECT },
					{
						tokens: new MemoryTokenStore(),
						flags,
						now: () => now,
						engine,
						build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
					},
				);
				const body = (await response?.json()) as { results: HeatmapAnswer };
				expect(response?.status, JSON.stringify(body)).toBe(200);
				return body.results;
			};

			const rows = heatmaps.rows as unknown as Row[];
			for (const type of ["click", "rageclick", "deadclick", "mousemove"]) {
				const answer = await ask({ kind: "heatmap", type, window });
				const expected = posthogHeatmap(rows, type);
				expect(expected.rows.length, type).toBeGreaterThan(0);
				// Hottest first; PostHog's order among cells of one count is ClickHouse's.
				expect(answer.rows, type).toHaveLength(expected.rows.length);
				expect(answer.rows, type).toEqual(expect.arrayContaining(expected.rows));
				const counts = answer.rows.map((row) => row.count as number);
				expect(counts, type).toEqual([...counts].sort((a, b) => b - a));
				expect(answer.fold, type).toEqual(expected.fold);
				expect(answer.has_more, type).toBe(false);
			}
			// The rage clicked button, clicked three times, is the hottest click: its cell's
			// top 1,200 pixels down the page, 704 of the viewport's 1,024 across.
			const clicks = await ask({ kind: "heatmap", type: "click", window });
			expect(clicks.rows[0]).toEqual({
				count: 3,
				pointer_y: 1200,
				pointer_relative_x: round2(Math.round(704 / SCALE) / Math.round(1024 / SCALE)),
				pointer_target_fixed: false,
			});

			// One page's, as the toolbar asks for the page it is on: `url_exact`, PostHog's
			// `trimRight(current_url, '/') = trimRight({url_exact}, '/')`.
			for (const page of ["/", "/second"]) {
				const url = pageUrl(page);
				const onPage = rows.filter(
					(row) => row.current_url.replace(/\/+$/, "") === url.replace(/\/+$/, ""),
				);
				const answer = await ask({ kind: "heatmap", type: "click", url_exact: url, window });
				const expected = posthogHeatmap(onPage, "click");
				expect(answer.rows, page).toHaveLength(expected.rows.length);
				expect(answer.rows, page).toEqual(expect.arrayContaining(expected.rows));
				expect(answer.fold, page).toEqual(expected.fold);
			}

			const depth = await ask({ kind: "scroll_depth", window });
			expect(depth.rows).toEqual(posthogScrollDepth(rows));
		}, 60_000);
	},
);
