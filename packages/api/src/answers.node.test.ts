/**
 * Saved questions' answers (API.md §5.28): `GET /v0/insights/{id}/answer`
 * and `GET /v0/dashboards/{id}/answers`, held to PostHog's tests of an
 * insight read with `refresh` and of a dashboard's `run_insights`, at
 * `6e7cc9f`: `products/product_analytics/backend/tests/api/test_insight.py`
 * (`TestInsight`, `TestInsightErrorHandling`),
 * `posthog/api/test/dashboards/test_dashboard.py` (`TestDashboard`) and
 * `products/dashboards/backend/api/test/test_run_insights.py`. Each test is
 * named after PostHog's, a parameterized one's rows as pytest names them.
 * They run over a project's real `LibraryDO` on `node:sqlite`, their
 * questions answered by DuckDB, their answers cached as `/v0/query`'s are.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - An answer always answers: from the cache, else computed. PostHog's
 *   dashboard read is cache-only, its tile's result `None` on a miss.
 * - A question's window moves every five minutes, the finest it is asked
 *   at, and its cached answer with it: PostHog's read sixteen minutes later
 *   from its cache is one a minute later here.
 * - `filter_override_context`, what an override replaced, is not reported.
 * - A single insight's failure is its answer's status, as `/v0/query`'s is;
 *   a tile's is its own `error`, the dashboard answering. An engine's
 *   failure says what the engine said, as `/v0/query` says it; any other
 *   says nothing of itself.
 * - `from_dashboard` is `dashboard`, and refused for a dashboard the insight
 *   is not on, where PostHog ignores it.
 *
 * Left out: async and streamed modes, cancelling, `output_format`'s LLM
 * text and its budgets, variables, `last_accessed_at` and the access log,
 * cache-outcome metrics, query scans, staleness rules (the cache's entries
 * expire), and warehouse sync warnings (a tile's answer is `/v0/query`'s,
 * whole).
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore } from "@plovent/flags";
import {
	LOCAL_CATALOG,
	MemoryQueryCache,
	type QueryEngine,
	QueryError,
	type QueryPlan,
} from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject, type Project, type ProjectOptions } from "./library.fixture.ts";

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

/**
 * An engine over these events that more can arrive in, as events arrive
 * between two reads, counting what it is asked: PostHog's spy on
 * `execute_hogql_query`.
 */
function arriving(events: Made[]) {
	const over = (all: Made[]) => {
		const { engine, done } = madeEngine(all);
		cleanups.push(done);
		return engine;
	};
	let current = over(events);
	let all = events;
	const runs: QueryPlan[] = [];
	const engine: QueryEngine = {
		run: (plan) => {
			runs.push(plan);
			return current.run(plan);
		},
	};
	return {
		engine,
		runs,
		arrive(more: Made[]) {
			all = [...all, ...more];
			current = over(all);
		},
	};
}

/** A project whose questions DuckDB answers over these events, and whose answers are cached. */
function project(events: Made[] = [], options: ProjectOptions = {}) {
	const data = arriving(events);
	let clock = () => 0;
	const cache = new MemoryQueryCache(() => clock());
	const p = libraryProject(nodeSql(), {
		engine: data.engine,
		cache,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		...options,
	});
	clock = p.now;
	return Object.assign(p, { runs: data.runs, arrive: data.arrive });
}

const PAGEVIEWS: Json = { kind: "trend", series: [{ event: "$pageview" }] };

/**
 * A table's files, as its manifests list them, for pricing a dry run: the
 * same one for every table, as the API's own pricing tests give it.
 */
const FILES = {
	snapshot_id: "1",
	files: [
		{
			content: 0 as const,
			file_size: 50_000_000 + 47 * 5 * 50,
			record_count: 1_000_000,
			ingest: { min: Date.parse("2026-09-01T00:00:00Z"), max: Date.parse("2026-09-30T00:00:00Z") },
			columns: {
				event: 1_000_000,
				timestamp: 2_000_000,
				__ingest_ts: 1_000_000,
				person_key: 8_000_000,
				properties: 30_000_000,
			},
		},
	],
};
const PRICED: Json = {
	kind: "trend",
	window: { from: "2026-09-21", to: "2026-09-23" },
	series: [{ event: "a", math: "dau" }],
};

const event = (key: string, value: unknown, operator = "exact"): Json => ({
	type: "event",
	key,
	operator,
	value,
});

async function createDashboard(p: Project, data: Json = {}): Promise<number> {
	const made = await p.call("POST", "/v0/dashboards", data);
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.id as number;
}

/** An insight saved, and put on each of `dashboards`. */
async function createInsight(p: Project, question: Json, data: Json = {}): Promise<Json> {
	const { dashboards, ...rest } = data;
	const made = await p.call("POST", "/v0/insights", { question, ...rest });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	for (const id of (dashboards as number[] | undefined) ?? []) {
		const placed = await p.call("POST", `/v0/dashboards/${id}/create_insight_tile`, {
			insight: made.body.id,
		});
		expect(placed.status, JSON.stringify(placed.body)).toBe(201);
	}
	return made.body;
}

