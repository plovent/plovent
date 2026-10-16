/**
 * @vitest-environment jsdom
 *
 * Autocapture, heatmaps and dead clicks from plovent's own browser library,
 * end to end: a page with `@plovent/browser` and its `autocapture()`,
 * `heatmaps()` and `deadClicks()` extensions, every request it makes going
 * through plovent's own router as a deployment answers it. Remote config lets
 * autocapture run and turns heatmaps and dead clicks on for the project
 * (`HEATMAPS_OPT_IN`, `CAPTURE_DEAD_CLICKS`), and Capture V1 keeps what is
 * sent. Then what was kept is asked as the API answers it, read through
 * DuckDB: an action matching the click's element chain counts it (API.md
 * §5.14), the heatmap question finds its point (§5.17), and web stats'
 * frustration metrics count the dead click on its page (§5.13).
 */

import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryHeatmapSink, MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { handleApi, MemoryTokenStore } from "../packages/api/src/index.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import { MemoryFlagStore } from "../packages/flags/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import { LOCAL_CATALOG } from "../packages/query/src/index.ts";
import { type Made, type MadeHeatmap, madeEngine } from "../packages/query/src/made.fixture.ts";

const ADMIN = "admin-secret-for-tests";
const TOKEN = "phc_plovent_browser_autocapture";
// The project `madeEngine` writes its events and points as.
const PROJECT = "test";
const HOST = "https://ingest.example.test";
const BROWSER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/**
 * The browser library, imported where the page runs, by a path this
 * directory's typecheck does not follow: the library is typed against the
 * DOM, and this directory against Workers. Typed here by what the test uses.
 */
interface Extension {
	readonly isEnabled: boolean;
	ready(): Promise<boolean>;
}
interface BrowserClient {
	readonly distinctId: string;
	getExtension(name: string): Extension | undefined;
	flush(): Promise<void>;
	shutdown(timeoutMs?: number): Promise<void>;
}
type Factory = (options?: Record<string, unknown>) => unknown;
const BROWSER = "../packages/browser/src";
const library = async () => {
	const core = (await import(/* @vite-ignore */ `${BROWSER}/core.ts`)) as {
		createPostHog: (options: Record<string, unknown>) => Promise<BrowserClient>;
	};
	const { webAnalytics } = (await import(/* @vite-ignore */ `${BROWSER}/web/web.ts`)) as {
		webAnalytics: Factory;
	};
	const { analytics } = (await import(/* @vite-ignore */ `${BROWSER}/analytics.ts`)) as {
		analytics: Factory;
	};
	const { autocapture } = (await import(/* @vite-ignore */ `${BROWSER}/autocapture/index.ts`)) as {
		autocapture: Factory;
	};
	const { heatmaps } = (await import(/* @vite-ignore */ `${BROWSER}/heatmaps/index.ts`)) as {
		heatmaps: Factory;
	};
	const { deadClicks } = (await import(/* @vite-ignore */ `${BROWSER}/dead-clicks/index.ts`)) as {
		deadClicks: Factory;
	};
	return { ...core, analytics, webAnalytics, autocapture, heatmaps, deadClicks };
};

/** The page jsdom gives the test, by what it uses. */
const page = globalThis as unknown as {
	document: {
		body: { innerHTML: string };
		getElementById(id: string): { dispatchEvent(event: unknown): boolean } | null;
	};
	location: { pathname: string };
	MouseEvent: new (type: string, init: Record<string, unknown>) => unknown;
};

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/** A deployment that keeps heatmaps and dead clicks, in memory: the router, ingest and the points. */
function deployment() {
	const sink = new MemorySink();
	const heatmapSink = new MemoryHeatmapSink();
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === TOKEN
					? {
							project_id: PROJECT,
							enabled: true,
							quota: null,
							heatmaps_opt_in: true,
							capture_dead_clicks: true,
						}
					: null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink,
		heatmaps: heatmapSink,
		meter: new NoopMeter(),
		clock: { now: () => Date.now() },
	};
	const asked: string[] = [];
	/** Every request the page makes, answered as the Worker answers it. */
	const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
		// A gzipped batch is jsdom's Blob, which Node's Request does not take: its bytes instead.
		const body = init.body as Blob | string | undefined | null;
		const bytes =
			body === undefined || body === null
				? undefined
				: typeof body === "string"
					? new TextEncoder().encode(body)
					: new Uint8Array(await body.arrayBuffer());
		const request = new Request(String(input), {
			method: init.method ?? "GET",
			headers: init.headers as Record<string, string>,
			...(bytes ? { body: bytes } : {}),
		});
		// A browser always says who it is; Node's Request does not, and Capture V1 requires it.
		if (!request.headers.has("user-agent")) request.headers.set("user-agent", BROWSER_AGENT);
		asked.push(new URL(request.url).pathname);
		return handleRequest(request, { deps });
	};
	return { sink, heatmapSink, fetch, asked };
}

async function until(check: () => boolean, ms = 10_000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > ms) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** What the test reads of an answer: a trend's series, or a heatmap's or web stats' rows. */
interface Results {
	series?: Array<{ total: number }>;
	rows?: unknown[];
}

