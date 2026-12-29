/**
 * Funnels' step maths and optional steps, and the `FunnelsQuery` fields
 * API.md §5.4 took on after them, asked of the API as PostHog's tests ask
 * its funnel runners, event for event: `test_funnel.py`,
 * `test_funnel_persons.py`, `breakdown_cases.py`, `test_funnel_strict.py`,
 * `test_funnel_trends.py` and `test_funnel_validation_rules.py` at
 * `6e7cc9f`; and stickiness's days of the week and `math_hogql`, which came
 * with them (`test_stickiness_query_runner.py`). Answers come from DuckDB.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import {
	type Made,
	type MadeGroup,
	type MadePerson,
	madeEngine,
	sessionId,
} from "@plovent/query/made";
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
let NOW = "2026-01-01T00:00:00Z";
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

interface Options {
	persons?: MadePerson[];
	groups?: MadeGroup[];
	setup?: (flags: MemoryFlagStore) => Promise<unknown>;
	zone?: string;
}

/** Asks the API, at `NOW`. */
async function ask(
	path: string,
	events: Made[],
	body: Json,
	options: Options = {},
): Promise<{ status: number; body: Json }> {
	const { engine, done } = madeEngine(events, options.groups ?? [], options.persons ?? []);
	cleanups.push(done);
	const flags = new MemoryFlagStore();
	await flags.seeGroupTypes(["organization"], Date.parse(NOW));
	await options.setup?.(flags);
	const response = await handleApi(
		new Request(`https://example.com${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ ...ENV, ...(options.zone ? { PROJECT_TIMEZONE: options.zone } : {}) },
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

interface Step {
	step: number;
	label: string;
	persons: number;
	breakdown?: Array<string | null> | null;
	conversion_rate: number;
	step_conversion_rate: number;
	average_seconds: number | null;
	median_seconds: number | null;
}

/** A funnel's steps, as the API answers them. */
async function funnel(events: Made[], body: Json, options: Options = {}): Promise<Step[]> {
	const answer = await ask("/v0/query", events, { kind: "funnel", ...body }, options);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return (answer.body.results as { steps: Step[] }).steps;
}

const counts = (steps: Step[]) => steps.map((step) => step.persons);

async function refused(events: Made[], body: Json, options: Options = {}): Promise<Json> {
	const answer = await ask("/v0/query", events, { kind: "funnel", ...body }, options);
	expect(answer.status, JSON.stringify(answer.body)).toBe(400);
	return answer.body;
}

/** Who a funnel's step lists, by name, sorted: each person made, named by their key. */
async function actors(events: Made[], question: Json, cell: Json, options: Options = {}) {
	const persons =
		options.persons ??
		[...new Set(events.map((event) => event.person))].map((key) => ({
			key,
			properties: { name: key },
		}));
	const answer = await ask(
		"/v0/query",
		events,
		{ kind: "actors", question: { kind: "funnel", ...question }, ...cell },
		{ ...options, persons },
	);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	const rows = (answer.body.results as { actors: Array<{ properties: Json }> }).actors;
	return rows.map((row) => String(row.properties.name ?? "")).sort();
}

const at = (person: string, event: string, time: string, properties: Json = {}): Made => ({
	person,
	event,
	at: time,
	properties,
});

// ---------------------------------------------------------------------------
// §1 A step's first time: `FunnelMathType`.

describe.skipIf(!hasDuckDb())("a step's first time, as PostHog's", () => {
	const DAY = { window: { from: "2024-03-22", to: "2024-03-22" } };

	it("the first event alone, and one event one step: test_first_time_for_user_funnel_basic", async () => {
		const events = [
			at("user_1", "$pageview", "2024-03-22T13:46:00Z"),
			at("user_1", "$pageview", "2024-03-22T13:47:00Z"),
		];
		const first = { event: "$pageview", math: "first_time_for_user" };
		expect(
			counts(await funnel(events, { ...DAY, steps: [first, { event: "$pageview" }] })),
		).toEqual([1, 1]);
		expect(counts(await funnel(events, { ...DAY, steps: [first, first] }))).toEqual([1, 0]);
	});

	it("an action's first: test_first_time_for_user_funnel_with_actions", async () => {
		NOW = "2024-06-01T12:00:00Z";
		const minute = (n: number) => new Date(Date.parse(NOW) - (60 - n) * 60_000).toISOString();
		let n = 0;
		const pay = (person: string): Made => ({
			person,
			event: "$autocapture",
			at: minute(n++),
			elements_chain: 'button:text="Pay $10";body',
		});
		const movie = (person: string, time?: string): Made => ({
			person,
			event: "$autocapture",
			at: time ?? minute(n++),
			elements_chain: 'a:href="/movie";body',
		});
		const signup = (person: string): Made => at(person, "user signed up", minute(n++));
		const events = [
			signup("stopped_after_signup"),
			signup("stopped_after_pay"),
			pay("stopped_after_pay"),
			signup("completed_movie"),
			pay("completed_movie"),
			movie("completed_movie"),
			movie("completed_movie", "2020-01-01T00:00:00Z"),
			movie("just_did_movie"),
			pay("wrong_order"),
			signup("wrong_order"),
			movie("wrong_order"),
		];
		const setup = async (flags: MemoryFlagStore) => {
			await flags.createAction(
				{ name: "paid", steps: [{ event: "$autocapture", tag_name: "button", text: "Pay $10" }] },
				"admin",
				Date.parse(NOW),
			);
			await flags.createAction(
				{
					name: "watched movie",
					steps: [{ event: "$autocapture", tag_name: "a", href: "/movie" }],
				},
				"admin",
				Date.parse(NOW),
			);
		};
		const got = await funnel(
			events,
			{
				window: { from: "-14d" },
				steps: [
					{ event: "user signed up" },
					{ action: 1 },
					{ action: 2, math: "first_time_for_user" },
				],
			},
			{ setup },
		);
		expect(counts(got)).toEqual([4, 2, 0]);
		NOW = "2026-01-01T00:00:00Z";
	});

	it("the first must pass the step's filters: test_first_time_for_user_funnel_filters", async () => {
		const events = [
			at("user_1", "$pageview", "2024-03-22T13:46:00Z", { $browser: "Chrome" }),
			at("user_1", "$pageview", "2024-03-22T13:47:00Z", { $browser: "Chrome" }),
		];
		expect(
			counts(
				await funnel(events, {
					...DAY,
					steps: [{ event: "$pageview" }, { event: "$pageview", math: "first_time_for_user" }],
				}),
			),
		).toEqual([1, 0]);
		const chrome = [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }];
		expect(
			counts(
				await funnel(events, {
					...DAY,
					steps: [
						{ event: "$pageview", filters: chrome, math: "first_time_for_user" },
						{ event: "$pageview" },
					],
				}),
			),
		).toEqual([1, 1]);
	});

	it("a person's every id: test_first_time_for_user_funnel_multiple_ids", async () => {
		const events = [
			at("P1", "$pageview", "2024-03-22T13:00:00Z"),
			at("P1", "$pageview", "2024-03-22T14:00:00Z"),
			at("P1", "$pageview", "2023-03-22T13:00:00Z"),
			at("P2", "$pageview", "2024-03-22T13:00:00Z"),
			at("P2", "$pageview", "2024-03-22T14:00:00Z"),
			at("P3", "$pageview", "2024-03-22T15:00:00Z"),
		];
		const steps = [{ event: "$pageview", math: "first_time_for_user" }, { event: "$pageview" }];
		expect(counts(await funnel(events, { ...DAY, steps }))).toEqual([2, 1]);
		expect(
			counts(await funnel(events, { window: { from: "2023-03-22", to: "2024-03-22" }, steps })),
		).toEqual([3, 1]);
	});

	it("the first that passes, or the first that must: test_first_time_for_user_funnel_person_properties", async () => {
		const events = [
			at("P1", "event1", "2024-03-20T13:00:00Z"),
			at("P1", "event1", "2024-03-21T13:00:00Z", { property: "woah" }),
			at("P1", "event2", "2024-03-23T13:00:00Z"),
			at("P2", "event1", "2024-03-22T14:00:00Z"),
		];
		const woah = [{ type: "event", key: "property", operator: "exact", value: "woah" }];
		const ask = (math: string, more: Made[] = [], from = "2024-03-20") =>
			funnel([...events, ...more], {
				window: { from, to: "2024-03-24" },
				steps: [{ event: "event1", filters: woah, math }, { event: "event2" }],
			});
		expect(counts(await ask("first_time_for_user_with_filters"))).toEqual([1, 1]);
		expect(counts(await ask("first_time_for_user"))[0]).toBe(0);
		const before = [at("P1", "event2", "2024-03-19T13:00:00Z", { property: "woah" })];
		expect(counts(await ask("first_time_for_user_with_filters", before, "2024-03-19"))).toEqual([
			1, 1,
		]);
	});

	it("who it lists: test_first_time_math_basic, test_first_time_math_multiple_ids", async () => {
		const basic = [
			at("person1", "sign up", "2020-01-01T12:00:00Z", { $browser: "Chrome" }),
			at("person1", "sign up", "2020-01-02T12:00:00Z", { $browser: "Chrome" }),
			at("person1", "play movie", "2020-01-01T13:00:00Z", { $browser: "Chrome" }),
			at("person1", "play movie", "2020-01-02T13:00:00Z", { $browser: "Chrome" }),
		];
		const steps = [{ event: "sign up", math: "first_time_for_user" }, { event: "play movie" }];
		const week = { conversion_window: { value: 7, unit: "day" }, steps };
		expect(
			await actors(
				basic,
				{
					...week,
					window: { from: "2020-01-01", to: "2020-01-08" },
					breakdowns: [{ type: "event", property: "$browser" }],
				},
				{ step: 1 },
			),
		).toEqual(["person1"]);
		expect(
			await actors(
				basic,
				{ ...week, window: { from: "2020-01-02", to: "2020-01-08" } },
				{ step: 1 },
			),
		).toEqual([]);
		const ids = [
			at("P1", "sign up", "2020-01-01T12:00:00Z"),
			at("P1", "play movie", "2020-01-01T13:00:00Z"),
			at("P2", "sign up", "2019-01-01T12:00:00Z"),
			at("P2", "sign up", "2020-01-01T12:00:00Z"),
			at("P2", "play movie", "2020-01-01T13:00:00Z"),
		];
		expect(
			await actors(ids, { ...week, window: { from: "2020-01-01", to: "2020-01-08" } }, { step: 1 }),
		).toEqual(["P1"]);
		expect(
			await actors(ids, { ...week, window: { from: "2019-01-01", to: "2020-01-08" } }, { step: 1 }),
		).toEqual(["P1", "P2"]);
	});

	it("refuses another math, as PostHog ignores it", async () => {
		const body = await refused([], {
			window: { from: "2024-03-22", to: "2024-03-22" },
			steps: [{ event: "$pageview", math: "dau" }, { event: "$pageview" }],
		});
		expect(body.attr).toMatch(/^steps\[0\]/);
	});
});

// ---------------------------------------------------------------------------
// §3.3 The days of the week: `dateRange.daysOfWeek`.

describe.skipIf(!hasDuckDb())("a funnel's days of the week, as PostHog's", () => {
	const WEEK = { window: { from: "2021-06-07T00:00:00Z", to: "2021-06-13T23:59:59Z" } };
	const JOURNEYS = [
		at("user_monday", "step one", "2021-06-07T10:00:00Z"),
		at("user_monday", "step two", "2021-06-07T11:00:00Z"),
		at("user_cross", "step one", "2021-06-07T12:00:00Z"),
		at("user_cross", "step two", "2021-06-08T12:00:00Z"),
		at("user_saturday", "step one", "2021-06-12T10:00:00Z"),
		at("user_saturday", "step two", "2021-06-12T11:00:00Z"),
	];
	const STEPS = [{ event: "step one" }, { event: "step two" }];
	const TRENDS = {
		...WEEK,
		steps: STEPS,
		view: "trends",
		interval: "day",
		conversion_window: { value: 7, unit: "day" },
	};
	interface Trends {
		periods: string[];
		series: Array<{ entered: number[]; converted: number[] }>;
	}
	const trends = async (events: Made[], body: Json, options: Options = {}) => {
		const answer = await ask("/v0/query", events, { kind: "funnel", ...body }, options);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return answer.body.results as Trends & { previous?: Trends };
	};

	it("an event between two steps on another day breaks nothing: test_days_of_week_hides_intervening_events_from_strict_order", async () => {
		const events = [
			at("user", "step one", "2020-01-10T12:00:00Z"),
			at("user", "interrupt", "2020-01-11T12:00:00Z"),
			at("user", "step two", "2020-01-13T12:00:00Z"),
		];
		const strict = {
			window: { from: "2020-01-06", to: "2020-01-20" },
			steps: STEPS,
			order: "strict",
		};
		expect(counts(await funnel(events, { ...strict, days_of_week: [1, 2, 3, 4, 5] }))[1]).toBe(1);
		expect(counts(await funnel(events, strict))[1]).toBe(0);
	});

	it.each([
		["mondays_only", [1], [2, 1], [0, 0]],
		["empty_means_unfiltered", undefined, [2, 2], [1, 1]],
	])(
		"its entrants and conversions, every period kept: test_days_of_week_filters_entrances_and_conversions, %s",
		async (_n, days, monday, saturday) => {
			const got = await trends(JOURNEYS, { ...TRENDS, ...(days ? { days_of_week: days } : {}) });
			const series = got.series[0] as Trends["series"][number];
			expect(got.periods).toHaveLength(7);
			expect([series.entered[0], series.converted[0]]).toEqual(monday);
			expect([series.entered[5], series.converted[5]]).toEqual(saturday);
		},
	);

	it.each([
		["monday_filter_includes_it", [1], 1],
		["sunday_filter_excludes_it", [7], 0],
	])(
		"in the question's zone: test_days_of_week_uses_project_timezone, %s",
		async (_n, days, entrants) => {
			const got = await trends(
				[
					at("user_boundary", "step one", "2021-06-06T20:00:00Z"),
					at("user_boundary", "step two", "2021-06-06T21:00:00Z"),
				],
				{ ...TRENDS, days_of_week: days, timezone: "Asia/Tokyo" },
			);
			const series = got.series[0] as Trends["series"][number];
			expect(series.entered.reduce((a, b) => a + b, 0)).toBe(entrants);
		},
	);

	it("its people as its numbers: test_days_of_week_actors_match_chart", async () => {
		const question = { ...TRENDS, days_of_week: [1] };
		expect(await actors(JOURNEYS, question, { period: "2021-06-07" })).toEqual(["user_monday"]);
		expect(await actors(JOURNEYS, question, { period: "2021-06-07", dropped: true })).toEqual([
			"user_cross",
		]);
	});

	it("the steps, and the time to convert: test_days_of_week_filters_steps_viz, test_days_of_week_filters_time_to_convert_viz", async () => {
		expect(counts(await funnel(JOURNEYS, { ...WEEK, steps: STEPS, days_of_week: [1] }))).toEqual([
			2, 1,
		]);
		const answer = await ask(
			"/v0/query",
			[
				at("user_monday", "step one", "2021-06-07T10:00:00Z"),
				at("user_monday", "step two", "2021-06-07T11:00:00Z"),
				at("user_saturday", "step one", "2021-06-12T10:00:00Z"),
				at("user_saturday", "step two", "2021-06-12T15:00:00Z"),
			],
			{
				kind: "funnel",
				...WEEK,
				steps: STEPS,
				days_of_week: [1],
				view: "time_to_convert",
				conversion_window: { value: 7, unit: "day" },
			},
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect((answer.body.results as { average_seconds: number }).average_seconds).toBe(3600);
	});

	it("the period before too: test_days_of_week_filters_previous_period_too", async () => {
		const got = await trends(
			[
				at("current_monday_user", "step one", "2021-06-07T10:00:00Z"),
				at("current_monday_user", "step two", "2021-06-07T11:00:00Z"),
				at("previous_monday_user", "step one", "2021-05-31T10:00:00Z"),
				at("previous_monday_user", "step two", "2021-05-31T11:00:00Z"),
				at("previous_saturday_user", "step one", "2021-06-05T10:00:00Z"),
				at("previous_saturday_user", "step two", "2021-06-05T11:00:00Z"),
			],
			{ ...TRENDS, days_of_week: [1], compare: true },
		);
		const previous = got.previous?.series[0] as Trends["series"][number];
		expect(got.previous?.periods[0]?.slice(0, 10)).toBe("2021-05-31");
		expect([previous.converted[0], previous.entered[5]]).toEqual([1, 0]);
	});
});

// ---------------------------------------------------------------------------
// §3.8 `total_median_conversion_time`.

describe.skipIf(!hasDuckDb())("a funnel's total median time, as PostHog's", () => {
	it("each completer's whole time, over every line: test_total_median_conversion_time", async () => {
		const view = (person: string, browser: string) =>
			at(person, "$pageview", "2024-03-01T12:00:00Z", { $browser: browser });
		const events = [
			view("user_fast", "Chrome"),
			at("user_fast", "user signed up", "2024-03-01T12:01:40Z"),
			view("user_mid", "Chrome"),
			at("user_mid", "user signed up", "2024-03-01T12:03:20Z"),
			view("user_slow", "Safari"),
			at("user_slow", "user signed up", "2024-03-01T12:15:00Z"),
			view("user_dropoff", "Safari"),
		];
		const question = {
			kind: "funnel",
			window: { from: "2024-02-17", to: "2024-03-18" },
			steps: [{ event: "$pageview" }, { event: "user signed up" }],
		};
		const plain = await ask("/v0/query", events, question);
		expect((plain.body.results as Json).total_median_seconds).toBe(200);
		const broken = await ask("/v0/query", events, {
			...question,
			breakdowns: [{ type: "event", property: "$browser" }],
		});
		expect((broken.body.results as Json).total_median_seconds).toBe(200);
	});
});

// ---------------------------------------------------------------------------
// §3.4 OR steps: PostHog's `GroupNode`.

describe.skipIf(!hasDuckDb())("a step of any of several events, as PostHog's GroupNode", () => {
	const DAYS = { window: { from: "2024-01-01", to: "2024-01-02" } };
	const EITHER = { any: [{ event: "$pageview" }, { event: "$pageleave" }] };
	const CHECKOUT = { event: "$checkout" };

	it("either event, named by both: test_group_node_basic, test_group_node_with_dropoff", async () => {
		const got = await funnel(
			[
				at("person1", "$pageview", "2024-01-01T10:00:00Z"),
				at("person1", "$checkout", "2024-01-01T11:00:00Z"),
				at("person2", "$pageleave", "2024-01-01T10:00:00Z"),
				at("person2", "$checkout", "2024-01-01T11:00:00Z"),
				at("person3", "$checkout", "2024-01-01T10:00:00Z"),
			],
			{ ...DAYS, steps: [EITHER, CHECKOUT] },
		);
		expect(counts(got)).toEqual([2, 2]);
		expect(got[0]?.label).toBe("$pageview, $pageleave");
		const dropped = await funnel(
			[
				at("person1", "$pageview", "2024-01-01T10:00:00Z"),
				at("person1", "$checkout", "2024-01-01T11:00:00Z"),
				at("person2", "$pageleave", "2024-01-01T10:00:00Z"),
			],
			{ ...DAYS, steps: [EITHER, CHECKOUT] },
		);
		expect(counts(dropped)).toEqual([2, 1]);
	});

	it("an action among them: test_group_node_with_action_child", async () => {
		const setup = (flags: MemoryFlagStore) =>
			flags.createAction(
				{ name: "Page Action", steps: [{ event: "$pageview" }, { event: "$pageleave" }] },
				"admin",
				Date.parse(NOW),
			);
		const got = await funnel(
			[
				at("person1", "$pageview", "2024-01-01T10:00:00Z"),
				at("person1", "$checkout", "2024-01-01T11:00:00Z"),
				at("person2", "sign up", "2024-01-01T10:00:00Z"),
				at("person2", "$checkout", "2024-01-01T11:00:00Z"),
			],
			{ ...DAYS, steps: [{ any: [{ action: 1 }, { event: "sign up" }] }, CHECKOUT] },
			{ setup },
		);
		expect(counts(got)).toEqual([2, 2]);
		expect(got[0]?.label).toBe("Page Action, sign up");
	});

	it("each with its own filters: test_group_node_with_child_property_filters", async () => {
		const chrome = [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }];
		const got = await funnel(
			[
				at("person1", "$pageview", "2024-01-01T10:00:00Z", { $browser: "Chrome" }),
				at("person1", "$checkout", "2024-01-01T11:00:00Z"),
				at("person2", "$pageview", "2024-01-01T10:00:00Z", { $browser: "Firefox" }),
				at("person2", "$checkout", "2024-01-01T11:00:00Z"),
				at("person3", "$pageleave", "2024-01-01T10:00:00Z"),
				at("person3", "$checkout", "2024-01-01T11:00:00Z"),
			],
			{
				...DAYS,
				steps: [
					{ any: [{ event: "$pageview", filters: chrome }, { event: "$pageleave" }] },
					CHECKOUT,
				],
			},
		);
		expect(counts(got)).toEqual([2, 2]);
	});

	it("assigns a shared event only once and resets after a gap or exclusion", async () => {
		const hit = (person: string, time: string, filtered = true) =>
			at(person, "hit", `2024-01-01T${time}:00Z`, filtered ? { kind: "yes" } : {});
		const events = [
			hit("single", "09:00"),
			hit("both", "09:00", false),
			hit("both", "10:00"),
			hit("expired", "09:00", false),
			hit("expired", "10:01"),
			hit("cleared", "09:00"),
			at("cleared", "stop", "2024-01-01T09:10:00Z"),
			hit("cleared", "09:20"),
			hit("tied", "09:00"),
			hit("tied", "09:00"),
		];
		const question = {
			...DAYS,
			order: "unordered",
			steps: [
				{ event: "hit" },
				{
					event: "hit",
					filters: [{ type: "event", key: "kind", operator: "exact", value: "yes" }],
				},
			],
			conversion_window: { value: 1, unit: "hour" },
			exclusions: [{ event: "stop" }],
		};
		expect(counts(await funnel(events, question))).toEqual([5, 2]);
		expect(await actors(events, question, { step: 2 })).toEqual(["both", "tied"]);
		expect(await actors(events, question, { step: 2, dropped: true })).toEqual([
			"cleared",
			"expired",
			"single",
		]);
	});

	it("in any order, and strict: test_group_node_any_order, test_group_node_strict_order", async () => {
		const unordered = await funnel(
			[
				at("person1", "$checkout", "2024-01-01T10:00:00Z"),
				at("person1", "$pageview", "2024-01-01T11:00:00Z"),
			],
			{ ...DAYS, steps: [EITHER, CHECKOUT], order: "unordered" },
		);
		expect(counts(unordered)).toEqual([1, 1]);
		expect(unordered.map((step) => step.label)).toEqual(["Completed 1 step", "Completed 2 steps"]);
		const strict = await funnel(
			[
				at("person1", "$pageview", "2024-01-01T10:00:00Z"),
				at("person1", "$checkout", "2024-01-01T11:00:00Z"),
				at("person2", "$pageleave", "2024-01-01T10:00:00Z"),
				at("person2", "unrelated", "2024-01-01T10:30:00Z"),
				at("person2", "$checkout", "2024-01-01T11:00:00Z"),
			],
			{ ...DAYS, steps: [EITHER, CHECKOUT], order: "strict" },
		);
		expect(counts(strict)).toEqual([2, 1]);
	});
});

// ---------------------------------------------------------------------------
// §3.1 `all_events` attribution.

describe.skipIf(!hasDuckDb())("each value its own funnel: `all_events`, as PostHog's", () => {
	const lines = (steps: Step[]) => {
		const out = new Map<string, number[]>();
		for (const step of steps) {
			const name = String(step.breakdown?.[0] ?? "");
			out.set(name, [...(out.get(name) ?? []), step.persons]);
		}
		return out;
	};

	it.each(["ordered", "strict", "unordered"])(
		"a person under two values: test_funnel_step_breakdown_event_single_person_events_with_multiple_properties, %s",
		async (order) => {
			const events = [
				at("person1", "sign up", "2020-01-01T12:00:00Z", { $browser: "Chrome" }),
				at("person1", "play movie", "2020-01-02T12:30:00Z", { $browser: "Safari" }),
				at("person1", "sign up", "2020-01-02T13:00:00Z", { $browser: "Safari" }),
				at("person1", "play movie", "2020-01-02T14:00:00Z", { $browser: "Safari" }),
			];
			const question = {
				window: { from: "2020-01-01", to: "2020-01-08" },
				steps: [{ event: "sign up" }, { event: "play movie" }],
				order,
				breakdowns: [{ type: "event", property: "$browser" }],
				breakdown_attribution: "all_events",
			};
			const got = await funnel(events, question);
			expect(lines(got)).toEqual(
				new Map([
					["Safari", [1, 1]],
					["Chrome", [1, 0]],
				]),
			);
			if (order !== "unordered") expect(got[1]?.average_seconds).toBe(3600);
			expect(await actors(events, question, { step: 2, breakdown: ["Safari"] })).toEqual([
				"person1",
			]);
		},
	);

	it("one value through every step: test_breakdown_step_attributions", async () => {
		const got = await funnel(
			[
				at("user_one", "step one", "2021-05-01T00:00:00Z", { $browser: "Chrome" }),
				at("user_one", "step two", "2021-05-01T00:00:01Z", { $browser: "Safari" }),
				at("user_one", "step two", "2021-05-01T00:00:02Z", { $browser: "Chrome" }),
				at("user_one", "step three", "2021-05-01T00:00:03Z", { $browser: "Chrome" }),
			],
			{
				window: { from: "2021-05-01T00:00:00Z", to: "2021-05-02T23:59:59Z" },
				steps: [{ event: "step one" }, { event: "step two" }, { event: "step three" }],
				conversion_window: { value: 30, unit: "second" },
				breakdowns: [{ type: "event", property: "$browser" }],
				breakdown_attribution: "all_events",
			},
		);
		// PostHog's own lists one line; Safari's, of no first step, has none to list.
		expect(lines(got).get("Chrome")).toEqual([1, 1, 1]);
	});

	it("a strict funnel broken by its own value's events: test_different_prop_val_in_strict_filter", async () => {
		const events = ["one", "two"].flatMap((bd) => [
			at("many_other_events", "first", "2024-06-01T10:00:00Z", { bd }),
			at("many_other_events", "unmatched", "2024-06-01T10:01:00Z", { bd }),
			at("many_other_events", "second", "2024-06-01T10:02:00Z", { bd }),
		]);
		const got = await funnel(events, {
			window: { from: "2024-06-01", to: "2024-06-02" },
			steps: [{ event: "first" }, { event: "second" }],
			order: "strict",
			breakdowns: [{ type: "event", property: "bd" }],
			breakdown_attribution: "all_events",
		});
		expect(lines(got)).toEqual(
			new Map([
				["one", [1, 0]],
				["two", [1, 0]],
			]),
		);
	});

	it("by period: test_breakdown_with_attribution", async () => {
		const events = [
			at("user_one", "step one", "2021-05-01T00:00:00Z", { $browser: "Chrome" }),
			at("user_one", "step one", "2021-05-01T00:00:01Z", { $browser: "Safari" }),
			at("user_one", "step two", "2021-05-01T00:00:14Z", { $browser: "Chrome" }),
			at("user_one", "step one", "2021-05-02T00:00:00Z", { $browser: "Chrome" }),
			at("user_one", "step two", "2021-05-02T00:00:01Z", { $browser: "Safari" }),
			at("user_one", "step two", "2021-05-02T00:00:14Z", { $browser: "Chrome" }),
		];
		const answer = await ask("/v0/query", events, {
			kind: "funnel",
			window: { from: "2021-05-01T00:00:00Z", to: "2021-05-02T23:59:59Z" },
			steps: [{ event: "step one" }, { event: "step two" }],
			view: "trends",
			interval: "day",
			conversion_window: { value: 30, unit: "second" },
			breakdowns: [{ type: "event", property: "$browser" }],
			breakdown_attribution: "all_events",
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const series = (
			answer.body.results as {
				series: Array<{ breakdown: string[]; entered: number[]; converted: number[] }>;
			}
		).series;
		const of = (value: string) => series.find((line) => line.breakdown[0] === value);
		expect([of("Chrome")?.entered, of("Chrome")?.converted]).toEqual([
			[1, 1],
			[1, 1],
		]);
		expect([of("Safari")?.entered, of("Safari")?.converted]).toEqual([
			[1, 0],
			[0, 0],
		]);
	});
});

describe.skipIf(!hasDuckDb())("a first-time step by value", () => {
	it.each(["ordered", "strict", "unordered"])(
		"one line, its first's: test_funnel_step_breakdown_with_first_time_for_user_math, %s",
		async (order) => {
			const events = [
				at("person1", "sign up", "2020-01-01T12:00:00Z", { $browser: "Safari" }),
				at("person1", "play movie", "2020-01-02T12:30:00Z", { $browser: "Safari" }),
				at("person1", "sign up", "2020-01-02T13:00:00Z", { $browser: "Chrome" }),
				at("person1", "play movie", "2020-01-02T14:00:00Z", { $browser: "Safari" }),
			];
			const question = {
				window: { from: "2020-01-01", to: "2020-01-08" },
				steps: [{ event: "sign up", math: "first_time_for_user" }, { event: "play movie" }],
				order,
				breakdowns: [{ type: "event", property: "$browser" }],
				breakdown_attribution: "all_events",
			};
			const got = await funnel(events, question);
			expect(got.map((step) => [step.breakdown?.[0], step.persons])).toEqual([
				["Safari", 1],
				["Safari", 1],
			]);
			expect([got[1]?.average_seconds, got[1]?.median_seconds]).toEqual([88_200, 88_200]);
			expect(await actors(events, question, { step: 1, breakdown: ["Safari"] })).toEqual([
				"person1",
			]);
			expect(await actors(events, question, { step: 2, breakdown: ["Safari"] })).toEqual([
				"person1",
			]);
		},
	);
});

// ---------------------------------------------------------------------------
// §3.2 By an expression's values: `funnelAggregateByHogQL`.

describe.skipIf(!hasDuckDb())("a funnel of an expression's values, as PostHog's", () => {
	it("sessions, ids, people: test_hogql_aggregation, test_hogql_aggregation_by_numeric_property", async () => {
		const common = { common_prop: "yes" };
		const step = (person: string, event: string, minute: number, session: string): Made => ({
			person,
			event,
			at: `2024-06-01T10:${String(minute).padStart(2, "0")}:00Z`,
			session,
			properties: { bid_id: 5 },
			person_properties: common,
		});
		const events = [
			step("user", "user signed up", 0, "1"),
			step("user", "added to cart", 1, "1"),
			step("user", "checked out", 2, "1"),
			step("user", "user signed up", 3, "2"),
			step("user", "added to cart", 4, "2"),
			step("second", "user signed up", 5, "3"),
		];
		const question = (aggregation_sql?: string) => ({
			window: { from: "2024-06-01", to: "2024-06-01" },
			steps: [{ event: "user signed up" }, { event: "added to cart" }, { event: "checked out" }],
			...(aggregation_sql ? { aggregation_sql } : {}),
		});
		expect(counts(await funnel(events, question()))).toEqual([2, 1, 1]);
		expect(counts(await funnel(events, question("properties.$session_id")))).toEqual([3, 2, 1]);
		expect(counts(await funnel(events, question("person_id")))).toEqual([2, 1, 1]);
		expect(counts(await funnel(events, question("person.properties.common_prop")))).toEqual([
			1, 1, 1,
		]);
		expect(counts(await funnel(events, question("properties.bid_id")))).toEqual([1, 1, 1]);
	});

	describe("a session's people: TestFunnelSessionActors", () => {
		const S1 = sessionId(1, "2021-01-02");
		const S2 = sessionId(2, "2021-01-03");
		const EVENTS: Made[] = [
			{ person: "user_1", event: "step one", at: "2021-01-02T00:00:00Z", session: S1 },
			{ person: "user_1", event: "step two", at: "2021-01-02T01:00:00Z", session: S1 },
			{ person: "user_1", event: "step one", at: "2021-01-03T00:00:00Z", session: S2 },
		];
		const PEOPLE = [
			{ key: "user_1", properties: { email: "test@example.com", name: "Test User" } },
		];
		const question = (view = "steps") => ({
			window: { from: "2021-01-01", to: "2021-01-08" },
			steps: [{ event: "step one" }, { event: "step two" }],
			aggregation_sql: "properties.$session_id",
			conversion_window: { value: 7, unit: "day" },
			view,
			...(view === "trends" ? { interval: "day" } : {}),
		});
		const sessions = async (body: Json, cell: Json) => {
			const answer = await ask(
				"/v0/query",
				EVENTS,
				{ kind: "actors", question: { kind: "funnel", ...body }, ...cell },
				{ persons: PEOPLE },
			);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return (
				answer.body.results as {
					actors: Array<{ type: string; session_id: string; person: { properties: Json } | null }>;
				}
			).actors;
		};

		it("each session, with its person: test_funnel_session_actors_returns_sessions_with_person", async () => {
			const got = await sessions(question(), { step: 1 });
			expect(got.map((row) => row.session_id).sort()).toEqual([S1, S2].sort());
			expect(got.every((row) => row.type === "session")).toBe(true);
			expect(got.map((row) => row.person?.properties.email)).toEqual([
				"test@example.com",
				"test@example.com",
			]);
		});

		it("a step's, and who dropped: test_funnel_session_actors_step_completed, test_funnel_session_actors_dropoff", async () => {
			expect((await sessions(question(), { step: 2 })).map((row) => row.session_id)).toEqual([S1]);
			expect(
				(await sessions(question(), { step: 2, dropped: true })).map((row) => row.session_id),
			).toEqual([S2]);
		});

		it("by period: test_funnel_trends_session_actors, test_funnel_trends_session_actors_dropoff", async () => {
			const converted = await sessions(question("trends"), { period: "2021-01-02" });
			expect(converted.map((row) => row.session_id)).toEqual([S1]);
			expect(converted[0]?.person?.properties.email).toBe("test@example.com");
			const dropped = await sessions(question("trends"), { period: "2021-01-03", dropped: true });
			expect(dropped.map((row) => row.session_id)).toEqual([S2]);
		});
	});

	describe("paths around a session funnel's step: TestClickhousePathsFunnelSource's session cases", () => {
		const S1 = sessionId(1, "2021-05-01");
		const S2 = sessionId(2, "2021-05-01");
		const view = (
			person: string,
			time: string,
			session: string,
			url?: string,
			event = "$pageview",
		): Made => ({
			person,
			event,
			at: `2021-05-01T${time}:00Z`,
			session,
			properties: url ? { $current_url: url } : {},
		});
		const EVENTS = [
			view("user_completed", "01:00", S1, "/before"),
			view("user_completed", "01:01", S1, undefined, "step one"),
			view("user_completed", "01:02", S1, "/between"),
			view("user_completed", "01:03", S1, undefined, "step two"),
			view("user_completed", "01:04", S1, "/after"),
			view("user_incomplete", "03:00", S2, "/before"),
			view("user_incomplete", "03:01", S2, undefined, "step one"),
			view("user_incomplete", "03:02", S2, "/after"),
		];
		it.each([
			["after_step", 2, [["1_step two", "2_/after", 1]]],
			["before_step", 1, [["1_/before", "2_step one", 2]]],
			[
				"between_steps",
				2,
				[
					["1_step one", "2_/between", 1],
					["2_/between", "3_step two", 1],
				],
			],
		])("%s step %i: test_funnel_paths_session_aggregation", async (type, step, expected) => {
			const answer = await ask("/v0/query", EVENTS, {
				kind: "paths_v1",
				window: { from: "2021-05-01", to: "2021-05-07" },
				include_event_types: ["$pageview", "custom_event"],
				funnel_paths: {
					type,
					step,
					funnel: {
						kind: "funnel",
						window: { from: "2021-05-01", to: "2021-05-07" },
						steps: [{ event: "step one" }, { event: "step two" }],
						aggregation_sql: "properties.$session_id",
						conversion_window: { value: 7, unit: "day" },
					},
				},
			});
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			const edges = (
				answer.body.results as { edges: Array<{ source: string; target: string; value: number }> }
			).edges;
			expect(edges.map((e) => [e.source, e.target, e.value])).toEqual(expected);
		});
	});
});

// ---------------------------------------------------------------------------
// §3.5 Several properties at once.

describe.skipIf(!hasDuckDb())("a funnel by several properties, as PostHog's", () => {
	it.each(["ordered", "strict", "unordered"])(
		"a line for each combination: test_funnel_step_multi_property_breakdown_event, %s",
		async (order) => {
			const browser = (name: string, version: number) => ({
				key: "val",
				$browser: name,
				$browser_version: version,
			});
			const events = [
				at("person1", "sign up", "2020-01-01T12:00:00Z", browser("Chrome", 95)),
				at("person1", "play movie", "2020-01-01T13:00:00Z", browser("Chrome", 95)),
				at("person1", "buy", "2020-01-01T15:00:00Z", browser("Chrome", 95)),
				at("person2", "sign up", "2020-01-02T14:00:00Z", browser("Safari", 15)),
				at("person2", "play movie", "2020-01-02T16:00:00Z", browser("Safari", 15)),
				at("person3", "sign up", "2020-01-02T14:00:00Z", browser("Safari", 14)),
			];
			const question = {
				window: { from: "2020-01-01", to: "2020-01-08" },
				steps: [{ event: "sign up" }, { event: "play movie" }, { event: "buy" }],
				order,
				breakdowns: [
					{ type: "event", property: "$browser" },
					{ type: "event", property: "$browser_version" },
				],
			};
			const got = await funnel(events, question);
			const by = new Map<string, number[]>();
			for (const step of got) {
				const name = JSON.stringify(step.breakdown);
				by.set(name, [...(by.get(name) ?? []), step.persons]);
			}
			expect([...by.keys()]).toEqual(['["Chrome","95"]', '["Safari","15"]', '["Safari","14"]']);
			expect([...by.values()]).toEqual([
				[1, 1, 1],
				[1, 1, 0],
				[1, 0, 0],
			]);
			if (order !== "unordered") {
				const safari = got.filter((step) => step.breakdown?.[1] === "15");
				expect(safari[1]?.average_seconds).toBe(7200);
			}
			expect(await actors(events, question, { step: 1, breakdown: ["Safari", "14"] })).toEqual([
				"person3",
			]);
			expect(await actors(events, question, { step: 2, breakdown: ["Safari", "15"] })).toEqual([
				"person2",
			]);
		},
	);
});

// ---------------------------------------------------------------------------
// §2 Optional steps: `optionalInFunnel`.

describe.skipIf(!hasDuckDb())("optional steps, as PostHog's", () => {
	const minute = (n: number) => `2012-01-15T00:0${n}:00Z`;
	const did = (person: string, ...steps: number[]) =>
		steps.map((n) =>
			at(person, `step ${["one", "two", "three", "four", "five"][n - 1]}`, minute(n - 1)),
		);
	const EVENTS = [
		...did("step1_only", 1),
		...did("step123", 1, 2, 3),
		...did("step13", 1, 3),
		...did("step12345", 1, 2, 3, 4, 5),
		...did("step1235", 1, 2, 3, 5),
		...did("step134", 1, 3, 4),
		...did("step1345", 1, 3, 4, 5),
		...did("step135", 1, 3, 5),
	];
	const FIVE = {
		window: { from: "2012-01-01T00:00:00Z", to: "2012-02-01T23:59:59Z" },
		steps: [
			{ event: "step one" },
			{ event: "step two", optional: true },
			{ event: "step three" },
			{ event: "step four", optional: true },
			{ event: "step five" },
		],
	};

	it.each(["ordered", "strict"])(
		"%s exclusions follow the active path across an optional step",
		async (order) => {
			const events = [
				...did("skipped", 1, 3),
				at("skipped", "stop", minute(1)),
				...did("taken", 1, 2),
				at("taken", "stop", minute(2)),
				at("taken", "step three", minute(3)),
				...did("clean", 1, 3),
				...did("tied", 1, 2, 3),
				at("tied", "stop", minute(2)),
				...did("retry", 1, 3),
				at("retry", "stop", minute(1)),
				at("retry", "step one", minute(4)),
				at("retry", "step three", minute(5)),
				...did("partial", 1),
			];
			const question = {
				...FIVE,
				steps: FIVE.steps.slice(0, 3),
				order,
				exclusions: [{ event: "stop", from_step: 2, to_step: 3 }],
			};
			expect(counts(await funnel(events, question))).toEqual([4, 1, 3]);
			expect(await actors(events, question, { step: 3 })).toEqual(["clean", "retry", "tied"]);
			expect(await actors(events, question, { step: 2 })).toEqual(["tied"]);
		},
	);

	it("counted at the steps their path took: test_funnel_with_optional_steps", async () => {
		const got = await funnel(EVENTS, FIVE);
		expect(counts(got)).toEqual([8, 3, 7, 3, 4]);
		// Each required step's time from the required step before it; PostHog's
		// lands a step early, on step two and step three, and step five has none.
		expect(got.map((step) => step.average_seconds)).toEqual([null, null, 120, null, 120]);
		// Of the last required step before each.
		expect(got.map((step) => step.step_conversion_rate)).toEqual([1, 3 / 8, 7 / 8, 3 / 7, 4 / 7]);
	});

	it("dropped at a step: the last required step before it, and not it", async () => {
		const dropped = async (step: number) =>
			(await actors(EVENTS, FIVE, { step, dropped: true })).length;
		expect([await dropped(2), await dropped(3), await dropped(4), await dropped(5)]).toEqual([
			5, 1, 4, 3,
		]);
	});

	it("one event, the required step it can be: test_funnel_with_optional_steps_same_event", async () => {
		const e = (person: string, n: number, url?: string) =>
			at(person, "same_event", minute(n), url ? { $current_url: url } : {});
		const got = await funnel(
			[
				e("one_event", 0),
				e("two_events", 0),
				e("two_events", 1),
				e("three_events", 0),
				e("three_events", 1),
				e("three_events", 2),
				e("three_events_with_match", 0),
				e("three_events_with_match", 1, "url"),
				e("three_events_with_match", 2),
			],
			{
				window: FIVE.window,
				steps: [
					{ event: "same_event" },
					{ event: "same_event", optional: true },
					{
						event: "same_event",
						filters: [{ type: "event", key: "$current_url", operator: "exact", value: "url" }],
					},
					{ event: "same_event" },
				],
			},
		);
		expect(counts(got)).toEqual([4, 2, 1, 1]);
	});

	it("who skipped it, and who dropped: test_optional_funnel_step_actors_query, test_optional_funnel_step_dropoff_actors_query", async () => {
		const three = {
			window: { from: "2021-05-01T00:00:00Z", to: "2021-05-07T00:00:00Z" },
			steps: [
				{ event: "step one" },
				{ event: "step two", optional: true },
				{ event: "step three" },
			],
			conversion_window: { value: 7, unit: "day" },
		};
		const skips = [
			at("user_skips_optional_step", "step one", "2021-05-01T00:00:00Z"),
			at("user_skips_optional_step", "step three", "2021-05-01T00:02:00Z"),
		];
		expect(await actors(skips, three, { step: 3 })).toEqual(["user_skips_optional_step"]);
		const drops = [
			at("user_does_step1_only", "step one", "2021-05-01T00:00:00Z"),
			at("user_does_step1_and_2_only", "step one", "2021-05-01T00:00:00Z"),
			at("user_does_step1_and_2_only", "step two", "2021-05-01T00:01:00Z"),
			at("user_does_all_steps", "step one", "2021-05-01T00:00:00Z"),
			at("user_does_all_steps", "step two", "2021-05-01T00:01:00Z"),
			at("user_does_all_steps", "step three", "2021-05-01T00:02:00Z"),
		];
		expect(await actors(drops, three, { step: 3, dropped: true })).toEqual([
			"user_does_step1_and_2_only",
			"user_does_step1_only",
		]);
	});

	it("refused where PostHog refuses: test_validates_optional_funnel_steps", async () => {
		const window = { from: "2021-05-01", to: "2021-05-07" };
		expect(
			(
				await refused([], {
					window,
					steps: [{ event: "step 1" }, { event: "step 2", optional: true }],
					view: "trends",
				})
			).detail,
		).toBe(
			'Optional funnel steps are only supported in funnels with step order Sequential or Strict and the graph type "Conversion Steps".',
		);
		expect(
			(
				await refused([], {
					window,
					steps: [{ event: "step 1", optional: true }, { event: "step 2" }],
				})
			).detail,
		).toBe("The first step of a funnel cannot be optional.");
		expect(
			(
				await refused([], {
					window,
					steps: [{ event: "step 1" }, { event: "step 2", optional: true }, { event: "step 2" }],
				})
			).detail,
		).toBe("An optional step cannot be the same as the following required step.");
	});
});

// ---------------------------------------------------------------------------
// Stickiness's days of the week: `test_stickiness_query_runner.py`.

describe.skipIf(!hasDuckDb())("stickiness's days of the week, as PostHog's", () => {
	const WEEK = { window: { from: "2020-01-13", to: "2020-01-19" }, interval: "day" };
	const PV = [{ event: "$pageview" }];
	interface Stickiness {
		series: Array<{ values: number[]; total: number }>;
		previous?: { series: Array<{ values: number[]; total: number }> };
	}
	const sticky = async (events: Made[], body: Json, options: Options = {}) => {
		const answer = await ask(
			"/v0/query",
			events,
			{ kind: "stickiness", series: PV, ...WEEK, ...body },
			options,
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return answer.body.results as Stickiness;
	};

	it.each([
		["mon_tue_only", [1, 2], [0, 1, 0, 0, 0, 0, 0]],
		["empty_means_unfiltered", undefined, [0, 0, 1, 0, 0, 0, 0]],
		["all_days_means_unfiltered", [1, 2, 3, 4, 5, 6, 7], [0, 0, 1, 0, 0, 0, 0]],
	])(
		"the days a person is active: test_days_of_week_restricts_days_active, %s",
		async (_n, days, values) => {
			const events = ["2020-01-13T12:00:00Z", "2020-01-14T12:00:00Z", "2020-01-18T12:00:00Z"].map(
				(time) => at("p1", "$pageview", time),
			);
			const got = await sticky(events, days ? { days_of_week: days } : {});
			expect(got.series[0]?.values).toEqual(values);
		},
	);

	it.each([
		["monday_filter_includes_it", [1], 1],
		["sunday_filter_excludes_it", [7], 0],
	])(
		"in the question's zone: test_days_of_week_uses_project_timezone, %s",
		async (_n, days, count) => {
			const got = await sticky([at("p1", "$pageview", "2020-01-12T20:00:00Z")], {
				days_of_week: days,
				timezone: "Asia/Tokyo",
			});
			expect(got.series[0]?.values.reduce((a, b) => a + b, 0)).toBe(count);
		},
	);

	it("its people as its numbers, and the period before: test_days_of_week_actors_match_chart, test_days_of_week_filters_compare_previous_period", async () => {
		const events = [
			at("p_weekday", "$pageview", "2020-01-15T12:00:00Z"),
			at("p_weekend", "$pageview", "2020-01-18T12:00:00Z"),
		];
		const answer = await ask(
			"/v0/query",
			events,
			{
				kind: "actors",
				question: { kind: "stickiness", series: PV, ...WEEK, days_of_week: [6, 7] },
				intervals: 1,
			},
			{ persons: [{ key: "p_weekday" }, { key: "p_weekend" }] },
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect((answer.body.results as { actors: unknown[] }).actors).toHaveLength(1);
		const compared = await sticky(
			[
				at("p1", "$pageview", "2020-01-06T12:00:00Z"),
				at("p1", "$pageview", "2020-01-07T12:00:00Z"),
				at("p1", "$pageview", "2020-01-14T12:00:00Z"),
			],
			{ days_of_week: [1], compare: true },
		);
		expect(compared.series[0]?.total).toBe(0);
		expect(compared.previous?.series[0]?.total).toBe(1);
		expect(compared.previous?.series[0]?.values[0]).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// Stickiness of an expression's values: `test_stickiness_query_runner.py`'s
// `test_hogql_aggregations`, PostHog's `math_hogql`.

describe.skipIf(!hasDuckDb())("stickiness of an expression's values, as PostHog's", () => {
	const days = (person: string, list: number[], properties: Json): Made[] =>
		list.map((day) => ({
			person,
			event: "$pageview",
			at: `2020-01-${String(day).padStart(2, "0")}T12:00:00Z`,
			properties,
		}));
	// p1 every day from the 11th to the 19th, p2 every other: one `prop` between them.
	const EVENTS = [
		...days("p1", [11, 12, 13, 14, 15, 16, 17, 18, 19], { prop: 10 }),
		...days("p2", [11, 13, 15, 17, 19], { prop: 10 }),
	];
	const question = (series: Json) => ({
		kind: "stickiness",
		window: { from: "2020-01-11", to: "2020-01-20" },
		series: [{ event: "$pageview", ...series }],
	});

	it("counts the value in the days it was active: test_hogql_aggregations", async () => {
		const answer = await ask(
			"/v0/query",
			EVENTS,
			question({ math: "sql", math_sql: "properties.prop" }),
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const series = (answer.body.results as { series: Array<{ values: number[] }> }).series;
		expect(series[0]?.values).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
		// `person_id` is people, as PostHog's own aggregation is.
		const people = await ask("/v0/query", EVENTS, question({ math: "sql", math_sql: "person_id" }));
		expect((people.body.results as { series: Array<{ total: number }> }).series[0]?.total).toBe(2);
	});

	it("lists the values behind a number", async () => {
		const answer = await ask("/v0/query", EVENTS, {
			kind: "actors",
			question: question({ math: "sql", math_sql: "properties.prop" }),
			intervals: 9,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect((answer.body.results as { actors: unknown[] }).actors).toMatchObject([
			{ type: "value", key: "10", events: 14 },
		]);
	});

	it('refuses an expression it is not given, or one without `math: "sql"`', async () => {
		const missing = await ask("/v0/query", EVENTS, question({ math: "sql" }));
		expect(missing.body).toMatchObject({ attr: "series[0].math_sql" });
		const stray = await ask("/v0/query", EVENTS, question({ math_sql: "properties.prop" }));
		expect(stray.body).toMatchObject({ attr: "series[0].math_sql" });
	});
});