/** An insight's answer, as `GET …/answer` answers it with these parameters. */
async function answer(
	p: Project,
	id: unknown,
	params: Record<string, unknown> = {},
	expected = 200,
) {
	const query = new URLSearchParams(
		Object.entries(params).map(([key, value]) => [
			key,
			typeof value === "string" ? value : JSON.stringify(value),
		]),
	).toString();
	const got = await p.call("GET", `/v0/insights/${id}/answer${query ? `?${query}` : ""}`);
	expect(got.status, JSON.stringify(got.body)).toBe(expected);
	return got.body;
}

interface Tile {
	id: number;
	order: number;
	insight: Json;
	question: Json;
	answer?: Json;
	error?: Json;
}

async function answers(
	p: Project,
	id: number,
	params: Record<string, string> = {},
	expected = 200,
) {
	const query = new URLSearchParams(params).toString();
	const got = await p.call("GET", `/v0/dashboards/${id}/answers${query ? `?${query}` : ""}`);
	expect(got.status, JSON.stringify(got.body)).toBe(expected);
	return got.body as { tiles: Tile[]; estimate?: Json };
}

/** A trend answer's first series' values; none is a failure, not an empty list. */
function valuesOf(body: Json | undefined): number[] {
	const series = (body?.results as { series?: Array<{ values: number[] }> } | undefined)?.series;
	if (!series?.[0]) throw new Error(`no series in ${JSON.stringify(body)}`);
	return series[0].values;
}
const metaOf = (body: Json | undefined) => body?.meta as Json;
const browsers = (question: Json) =>
	((question.filters as Json[] | undefined) ?? [])
		.filter((filter) => filter.key === "$browser")
		.map((filter) => filter.value);

/** Tiles' ids on a dashboard, by their insights' ids. */
async function tileIds(p: Project, dashboard: number): Promise<Map<unknown, number>> {
	const read = await p.call("GET", `/v0/dashboards/${dashboard}`);
	return new Map(
		(read.body.tiles as Json[]).map((tile) => [
			(tile.insight as Json | null)?.id,
			tile.id as number,
		]),
	);
}

// ---------------------------------------------------------------------------
// One insight's answer.