describe.skipIf(!hasDuckDb())(
	"@plovent/browser's autocapture, heatmaps and dead clicks, through plovent",
	() => {
		it("keeps a click as $autocapture, a heatmap point and a dead click, and the API counts each", async () => {
			const deployed = deployment();
			const { createPostHog, analytics, webAnalytics, autocapture, heatmaps, deadClicks } =
				await library();
			const client = await createPostHog({
				projectToken: TOKEN,
				apiHost: `${HOST}/posthog`,
				fetch: deployed.fetch,
				storage: false,
				// jsdom names itself in its user agent, which the client's bot filter drops
				disableBotDetection: true,
				extensions: [
					analytics({ flushAt: 1, flushInterval: 0 }),
					// the page's context: its URL, path and viewport, which points and pages need
					webAnalytics({ capturePageview: false, capturePageleave: false }),
					autocapture(),
					// points sent at once, rather than every five seconds
					heatmaps({ flushIntervalMilliseconds: 50 }),
					// dead after 110 ms of nothing, looked at a second after the click
					deadClicks({ mutationThresholdMs: 100 }),
				],
			});
			// remote config lets autocapture run and turns heatmaps and dead clicks on
			await until(
				() =>
					client.getExtension("autocapture")?.isEnabled === true &&
					client.getExtension("heatmaps")?.isEnabled === true &&
					client.getExtension("deadClicks")?.isEnabled === true,
			);
			expect(deployed.asked).toContain(`/posthog/array/${TOKEN}/config`);

			page.document.body.innerHTML =
				'<main><button id="signup" class="cta">Sign up</button></main>';
			// the page settles first: a change the detector hears after the click would mean it did something
			await new Promise((resolve) => setTimeout(resolve, 50));
			page.document.getElementById("signup")?.dispatchEvent(
				new page.MouseEvent("click", {
					bubbles: true,
					cancelable: true,
					clientX: 40,
					clientY: 30,
				}),
			);

			const kept = (name: string) => deployed.sink.events.filter((event) => event.event === name);
			// Both of the click's points, in whichever order they land: the click's own
			// and the dead click's, which the heatmap collector records too, as
			// posthog-js's does.
			const pointsOf = (type: string) =>
				deployed.heatmapSink.rows.filter((row) => row.type === type);
			await until(
				() =>
					kept("$autocapture").length === 1 &&
					kept("$dead_click").length === 1 &&
					pointsOf("click").length === 1 &&
					pointsOf("deadclick").length === 1,
			);
			await client.flush();
			await client.shutdown();

			// The click, as Capture V1 kept it: its chain in the events table's own column.
			const [click] = kept("$autocapture");
			expect(click?.elements_chain).toContain('button.cta:attr__class="cta"attr__id="signup"');
			const clicked = JSON.parse(click?.properties ?? "{}") as Record<string, unknown>;
			expect(clicked).toMatchObject({ $event_type: "click", $el_text: "Sign up" });
			expect(clicked).not.toHaveProperty("$elements");
			// The point, never an event.
			expect(deployed.sink.events.filter((event) => event.event === "$$heatmap")).toEqual([]);
			expect(pointsOf("click")).toEqual([
				expect.objectContaining({
					project_id: PROJECT,
					type: "click",
					x: Math.round(40 / 16),
					y: Math.round(30 / 16),
					pointer_target_fixed: false,
				}),
			]);
			expect(pointsOf("deadclick")).toEqual([
				expect.objectContaining({ project_id: PROJECT, type: "deadclick", x: Math.round(40 / 16) }),
			]);
			expect(deployed.heatmapSink.rows).toHaveLength(2);
			const [dead] = kept("$dead_click");
			expect(dead?.elements_chain).toContain('attr__id="signup"');

			// The events, as the events table keeps them: the page's URL, host and path, which ingest
			// keeps in columns of their own, put back with the rest for the fixture to place.
			const made: Made[] = deployed.sink.events.map((event) => ({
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
				...(event.elements_chain === null ? {} : { elements_chain: event.elements_chain }),
			}));
			const points: MadeHeatmap[] = deployed.heatmapSink.rows.map((row) => ({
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

			const now = Date.now();
			const window = { from: day(now - 86_400_000), to: day(now + 86_400_000) };
			const flags = new MemoryFlagStore();
			// The page is served from localhost, a test host the project's
			// questions leave out by default (API.md §5.16): count it here.
			await flags.changeProjectSettings({ test_account_filters_default_checked: false }, now);
			await flags.createAction(
				{
					name: "Signed up",
					steps: [{ event: "$autocapture", selector: "button.cta", text: "Sign up" }],
				},
				"admin",
				now,
			);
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
				const body = (await response?.json()) as { results: Results };
				expect(response?.status, JSON.stringify(body)).toBe(200);
				return body.results;
			};

			// An action matching the element chain counts the click.
			const trend = await ask({
				kind: "trend",
				window,
				interval: "total",
				series: [{ action: 1 }],
			});
			expect(trend.series?.[0]?.total).toBe(1);

			// The heatmap question finds its point.
			const heatmap = await ask({ kind: "heatmap", type: "click", window });
			expect(heatmap.rows).toEqual([
				expect.objectContaining({ count: 1, pointer_target_fixed: false }),
			]);

			// Web stats' frustration metrics count the dead click on its page.
			const frustration = await ask({
				kind: "web_stats",
				breakdown: "frustration_metrics",
				window,
			});
			expect(frustration.rows).toEqual([
				expect.objectContaining({
					breakdown_value: page.location.pathname,
					dead_clicks: [1, null],
					rage_clicks: [0, null],
				}),
			]);
		}, 30_000);
	},
);
