/**
 * Journeys, the `paths` question (API.md §5.11), asked of the API as
 * PostHog's tests ask its `PathsV2QueryRunner`, event for event:
 * `products/product_analytics/backend/hogql_queries/paths_v2/test/`
 * (`test_paths_v2_query_runner.py`, `test_paths_v2_actors.py`,
 * `test_funnel_converter.py`) and `backend/tests/api/test_paths_v2.py` at
 * `6e7cc9f`. PostHog's steps are 0-based; this API's 1-based. Its funnel
 * contracts hold here too: each segment's funnel, asked of `/v0/query`,
 * counts the people its journeys do. Answers come from DuckDB.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, type MadePerson, madeEngine } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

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
const NOW = "2023-04-15T12:00:00Z";
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

/** PostHog's tests' `DATE_RANGE`: March 2023. */
const MARCH = { from: "2023-03-01", to: "2023-03-31" };

interface Options {
	/** The project's path cleaning rules. */
	cleaning?: Array<{ regex: string; alias: string }>;
}

async function post(
	path: string,
	events: Made[],
	body: Json,
	options: Options = {},
): Promise<{ status: number; body: Json }> {
	// Each person made, named by their key, as the actors answer lists them.
	const persons: MadePerson[] = [...new Set(events.map((event) => event.person))].map((key) => ({
		key,
		properties: { name: key },
	}));
	const { engine, done } = madeEngine(events, [], persons);
	cleanups.push(done);
	const flags = new MemoryFlagStore();
	if (options.cleaning) {
		await flags.changeProjectSettings({ path_cleaning_filters: options.cleaning }, Date.parse(NOW));
	}
	const response = await handleApi(
		new Request(`https://example.com${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		ENV,
		{
			tokens: new MemoryTokenStore(),
			flags,
			now: () => Date.parse(NOW),
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		},
	);
	if (!response) throw new Error("not an API path");
	return { status: response.status, body: (await response.json()) as Json };
}

interface Item {
	event: string;
	label: string | null;
}

interface Answer {
	steps: Array<{
		step: number;
		rows: Array<{ item: Item; count: number }>;
		other_count: number;
		drop_off_count: number;
	}>;
	edges: Array<{
		step: number;
		source: Item | null;
		target: Item | null;
		count: number;
		any_step_count: number | null;
	}>;
	prefixes: Array<{ items: Item[]; count: number }>;
}

/** The `paths` question's answer, over March. */
async function journeys(events: Made[], paths: Json = {}, options: Options = {}): Promise<Answer> {
	const answer = await post(
		"/v0/query",
		events,
		{ kind: "paths", window: MARCH, ...paths },
		options,
	);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body.results as Answer;
}

async function refused(paths: Json, attr?: string): Promise<Json> {
	const answer = await post("/v0/query", [], { kind: "paths", window: MARCH, ...paths });
	expect(answer.status, JSON.stringify(answer.body)).toBe(400);
	if (attr !== undefined) expect(answer.body.attr).toBe(attr);
	return answer.body;
}

const item = (event: string, label: string | null = null): Item => ({ event, label });
const row = (event: string, count: number, label: string | null = null) => ({
	item: item(event, label),
	count,
});

/** Each step as `[step, rows, other, drop-offs]`, 1-based. */
const steps = (answer: Answer) =>
	answer.steps.map((step) => [step.step, step.rows, step.other_count, step.drop_off_count]);
/** Each edge as `[step, source, target, count]`, 1-based. */
const edges = (answer: Answer) =>
	answer.edges.map((edge) => [edge.step, edge.source, edge.target, edge.count]);

const sources = (...events: string[]) => events.map((event) => ({ event }));

/** PostHog's `_timeline`: these events, five minutes apart, from 10:00 on 10 March 2023. */
function timeline(person: string, events: string[], start = "2023-03-10T10:00:00Z", minutes = 5) {
	const from = Date.parse(start);
	return events.map((event, i): Made => ({
		person,
		event,
		at: new Date(from + i * minutes * 60_000).toISOString(),
	}));
}

const at = (person: string, event: string, time: string, properties: Json = {}): Made => ({
	person,
	event,
	at: time,
	properties,
});

const view = (person: string, time: string, pathname: string) =>
	at(person, "$pageview", time, { $pathname: pathname });

describe("journeys' settings: TestPathsV2FilterConstraints, TestPathsV2Validation", () => {
	it.each([
		["max_steps_below_min", { max_steps: 1 }, "max_steps"],
		["max_steps_above_max", { max_steps: 21 }, "max_steps"],
		["max_rows_below_min", { max_rows_per_step: 0 }, "max_rows_per_step"],
		["max_rows_above_max", { max_rows_per_step: 11 }, "max_rows_per_step"],
		["step_sources_empty", { step_sources: [] }, "step_sources"],
		[
			"step_sources_above_max",
			{ step_sources: Array.from({ length: 21 }, (_, i) => ({ event: `e${i}` })) },
			"step_sources",
		],
		[
			"excluded_items_above_max",
			{ excluded_items: Array.from({ length: 101 }, (_, i) => ({ event: `e${i}` })) },
			"excluded_items",
		],
	])("test_out_of_bounds_config_rejects: %s", async (_name, paths, attr) => {
		await refused(paths, attr);
	});

	it.each([
		["second_above_max", 3601, "second"],
		["minute_above_max", 1441, "minute"],
		["hour_above_max", 25, "hour"],
		["day_above_max", 366, "day"],
		["week_above_max", 54, "week"],
		["month_above_max", 13, "month"],
		["minute_below_min", 0, "minute"],
	])("test_out_of_bounds_gap_rejects: %s", async (_name, value, unit) => {
		await refused({ gap: { value, unit } }, "gap.value");
	});

	it.each([
		["second_max", 3600, "second"],
		["minute_max", 1440, "minute"],
		["day_min", 1, "day"],
	])("test_gap_bounds_are_inclusive: %s", async (_name, value, unit) => {
		await journeys([], { gap: { value, unit } });
	});

	it.each([
		["duplicate_events", sources("a", "a")],
		["empty_event", sources("")],
	])("test_invalid_step_sources_reject: %s", async (_name, step_sources) => {
		const body = await refused({ step_sources });
		expect(String(body.attr)).toMatch(/^step_sources/);
	});

	it.each([
		["second_above_max", 3601, "second"],
		["minute_above_max", 1441, "minute"],
		["day_above_max", 366, "day"],
		["minute_below_min", 0, "minute"],
	])("test_out_of_bounds_window_rejects: %s", async (_name, value, unit) => {
		await refused({ conversion_window: { value, unit } }, "conversion_window.value");
	});

	it("test_window_bounds_are_inclusive", async () => {
		await journeys([], { conversion_window: { value: 1440, unit: "minute" } });
	});

	it("test_anchor_event_must_be_a_step_source", async () => {
		await refused(
			{ step_sources: sources("a", "b"), anchor: { type: "start", item: { event: "missing" } } },
			"anchor.item.event",
		);
	});

	it.each([
		["event_only", { event: "a" }],
		// A spurious label on a source without a naming property names the item that is excluded.
		["spurious_anchor_label", { event: "a", label: "x" }],
	])("test_excluding_the_anchor_rejects: %s", async (_name, anchor) => {
		await refused(
			{
				step_sources: sources("a", "b"),
				anchor: { type: "start", item: anchor },
				excluded_items: [{ event: "a" }],
			},
			"excluded_items",
		);
	});

	it.each([
		// Editing step sources must not invalidate a saved exclude list: this exclusion is inert.
		["non_source_event", sources("a"), [{ event: "gone" }]],
		// A label-less exclusion of a naming source names the item whose property is missing.
		[
			"label_less_on_naming_source",
			[{ event: "$pageview", naming_property: "$pathname" }],
			[{ event: "$pageview" }],
		],
	])("test_permissive_exclusions_are_allowed: %s", async (_name, step_sources, excluded_items) => {
		await journeys([], { step_sources, excluded_items });
	});

	it("test_anchor_on_naming_property_source_needs_a_label", async () => {
		await refused(
			{
				step_sources: [{ event: "$pageview", naming_property: "$pathname" }],
				anchor: { type: "start", item: { event: "$pageview" } },
			},
			"anchor.item.label",
		);
	});
});

describe.skipIf(!hasDuckDb())("journeys, unanchored: TestPathsV2QueryRunner", () => {
	it("test_open_mode_journey_grid", async () => {
		const events = [
			...timeline("p1", ["a", "b", "c", "d", "e"]),
			...timeline("p2", ["a", "s", "b", "c", "d", "e"]),
			...timeline("p3", ["a", "b", "c"]),
			...timeline("p4", ["a"]),
		];
		const got = await journeys(events, {
			step_sources: sources("a", "b", "c", "d", "e", "s"),
			max_rows_per_step: 10,
		});
		expect(steps(got)).toEqual([
			[1, [row("a", 4)], 0, 1],
			[2, [row("b", 2), row("s", 1)], 0, 0],
			[3, [row("c", 2), row("b", 1)], 0, 1],
			[4, [row("c", 1), row("d", 1)], 0, 0],
			[5, [row("d", 1), row("e", 1)], 0, 1],
		]);
		expect(edges(got)).toEqual([
			[1, item("a"), item("b"), 2],
			[1, item("a"), item("s"), 1],
			[2, item("b"), item("c"), 2],
			[2, item("s"), item("b"), 1],
			[3, item("b"), item("c"), 1],
			[3, item("c"), item("d"), 1],
			[4, item("c"), item("d"), 1],
			[4, item("d"), item("e"), 1],
		]);
	});

	it.each([
		["gap_of_exactly_g_stays_together", "2023-03-10T10:30:00Z", true],
		["gap_above_g_splits", "2023-03-10T10:30:01Z", false],
	])("test_gap_boundary: %s", async (_name, second, together) => {
		const events = [at("p1", "a", "2023-03-10T10:00:00Z"), at("p1", "b", second)];
		const got = await journeys(events, { step_sources: sources("a", "b") });
		if (together) {
			expect(steps(got)).toEqual([
				[1, [row("a", 1)], 0, 0],
				[2, [row("b", 1)], 0, 1],
			]);
			expect(edges(got)).toEqual([[1, item("a"), item("b"), 1]]);
		} else {
			// Two journeys of one item, each starting and ending at the first step: the person once.
			expect(steps(got)).toEqual([[1, [row("a", 1), row("b", 1)], 0, 1]]);
			expect(edges(got)).toEqual([]);
		}
	});

	it.each([
		["collapse_on", true],
		["collapse_off", false],
	])("test_collapse_repeats: %s", async (_name, collapse) => {
		const got = await journeys(timeline("p1", ["a", "a", "b"]), {
			step_sources: sources("a", "b"),
			collapse_repeats: collapse,
		});
		if (collapse) {
			expect(steps(got)).toEqual([
				[1, [row("a", 1)], 0, 0],
				[2, [row("b", 1)], 0, 1],
			]);
			expect(edges(got)).toEqual([[1, item("a"), item("b"), 1]]);
		} else {
			expect(steps(got)).toEqual([
				[1, [row("a", 1)], 0, 0],
				[2, [row("a", 1)], 0, 0],
				[3, [row("b", 1)], 0, 1],
			]);
			expect(edges(got)).toEqual([
				[1, item("a"), item("a"), 1],
				[2, item("a"), item("b"), 1],
			]);
		}
	});

	it("test_unique_actor_dedup_across_journeys", async () => {
		const events = [
			...timeline("p1", ["a", "b"]),
			...timeline("p1", ["a", "c"], "2023-03-10T14:00:00Z"),
			...timeline("p2", ["a", "b"]),
		];
		const got = await journeys(events, { step_sources: sources("a", "b", "c") });
		expect(steps(got)).toEqual([
			[1, [row("a", 2)], 0, 0],
			[2, [row("b", 2), row("c", 1)], 0, 2],
		]);
		expect(edges(got)).toEqual([
			[1, item("a"), item("b"), 2],
			[1, item("a"), item("c"), 1],
		]);
	});

	it("test_other_bucketing_dedups_actors", async () => {
		const events = [
			...timeline("p1", ["x", "m1"]),
			...timeline("p2", ["x", "m2"]),
			...timeline("p2", ["x", "m3"], "2023-03-10T14:00:00Z"),
			...timeline("p3", ["x", "m1"]),
		];
		const got = await journeys(events, {
			step_sources: sources("x", "m1", "m2", "m3"),
			max_rows_per_step: 1,
		});
		// m2 and m3 fall beyond the top row; p2 touches both, and counts once in "other".
		expect(steps(got)).toEqual([
			[1, [row("x", 3)], 0, 0],
			[2, [row("m1", 2)], 1, 3],
		]);
		expect(edges(got)).toEqual([
			[1, item("x"), item("m1"), 2],
			[1, item("x"), null, 1],
		]);
	});

	it("test_date_range_clips_journeys", async () => {
		const events = [
			at("p1", "a", "2023-02-28T23:50:00Z"),
			at("p1", "b", "2023-03-01T00:05:00Z"),
			at("p1", "c", "2023-03-01T00:10:00Z"),
		];
		const got = await journeys(events, { step_sources: sources("a", "b", "c") });
		expect(steps(got)).toEqual([
			[1, [row("b", 1)], 0, 0],
			[2, [row("c", 1)], 0, 1],
		]);
		expect(edges(got)).toEqual([[1, item("b"), item("c"), 1]]);
	});

	it("test_naming_property_sources", async () => {
		const events = [
			at("p1", "signup", "2023-03-10T10:00:00Z"),
			at("p1", "stage changed", "2023-03-10T10:05:00Z", { stage: "lead" }),
			at("p1", "stage changed", "2023-03-10T10:10:00Z", { stage: "won" }),
			at("p2", "signup", "2023-03-10T10:00:00Z"),
			at("p2", "stage changed", "2023-03-10T10:05:00Z"),
		];
		const got = await journeys(events, {
			step_sources: [{ event: "signup" }, { event: "stage changed", naming_property: "stage" }],
		});
		expect(steps(got)).toEqual([
			[1, [row("signup", 2)], 0, 0],
			[2, [row("stage changed", 1, ""), row("stage changed", 1, "lead")], 0, 1],
			[3, [row("stage changed", 1, "won")], 0, 1],
		]);
		expect(edges(got)).toEqual([
			[1, item("signup"), item("stage changed", ""), 1],
			[1, item("signup"), item("stage changed", "lead"), 1],
			[2, item("stage changed", "lead"), item("stage changed", "won"), 1],
		]);
	});

	it("test_path_cleaning_merges_items", async () => {
		const events = [
			view("p1", "2023-03-10T10:00:00Z", "/item/1"),
			view("p1", "2023-03-10T10:05:00Z", "/item/2"),
			view("p1", "2023-03-10T10:10:00Z", "/about"),
		];
		const got = await journeys(
			events,
			{},
			{ cleaning: [{ alias: "/item/<id>", regex: "/item/\\d+" }] },
		);
		// Cleaning comes before collapsing: the two pages are one item.
		expect(steps(got)).toEqual([
			[1, [row("$pageview", 1, "/item/<id>")], 0, 0],
			[2, [row("$pageview", 1, "/about")], 0, 1],
		]);
		expect(edges(got)).toEqual([
			[1, item("$pageview", "/item/<id>"), item("$pageview", "/about"), 1],
		]);
	});

	it("test_excluded_items_drop_from_universe", async () => {
		const events = [...timeline("p1", ["a", "x", "b"]), ...timeline("p2", ["x"])];
		const got = await journeys(events, {
			step_sources: sources("a", "b", "x"),
			excluded_items: [{ event: "x" }],
		});
		// x is out before journeys are made: p1's runs a -> b, and p2 has none.
		expect(steps(got)).toEqual([
			[1, [row("a", 1)], 0, 0],
			[2, [row("b", 1)], 0, 1],
		]);
		expect(edges(got)).toEqual([[1, item("a"), item("b"), 1]]);
	});

	it("test_excluded_item_matches_the_label_not_the_event", async () => {
		const events = [
			view("p1", "2023-03-10T10:00:00Z", "/home"),
			view("p1", "2023-03-10T10:05:00Z", "/login"),
			view("p1", "2023-03-10T10:10:00Z", "/app"),
		];
		const got = await journeys(events, {
			excluded_items: [{ event: "$pageview", label: "/login" }],
		});
		expect(steps(got)).toEqual([
			[1, [row("$pageview", 1, "/home")], 0, 0],
			[2, [row("$pageview", 1, "/app")], 0, 1],
		]);
		expect(edges(got)).toEqual([[1, item("$pageview", "/home"), item("$pageview", "/app"), 1]]);
	});

	it("test_local_path_cleaning_applies_after_team_rules", async () => {
		const events = [
			view("p1", "2023-03-10T10:00:00Z", "/item/1"),
			view("p1", "2023-03-10T10:05:00Z", "/about"),
		];
		const got = await journeys(
			events,
			{ path_cleaning_filters: [{ alias: "<id>", regex: ":id" }] },
			{ cleaning: [{ alias: "/item/:id", regex: "/item/\\d+" }] },
		);
		// The question's rule matches only the project's output: both apply, the project's first.
		expect(steps(got)).toEqual([
			[1, [row("$pageview", 1, "/item/<id>")], 0, 0],
			[2, [row("$pageview", 1, "/about")], 0, 1],
		]);
	});

	it("test_team_path_cleaning_can_be_disabled", async () => {
		const events = [
			view("p1", "2023-03-10T10:00:00Z", "/item/1"),
			view("p1", "2023-03-10T10:05:00Z", "/item/2"),
		];
		const got = await journeys(
			events,
			{ apply_project_path_cleaning: false },
			{ cleaning: [{ alias: "/item/<id>", regex: "/item/\\d+" }] },
		);
		expect(steps(got)).toEqual([
			[1, [row("$pageview", 1, "/item/1")], 0, 0],
			[2, [row("$pageview", 1, "/item/2")], 0, 1],
		]);
	});

	it("test_null_team_path_cleaning_filters: no rules", async () => {
		const got = await journeys(timeline("p1", ["a"]), { step_sources: sources("a") });
		expect(steps(got)).toEqual([[1, [row("a", 1)], 0, 1]]);
	});

	it("test_max_steps_trims_journeys", async () => {
		const events = [
			...timeline("p1", ["a", "b", "c", "d", "e"]),
			...timeline("p2", ["a", "b", "c"]),
		];
		const got = await journeys(events, {
			step_sources: sources("a", "b", "c", "d", "e"),
			max_steps: 3,
		});
		// p1's journey runs past the grid, and is no drop-off; p2's ends at the third step.
		expect(steps(got)).toEqual([
			[1, [row("a", 2)], 0, 0],
			[2, [row("b", 2)], 0, 0],
			[3, [row("c", 2)], 0, 1],
		]);
		expect(edges(got)).toEqual([
			[1, item("a"), item("b"), 2],
			[2, item("b"), item("c"), 2],
		]);
	});

	it("test_default_pageview_preset_snapshot, test_absent_step_sources_resolve_to_pageviews_preset", async () => {
		const events = [
			view("p1", "2023-03-10T10:00:00Z", "/"),
			view("p1", "2023-03-10T10:05:00Z", "/pricing"),
			at("p1", "other event", "2023-03-10T10:07:00Z"),
		];
		const got = await journeys(events);
		// Other events are no step, and break no adjacency.
		expect(steps(got)).toEqual([
			[1, [row("$pageview", 1, "/")], 0, 0],
			[2, [row("$pageview", 1, "/pricing")], 0, 1],
		]);
		expect(edges(got)).toEqual([[1, item("$pageview", "/"), item("$pageview", "/pricing"), 1]]);
	});

	it("test_defaults: five steps, three rows, a 30-minute gap", async () => {
		const events = [
			// Four items at the first step: three named, one other.
			...["a", "b", "c", "d"].flatMap((event, i) =>
				Array.from({ length: 4 - i }, (_, n) => at(`${event}${n}`, event, "2023-03-10T10:00:00Z")),
			),
			// A seven-step journey, cut at five, its gaps 30 minutes: one journey.
			...timeline("long", ["a", "b", "c", "d", "a", "b", "c"], "2023-03-12T10:00:00Z", 30),
		];
		const got = await journeys(events, { step_sources: sources("a", "b", "c", "d") });
		expect(got.steps.map((step) => step.step)).toEqual([1, 2, 3, 4, 5]);
		expect(got.steps[0]?.rows.map((one) => [one.item.event, one.count])).toEqual([
			["a", 5],
			["b", 3],
			["c", 2],
		]);
		expect(got.steps[0]?.other_count).toBe(1);
		expect(got.steps[4]?.drop_off_count).toBe(0);
	});

	it("test_executable_via_query_api", async () => {
		const got = await journeys(timeline("p1", ["a", "b"]), { step_sources: sources("a", "b") });
		expect([got.steps.length, got.edges.length]).toEqual([2, 1]);
	});

	it("test_query_api_rejects_out_of_bounds_config", async () => {
		await refused({ max_steps: 21 }, "max_steps");
	});

	it("test_elements_per_actor_stage: the elements each journey makes", async () => {
		const events = [
			...timeline("p1", ["a", "a", "b"]),
			...timeline("p1", ["c"], "2023-03-10T14:00:00Z"),
		];
		const got = await journeys(events, { step_sources: sources("a", "b", "c") });
		// First journey [a, b], second [c], split by four hours: nodes, an edge, two drop-offs.
		expect(steps(got)).toEqual([
			[1, [row("a", 1), row("c", 1)], 0, 1],
			[2, [row("b", 1)], 0, 1],
		]);
		expect(edges(got)).toEqual([[1, item("a"), item("b"), 1]]);
	});
});

const prefixes = (answer: Answer) =>
	new Set(
		answer.prefixes.map((prefix) =>
			JSON.stringify([prefix.items.map((one) => [one.event, one.label]), prefix.count]),
		),
	);
const prefix = (events: string[], count: number) =>
	JSON.stringify([events.map((event) => [event, null]), count]);

describe.skipIf(!hasDuckDb())("journeys, anchored: TestPathsV2AnchoredMode", () => {
	const anchor = (event: string, type = "start") => ({ type, item: { event } });

	it("test_anchored_start_journey_grid", async () => {
		const events = [
			...timeline("p1", ["a", "b", "c"]),
			...timeline("p2", ["a", "b", "d"]),
			...timeline("p3", ["a", "x"]),
			// z comes before the anchor, and is left out.
			...timeline("p4", ["z", "a", "b"]),
		];
		const got = await journeys(events, {
			step_sources: sources("a", "b", "c", "d", "x", "z"),
			anchor: anchor("a"),
			max_rows_per_step: 10,
		});
		expect(steps(got)).toEqual([
			[1, [row("a", 4)], 0, 0],
			[2, [row("b", 3), row("x", 1)], 0, 2],
			[3, [row("c", 1), row("d", 1)], 0, 2],
		]);
		expect(edges(got)).toEqual([
			[1, item("a"), item("b"), 3],
			[1, item("a"), item("x"), 1],
			[2, item("b"), item("c"), 1],
			[2, item("b"), item("d"), 1],
		]);
		expect(prefixes(got)).toEqual(
			new Set([
				prefix(["a"], 4),
				prefix(["a", "b"], 3),
				prefix(["a", "x"], 1),
				prefix(["a", "b", "c"], 1),
				prefix(["a", "b", "d"], 1),
			]),
		);
	});

	it("test_prefixes_carry_only_displayed_chains", async () => {
		const events = [
			...timeline("p1", ["a", "b"]),
			...timeline("p2", ["a", "b"]),
			...timeline("p3", ["a", "b"]),
			...timeline("p4", ["a", "x"]),
		];
		const got = await journeys(events, {
			step_sources: sources("a", "b", "x"),
			anchor: anchor("a"),
			max_rows_per_step: 1,
		});
		// x is in the second step's "other" row: its label is in no chain either.
		expect(steps(got)).toEqual([
			[1, [row("a", 4)], 0, 0],
			[2, [row("b", 3)], 1, 4],
		]);
		expect(prefixes(got)).toEqual(new Set([prefix(["a"], 4), prefix(["a", "b"], 3)]));
	});

	it("test_anchored_prefilter_bounds_actors_to_the_window", async () => {
		const events = [
			// b is 40 minutes on, beyond the 30-minute window.
			at("p1", "a", "2023-03-10T10:00:00Z"),
			at("p1", "b", "2023-03-10T10:40:00Z"),
			// No anchor: no sequence.
			...timeline("p2", ["b", "c"]),
			at("p3", "a", "2023-03-10T10:00:00Z"),
			at("p3", "b", "2023-03-10T10:20:00Z"),
		];
		const got = await journeys(events, {
			step_sources: sources("a", "b", "c"),
			anchor: anchor("a"),
			max_rows_per_step: 10,
		});
		expect(steps(got)).toEqual([
			[1, [row("a", 2)], 0, 1],
			[2, [row("b", 1)], 0, 1],
		]);
		expect(edges(got)).toEqual([[1, item("a"), item("b"), 1]]);
		expect(prefixes(got)).toEqual(new Set([prefix(["a"], 2), prefix(["a", "b"], 1)]));
	});

	it("test_anchored_keeps_single_sequence_across_a_gap", async () => {
		const events = [at("p1", "a", "2023-03-10T10:00:00Z"), at("p1", "b", "2023-03-10T10:45:00Z")];
		const got = await journeys(events, {
			step_sources: sources("a", "b"),
			anchor: anchor("a"),
			conversion_window: { value: 60, unit: "minute" },
		});
		expect(steps(got)).toEqual([
			[1, [row("a", 1)], 0, 0],
			[2, [row("b", 1)], 0, 1],
		]);
		expect(edges(got)).toEqual([[1, item("a"), item("b"), 1]]);
	});

	it("test_anchored_end_anchor_reads_backward", async () => {
		const events = [...timeline("p1", ["a", "b", "x"]), ...timeline("p2", ["c", "b", "x"])];
		const got = await journeys(events, {
			step_sources: sources("a", "b", "c", "x"),
			anchor: anchor("x", "end"),
			max_rows_per_step: 10,
		});
		expect(steps(got)).toEqual([
			[1, [row("x", 2)], 0, 0],
			[2, [row("b", 2)], 0, 0],
			[3, [row("a", 1), row("c", 1)], 0, 2],
		]);
		expect(edges(got)).toEqual([
			[1, item("x"), item("b"), 2],
			[2, item("b"), item("a"), 1],
			[2, item("b"), item("c"), 1],
		]);
		expect(prefixes(got)).toEqual(
			new Set([
				prefix(["x"], 2),
				prefix(["x", "b"], 2),
				prefix(["x", "b", "a"], 1),
				prefix(["x", "b", "c"], 1),
			]),
		);
	});
});

/** Who an element's number counts, by name, sorted. */
async function actorsOf(events: Made[], paths: Json, element: Json): Promise<string[]> {
	const answer = await post("/v0/query", events, {
		kind: "actors",
		question: { kind: "paths", window: MARCH, ...paths },
		element,
		limit: 1000,
	});
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	const rows = (answer.body.results as { actors: Array<{ properties: Json }> }).actors;
	return rows.map((one) => String(one.properties.name ?? "")).sort();
}

/**
 * Every element the grid shows, keyed twice: the number on it, and the
 * people its list opens. The by-construction contract: the two agree.
 */
async function displayed(events: Made[], paths: Json) {
	const got = await journeys(events, paths);
	const counts: Record<string, number> = {};
	const lists: Record<string, string[]> = {};
	const put = async (key: string, count: number, element: Json) => {
		counts[key] = count;
		lists[key] = await actorsOf(events, paths, element);
	};
	for (const step of got.steps) {
		for (const one of step.rows) {
			await put(`node ${step.step} ${one.item.event}`, one.count, {
				type: "node",
				step: step.step,
				item: one.item,
			});
		}
		if (step.other_count)
			await put(`other ${step.step}`, step.other_count, { type: "other", step: step.step });
		if (step.drop_off_count) {
			await put(`drop_off ${step.step}`, step.drop_off_count, {
				type: "drop_off",
				step: step.step,
			});
		}
	}
	for (const edge of got.edges) {
		await put(
			`edge ${edge.step} ${edge.source?.event ?? "-"} ${edge.target?.event ?? "-"}`,
			edge.count,
			{
				type: "edge",
				step: edge.step,
				...(edge.source ? { source: edge.source } : {}),
				...(edge.target ? { target: edge.target } : {}),
			},
		);
	}
	return { counts, lists, got };
}

const sizes = (lists: Record<string, string[]>) =>
	Object.fromEntries(Object.entries(lists).map(([key, names]) => [key, names.length]));

describe.skipIf(!hasDuckDb())("journeys' people: test_paths_v2_actors.py", () => {
	it("test_open_mode_every_displayed_element_equals_its_actor_set", async () => {
		const events = [
			...timeline("p1", ["a", "b", "c"]),
			...timeline("p2", ["a", "b", "d"]),
			...timeline("p3", ["a", "d", "c"]),
			...timeline("p4", ["d"]),
			...timeline("p5", ["a", "b"]),
			...timeline("p5", ["a", "e", "c"], "2023-03-10T14:00:00Z"),
		];
		const { counts, lists } = await displayed(events, {
			step_sources: sources("a", "b", "c", "d", "e"),
			max_steps: 3,
			max_rows_per_step: 2,
		});
		expect(lists).toEqual({
			"node 1 a": ["p1", "p2", "p3", "p5"],
			"node 1 d": ["p4"],
			"node 2 b": ["p1", "p2", "p5"],
			"node 2 d": ["p3"],
			"other 2": ["p5"],
			"node 3 c": ["p1", "p3", "p5"],
			"node 3 d": ["p2"],
			"drop_off 1": ["p4"],
			"drop_off 2": ["p5"],
			"drop_off 3": ["p1", "p2", "p3", "p5"],
			"edge 1 a b": ["p1", "p2", "p5"],
			"edge 1 a d": ["p3"],
			"edge 1 a -": ["p5"],
			"edge 2 b c": ["p1"],
			"edge 2 b d": ["p2"],
			"edge 2 d c": ["p3"],
			"edge 2 - c": ["p5"],
		});
		expect(counts).toEqual(sizes(lists));
	});

	it("test_edges_between_two_other_rows_equal_their_actor_sets", async () => {
		const events = [
			...timeline("p1", ["a", "b"]),
			...timeline("p2", ["a", "b"]),
			...timeline("p3", ["c", "d"]),
		];
		const { counts, lists } = await displayed(events, {
			step_sources: sources("a", "b", "c", "d"),
			max_rows_per_step: 1,
		});
		expect(lists["edge 1 - -"]).toEqual(["p3"]);
		expect(counts).toEqual(sizes(lists));
	});

	it("test_collapse_off_every_displayed_element_equals_its_actor_set", async () => {
		const events = [...timeline("p1", ["a", "a", "b"]), ...timeline("p2", ["a", "b", "b"])];
		const { counts, lists } = await displayed(events, {
			step_sources: sources("a", "b"),
			collapse_repeats: false,
		});
		expect(Object.keys(counts).length).toBeGreaterThan(4);
		expect(counts).toEqual(sizes(lists));
	});

	it("test_any_step_count_is_set_exactly_on_open_mode_named_edges", async () => {
		const events = [...timeline("p1", ["a", "b"]), ...timeline("p5", ["a", "e", "c"])];
		const got = await journeys(events, {
			step_sources: sources("a", "b", "c", "e"),
			max_rows_per_step: 1,
		});
		const byKey = Object.fromEntries(
			got.edges.map((edge) => [`${edge.step} ${edge.source?.event} ${edge.target?.event}`, edge]),
		);
		// a is the only row at the first step; b and e tie at the second, where b wins.
		expect(byKey["1 a b"]?.any_step_count).toBe(1);
		expect(byKey["1 a undefined"]?.any_step_count).toBeNull();
	});

	it("test_any_step_edge_set_equals_funnel_actor_set", async () => {
		const events = [
			...timeline("q1", ["x", "a", "b"]),
			...timeline("q2", ["a", "b"]),
			...timeline("q3", ["w", "x", "a", "b"]),
		];
		const paths = { step_sources: sources("w", "x", "a", "b"), max_steps: 3 };
		const anyStep = await actorsOf(events, paths, {
			type: "edge",
			any_step: true,
			source: { event: "a" },
			target: { event: "b" },
		});
		expect(anyStep).toEqual(["q1", "q2", "q3"]);
		expect(await funnelPeople(events, paths, [{ event: "a" }, { event: "b" }])).toEqual(anyStep);
		const got = await journeys(events, paths);
		const positional: Record<number, string[]> = {};
		for (const edge of got.edges) {
			if (edge.source?.event !== "a" || edge.target?.event !== "b") continue;
			positional[edge.step] = await actorsOf(events, paths, {
				type: "edge",
				step: edge.step,
				source: edge.source,
				target: edge.target,
			});
			expect(edge.any_step_count).toBe(3);
		}
		expect(positional).toEqual({ 1: ["q2"], 2: ["q1"] });
	});

	describe("anchored chains: TestPathsV2AnchoredChainActorSets", () => {
		const paths = (type = "start", event = "home") => ({
			step_sources: sources("home", "cart", "checkout", "browse"),
			anchor: { type, item: { event } },
		});
		const events = [
			...timeline("r1", ["home", "cart", "checkout"]),
			...timeline("r2", ["home", "cart"]),
			...timeline("r3", ["home", "browse", "checkout"]),
			...timeline("r4", ["browse", "checkout"]),
		];

		it.each([
			["two_step_chain", ["home", "cart"], ["r1", "r2"]],
			["three_step_chain", ["home", "cart", "checkout"], ["r1"]],
		])(
			"test_chain_set_equals_prefix_count_and_funnel_actor_set: %s",
			async (_name, chain, want) => {
				const items = chain.map((event) => ({ event }));
				const names = await actorsOf(events, paths(), { type: "chain", chain: items });
				expect(names).toEqual(want);
				const got = await journeys(events, paths());
				const counts = Object.fromEntries(
					got.prefixes.map((one) => [one.items.map((x) => x.event).join(" "), one.count]),
				);
				expect(counts[chain.join(" ")]).toBe(names.length);
				expect(await funnelPeople(events, paths(), items)).toEqual(names);
			},
		);

		it("test_default_node_set_is_the_union_across_chains", async () => {
			expect(
				await actorsOf(events, paths(), { type: "node", step: 3, item: { event: "checkout" } }),
			).toEqual(["r1", "r3"]);
			expect(
				await actorsOf(events, paths(), {
					type: "chain",
					chain: ["home", "cart", "checkout"].map((event) => ({ event })),
				}),
			).toEqual(["r1"]);
		});

		it("test_anchored_edges_carry_no_any_step_count", async () => {
			const got = await journeys(events, paths());
			expect(got.edges.length).toBeGreaterThan(0);
			expect(new Set(got.edges.map((edge) => edge.any_step_count))).toEqual(new Set([null]));
		});

		it.each([
			["start_anchor", "start", "home"],
			["end_anchor", "end", "checkout"],
		])("test_every_displayed_element_equals_its_actor_set: %s", async (_name, type, event) => {
			const { counts, lists } = await displayed(events, paths(type, event));
			expect(Object.keys(counts).length).toBeGreaterThan(4);
			expect(counts).toEqual(sizes(lists));
		});

		it("test_every_carried_prefix_equals_its_chain_actor_set", async () => {
			const got = await journeys(events, paths());
			expect(got.prefixes.length).toBeGreaterThan(0);
			for (const one of got.prefixes) {
				const names = await actorsOf(events, paths(), { type: "chain", chain: one.items });
				expect(names.length, JSON.stringify(one.items)).toBe(one.count);
			}
		});
	});

	describe("refused: TestPathsV2ActorsValidation", () => {
		const twoSources = { step_sources: sources("a", "b") };
		const anchored = { ...twoSources, anchor: { type: "start", item: { event: "a" } } };
		it.each([
			["node_without_item", twoSources, { type: "node", step: 1 }],
			["node_without_step_index", twoSources, { type: "node", item: { event: "a" } }],
			["other_without_step_index", twoSources, { type: "other" }],
			["drop_off_without_step_index", twoSources, { type: "drop_off" }],
			[
				"positional_edge_without_step_index",
				twoSources,
				{ type: "edge", source: { event: "a" }, target: { event: "b" } },
			],
			[
				"any_step_edge_without_named_target",
				twoSources,
				{ type: "edge", any_step: true, source: { event: "a" } },
			],
			[
				"any_step_edge_with_pinned_step",
				twoSources,
				{ type: "edge", any_step: true, step: 1, source: { event: "a" }, target: { event: "b" } },
			],
			[
				"any_step_edge_in_anchored_mode",
				anchored,
				{ type: "edge", any_step: true, source: { event: "a" }, target: { event: "b" } },
			],
			["chain_in_open_mode", twoSources, { type: "chain", chain: [{ event: "a" }] }],
			["empty_chain", anchored, { type: "chain", chain: [] }],
		])("test_invalid_element_selectors_reject: %s", async (_name, paths, element) => {
			const answer = await post("/v0/query", [], {
				kind: "actors",
				question: { kind: "paths", window: MARCH, ...paths },
				element,
			});
			expect(answer.status, JSON.stringify(answer.body)).toBe(400);
			expect(String(answer.body.attr)).toMatch(/^element/);
		});
	});

	it("test_modal_actors_query_round_trips_through_the_query_api", async () => {
		expect(
			await actorsOf(
				timeline("p1", ["a", "b"]),
				{ step_sources: sources("a", "b") },
				{
					type: "node",
					step: 1,
					item: { event: "a" },
				},
			),
		).toEqual(["p1"]);
	});
});

/** The funnel a segment is, by `/v0/paths/funnel`. */
async function segmentFunnel(events: Made[], paths: Json, items: Json[], options: Options = {}) {
	const answer = await post(
		"/v0/paths/funnel",
		events,
		{ question: { kind: "paths", window: MARCH, ...paths }, items },
		options,
	);
	return answer;
}

/** The segment's funnel, asked: the people at its last step, by name. */
async function funnelPeople(events: Made[], paths: Json, items: Json[], options: Options = {}) {
	const converted = await segmentFunnel(events, paths, items, options);
	expect(converted.status, JSON.stringify(converted.body)).toBe(200);
	const funnel = converted.body.funnel as Json;
	const answer = await post(
		"/v0/query",
		events,
		{ kind: "actors", question: funnel, step: items.length, limit: 1000 },
		options,
	);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	const rows = (answer.body.results as { actors: Array<{ properties: Json }> }).actors;
	return rows.map((one) => String(one.properties.name ?? "")).sort();
}

/** The segment's funnel, asked: how many reached its last step. */
async function funnelCount(events: Made[], paths: Json, items: Json[], options: Options = {}) {
	const converted = await segmentFunnel(events, paths, items, options);
	expect(converted.status, JSON.stringify(converted.body)).toBe(200);
	const answer = await post("/v0/query", events, converted.body.funnel as Json, options);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	const steps = (answer.body.results as { steps: Array<{ persons: number }> }).steps;
	return steps.at(-1)?.persons;
}

const SIMPLE = sources("a", "b", "c");

describe.skipIf(!hasDuckDb())("an edge's funnel: TestPathsV2EdgeContract", () => {
	/** `[step, count]` of each displayed a→b edge. */
	const edgeRows = (got: Answer, source: Item, target: Item) =>
		got.edges
			.filter(
				(edge) =>
					JSON.stringify(edge.source) === JSON.stringify(source) &&
					JSON.stringify(edge.target) === JSON.stringify(target),
			)
			.map((edge) => [edge.step, edge.count]);

	it.each([
		[
			"simple_edge",
			[...timeline("p1", ["a", "b"]), ...timeline("p2", ["a", "b"]), ...timeline("p3", ["a", "c"])],
			{},
			"a",
			"b",
			2,
			[[1, 2]],
		],
		["loop_revisit", timeline("p1", ["a", "b", "a", "b"]), {}, "b", "a", 1, [[2, 1]]],
		["collapse_on_repeated_source", timeline("p1", ["a", "a", "b"]), {}, "a", "b", 1, [[1, 1]]],
		[
			"collapse_off_self_edge",
			[...timeline("p1", ["a", "a", "b"]), ...timeline("p2", ["a", "c", "a"])],
			{ collapse_repeats: false },
			"a",
			"a",
			1,
			[[1, 1]],
		],
		[
			"gap_boundary",
			[
				at("p1", "a", "2023-03-10T10:00:00Z"),
				at("p1", "b", "2023-03-10T10:30:00Z"),
				at("p2", "a", "2023-03-11T10:00:00Z"),
				at("p2", "b", "2023-03-11T10:30:01Z"),
			],
			{},
			"a",
			"b",
			1,
			[[1, 1]],
		],
		[
			"intervening_included_item",
			[...timeline("p1", ["a", "b"]), ...timeline("p2", ["a", "c", "b"])],
			{},
			"a",
			"b",
			1,
			[[1, 1]],
		],
		["exclusion_reanchors", timeline("p1", ["a", "c", "a", "b"]), {}, "a", "b", 1, [[3, 1]]],
		[
			"multiple_journeys_same_edge",
			[...timeline("p1", ["a", "b"]), ...timeline("p1", ["a", "b"], "2023-03-10T14:00:00Z")],
			{},
			"a",
			"b",
			1,
			[[1, 1]],
		],
		[
			"date_range_clipped_journey",
			[
				at("p1", "a", "2023-02-28T23:50:00Z"),
				at("p1", "b", "2023-03-01T00:05:00Z"),
				at("p1", "c", "2023-03-01T00:10:00Z"),
			],
			{},
			"b",
			"c",
			1,
			[[1, 1]],
		],
		[
			"multi_step_pair",
			[...timeline("p1", ["a", "b"]), ...timeline("p2", ["c", "a", "b"])],
			{},
			"a",
			"b",
			2,
			[
				[1, 1],
				[2, 1],
			],
		],
		[
			"trim_skew",
			timeline("p1", ["x", "y", "a", "b"]),
			{ max_steps: 2, step_sources: sources("x", "y", "a", "b") },
			"a",
			"b",
			1,
			[],
		],
	])(
		"test_funnel_counts_position_free_pairs: %s",
		async (_name, events, overrides, source, target, funnel, rows) => {
			const paths = { step_sources: SIMPLE, ...overrides };
			const items = [{ event: source }, { event: target }];
			expect(await funnelCount(events, paths, items)).toBe(funnel);
			expect(edgeRows(await journeys(events, paths), item(source), item(target))).toEqual(rows);
		},
	);

	it("test_naming_property_edge_matches_funnel", async () => {
		const events = [
			at("p1", "signup", "2023-03-10T10:00:00Z"),
			at("p1", "stage changed", "2023-03-10T10:05:00Z", { stage: "lead" }),
			at("p2", "signup", "2023-03-10T10:00:00Z"),
			at("p2", "stage changed", "2023-03-10T10:05:00Z", { stage: "won" }),
			at("p3", "signup", "2023-03-10T10:00:00Z"),
			at("p3", "stage changed", "2023-03-10T10:05:00Z", { stage: "won" }),
			at("p3", "stage changed", "2023-03-10T10:10:00Z", { stage: "lead" }),
		];
		const paths = {
			step_sources: [{ event: "signup" }, { event: "stage changed", naming_property: "stage" }],
		};
		const items = [{ event: "signup" }, { event: "stage changed", label: "lead" }];
		expect(await funnelCount(events, paths, items)).toBe(1);
		expect(
			edgeRows(await journeys(events, paths), item("signup"), item("stage changed", "lead")),
		).toEqual([[1, 1]]);
	});

	it("test_path_cleaning_edge_matches_funnel", async () => {
		const events = [
			view("p1", "2023-03-10T10:00:00Z", "/item/1"),
			view("p1", "2023-03-10T10:05:00Z", "/about"),
			view("p2", "2023-03-10T10:00:00Z", "/item/2"),
			view("p2", "2023-03-10T10:05:00Z", "/about"),
		];
		const options = { cleaning: [{ alias: "/item/<id>", regex: "/item/\\d+" }] };
		const items = [
			{ event: "$pageview", label: "/item/<id>" },
			{ event: "$pageview", label: "/about" },
		];
		expect(await funnelCount(events, {}, items, options)).toBe(2);
		expect(
			edgeRows(
				await journeys(events, {}, options),
				item("$pageview", "/item/<id>"),
				item("$pageview", "/about"),
			),
		).toEqual([[1, 2]]);
	});

	it("test_excluded_items_edge_matches_funnel", async () => {
		const events = [
			...timeline("p1", ["a", "x", "b"]),
			...timeline("p2", ["a", "b"]),
			...timeline("p3", ["a", "c"]),
		];
		const paths = { step_sources: sources("a", "b", "c", "x"), excluded_items: [{ event: "x" }] };
		const items = [{ event: "a" }, { event: "b" }];
		expect(await funnelCount(events, paths, items)).toBe(2);
		expect(edgeRows(await journeys(events, paths), item("a"), item("b"))).toEqual([[1, 2]]);
	});

	it("test_local_cleaning_edge_matches_funnel", async () => {
		const events = [
			view("p1", "2023-03-10T10:00:00Z", "/item/1"),
			view("p1", "2023-03-10T10:05:00Z", "/about"),
			view("p2", "2023-03-10T10:00:00Z", "/item/2"),
			view("p2", "2023-03-10T10:05:00Z", "/about"),
		];
		const paths = { path_cleaning_filters: [{ alias: "/item/<id>", regex: "/item/\\d+" }] };
		const items = [
			{ event: "$pageview", label: "/item/<id>" },
			{ event: "$pageview", label: "/about" },
		];
		expect(await funnelCount(events, paths, items)).toBe(2);
		expect(
			edgeRows(
				await journeys(events, paths),
				item("$pageview", "/item/<id>"),
				item("$pageview", "/about"),
			),
		).toEqual([[1, 2]]);
	});

	it("test_property_filters_apply_to_both_sides", async () => {
		const events = [
			at("p1", "a", "2023-03-10T10:00:00Z", { plan: "paid" }),
			at("p1", "b", "2023-03-10T10:05:00Z", { plan: "paid" }),
			at("p2", "a", "2023-03-10T10:00:00Z", { plan: "free" }),
			at("p2", "b", "2023-03-10T10:05:00Z", { plan: "free" }),
		];
		const paths = {
			step_sources: SIMPLE,
			filters: [{ key: "plan", value: "paid", operator: "exact", type: "event" }],
		};
		const items = [{ event: "a" }, { event: "b" }];
		expect(await funnelCount(events, paths, items)).toBe(1);
		expect(edgeRows(await journeys(events, paths), item("a"), item("b"))).toEqual([[1, 1]]);
	});

	it("test_month_gap_uses_fixed_31_days_in_both_engines", async () => {
		const events = [
			// 30 days: within 31 days, beyond the calendar's month from 1 February.
			at("p1", "a", "2025-02-01T10:00:00Z"),
			at("p1", "b", "2025-03-03T10:00:00Z"),
			// 32 days: beyond.
			at("p2", "a", "2025-02-01T10:00:00Z"),
			at("p2", "b", "2025-03-05T10:00:00Z"),
		];
		const paths = {
			window: { from: "2025-02-01", to: "2025-03-31" },
			step_sources: SIMPLE,
			gap: { value: 1, unit: "month" },
		};
		const items = [{ event: "a" }, { event: "b" }];
		expect(await funnelCount(events, paths, items)).toBe(1);
		expect(edgeRows(await journeys(events, paths), item("a"), item("b"))).toEqual([[1, 1]]);
	});
});

describe.skipIf(!hasDuckDb())(
	"a segment's funnel: TestEdgeToFunnelsQuery, test_paths_v2.py",
	() => {
		it("test_converted_funnel_shape", async () => {
			const paths = {
				filter_test_accounts: true,
				filters: [{ key: "plan", value: "paid", operator: "exact", type: "event" }],
				step_sources: [{ event: "signup" }, { event: "stage changed", naming_property: "stage" }],
				gap: { value: 2, unit: "hour" },
			};
			const answer = await segmentFunnel([], paths, [
				{ event: "signup" },
				{ event: "stage changed", label: "lead" },
			]);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			const funnel = answer.body.funnel as {
				steps: Array<{ event: string; filters?: Array<{ type: string; key: string }> }>;
				conversion_window: Json;
				order: string;
				exclusions: Array<{
					event: null;
					from_step: number;
					to_step: number;
					filters: Array<{ key: string }>;
				}>;
				window: Json;
				filters: Json[];
				filter_test_accounts: boolean;
			};
			expect(funnel.steps.map((step) => step.event)).toEqual(["signup", "stage changed"]);
			expect(funnel.steps[0]?.filters).toBeUndefined();
			expect(funnel.steps[1]?.filters).toEqual([
				{
					type: "sql",
					key: "coalesce(CASE WHEN event = 'stage changed' THEN properties.stage END, '') = 'lead'",
				},
			]);
			expect([funnel.conversion_window, funnel.order]).toEqual([
				{ value: 2, unit: "hour" },
				"ordered",
			]);
			const [exclusion] = funnel.exclusions;
			expect([exclusion?.event, exclusion?.from_step, exclusion?.to_step]).toEqual([null, 1, 2]);
			const universe = exclusion?.filters[0]?.key ?? "";
			expect(universe).toContain("event IN ('signup', 'stage changed')");
			expect(universe).toContain("(event = 'signup' AND coalesce(");
			expect(universe).toContain("= 'lead')");
			expect([funnel.window, funnel.filters, funnel.filter_test_accounts]).toEqual([
				MARCH,
				paths.filters,
				true,
			]);
		});

		it("a cleaning alias's `$` is Basin SQL's `$$`, its group references kept", async () => {
			const paths = {
				step_sources: [{ event: "$pageview", naming_property: "$pathname" }, { event: "b" }],
				path_cleaning_filters: [{ alias: "/$\\1", regex: "/item/(\\d)\\d*" }],
			};
			const answer = await segmentFunnel([], paths, [
				{ event: "$pageview", label: "/$1" },
				{ event: "b" },
			]);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			const [step] = (answer.body.funnel as { steps: Array<{ filters: Array<{ key: string }> }> })
				.steps;
			expect(step?.filters[0]?.key).toBe(
				"coalesce(regexp_replace(CASE WHEN event = '$pageview' THEN properties.$pathname END, '/item/(\\d)\\d*', '/$$\\1', 'g'), '') = '/$1'",
			);
		});

		it("test_rejects_item_without_step_source, test_inconvertible_items_return_400", async () => {
			for (const items of [
				[{ event: "a" }, { event: "unknown" }],
				[{ event: "a" }, { event: "$$__posthog_other__$$" }],
			]) {
				const answer = await segmentFunnel([], { step_sources: SIMPLE }, items);
				expect(answer.status, JSON.stringify(answer.body)).toBe(400);
			}
		});

		it("test_segment_funnel_shape, test_anchored_segment_reads_window_from_query", async () => {
			const paths = {
				step_sources: SIMPLE,
				anchor: { type: "start", item: { event: "a" } },
				conversion_window: { value: 15, unit: "minute" },
			};
			const answer = await segmentFunnel([], paths, [
				{ event: "a" },
				{ event: "b" },
				{ event: "c" },
			]);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			const funnel = answer.body.funnel as {
				steps: Array<{ event: string }>;
				conversion_window: Json;
				exclusions: Array<{ from_step: number; to_step: number; filters: Array<{ key: string }> }>;
			};
			expect(funnel.steps.map((step) => step.event)).toEqual(["a", "b", "c"]);
			expect(funnel.conversion_window).toEqual({ value: 15, unit: "minute" });
			const [exclusion] = funnel.exclusions;
			// It spans every step: an item of the journeys between any two drops the attempt.
			expect([exclusion?.from_step, exclusion?.to_step]).toEqual([1, 3]);
			for (const event of ["a", "b", "c"]) {
				expect(exclusion?.filters[0]?.key).toContain(`(event = '${event}' AND '' = '')`);
			}
		});

		it.each([
			["single_item", [{ event: "a" }]],
			["too_many_items", Array.from({ length: 21 }, () => ({ event: "a" }))],
			["item_without_event", [{ event: "a" }, { label: "no event" }]],
		])("test_rejects_invalid_bodies: %s", async (_name, items) => {
			const answer = await segmentFunnel([], { step_sources: SIMPLE }, items as Json[]);
			expect(answer.status, JSON.stringify(answer.body)).toBe(400);
		});

		it("test_rejects_invalid_bodies: missing_query", async () => {
			const answer = await post("/v0/paths/funnel", [], {
				items: [{ event: "a" }, { event: "b" }],
			});
			expect(answer.status).toBe(400);
		});

		it("test_accepts_null_and_blank_labels", async () => {
			const answer = await segmentFunnel([], { step_sources: SIMPLE }, [
				{ event: "a", label: null },
				{ event: "b", label: "" },
			]);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		});

		it("test_open_mode_rejects_multi_hop_segments", async () => {
			const answer = await segmentFunnel([], { step_sources: SIMPLE }, [
				{ event: "a" },
				{ event: "b" },
				{ event: "c" },
			]);
			expect([answer.status, String(answer.body.detail)]).toEqual([
				400,
				expect.stringContaining("edge"),
			]);
		});

		it("test_end_anchored_chain_converts_in_forward_time_order", async () => {
			const answer = await segmentFunnel(
				[],
				{ step_sources: SIMPLE, anchor: { type: "end", item: { event: "c" } } },
				[{ event: "c" }, { event: "b" }, { event: "a" }],
			);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			const funnel = answer.body.funnel as { steps: Array<{ event: string }> };
			expect(funnel.steps.map((step) => step.event)).toEqual(["a", "b", "c"]);
		});

		it("test_anchored_segment_must_start_at_the_anchor", async () => {
			const answer = await segmentFunnel(
				[],
				{ step_sources: SIMPLE, anchor: { type: "start", item: { event: "a" } } },
				[{ event: "b" }, { event: "c" }],
			);
			expect([answer.status, String(answer.body.detail)]).toEqual([
				400,
				expect.stringContaining("anchor"),
			]);
		});

		it("test_anchor_guard_normalizes_null_and_empty_labels", async () => {
			const answer = await segmentFunnel(
				[],
				{ step_sources: SIMPLE, anchor: { type: "start", item: { event: "a" } } },
				[{ event: "a", label: "" }, { event: "b" }],
			);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		});

		it("test_invalid_paths_query_returns_400", async () => {
			const answer = await post("/v0/paths/funnel", [], {
				question: { kind: "trend", series: [] },
				items: [{ event: "a" }, { event: "b" }],
			});
			expect(answer.status).toBe(400);
		});
	},
);

describe.skipIf(!hasDuckDb())(
	"an anchored segment's funnel: TestPathsV2AnchoredSegmentContract",
	() => {
		const events = [
			...timeline("p1", ["a", "b", "c"]),
			...timeline("p2", ["a", "b"]),
			...timeline("p3", ["a", "b", "c"]),
			...timeline("p4", ["a", "b", "a"]),
		];
		const paths = { step_sources: SIMPLE, anchor: { type: "start", item: { event: "a" } } };

		it.each([
			["edge", ["a", "b"], 4],
			["three_step", ["a", "b", "c"], 2],
			["revisit", ["a", "b", "a"], 1],
		])("test_anchored_segment_equals_plain_funnel: %s", async (_name, chain, want) => {
			const got = await journeys(events, paths);
			const found = got.prefixes.find(
				(one) => JSON.stringify(one.items.map((x) => x.event)) === JSON.stringify(chain),
			);
			expect(found?.count ?? 0).toBe(want);
			expect(
				await funnelCount(
					events,
					paths,
					chain.map((event) => ({ event })),
				),
			).toBe(want);
		});
	},
);