describe.skipIf(!hasDuckDb())("test_insight.py: TestInsight, answers", () => {
	const SEEN: Made[] = [
		{ person: "1", event: "$pageview", at: "2012-01-14 03:21:34", properties: { prop: "val" } },
		{
			person: "2",
			event: "$pageview",
			at: "2012-01-14 03:21:34",
			properties: { prop: "another_val" },
		},
		{
			person: "2",
			event: "$pageview",
			at: "2012-01-14 03:21:34",
			properties: { prop: "val", another: "never_return_this" },
		},
	];
	const NOT_THIS = event("another", "never_return_this", "is_not");

	for (const [name, filters] of [
		// A group, which is what's actually used these days.
		["0", [{ any: [NOT_THIS] }]],
		// A classic list of filters.
		["1", [NOT_THIS]],
	] as const) {
		it(`test_insight_refreshing_query_${name}`, async () => {
			const p = project(SEEN);
			const question = { ...PAGEVIEWS, filters };
			p.travel("2012-01-15T04:01:34Z");
			const dashboard = await createDashboard(p, { filters: { window: { from: "-14d" } } });
			const insight = await createInsight(p, question, { dashboards: [dashboard] });
			// Saving asks nothing.
			expect(p.runs).toHaveLength(0);

			let body = await answer(p, insight.id, { refresh: "true" });
			expect(p.runs).toHaveLength(1);
			expect(valuesOf(body.answer as Json)).toEqual([0, 0, 0, 0, 0, 0, 2, 0]);
			expect(metaOf(body.answer as Json)).toMatchObject({
				cached: false,
				computed_at: "2012-01-15T04:01:34Z",
			});
			expect((await p.call("GET", `/v0/insights/${insight.id}`)).body.last_modified_at).toBe(
				"2012-01-15T04:01:34Z",
			);

			p.travel("2012-01-15T05:01:34Z");
			// An event since: before 05:00, where the answer's window ends, its last whole five minutes.
			p.arrive([{ person: "1", event: "$pageview", at: "2012-01-15 04:31:34" }]);
			body = await answer(p, insight.id, { refresh: "true" });
			expect(p.runs).toHaveLength(2);
			expect(valuesOf(body.answer as Json)).toEqual([0, 0, 0, 0, 0, 0, 2, 1]);
			expect(metaOf(body.answer as Json)).toMatchObject({
				cached: false,
				computed_at: "2012-01-15T05:01:34Z",
			});
			// Did not change.
			expect((await p.call("GET", `/v0/insights/${insight.id}`)).body.last_modified_at).toBe(
				"2012-01-15T04:01:34Z",
			);

			p.travel("2012-01-15T05:02:34Z");
			body = await answer(p, insight.id);
			expect(p.runs).toHaveLength(2);
			expect(valuesOf(body.answer as Json)).toEqual([0, 0, 0, 0, 0, 0, 2, 1]);
			// The cached answer.
			expect(metaOf(body.answer as Json)).toMatchObject({
				cached: true,
				computed_at: "2012-01-15T05:01:34Z",
			});

			p.travel("2012-01-15T05:02:39Z");
			// `/v0/query` answers from the same cached answer.
			const direct = await p.call("POST", "/v0/query", question);
			expect(direct.status, JSON.stringify(direct.body)).toBe(200);
			expect(p.runs).toHaveLength(2);
			expect(valuesOf(direct.body)).toEqual([0, 0, 0, 0, 0, 0, 2, 1]);
			expect(metaOf(direct.body)).toMatchObject({
				cached: true,
				computed_at: "2012-01-15T05:01:34Z",
			});

			p.travel("2012-01-16T05:01:34Z");
			// On the dashboard, its last 14 days.
			body = await answer(p, insight.id, { refresh: "true", dashboard: String(dashboard) });
			expect(p.runs).toHaveLength(3);
			expect(valuesOf(body.answer as Json)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 0]);
			expect(metaOf(body.answer as Json)).toMatchObject({
				cached: false,
				computed_at: "2012-01-16T05:01:34Z",
			});
			expect((await p.call("GET", `/v0/insights/${insight.id}`)).body.last_modified_at).toBe(
				"2012-01-15T04:01:34Z",
			);

			// A property filter on the dashboard.
			const changed = await p.call("PATCH", `/v0/dashboards/${dashboard}`, {
				filters: {
					filters: [{ type: "event", key: "prop", value: "val" }],
					window: { from: "-14d" },
				},
			});
			expect(changed.status).toBe(200);
			body = await answer(p, insight.id, { refresh: "true", dashboard: String(dashboard) });
			expect(p.runs).toHaveLength(4);
			expect(valuesOf(body.answer as Json)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0]);
		});
	}

	it("test_get_insight_in_dashboard_context (the question asked, and so its SQL, differ)", async () => {
		const p = project();
		const dashboard = await createDashboard(p, {
			name: "the dashboard",
			filters: { window: { from: "-180d" } },
		});
		const insight = await createInsight(p, PAGEVIEWS, { name: "insight", dashboards: [dashboard] });
		const alone = await answer(p, insight.id);
		const onDashboard = await answer(p, insight.id, { dashboard: String(dashboard) });
		expect((alone.question as Json).window).toBeUndefined();
		expect((onDashboard.question as Json).window).toEqual({ from: "-180d" });
		expect(metaOf(alone.answer as Json).sql).not.toEqual(metaOf(onDashboard.answer as Json).sql);
	});

	for (const [name, onDashboard] of [
		["without_dashboard_context", false],
		["with_dashboard_context", true],
	] as const) {
		it(`test_insight_filters_overrides_${name}`, async () => {
			const p = project();
			const insight = await createInsight(p, { ...PAGEVIEWS, window: { from: "-30d" } });
			const params: Record<string, unknown> = { filters_override: { window: { from: "-7d" } } };
			if (onDashboard) {
				const dashboard = await createDashboard(p, { name: "dashboard 1" });
				await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
					insight: insight.id,
				});
				params.dashboard = String(dashboard);
			}
			const body = await answer(p, insight.id, params);
			expect(((body.question as Json).window as Json).from).toBe("-7d");
		});
	}

	it("test_tile_filters_merge_with_dashboard_filters_in_returned_query", async () => {
		const p = project();
		const insight = await createInsight(p, { ...PAGEVIEWS, window: { from: "-30d" } });
		const dashboard = await createDashboard(p, { name: "dashboard 1" });
		await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
			insight: insight.id,
			filters_overrides: { window: { from: "-7d" } },
		});
		const host = { key: "$initial_host", type: "person", operator: "exact", value: ["readdy.ai"] };
		const body = await answer(p, insight.id, {
			dashboard: String(dashboard),
			filters_override: { filters: [host] },
		});
		const question = body.question as Json;
		expect((question.window as Json).from).toBe("-7d");
		expect(question.filters).toEqual([host]);
	});

	it("test_tile_property_override_replaces_insight_and_dashboard_on_same_key", async () => {
		// Insight, dashboard and tile all filter $browser: the tile wins outright on that key, over the
		// insight's own filter and the dashboard's, rather than an impossible intersection.
		const p = project();
		const insight = await createInsight(p, {
			...PAGEVIEWS,
			filters: [event("$browser", ["Chrome"])],
		});
		const dashboard = await createDashboard(p, { name: "dashboard 1" });
		await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
			insight: insight.id,
			filters_overrides: { filters: [event("$browser", ["Firefox"])] },
		});
		const body = await answer(p, insight.id, {
			dashboard: String(dashboard),
			filters_override: { filters: [event("$browser", ["Chrome", "Safari"])] },
		});
		expect(browsers(body.question as Json)).toEqual([["Firefox"]]);
	});

	it("test_tile_ignoring_dashboard_filters_keeps_insight_query_untouched", async () => {
		const p = project();
		const insight = await createInsight(p, { ...PAGEVIEWS, window: { from: "-90d" } });
		const dashboard = await createDashboard(p, { name: "dashboard 1" });
		await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
			insight: insight.id,
			filters_overrides: {
				ignore_dashboard_filters: true,
				filters: [event("$browser", ["Firefox"])],
			},
		});
		const body = await answer(p, insight.id, {
			dashboard: String(dashboard),
			filters_override: { window: { from: "-7d" }, filters: [event("$country", ["US"])] },
		});
		const question = body.question as Json;
		expect((question.window as Json).from).toBe("-90d");
		expect((question.filters as Json[]).filter((one) => one.key === "$country")).toEqual([]);
		expect(browsers(question)).toEqual([["Firefox"]]);
	});

	it("test_dashboard_property_override_replaces_insight_on_same_key", async () => {
		const p = project();
		const insight = await createInsight(p, {
			...PAGEVIEWS,
			filters: [event("$browser", ["Chrome"])],
		});
		const dashboard = await createDashboard(p, { name: "dashboard 1" });
		await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
			insight: insight.id,
		});
		const body = await answer(p, insight.id, {
			dashboard: String(dashboard),
			filters_override: { filters: [event("$browser", ["Safari"])] },
		});
		expect(browsers(body.question as Json)).toEqual([["Safari"]]);
	});

	it("test_grouped_dashboard_property_override_does_not_crash_retrieval", async () => {
		const p = project();
		const insight = await createInsight(p, PAGEVIEWS);
		const dashboard = await createDashboard(p, { name: "dashboard 1" });
		await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
			insight: insight.id,
		});
		const country = event("$country", ["US"]);
		const body = await answer(p, insight.id, {
			dashboard: String(dashboard),
			filters_override: { filters: [{ all: [{ all: [country] }] }] },
		});
		expect((body.question as Json).filters).toEqual([country]);
	});

	it("test_dashboard_breakdown_filter_migration (a dashboard's breakdown replaces a retention's)", async () => {
		const p = project();
		const retention = {
			kind: "retention",
			window: { from: "-30d" },
			target: { event: "$pageview" },
			returning: { event: "$pageview" },
			total_intervals: 7,
		};
		const insight = await createInsight(p, retention, { name: "Test Retention Insight" });
		const dashboard = await createDashboard(p, {
			name: "Test Dashboard",
			filters: { breakdowns: [{ type: "person", property: "browser" }] },
		});
		await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
			insight: insight.id,
		});
		const body = await answer(p, insight.id, { refresh: "true", dashboard: String(dashboard) });
		expect(body.insight).toEqual({ id: insight.id, short_id: insight.short_id });
		expect((body.question as Json).kind).toBe("retention");
		expect((body.question as Json).breakdowns).toEqual([{ type: "person", property: "browser" }]);
		expect((body.answer as Json).kind).toBe("retention");
	});

	it("test_funnel_breakdown_override", async () => {
		const p = project([
			{
				person: "person_1",
				event: "$pageview",
				at: "2026-10-01 12:00:00",
				properties: { $browser: "Chrome", $geoip_country_code: "US" },
			},
		]);
		const funnel = {
			kind: "funnel",
			steps: [{ event: "$pageview" }, { event: "$pageview" }],
			breakdowns: [{ type: "event", property: "$geoip_country_code" }],
		};
		const insight = await createInsight(p, funnel);
		const dashboard = await createDashboard(p, {
			name: "Test Dashboard",
			filters: { breakdowns: [{ type: "event", property: "$browser" }] },
		});
		await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
			insight: insight.id,
		});
		const body = await answer(p, insight.id, { refresh: "true", dashboard: String(dashboard) });
		expect((body.question as Json).breakdowns).toEqual([{ type: "event", property: "$browser" }]);
		const steps = ((body.answer as Json).results as { steps: Array<{ breakdown: unknown }> }).steps;
		expect(steps[0]?.breakdown).toEqual(["Chrome"]);
	});

	it("refuses a dashboard the insight has no tile on, where PostHog ignores it (Plovent's own)", async () => {
		const p = project();
		const insight = await createInsight(p, PAGEVIEWS);
		const dashboard = await createDashboard(p);
		const refused = await answer(p, insight.id, { dashboard: String(dashboard) }, 400);
		expect(refused).toMatchObject({ code: "invalid_value", attr: "dashboard" });
		const bad = await answer(p, insight.id, { filters_override: "{not json" }, 400);
		expect(bad).toMatchObject({ detail: "Invalid JSON passed in filters_override parameter" });
	});

	it("answers by short id, and not a deleted insight (Plovent's own)", async () => {
		const p = project();
		const insight = await createInsight(p, PAGEVIEWS);
		expect((await answer(p, insight.short_id)).insight).toEqual({
			id: insight.id,
			short_id: insight.short_id,
		});
		await p.call("PATCH", `/v0/insights/${insight.id}`, { deleted: true });
		await answer(p, insight.id, {}, 404);
	});

	it("takes `/v0/query`'s run options as parameters: `dry_run` prices, and asks nothing; `max_bytes` (Plovent's own)", async () => {
		const p = project([], { tableFiles: async () => FILES });
		const insight = await createInsight(p, PRICED);
		const body = await answer(p, insight.id, { dry_run: "true" });
		expect((body.answer as Json).results).toBeNull();
		expect(metaOf(body.answer as Json).estimate).toMatchObject({ bytes: 36_000_000, files: 2 });
		expect((body.question as Json).dry_run).toBeUndefined();
		const over = await answer(p, insight.id, { max_bytes: "1000" }, 422);
		expect(over).toMatchObject({ code: "over_budget", attr: "max_bytes" });
		expect(p.runs).toHaveLength(0);
	});
});

describe.skipIf(!hasDuckDb())("test_insight.py: TestInsightErrorHandling", () => {
	/** An engine that fails as this one does. */
	const failing = (error: (plan: QueryPlan) => Error): ProjectOptions => ({
		engine: {
			run: async (plan) => {
				throw error(plan);
			},
		},
	});

	for (const [name, error, status, code] of [
		[
			"engine refused (ExposedHogQLError)",
			(plan: QueryPlan) => new QueryError("Invalid syntax", plan, 400),
			422,
			"engine_refused",
		],
		["RuntimeError", () => new Error("Unexpected calculation failure"), 502, "engine_failed"],
	] as const) {
		it(`test_retrieve_degrades_in_place_for_non_capacity_errors_${name.replaceAll(/[^a-z]+/gi, "_")} (the answer's own status, as /v0/query's)`, async () => {
			const p = project([], failing(error));
			const insight = await createInsight(p, PAGEVIEWS);
			const failed = await answer(p, insight.id, { refresh: "true" }, status);
			expect(failed.code).toBe(code);
		});
	}

	it("test_retrieve_labels_every_capacity_failure_as_rate_limited (R2 SQL's 429: `throttled`)", async () => {
		const p = project(
			[],
			failing((plan) => new QueryError("too many queries", plan, 429)),
		);
		const insight = await createInsight(p, PAGEVIEWS);
		const got = await p.call("GET", `/v0/insights/${insight.id}/answer?refresh=true`);
		expect(got.status).toBe(429);
		expect(got.body.code).toBe("throttled");
		expect(got.headers.get("retry-after")).toBe("5");
	});
});

// ---------------------------------------------------------------------------
// A dashboard's answers.

describe.skipIf(!hasDuckDb())("test_dashboard.py: TestDashboard, answers", () => {
	const SEVEN_DAYS = { ...PAGEVIEWS, window: { from: "-7d" } };

	it("test_dashboard_items (the tile's question has the dashboard's window; the insight keeps its own)", async () => {
		const p = project();
		const dashboard = await createDashboard(p, { filters: { window: { from: "-14d" } } });
		const insight = await createInsight(p, SEVEN_DAYS, {
			dashboards: [dashboard],
			name: "some_item",
		});
		const { tiles } = await answers(p, dashboard);
		expect(tiles).toHaveLength(1);
		expect(tiles[0]?.insight.name).toBe("some_item");
		expect(tiles[0]?.question.window).toEqual({ from: "-14d" });
		await p.call("PATCH", `/v0/insights/${insight.id}`, { deleted: true });
		expect((await answers(p, dashboard)).tiles).toEqual([]);
	});

	it("test_dashboard_insight_tiles_can_be_loaded_correct_context", async () => {
		const p = project();
		const dashboard = await createDashboard(p, { filters: { window: { from: "-14d" } } });
		const insight = await createInsight(p, SEVEN_DAYS, {
			dashboards: [dashboard],
			name: "some_item",
		});
		const tile = (await answers(p, dashboard)).tiles[0] as Tile;
		expect(tile.insight.id).toBe(insight.id);
		expect(tile.question.window).toEqual({ from: "-14d" });
	});

	it("test_dashboard_filtering_on_properties", async () => {
		const p = project();
		const dashboard = await createDashboard(p, { filters: { window: { from: "-24h" } } });
		await p.call("PATCH", `/v0/dashboards/${dashboard}`, {
			filters: {
				window: { from: "-24h" },
				filters: [{ type: "event", key: "prop", value: "val" }],
			},
		});
		await createInsight(p, SEVEN_DAYS, { dashboards: [dashboard], name: "some_item" });
		const tile = (await answers(p, dashboard)).tiles[0] as Tile;
		expect(tile.insight.name).toBe("some_item");
		expect(tile.question.filters).toEqual([{ type: "event", key: "prop", value: "val" }]);
	});

	it("test_dashboard_filter_is_applied_even_if_insight_is_created_before_dashboard", async () => {
		const p = project();
		const insight = await createInsight(p, SEVEN_DAYS, { name: "some_item" });
		const dashboard = await createDashboard(p, { filters: { window: { from: "-14d" } } });
		await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
			insight: insight.id,
		});
		expect((await answers(p, dashboard)).tiles[0]?.question.window).toEqual({ from: "-14d" });
		// Which doesn't change the insight's.
		const saved = (await p.call("GET", `/v0/insights/${insight.id}`)).body;
		expect((saved.question as Json).window).toEqual({ from: "-7d" });
	});

	it("test_return_cached_results_bleh (a miss computes, where PostHog's tile is `None`)", async () => {
		const p = project();
		const dashboard = await createDashboard(p, { name: "dashboard" });
		const question = { ...PAGEVIEWS, filters: [event("$browser", "Mac OS X")] };
		const one = await createInsight(p, question, { dashboards: [dashboard] });
		const two = await createInsight(p, question, { dashboards: [dashboard] });
		// Cache the results.
		await answer(p, one.id, { refresh: "true" });
		await answer(p, two.id, { refresh: "true" });
		const runs = p.runs.length;
		// Now the dashboard has its answers without asking again.
		const { tiles } = await answers(p, dashboard);
		expect(p.runs).toHaveLength(runs);
		expect(tiles.map((tile) => metaOf(tile.answer).cached)).toEqual([true, true]);
		expect(valuesOf(tiles[0]?.answer).every((value) => value === 0)).toBe(true);
	});

	it("test_no_cache_available (computed on a miss)", async () => {
		const p = project();
		const dashboard = await createDashboard(p, { name: "dashboard" });
		p.travel("2020-01-04T13:00:01Z");
		await createInsight(
			p,
			{ ...PAGEVIEWS, filters: [event("$browser", "Mac OS X")] },
			{ dashboards: [dashboard] },
		);
		p.travel("2020-01-20T13:00:01Z");
		const tile = (await answers(p, dashboard)).tiles[0] as Tile;
		expect(metaOf(tile.answer)).toMatchObject({
			cached: false,
			computed_at: "2020-01-20T13:00:01Z",
		});
	});

	it("test_refresh_cache", async () => {
		const p = project();
		const dashboard = await createDashboard(p, { name: "dashboard" });
		p.travel("2020-01-04T13:00:01Z");
		await createInsight(
			p,
			{ ...PAGEVIEWS, filters: [event("$browser", "Mac OS X")] },
			{ dashboards: [dashboard] },
		);
		await createInsight(p, { ...PAGEVIEWS, interval: "day" }, { dashboards: [dashboard] });
		await answers(p, dashboard);
		p.travel("2020-01-20T13:00:01Z");
		await answers(p, dashboard);
		const { tiles } = await answers(p, dashboard, { refresh: "true" });
		for (const tile of tiles)
			expect(metaOf(tile.answer)).toMatchObject({
				cached: false,
				computed_at: "2020-01-20T13:00:01Z",
			});
		expect(valuesOf(tiles[0]?.answer).every((value) => value === 0)).toBe(true);
	});

	it("test_return_cached_results_dashboard_has_filters", async () => {
		const p = project();
		const seven = { ...SEVEN_DAYS, filters: [event("$browser", "Mac OS X")] };
		const dashboard = await createDashboard(p, { name: "dashboard" });
		await createInsight(p, seven, { dashboards: [dashboard] });
		await createInsight(p, seven, { dashboards: [dashboard] });
		// Warms the cache for these 7-day insights.
		expect((await p.call("POST", "/v0/query", seven)).status).toBe(200);
		const runs = p.runs.length;
		let { tiles } = await answers(p, dashboard);
		expect(p.runs).toHaveLength(runs);
		expect(valuesOf(tiles[0]?.answer)).toHaveLength(8);
		expect(metaOf(tiles[0]?.answer).cached).toBe(true);
		// A filter on the dashboard: its write answers nothing, cached or not.
		const changed = await p.call("PATCH", `/v0/dashboards/${dashboard}`, {
			filters: { window: { from: "-24h" } },
		});
		expect(((changed.body.tiles as Json[])[0] as Json).answer).toBeUndefined();
		// Warms the cache for these 24-hour insights.
		expect((await p.call("POST", "/v0/query", { ...seven, window: { from: "-24h" } })).status).toBe(
			200,
		);
		({ tiles } = await answers(p, dashboard));
		expect(p.runs).toHaveLength(runs + 1);
		expect(valuesOf(tiles[0]?.answer)).toHaveLength(2);
		expect(metaOf(tiles[0]?.answer).cached).toBe(true);
	});

	it("test_dashboard_refresh_serializes_broken_query_tile_in_place (the engine's refusal, as /v0/query's)", async () => {
		const p = project([], {
			engine: {
				run: async (plan) => {
					throw new QueryError("Invalid syntax", plan, 400);
				},
			},
		});
		const dashboard = await createDashboard(p, { name: "dashboard with broken tile" });
		await createInsight(p, PAGEVIEWS, { dashboards: [dashboard] });
		const tile = (await answers(p, dashboard, { refresh: "true" })).tiles[0] as Tile;
		expect(tile.answer).toBeUndefined();
		expect(tile.error).toMatchObject({
			type: "invalid_request",
			code: "engine_refused",
			detail: "Invalid syntax",
		});
	});

	it("test_non_streamed_dashboard_degrades_to_error_tile_on_insight_failure (a fault, not the engine's, says nothing of itself)", async () => {
		const flags = new MemoryFlagStore();
		const p = project([], { flags });
		const dashboard = await createDashboard(p, { name: "Test Dashboard" });
		const insight = await createInsight(
			p,
			{ kind: "trend", series: [{ action: 5 }] },
			{ name: "Browser usage", dashboards: [dashboard] },
		);
		await createInsight(p, PAGEVIEWS, { name: "fine", dashboards: [dashboard] });
		flags.listActions = async () => {
			throw new Error("select secret_customer_property");
		};
		const body = await answers(p, dashboard);
		const failed = body.tiles.find((tile) => tile.insight.id === insight.id) as Tile;
		expect(failed.insight).toMatchObject({ id: insight.id, name: "Browser usage" });
		expect(failed.question).toEqual({ v: 1, kind: "trend", series: [{ action: 5 }] });
		expect(failed.error).toEqual({
			type: "server_error",
			code: "internal",
			detail: "something went wrong on the server; its logs say what",
		});
		expect(JSON.stringify(body)).not.toContain("secret_customer_property");
		expect(body.tiles.find((tile) => tile.insight.name === "fine")?.answer).toBeDefined();
	});

	it("says a deployment cannot ask once, not once a tile (Plovent's own)", async () => {
		const p = libraryProject(nodeSql());
		const dashboard = await createDashboard(p);
		await createInsight(p, PAGEVIEWS, { dashboards: [dashboard] });
		const got = await p.call("GET", `/v0/dashboards/${dashboard}/answers`);
		expect(got).toMatchObject({ status: 404, body: { code: "not_configured" } });
	});
});

describe.skipIf(!hasDuckDb())(
	"test_run_insights.py: TestDashboardRunInsights (`GET …/answers`)",
	() => {
		/** PostHog's `_trends_query_dict`: its chart's display is the insight's `display`, not its question's. */
		const trend = (name = "$pageview", from = "-7d") => ({
			kind: "trend",
			series: [{ event: name }],
			window: { from },
		});

		it("test_returns_one_result_per_insight_tile", async () => {
			const p = project();
			const dashboard = await createDashboard(p, { name: "dash" });
			const chart = { chart: "ActionsLineGraph" };
			const a = await createInsight(p, trend(), {
				name: "A",
				display: chart,
				dashboards: [dashboard],
			});
			const b = await createInsight(p, trend("$autocapture"), {
				name: "B",
				display: chart,
				dashboards: [dashboard],
			});
			const { tiles } = await answers(p, dashboard);
			expect(tiles).toHaveLength(2);
			expect(new Set(tiles.map((tile) => tile.insight.id))).toEqual(new Set([a.id, b.id]));
			for (const tile of tiles) {
				expect(Object.keys(tile).sort()).toEqual(["answer", "id", "insight", "order", "question"]);
				expect(Object.keys(tile.insight).sort()).toEqual([
					"derived_name",
					"id",
					"name",
					"short_id",
				]);
			}
		});

		it("test_json_format_returns_raw_query_results (/v0/query's answer)", async () => {
			const p = project([{ person: "p", event: "$pageview", at: "2026-10-01 10:00:00" }]);
			const dashboard = await createDashboard(p, { name: "dash" });
			await createInsight(p, trend(), { name: "A", dashboards: [dashboard] });
			const tile = (await answers(p, dashboard, { refresh: "true" })).tiles[0] as Tile;
			expect(tile.answer?.kind).toBe("trend");
			expect(valuesOf(tile.answer).length).toBeGreaterThanOrEqual(1);
			const periods = (tile.answer?.results as Json | undefined)?.periods as unknown[];
			expect(periods).toHaveLength(valuesOf(tile.answer).length);
		});

		it("test_a_tile_carries_its_warehouse_sync_warnings (a tile's answer is /v0/query's, whole)", async () => {
			const p = project([{ person: "p", event: "$pageview", at: "2026-10-01 10:00:00" }]);
			const dashboard = await createDashboard(p, { name: "dash" });
			await createInsight(p, trend(), { name: "A", dashboards: [dashboard] });
			const direct = await p.call("POST", "/v0/query", trend());
			const tile = (await answers(p, dashboard)).tiles[0] as Tile;
			expect(tile.answer).toEqual({
				...direct.body,
				meta: { ...(direct.body.meta as Json), cached: true },
			});
		});

		it("test_tile_ids_runs_only_the_selected_tiles", async () => {
			const p = project();
			const dashboard = await createDashboard(p, { name: "dash" });
			const first = await createInsight(p, trend(), { name: "A", dashboards: [dashboard] });
			const second = await createInsight(p, trend("$autocapture"), {
				name: "B",
				dashboards: [dashboard],
			});
			const secondTile = (await tileIds(p, dashboard)).get(second.id) as number;
			const { tiles } = await answers(p, dashboard, { tile_ids: String(secondTile) });
			expect(tiles.map((tile) => tile.insight.id)).toEqual([second.id]);
			// The order stays the tile's position on the dashboard, not its index in the subset.
			expect(tiles[0]?.order).toBe(1);
			expect(p.runs).toHaveLength(1);
			expect(first.id).not.toBe(second.id);
		});

		it("test_rejects_a_non_numeric_tile_id", async () => {
			const p = project();
			const dashboard = await createDashboard(p, { name: "dash" });
			const refused = await answers(p, dashboard, { tile_ids: "12,abc" }, 400);
			expect(refused).toMatchObject({
				attr: "tile_ids",
				detail: "tile_ids must be a comma-separated list of integers.",
			});
		});

		it("test_rejects_a_tile_id_that_is_not_on_this_dashboard", async () => {
			// Dropping the unknown id instead would answer a stale `tile_ids` with an empty dashboard.
			const p = project();
			const dashboard = await createDashboard(p, { name: "dash" });
			const insight = await createInsight(p, trend(), { name: "A", dashboards: [dashboard] });
			const tile = (await tileIds(p, dashboard)).get(insight.id) as number;
			const refused = await answers(p, dashboard, { tile_ids: `${tile},${tile + 1000}` }, 400);
			expect(String((refused as unknown as Json).detail)).toContain(String(tile + 1000));
		});

		it("test_skips_text_tiles", async () => {
			const p = project();
			const dashboard = await createDashboard(p, { name: "dash" });
			await createInsight(p, trend(), { name: "A", dashboards: [dashboard] });
			await p.call("POST", `/v0/dashboards/${dashboard}/create_text_tile`, { body: "I am text" });
			const { tiles } = await answers(p, dashboard);
			expect(tiles).toHaveLength(1);
			expect(tiles[0]?.insight).not.toBeNull();
		});

		it("test_skips_insights_without_a_query (none here: an insight deleted under its live tile, then)", async () => {
			const p = project();
			const dashboard = await createDashboard(p, { name: "dash" });
			const kept = await createInsight(p, trend(), { name: "has query", dashboards: [dashboard] });
			const gone = await createInsight(p, trend(), { name: "deleted", dashboards: [dashboard] });
			p.work.insights.setDeleted([gone.id as number], true, p.now());
			const { tiles } = await answers(p, dashboard);
			expect(tiles.map((tile) => tile.insight.id)).toEqual([kept.id]);
		});

		it("test_empty_dashboard_returns_empty_results", async () => {
			const p = project();
			const dashboard = await createDashboard(p, { name: "empty" });
			expect(await answers(p, dashboard)).toEqual({ tiles: [] });
		});

		it("test_respects_team_scoping (another project's dashboard, there only)", async () => {
			const p = project();
			const other = project([], { id: "other" });
			let theirs = 0;
			for (let i = 0; i < 3; i++) theirs = await createDashboard(other, { name: "other dash" });
			await answers(other, theirs);
			await answers(p, theirs, {}, 404);
		});

		it("test_tile_order_follows_sm_layout", async () => {
			const p = project();
			const dashboard = await createDashboard(p, { name: "dash" });
			const first = await createInsight(p, trend(), { name: "first", dashboards: [dashboard] });
			const second = await createInsight(p, trend("$autocapture"), {
				name: "second",
				dashboards: [dashboard],
			});
			// Swap their places so `second` is top-left.
			const ids = await tileIds(p, dashboard);
			await p.call("PATCH", `/v0/dashboards/${dashboard}`, {
				tiles: [
					{ id: ids.get(second.id), layouts: { sm: { x: 0, y: 0, w: 6, h: 5 } } },
					{ id: ids.get(first.id), layouts: { sm: { x: 6, y: 0, w: 6, h: 5 } } },
				],
			});
			const { tiles } = await answers(p, dashboard);
			expect(tiles.map((tile) => tile.insight.id)).toEqual([second.id, first.id]);
			expect(tiles.map((tile) => tile.order)).toEqual([0, 1]);
		});

		it("lays `filters_override` over the dashboard's filters (Plovent's own)", async () => {
			const p = project();
			const dashboard = await createDashboard(p, { filters: { window: { from: "-14d" } } });
			await createInsight(p, trend(), { dashboards: [dashboard] });
			const { tiles } = await answers(p, dashboard, {
				filters_override: JSON.stringify({ filters: [event("$browser", "Chrome")] }),
			});
			expect(tiles[0]?.question).toMatchObject({
				window: { from: "-14d" },
				filters: [event("$browser", "Chrome")],
			});
		});

		it("prices a dry run whole: every tile's, added up (Plovent's own)", async () => {
			const p = project([], { tableFiles: async () => FILES });
			const dashboard = await createDashboard(p);
			await createInsight(p, PRICED, { dashboards: [dashboard] });
			await createInsight(
				p,
				{ ...PRICED, series: [{ event: "b", math: "dau" }] },
				{ dashboards: [dashboard] },
			);
			const dry = await answers(p, dashboard, { dry_run: "true" });
			expect(dry.tiles.map((tile) => tile.answer?.results)).toEqual([null, null]);
			expect(dry.estimate).toMatchObject({ bytes: 72_000_000, billed_bytes: 72_000_000, files: 4 });
			expect(p.runs).toHaveLength(0);
		});
	},
);

describe.skipIf(!hasDuckDb())(
	"scopes (API.md §3.2): an answer needs the object's read and its question's",
	() => {
		it("refuses an insight's answer without `insight:read`, then without its question's scope", async () => {
			const p = project();
			const insight = await createInsight(p, PAGEVIEWS);
			const queryOnly = await p.issue(["query:read"]);
			const readOnly = await p.issue(["insight:read"]);
			const both = await p.issue(["insight:read", "query:read"]);
			const path = `/v0/insights/${insight.id}/answer`;
			expect((await p.call("GET", path, undefined, queryOnly)).body).toMatchObject({
				code: "missing_scope",
				extra: { scope: "insight:read" },
			});
			expect((await p.call("GET", path, undefined, readOnly)).body).toMatchObject({
				code: "missing_scope",
				extra: { scope: "query:read" },
			});
			expect((await p.call("GET", path, undefined, both)).status).toBe(200);
		});

		it("answers each tile whose question the token may ask, and refuses the rest in place", async () => {
			const p = project();
			const dashboard = await createDashboard(p);
			await createInsight(p, PAGEVIEWS, { dashboards: [dashboard] });
			const path = `/v0/dashboards/${dashboard}/answers`;
			const queryOnly = await p.issue(["query:read"]);
			expect((await p.call("GET", path, undefined, queryOnly)).body).toMatchObject({
				code: "missing_scope",
				extra: { scope: "dashboard:read" },
			});
			const readOnly = await p.issue(["dashboard:read"]);
			const refused = await p.call("GET", path, undefined, readOnly);
			expect(refused.status).toBe(200);
			expect((refused.body.tiles as Tile[])[0]?.error).toMatchObject({
				code: "missing_scope",
				extra: { scope: "query:read" },
			});
			const both = await p.issue(["dashboard:read", "query:read"]);
			expect(
				((await p.call("GET", path, undefined, both)).body.tiles as Tile[])[0]?.answer,
			).toBeDefined();
		});
	},
);
