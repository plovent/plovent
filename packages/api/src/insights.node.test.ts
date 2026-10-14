/**
 * Trends' formulas, comparisons and cumulative display, asked of the API as
 * PostHog's tests ask its trends runner, event for event: `test_formula.py`,
 * and the compare and cumulative cases of `test_trends.py` and
 * `test_trends_query_runner.py` at `6e7cc9f`. Answers come from DuckDB.
 *
 * Where a formula's total differs from PostHog's, it is on purpose: PostHog
 * applies a formula to the sum of each series' periods, and here to each
 * series' total, the math over the window, as a series' own total is
 * (API.md §5.3). Where the two agree — counts and sums — PostHog's number is
 * asserted.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { personKeyFor } from "@plovent/schema";
import { type Made, type MadeGroup, type MadePerson, madeEngine } from "@plovent/query/made";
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
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

/** Asks a trend of the events, at `now`, as the API answers it. */
async function trend(
	events: Made[],
	body: Json,
	now: string,
	groups: MadeGroup[] = [],
	persons: MadePerson[] = [],
	types: string[] = ["organization"],
	env: Partial<ApiEnv> = {},
	setup?: (flags: MemoryFlagStore) => Promise<unknown>,
): Promise<{ status: number; body: Json }> {
	const { engine, done } = madeEngine(events, groups, persons);
	cleanups.push(done);
	const flags = new MemoryFlagStore();
	await flags.seeGroupTypes(types, Date.parse(now));
	await setup?.(flags);
	const response = await handleApi(
		new Request("https://example.com/v0/query", {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify({ kind: "trend", ...body }),
		}),
		{ ...ENV, ...env },
		{
			tokens: new MemoryTokenStore(),
			flags,
			now: () => Date.parse(now),
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		},
	);
	if (!response) throw new Error("not an API path");
	return { status: response.status, body: (await response.json()) as Json };
}

interface Line {
	label: string;
	breakdown?: Array<string | null> | null;
	values: number[];
	total: number;
}
interface Results {
	periods: string[];
	series: Line[];
	formulas?: Line[];
	previous?: Results;
}
const resultsOf = (answer: { status: number; body: Json }): Results => {
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body.results as Results;
};
const days = (results: Results) => results.periods.map((at) => at.slice(0, 10));

// ---------------------------------------------------------------------------
// `test_formula.py`: its `setUp`, and its `_run`, at 2020-01-04T13:01:01Z.

const at = (when: string, event: string, properties: Json): Made => ({
	person: "blabla",
	event,
	at: when,
	session: "s1",
	properties,
	groups: { organization: "org:5" },
});
const FORMULA_EVENTS: Made[] = [
	at("2020-01-02 13:01:01", "session start", {
		xyz: 200,
		location: "Paris",
		$current_url: "http://example.org",
	}),
	at("2020-01-02 13:01:01", "session start", { xyz: 300, location: "Paris" }),
	at("2020-01-02 13:01:01", "session start", { xyz: 400, location: "London" }),
	at("2020-01-03 13:01:01", "session start", { xyz: 400, location: "London" }),
	at("2020-01-03 13:04:01", "session start", { xyz: 500, location: "London" }),
	at("2020-01-03 13:04:01", "session end", { xyz: 500, location: "London" }),
	at("2020-01-03 13:04:01", "session end", { xyz: 500, location: "Belo Horizonte" }),
	at("2020-01-03 13:04:01", "session end", { xyz: 400, location: "" }),
];
const RUN_AT = "2020-01-04T13:01:01Z";
const SUM_AND_AVG = [
	{ event: "session start", math: "sum", math_property: "xyz" },
	{ event: "session start", math: "avg", math_property: "xyz" },
];
const run = (extra: Json = {}, now = RUN_AT) =>
	trend(FORMULA_EVENTS, { series: SUM_AND_AVG, formulas: [{ formula: "A + B" }], ...extra }, now);
const formula = async (extra: Json = {}, now = RUN_AT) =>
	(resultsOf(await run(extra, now)).formulas ?? []) as Line[];

describe.skipIf(!hasDuckDb())("formulas, as PostHog's test_formula.py", () => {
	it("by the hour from -24h: test_hour_interval_hour_level_relative", async () => {
		const [line] = await formula(
			{ window: { from: "-24h" }, interval: "hour" },
			"2020-01-03T13:05:01Z",
		);
		expect(line?.values).toEqual([1200, ...Array(23).fill(0), 1350]);
	});

	it("by the hour from -1d: test_hour_interval_day_level_relative", async () => {
		const [line] = await formula(
			{ window: { from: "-1d" }, interval: "hour" },
			"2020-01-03T13:05:01Z",
		);
		expect(line?.values).toEqual([...Array(13).fill(0), 1200, ...Array(23).fill(0), 1350]);
	});

	it("by the day, the week and the month: test_day_interval, test_week_interval, test_month_interval", async () => {
		const now = "2020-01-03T13:05:01Z";
		expect((await formula({ window: { from: "-3d" } }, now))[0]?.values).toEqual([
			0, 0, 1200, 1350,
		]);
		expect((await formula({ window: { from: "-2w" }, interval: "week" }, now))[0]?.values).toEqual([
			0, 0, 2160,
		]);
		expect((await formula({ window: { from: "-2m" }, interval: "month" }, now))[0]?.values).toEqual(
			[0, 0, 2160],
		);
	});

	it("runs each of its arithmetic: test_formula", async () => {
		const values = async (text: string) =>
			(await formula({ formulas: [{ formula: text }] }))[0]?.values;
		expect(await values("A - B")).toEqual([0, 0, 0, 0, 0, 600, 450, 0]);
		expect(await values("A * B")).toEqual([0, 0, 0, 0, 0, 270000, 405000, 0]);
		expect(await values("A / B")).toEqual([0, 0, 0, 0, 0, 3, 2, 0]);
		const per = await values("(A/3600)/B");
		[0, 0, 0, 0, 0, 1 / 1200, 1 / 1800, 0].forEach((v, i) => expect(per?.[i]).toBeCloseTo(v, 15));
		expect(await values("A/0")).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
		const [zero] = await formula({ formulas: [{ formula: "A/0" }] });
		expect(zero?.total).toBe(0);
		// The total is the formula over each series' total: B's is the average over the window, 360.
		const [ratio] = await formula({ formulas: [{ formula: "(A/3600)/B" }] });
		expect(ratio?.total).toBeCloseTo(1800 / 3600 / 360, 15);
	});

	it("of sessions, of people and of groups: test_formula_with_unique_sessions, test_session_formulas, test_group_formulas", async () => {
		const sessions = await formula({
			series: [
				{ event: "session start", math: "unique_session" },
				{ event: "session start", math: "dau" },
			],
			formulas: [{ formula: "A / B" }],
		});
		expect(sessions[0]?.values).toEqual([0, 0, 0, 0, 0, 1, 1, 0]);
		const twice = await formula({
			series: [
				{ event: "session start", math: "unique_session" },
				{ event: "session start", math: "unique_session" },
			],
		});
		expect(twice[0]?.values).toEqual([0, 0, 0, 0, 0, 2, 2, 0]);
		const groups = await formula({
			series: [
				{ event: "session start", math: "unique_group", math_group_type_index: 0 },
				{ event: "session start", math: "unique_group", math_group_type_index: 0 },
			],
		});
		expect(groups[0]?.values).toEqual([0, 0, 0, 0, 0, 2, 2, 0]);
	});

	it("over a window, one series without events: test_aggregated_one_without_events, test_aggregated", async () => {
		const [line] = await formula({
			interval: "total",
			formulas: [{ formula: "B + A" }],
			series: [
				{ event: "session start", math: "sum", math_property: "xyz" },
				{ event: "session error", math: "sum", math_property: "session not here" },
			],
		});
		expect(line).toMatchObject({ total: 1800, label: "Formula (B + A)", values: [] });
		const [pie] = await formula({ interval: "total" });
		expect(pie?.total).toBe(2160);
	});

	it("broken down: test_breakdown, test_breakdown_aggregated", async () => {
		const lines = await formula({
			formulas: [{ formula: "A - B" }],
			breakdowns: [{ type: "event", property: "location" }],
		});
		expect(lines.map((line) => [line.breakdown, line.values])).toEqual([
			[["London"], [0, 0, 0, 0, 0, 0, 450, 0]],
			[["Paris"], [0, 0, 0, 0, 0, 250, 0, 0]],
		]);
		expect(lines[1]?.label).toBe("Formula (A - B)");
		const pie = await formula({
			interval: "total",
			formulas: [{ formula: "A - B" }],
			breakdowns: [{ type: "event", property: "location" }],
		});
		expect(pie.map((line) => [line.breakdown, line.total])).toEqual([
			[["London"], expect.closeTo(866.6666666666667, 10)],
			[["Paris"], 250],
		]);
	});

	it("over values only some series have: test_breakdown_with_different_breakdown_values_per_series, test_breakdown_mismatching_sizes", async () => {
		const sums = await formula({
			series: [
				{ event: "session start", math: "sum", math_property: "xyz" },
				{ event: "session end", math: "sum", math_property: "xyz" },
			],
			breakdowns: [{ type: "event", property: "location" }],
		});
		expect(sums.map((line) => [line.breakdown, line.values])).toEqual([
			[["London"], [0, 0, 0, 0, 0, 400, 1400, 0]],
			[["Paris"], [0, 0, 0, 0, 0, 500, 0, 0]],
			[["Belo Horizonte"], [0, 0, 0, 0, 0, 0, 500, 0]],
			// An empty value is none, as PostHog's null breakdown.
			[[null], [0, 0, 0, 0, 0, 0, 400, 0]],
		]);
		const counts = await formula({
			series: [{ event: "session start" }, { event: "session end" }],
			breakdowns: [{ type: "event", property: "location" }],
		});
		expect(counts.map((line) => [line.breakdown, line.values])).toEqual([
			[["London"], [0, 0, 0, 0, 0, 1, 3, 0]],
			[["Paris"], [0, 0, 0, 0, 0, 2, 0, 0]],
			[["Belo Horizonte"], [0, 0, 0, 0, 0, 0, 1, 0]],
			[[null], [0, 0, 0, 0, 0, 0, 1, 0]],
		]);
	});

	it("ties broken as PostHog's sort breaks them: test_breakdown_counts_of_different_events_one_without_events", async () => {
		const lines = await formula({
			formulas: [{ formula: "B / A" }],
			series: [{ event: "session start" }, { event: "session error" }],
			breakdowns: [{ type: "event", property: "location" }],
		});
		expect(lines.map((line) => [line.breakdown, line.values, line.total])).toEqual([
			[["Paris"], [0, 0, 0, 0, 0, 0, 0, 0], 0],
			[["London"], [0, 0, 0, 0, 0, 0, 0, 0], 0],
		]);
	});

	it("with the question's filters and a series' own: test_global_properties, test_event_properties", async () => {
		const global = await formula({
			filters: [{ type: "event", key: "$current_url", value: "http://example.org" }],
		});
		expect(global[0]?.values).toEqual([0, 0, 0, 0, 0, 400, 0, 0]);
		const own = await formula({
			series: [
				{
					...SUM_AND_AVG[0],
					filters: [{ type: "event", key: "$current_url", value: "http://example.org" }],
				},
				SUM_AND_AVG[1],
			],
		});
		expect(own[0]?.values).toEqual([0, 0, 0, 0, 0, 500, 450, 0]);
	});

	it("against the period before: test_compare", async () => {
		const results = resultsOf(await run({ window: { from: "-1dStart" }, compare: true }));
		expect(days(results)).toEqual(["2020-01-03", "2020-01-04"]);
		expect(results.formulas?.[0]?.values).toEqual([1350, 0]);
		expect(days(results.previous as Results)).toEqual(["2020-01-01", "2020-01-02"]);
		expect(results.previous?.formulas?.[0]?.values).toEqual([0, 1200]);
	});

	it("added up period by period: test_cumulative", async () => {
		const results = resultsOf(await run({ cumulative: true }));
		expect(results.formulas?.[0]?.values).toEqual([0, 0, 0, 0, 0, 1200, 2550, 2550]);
		expect(days(results)).toEqual([
			"2019-12-28",
			"2019-12-29",
			"2019-12-30",
			"2019-12-31",
			"2020-01-01",
			"2020-01-02",
			"2020-01-03",
			"2020-01-04",
		]);
	});

	it("names a series that is not there, as PostHog's error does: test_formula_referencing_missing_series_returns_error", async () => {
		const refused = await trend(
			FORMULA_EVENTS,
			{ series: [SUM_AND_AVG[0]], formulas: [{ formula: "A/B" }] },
			RUN_AT,
		);
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({
			attr: "formulas[0].formula",
			detail: "Formula references series B, but only 1 series is defined (A)",
		});
	});
});

// ---------------------------------------------------------------------------
// `test_trends.py`'s `_create_events`: sign ups on 2019-12-24, three on
// 2020-01-01, one on 2020-01-02; with times, `use_time=True`.

const signUps = (withTime: boolean): Made[] => {
	const [first, second, third] = withTime
		? ["2019-12-24 03:45:34", "2020-01-01 00:06:34", "2020-01-02 16:34:34"]
		: ["2019-12-24", "2020-01-01", "2020-01-02"];
	const signUp = (when: string, properties: Json = {}): Made => ({
		person: "blabla",
		event: "sign up",
		at: when,
		properties,
	});
	return [
		signUp(first as string, { $some_property: "value", $bool_prop: true }),
		signUp(second as string, { $some_property: "value", $bool_prop: false }),
		signUp(second as string, { $bool_prop: false }),
		signUp(second as string),
		signUp(third as string, { $some_property: "other_value", $some_numerical_prop: 80 }),
		{ person: "blabla", event: "no events", at: third as string },
	];
};

describe.skipIf(!hasDuckDb())("comparing with the period before, as PostHog's trends tests", () => {
	it("lines `-7d`'s weekdays up, sharing a day: test_trends_compare_day_interval_relative_range", async () => {
		const results = resultsOf(
			await trend(
				signUps(false),
				{ window: { from: "-7d" }, compare: true, series: [{ event: "sign up" }] },
				"2020-01-04T13:00:01Z",
			),
		);
		expect(days(results)).toEqual([
			"2019-12-28",
			"2019-12-29",
			"2019-12-30",
			"2019-12-31",
			"2020-01-01",
			"2020-01-02",
			"2020-01-03",
			"2020-01-04",
		]);
		expect(results.series[0]?.values[4]).toBe(3);
		expect(results.series[0]?.values[5]).toBe(1);
		const previous = results.previous as Results;
		expect(days(previous)).toEqual([
			"2019-12-21",
			"2019-12-22",
			"2019-12-23",
			"2019-12-24",
			"2019-12-25",
			"2019-12-26",
			"2019-12-27",
			"2019-12-28",
		]);
		expect(previous.series[0]?.values[3]).toBe(1);
		expect(previous.series[0]?.values[4]).toBe(0);
	});

	it("compares one day with the one before: test_trends_compare_day_interval_fixed_range_single", async () => {
		const results = resultsOf(
			await trend(
				signUps(true),
				{ window: { from: "2020-01-02" }, compare: true, series: [{ event: "sign up" }] },
				"2020-01-02T20:17:00Z",
			),
		);
		expect([days(results), results.series[0]?.values]).toEqual([["2020-01-02"], [1]]);
		const previous = results.previous as Results;
		expect([days(previous), previous.series[0]?.values]).toEqual([["2020-01-01"], [3]]);
	});

	it("runs yesterday whole, by the hour, against today so far: test_trends_compare_hour_interval_relative_range", async () => {
		const results = resultsOf(
			await trend(
				signUps(true),
				{
					window: { from: "dStart" },
					interval: "hour",
					compare: true,
					series: [{ event: "sign up" }],
				},
				"2020-01-02T20:17:00Z",
			),
		);
		expect(results.periods).toHaveLength(21);
		expect(results.series[0]?.values).toEqual([...Array(16).fill(0), 1, 0, 0, 0, 0]);
		const previous = results.previous as Results;
		expect(previous.periods).toHaveLength(24);
		expect(previous.periods[0]).toBe("2020-01-01T00:00:00Z");
		expect(previous.series[0]?.values).toEqual([3, ...Array(23).fill(0)]);
	});

	it("starts `compare_to` that far before the window's: the same days as the week before", async () => {
		const results = resultsOf(
			await trend(
				signUps(false),
				{ window: { from: "-7d" }, compare_to: "-1w", series: [{ event: "sign up" }] },
				"2020-01-04T13:00:01Z",
			),
		);
		expect(days(results.previous as Results)).toEqual(
			days(
				resultsOf(
					await trend(
						signUps(false),
						{ window: { from: "-7d" }, compare: true, series: [{ event: "sign up" }] },
						"2020-01-04T13:00:01Z",
					),
				).previous as Results,
			),
		);
	});

	it("prices the two together, and says what the period before read", async () => {
		const answer = await trend(
			signUps(false),
			{ window: { from: "-7d" }, compare: true, series: [{ event: "sign up" }] },
			"2020-01-04T13:00:01Z",
		);
		expect(answer.body.meta).toMatchObject({
			window: { from: "2019-12-28T00:00:00Z" },
			previous: { window: { from: "2019-12-21T00:00:00Z", to: "2019-12-29T00:00:00Z" } },
		});
	});

	it("refuses a `compare_to` that is not how far back", async () => {
		const refused = await trend(
			signUps(false),
			{ compare_to: "2019-12-01", series: [{ event: "sign up" }] },
			"2020-01-04T13:00:01Z",
		);
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({ attr: "compare_to" });
	});
});

describe.skipIf(!hasDuckDb())("the cumulative display, as PostHog's trends tests", () => {
	it("adds events up: test_trends_per_day_cumulative", async () => {
		const results = resultsOf(
			await trend(
				signUps(false),
				{ window: { from: "-7d" }, cumulative: true, series: [{ event: "sign up" }] },
				"2020-01-04T13:00:01Z",
			),
		);
		expect(results.series[0]?.values).toEqual([0, 0, 0, 0, 3, 4, 4, 4]);
	});

	it("counts each person once, at their first day: test_trends_per_day_dau_cumulative", async () => {
		const events: Made[] = [
			...signUps(false),
			{
				person: "new_user",
				event: "sign up",
				at: "2020-01-03 13:00:01",
				properties: { $some_property: "value", $bool_prop: false },
			},
		];
		const results = resultsOf(
			await trend(
				events,
				{ window: { from: "-7d" }, cumulative: true, series: [{ event: "sign up", math: "dau" }] },
				"2020-01-04T13:00:01Z",
			),
		);
		expect(results.series[0]?.values.slice(4, 7)).toEqual([1, 1, 2]);
	});

	it("counts each person once a value, broken down: test_trends_breakdown_cumulative", async () => {
		const results = resultsOf(
			await trend(
				signUps(false),
				{
					window: { from: "-7d" },
					cumulative: true,
					series: [{ event: "sign up", math: "dau" }],
					breakdowns: [{ type: "event", property: "$some_property" }],
				},
				"2020-01-04T13:00:01Z",
			),
		);
		expect(
			Object.fromEntries(results.series.map((line) => [String(line.breakdown?.[0]), line.values])),
		).toEqual({
			value: [0, 0, 0, 0, 1, 1, 1, 1],
			other_value: [0, 0, 0, 0, 0, 1, 1, 1],
			null: [0, 0, 0, 0, 1, 1, 1, 1],
		});
	});

	it("refuses a window's total, which has no periods to add up", async () => {
		const refused = await trend(
			signUps(false),
			{ interval: "total", cumulative: true, series: [{ event: "sign up" }] },
			"2020-01-04T13:00:01Z",
		);
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({ attr: "cumulative" });
	});
});

// ---------------------------------------------------------------------------
// Stickiness's `_create_test_events`: p1 every day from the 11th to the
// 19th, p2 every other; PostHog's default range, the 11th to the 20th.

const sticky = (person: string, dayList: number[]): Made[] =>
	dayList.flatMap((day) =>
		["$pageview", "$pageleave"].map((event) => ({
			person,
			event,
			at: `2020-01-${String(day).padStart(2, "0")} 12:00:00`,
		})),
	);
const STICKY_EVENTS = [
	...sticky("p1", [11, 12, 13, 14, 15, 16, 17, 18, 19]),
	...sticky("p2", [11, 13, 15, 17, 19]),
];

describe.skipIf(!hasDuckDb())(
	"stickiness against the period before, as PostHog's stickiness tests",
	() => {
		const stickiness = (extra: Json) =>
			trend(
				STICKY_EVENTS,
				{ kind: "stickiness", series: [{ event: "$pageview" }], ...extra },
				"2020-01-21T12:00:00Z",
			);
		interface Sticky {
			series: Array<{ values: number[]; total: number }>;
			previous?: Sticky;
		}

		it("counts the window's people, and the empty period before: test_compare", async () => {
			const answer = await stickiness({
				window: { from: "2020-01-11", to: "2020-01-20" },
				compare: true,
			});
			const results = resultsOf(answer) as unknown as Sticky;
			expect(results.series[0]?.total).toBe(2);
			expect(results.previous?.series[0]?.total).toBe(0);
			expect(answer.body.meta).toMatchObject({
				previous: { window: { from: "2020-01-01T00:00:00Z", to: "2020-01-11T00:00:00Z" } },
			});
		});

		it("counts the day before's: test_compare_to", async () => {
			const results = resultsOf(
				await stickiness({
					window: { from: "2020-01-12", to: "2020-01-20" },
					compare_to: "-1d",
				}),
			) as unknown as Sticky;
			expect(results.series[0]).toMatchObject({ total: 2, values: [0, 0, 0, 1, 0, 0, 0, 1, 0] });
			expect(results.previous?.series[0]).toMatchObject({
				total: 2,
				values: [0, 0, 0, 0, 1, 0, 0, 0, 1],
			});
		});
	},
);

// ---------------------------------------------------------------------------
// Funnels against the period before: `TestFunnelStepsCompareUDF`,
// `TestFunnelStepsBreakdownCompareUDF`, `TestFunnelTrendsCompareUDF` and
// `TestFunnelTimeToConvertCompare`, their window 2021-06-07 to 06-13.

const conversion = (
	person: string,
	day: number,
	more: Partial<Made> = {},
	minutes = 60,
): Made[] => [
	{ person, event: "step one", at: `2021-06-${String(day).padStart(2, "0")} 10:00:00`, ...more },
	{
		person,
		event: "step two",
		at: new Date(Date.UTC(2021, 5, day, 10, minutes)).toISOString(),
		...more,
	},
];
const mayConversion = (person: string, day: number): Made[] => [
	{ person, event: "step one", at: `2021-05-${String(day).padStart(2, "0")} 10:00:00` },
	{ person, event: "step two", at: `2021-05-${String(day).padStart(2, "0")} 11:00:00` },
];

describe.skipIf(!hasDuckDb())(
	"funnels against the period before, as PostHog's funnel compare tests",
	() => {
		const funnel = (events: Made[], extra: Json) =>
			trend(
				events,
				{
					kind: "funnel",
					window: { from: "2021-06-07", to: "2021-06-13" },
					steps: [{ event: "step one" }, { event: "step two" }],
					conversion_window: { value: 7, unit: "day" },
					compare: true,
					...extra,
				},
				"2021-06-20T12:00:00Z",
			);
		interface Step {
			persons: number;
			label: string;
			breakdown?: Array<string | null>;
		}
		const stepsOf = async (events: Made[], extra: Json = {}) => {
			const answer = await funnel(events, extra);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return answer.body.results as { steps: Step[]; previous: { steps: Step[] } };
		};

		it("tags the steps of each period: test_compare_default_previous_period_tags_steps", async () => {
			const results = await stepsOf([
				...conversion("current_user", 8),
				...conversion("previous_user", 1),
			]);
			expect(results.steps.map((step) => step.persons)).toEqual([1, 1]);
			expect(results.previous.steps.map((step) => step.persons)).toEqual([1, 1]);
		});

		it("starts `compare_to` that far back, whatever the window's length: test_compare_with_custom_offset_shifts_previous_window", async () => {
			const results = await stepsOf(
				[
					...conversion("current_user", 8),
					...mayConversion("offset_user_a", 8),
					...mayConversion("offset_user_b", 10),
					// In the period before, but not 30 days back.
					...conversion("noise_user", 1),
				],
				{ compare: false, compare_to: "-30d" },
			);
			expect(results.previous.steps.map((step) => step.persons)).toEqual([2, 2]);
		});

		it("zeroes an empty period's steps: test_compare_with_empty_previous_period", async () => {
			const results = await stepsOf(conversion("current_user", 8));
			expect(results.steps.map((step) => step.persons)).toEqual([1, 1]);
			expect(results.previous.steps.map((step) => [step.label, step.persons])).toEqual([
				["step one", 0],
				["step two", 0],
			]);
		});

		it.each([
			[
				"all_values_in_both_periods",
				{
					current_chrome: ["Chrome", 8],
					current_safari: ["Safari", 9],
					previous_chrome: ["Chrome", 1],
					previous_safari: ["Safari", 2],
				},
				{
					Chrome: [
						[1, 1],
						[1, 1],
					],
					Safari: [
						[1, 1],
						[1, 1],
					],
				},
			],
			[
				"one_sided_values_zeroed_on_missing_period",
				{
					current_chrome: ["Chrome", 8],
					current_safari: ["Safari", 9],
					previous_chrome: ["Chrome", 1],
					previous_firefox: ["Firefox", 2],
				},
				{
					Chrome: [
						[1, 1],
						[1, 1],
					],
					Safari: [
						[1, 1],
						[0, 0],
					],
					Firefox: [
						[0, 0],
						[1, 1],
					],
				},
			],
		] as const)(
			"aligns a breakdown's values across the periods: test_breakdown_compare_aligns_inner_funnels_by_value, %s",
			async (_name, journeys, expected) => {
				const events = Object.entries(journeys).flatMap(([person, [browser, day]]) =>
					conversion(person, day, { properties: { $browser: browser } }),
				);
				const results = await stepsOf(events, {
					breakdowns: [{ type: "event", property: "$browser" }],
				});
				const byValue = (steps: Step[]) => {
					const out: Record<string, number[]> = {};
					for (const step of steps) (out[String(step.breakdown?.[0])] ??= []).push(step.persons);
					return out;
				};
				const now = byValue(results.steps);
				const then = byValue(results.previous.steps);
				expect(Object.keys(now).sort()).toEqual(Object.keys(expected).sort());
				expect(Object.keys(then).sort()).toEqual(Object.keys(expected).sort());
				for (const [value, [current, previous]] of Object.entries(expected)) {
					expect(now[value], value).toEqual(current);
					expect(then[value], value).toEqual(previous);
				}
			},
		);

		it("by the period people entered in: test_compare_default_previous_period_tags_rows, test_compare_with_empty_previous_period", async () => {
			const trends = async (events: Made[], extra: Json = {}) => {
				const answer = await funnel(events, { view: "trends", interval: "day", ...extra });
				expect(answer.status, JSON.stringify(answer.body)).toBe(200);
				return answer.body.results as {
					periods: string[];
					series: Array<{ conversion_rate: number[] }>;
					previous: { periods: string[]; series: Array<{ conversion_rate: number[] }> };
				};
			};
			const both = await trends([
				...conversion("current_user", 8),
				...conversion("previous_user", 1),
			]);
			expect(both.periods).toHaveLength(7);
			expect(both.previous.periods).toHaveLength(7);
			expect(both.periods[0]).toBe("2021-06-07T00:00:00Z");
			expect(both.previous.periods[0]).toBe("2021-05-31T00:00:00Z");
			expect(both.series[0]?.conversion_rate).toContain(100);
			expect(both.previous.series[0]?.conversion_rate).toContain(100);
			const empty = await trends(conversion("current_user", 8));
			expect(empty.previous.periods).toHaveLength(7);
			expect(new Set(empty.previous.series[0]?.conversion_rate ?? [0])).toEqual(new Set([0]));
			// `-30d`: from 2021-05-08, the June 1st conversion not in it.
			const offset = await trends(
				[
					...conversion("current_user", 8),
					...mayConversion("previous_user", 8),
					...conversion("noise_user", 1),
				],
				{ compare: false, compare_to: "-30d" },
			);
			expect(offset.previous.periods[0]).toBe("2021-05-08T00:00:00Z");
			expect(
				offset.previous.series[0]?.conversion_rate.filter((rate) => rate === 100),
			).toHaveLength(1);
		});

		it("bins both periods' times on bins they share: test_compare_returns_two_histograms_on_shared_bins", async () => {
			const answer = await funnel(
				[...conversion("current_user", 8, {}, 10), ...conversion("previous_user", 1)],
				{ view: "time_to_convert" },
			);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			const results = answer.body.results as {
				bins: Array<{ seconds: number; persons: number }>;
				average_seconds: number;
				previous: { bins: Array<{ seconds: number; persons: number }>; average_seconds: number };
			};
			expect(results.bins.map((bin) => bin.seconds)).toEqual([600, 2100, 3600]);
			expect(results.previous.bins.map((bin) => bin.seconds)).toEqual([600, 2100, 3600]);
			expect(results.bins.map((bin) => bin.persons)).toEqual([1, 0, 0]);
			expect(results.previous.bins.map((bin) => bin.persons)).toEqual([0, 0, 1]);
			expect(results.average_seconds).toBe(600);
			expect(results.previous.average_seconds).toBe(3600);
		});
	},
);

// ---------------------------------------------------------------------------
// Who is behind a trend's number: `test_trends_persons.py`'s
// `_create_events`, each person's id their distinct id, as asserted there.

const PEOPLE: MadePerson[] = [
	{ key: "person1", properties: { $geoip_country_code: "US" } },
	{ key: "person2", properties: { $geoip_country_code: "DE" } },
	{ key: "person3", properties: { $geoip_country_code: "DE" } },
];
const countryOf: Record<string, string> = { person1: "US", person2: "DE", person3: "DE" };
const seen = (person: string, event: string, at: string, properties: Json = {}): Made => ({
	person,
	event,
	at,
	properties,
	person_properties: { $geoip_country_code: countryOf[person] },
});
const PERSONS_EVENTS: Made[] = [
	seen("person1", "$pageview", "2023-04-29 16:00", { $browser: "Chrome" }),
	seen("person1", "$pageleave", "2023-04-29 17:00", { $browser: "Chrome" }),
	seen("person2", "$pageview", "2023-04-29 17:00", { $browser: "Safari" }),
	seen("person2", "$pageview", "2023-04-29 18:00", { $browser: "Safari" }),
	seen("person1", "$pageview", "2023-05-01 16:00", { $browser: "Chrome", some_property: 20 }),
	seen("person1", "$pageview", "2023-05-01 17:00", { $browser: "Chrome" }),
	seen("person1", "$pageview", "2023-05-01 18:00", { $browser: "Chrome" }),
	seen("person2", "$pageview", "2023-05-01 16:00", { $browser: "Safari", some_property: 22 }),
	seen("person2", "$pageview", "2023-05-01 17:00", { $browser: "Safari" }),
	seen("person3", "$pageview", "2023-05-01 16:00", { $browser: "Safari" }),
	seen("person1", "$pageview", "2023-05-06 16:00", { some_property: 20 }),
];
/** `-7d` reaches the 29th from here; PostHog's tests open a day without asking it in the range. */
const MAY_6 = "2023-05-06T20:00:00Z";

describe.skipIf(!hasDuckDb())(
	"who is behind a trend's number, as PostHog's test_trends_persons.py",
	() => {
		interface Actor {
			type: string;
			id?: string;
			key?: string;
			events: number;
			properties: Json;
		}
		const actors = async (
			question: Json,
			open: Json,
			now = MAY_6,
			events = PERSONS_EVENTS,
			more: { groups?: MadeGroup[]; types?: string[]; persons?: MadePerson[] } = {},
		) => {
			const answer = await trend(
				events,
				{
					kind: "actors",
					question: { kind: "trend", window: { from: "-7d" }, ...question },
					...open,
				},
				now,
				more.groups,
				more.persons ?? PEOPLE,
				more.types,
			);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return (answer.body.results as { actors: Actor[] }).actors;
		};
		const pageviews = { series: [{ event: "$pageview" }] };
		const who = (list: Actor[]) => list.map((actor) => [actor.id ?? actor.key, actor.events]);

		it("of a day: test_trends_single_series_persons", async () => {
			expect(who(await actors(pageviews, { period: "2023-04-29T00:00:00Z" }))).toEqual([
				["person2", 2],
				["person1", 1],
			]);
		});

		it("of each series: test_trends_multiple_series_persons", async () => {
			const both = { series: [{ event: "$pageview" }, { event: "$pageleave" }] };
			expect(who(await actors(both, { period: "2023-04-29T00:00:00Z" }))).toEqual([
				["person2", 2],
				["person1", 1],
			]);
			expect(who(await actors(both, { period: "2023-04-29T00:00:00Z", series: 1 }))).toEqual([
				["person1", 1],
			]);
		});

		it("of an event's breakdown value: test_trends_event_breakdown_persons", async () => {
			const byBrowser = { ...pageviews, breakdowns: [{ type: "event", property: "$browser" }] };
			expect(
				who(await actors(byBrowser, { period: "2023-05-01T00:00:00Z", breakdown: ["Safari"] })),
			).toEqual([
				["person2", 2],
				["person3", 1],
			]);
			expect(
				await actors(byBrowser, { period: "2023-05-01T00:00:00Z", breakdown: ["Firefox"] }),
			).toEqual([]);
		});

		it("of a person's breakdown value: test_trends_person_breakdown_persons", async () => {
			const byCountry = {
				...pageviews,
				breakdowns: [{ type: "person", property: "$geoip_country_code" }],
			};
			expect(
				who(await actors(byCountry, { period: "2023-05-01T00:00:00Z", breakdown: ["DE"] })),
			).toEqual([
				["person2", 2],
				["person3", 1],
			]);
			expect(
				await actors(byCountry, { period: "2023-05-01T00:00:00Z", breakdown: ["UK"] }),
			).toEqual([]);
		});

		it('of "other", only the values past the limit: test_trends_breakdown_others_persons, skipped in PostHog as its other has every value', async () => {
			const top = {
				...pageviews,
				breakdowns: [{ type: "event", property: "$browser" }],
				breakdown_limit: 1,
			};
			// Over the window, Chrome has 4 page views and Safari 5: Safari is kept, Chrome is "other".
			expect(
				who(await actors(top, { period: "2023-04-29T00:00:00Z", breakdown: ["Safari"] })),
			).toEqual([["person2", 2]]);
			expect(who(await actors(top, { period: "2023-04-29T00:00:00Z", other: true }))).toEqual([
				["person1", 1],
			]);
		});

		it("of the events without the property: test_trends_breakdown_null_persons", async () => {
			const top = {
				...pageviews,
				breakdowns: [{ type: "event", property: "$browser" }],
				breakdown_limit: 1,
			};
			expect(await actors(top, { period: "2023-05-06T00:00:00Z", breakdown: ["Chrome"] })).toEqual(
				[],
			);
			expect(who(await actors(top, { period: "2023-05-06T00:00:00Z", breakdown: [null] }))).toEqual(
				[["person1", 1]],
			);
		});

		it("of a week's actives: test_trends_math_weekly_active_persons", async () => {
			const events = Array.from({ length: 7 }, (_, i) =>
				seen(`person_2023-04-${17 + i}`, "$pageview", `2023-04-${17 + i} 16:00`),
			);
			const list = await actors(
				{ series: [{ event: "$pageview", math: "weekly_active" }] },
				{ period: "2023-04-28T00:00:00Z" },
				"2023-05-05T12:00:00Z",
				events,
				{ persons: events.map((event) => ({ key: event.person })) },
			);
			expect(new Set(list.map((actor) => actor.id))).toEqual(
				new Set(["person_2023-04-22", "person_2023-04-23"]),
			);
		});

		it("of groups: test_trends_math_group_persons, test_trends_math_group_persons_filters_empty", async () => {
			const groups: MadeGroup[] = [
				{ type: "Company", key: "Hooli", at: "2023-01-01" },
				{ type: "Company", key: "Pied Piper", at: "2023-01-01" },
			];
			const inGroup = (at: string, group?: string): Made => ({
				person: "person1",
				event: "$pageview",
				at,
				...(group ? { groups: { Company: group } } : {}),
			});
			const companies = {
				series: [{ event: "$pageview", math: "unique_group", math_group_type_index: 0 }],
			};
			const list = await actors(
				companies,
				{ period: "2023-05-01T00:00:00Z" },
				MAY_6,
				[
					inGroup("2023-05-01 16:00", "Hooli"),
					inGroup("2023-05-01 17:00", "Hooli"),
					inGroup("2023-05-01 18:00", "Pied Piper"),
				],
				{ groups, types: ["Company"] },
			);
			expect(list.map((actor) => [actor.type, actor.key, actor.events])).toEqual([
				["group", "Hooli", 2],
				["group", "Pied Piper", 1],
			]);
			const empty = await actors(
				companies,
				{ period: "2023-05-01T00:00:00Z" },
				MAY_6,
				[inGroup("2023-05-01 16:00", "Hooli"), inGroup("2023-05-01 17:00")],
				{ groups, types: ["Company"] },
			);
			expect(empty.map((actor) => [actor.key, actor.events])).toEqual([["Hooli", 1]]);
		});

		it("of a window's total: test_trends_total_value_persons", async () => {
			const list = await actors({ ...pageviews, interval: "total" }, {}, "2023-05-01T20:00:00Z");
			expect(list.map((actor) => actor.events)).toEqual([4, 4, 1]);
			expect(list[2]?.id).toBe("person3");
		});

		it("of the period before: test_trends_compare_persons", async () => {
			const compared = { ...pageviews, compare: true };
			expect(who(await actors(compared, { period: "2023-05-06T00:00:00Z" }))).toEqual([
				["person1", 1],
			]);
			// The period before's own day, as its answer gives it: a week before, weekdays lined up.
			expect(
				who(await actors(compared, { period: "2023-04-29T00:00:00Z", previous: true })),
			).toEqual([
				["person2", 2],
				["person1", 1],
			]);
		});

		it("as who people are now, a page at a time", async () => {
			const first = await trend(
				PERSONS_EVENTS,
				{
					kind: "actors",
					question: { kind: "trend", window: { from: "-7d" }, interval: "total", ...pageviews },
					limit: 2,
				},
				MAY_6,
				[],
				PEOPLE,
			);
			const results = first.body.results as { actors: Actor[]; next_cursor: string | null };
			expect(results.actors.map((actor) => actor.id)).toEqual(["person1", "person2"]);
			expect(results.actors[0]?.properties).toEqual({ $geoip_country_code: "US" });
			expect(results.next_cursor).not.toBeNull();
			const next = await trend(
				PERSONS_EVENTS,
				{
					kind: "actors",
					question: { kind: "trend", window: { from: "-7d" }, interval: "total", ...pageviews },
					limit: 2,
					cursor: results.next_cursor,
				},
				// Later, the cursor keeps the first page's now: the same number.
				"2023-05-20T12:00:00Z",
				[],
				PEOPLE,
			);
			expect((next.body.results as { actors: Actor[] }).actors.map((actor) => actor.id)).toEqual([
				"person3",
			]);
		});

		it("refuses what does not name one of the trend's numbers", async () => {
			const refusals: Array<[Json, Json, string]> = [
				[pageviews, {}, "period"],
				[pageviews, { period: "2023-01-01T00:00:00Z" }, "period"],
				[{ ...pageviews, interval: "total" }, { period: "2023-05-01T00:00:00Z" }, "period"],
				[pageviews, { period: "2023-05-01T00:00:00Z", series: 3 }, "series"],
				[pageviews, { period: "2023-05-01T00:00:00Z", breakdown: ["Chrome"] }, "breakdown"],
				[pageviews, { period: "2023-05-01T00:00:00Z", previous: true }, "previous"],
				[pageviews, { period: "2023-05-01T00:00:00Z", status: "new" }, "status"],
			];
			for (const [question, open, attr] of refusals) {
				const refused = await trend(
					PERSONS_EVENTS,
					{
						kind: "actors",
						question: { kind: "trend", window: { from: "-7d" }, ...question },
						...open,
					},
					MAY_6,
					[],
					PEOPLE,
				);
				expect(refused.status, `${attr}: ${JSON.stringify(refused.body)}`).toBe(400);
				expect(refused.body, attr).toMatchObject({ attr });
			}
		});
	},
);

// ---------------------------------------------------------------------------
// Who is behind the other insights' numbers: PostHog's
// `test_stickiness_insight_actors.py`, `test_lifecycle_insight_actors.py`,
// `test_funnel_insight_actors.py`, `test_funnel_trends_actors.py`, and
// retention's `test_groups_in_period`. Their fixture: four people, every
// event in `org:1`, in the project's zone `US/Pacific`.

const ACTOR_EVENTS: Made[] = (
	[
		["p1", ["2020-01-11", "2020-01-12", "2020-01-13", "2020-01-15", "2020-01-17", "2020-01-19"]],
		["p2", ["2020-01-09", "2020-01-12"]],
		["p3", ["2020-01-12"]],
		["p4", ["2020-01-15"]],
	] as const
).flatMap(([person, days]) =>
	days.map((day) => ({
		person,
		event: "$pageview",
		at: `${day} 12:00:00`,
		groups: { organization: "org:1" },
	})),
);
const ACTOR_PEOPLE: MadePerson[] = ["p1", "p2", "p3", "p4"].map((key) => ({
	key,
	properties: { name: key },
}));
const ORGS: MadeGroup[] = [
	{ type: "organization", key: "org:1", properties: { name: "org1" }, at: "2020-01-01" },
	{ type: "organization", key: "org:2", properties: { name: "org2" }, at: "2020-01-01" },
];

describe.skipIf(!hasDuckDb())(
	"who is behind the other insights' numbers, as PostHog's actors tests",
	() => {
		const PACIFIC = { PROJECT_TIMEZONE: "America/Los_Angeles" };
		const names = async (body: Json, env: Partial<ApiEnv> = PACIFIC, events = ACTOR_EVENTS) => {
			const answer = await trend(
				events,
				{ kind: "actors", ...body },
				"2020-01-25T12:00:00Z",
				ORGS,
				ACTOR_PEOPLE,
				["organization"],
				env,
			);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return (answer.body.results as { actors: Array<{ properties: Json }> }).actors
				.map((actor) => actor.properties.name)
				.sort();
		};
		const window = { from: "2020-01-09", to: "2020-01-19" };

		it("stickiness' people active in two days, and its group active in seven: test_insight_persons_stickiness_query, test_insight_persons_stickiness_groups_query", async () => {
			expect(
				await names({
					question: { kind: "stickiness", window, series: [{ event: "$pageview" }] },
					intervals: 2,
				}),
			).toEqual(["p2"]);
			expect(
				await names({
					question: {
						kind: "stickiness",
						window: { from: "2020-01-01", to: "2020-01-19" },
						series: [{ event: "$pageview", math: "unique_group", math_group_type_index: 0 }],
					},
					intervals: 7,
				}),
			).toEqual(["org1"]);
		});

		it("lifecycle's returning: test_insight_persons_lifecycle_query and its weeks, from Monday and from Sunday", async () => {
			const lifecycle = { kind: "lifecycle", window, series: [{ event: "$pageview" }] };
			expect(
				await names({
					question: lifecycle,
					period: "2020-01-12T00:00:00-08:00",
					status: "returning",
				}),
			).toEqual(["p1"]);
			const weekly = { ...lifecycle, interval: "week" };
			expect(
				await names(
					{ question: weekly, period: "2020-01-13T00:00:00-08:00", status: "returning" },
					{ ...PACIFIC, WEEK_START: "monday" },
				),
			).toEqual(["p1"]);
			expect(
				await names({ question: weekly, period: "2020-01-12T00:00:00-08:00", status: "returning" }),
			).toEqual(["p1", "p2"]);
		});

		it("a funnel's second step, of people and of groups: test_insight_persons_funnels_query, test_insight_groups_funnels_query", async () => {
			const funnel = {
				kind: "funnel",
				window: { from: "2020-01-01", to: "2020-01-19" },
				steps: [{ event: "$pageview" }, { event: "$pageview" }],
			};
			expect(await names({ question: funnel, step: 2 })).toEqual(["p1", "p2"]);
			expect(
				await names({ question: { ...funnel, aggregation_group_type_index: 0 }, step: 2 }),
			).toEqual(["org1"]);
			// And who dropped before it: those with one page view.
			expect(await names({ question: funnel, step: 2, dropped: true })).toEqual(["p3", "p4"]);
		});

		it("retention's cohort, and who of it came back each interval after: test_groups_in_period", async () => {
			const retention = {
				kind: "retention",
				window: { from: "2020-01-09", to: "2020-01-19" },
				target: { event: "$pageview" },
				returning: { event: "$pageview" },
				total_intervals: 11,
			};
			const at = (interval: number) =>
				names({ question: retention, cohort: "2020-01-09T00:00:00-08:00", interval });
			expect(await at(0)).toEqual(["p2"]);
			expect(await at(3)).toEqual(["p2"]);
			expect(await at(1)).toEqual([]);
		});
	},
);

describe.skipIf(!hasDuckDb())(
	"who entered a funnel's trends period, as PostHog's test_funnel_trends_actors.py",
	() => {
		const steps = [{ event: "step one" }, { event: "step two" }, { event: "step three" }];
		const funnelTrends = {
			kind: "funnel",
			window: { from: "2021-05-01", to: "2021-05-07" },
			steps,
			view: "trends",
			interval: "day",
		};
		const journey = (person: string, browser: string): Made[] =>
			steps.map((step, i) => ({
				person,
				event: step.event,
				at: `2021-05-01 0${i}:00:00`,
				properties: { $browser: browser },
			}));
		const ids = async (events: Made[], body: Json) => {
			const answer = await trend(
				events,
				{ kind: "actors", ...body },
				"2021-05-08T12:00:00Z",
				[],
				[{ key: "chrome_user" }, { key: "safari_user" }, { key: "user_one" }],
			);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return (answer.body.results as { actors: Array<{ id: string }> }).actors
				.map((actor) => actor.id)
				.sort();
		};
		const events = [...journey("chrome_user", "Chrome"), ...journey("safari_user", "Safari")];
		const byBrowser = { ...funnelTrends, breakdowns: [{ type: "event", property: "$browser" }] };

		it("by a breakdown's value, and every value's: test_funnel_trend_persons_filters_by_breakdown", async () => {
			const period = "2021-05-01T00:00:00Z";
			expect(await ids(events, { question: byBrowser, period, breakdown: ["Chrome"] })).toEqual([
				"chrome_user",
			]);
			expect(await ids(events, { question: byBrowser, period, breakdown: ["Safari"] })).toEqual([
				"safari_user",
			]);
			expect(await ids(events, { question: byBrowser, period })).toEqual([
				"chrome_user",
				"safari_user",
			]);
		});

		it("who entered and did not convert: test_funnel_trend_persons_with_drop_off", async () => {
			const one: Made[] = [{ person: "user_one", event: "step one", at: "2021-05-01 00:00:00" }];
			expect(
				await ids(one, { question: funnelTrends, period: "2021-05-01T00:00:00Z", dropped: true }),
			).toEqual(["user_one"]);
			expect(await ids(one, { question: funnelTrends, period: "2021-05-01T00:00:00Z" })).toEqual(
				[],
			);
		});
	},
);

describe.skipIf(!hasDuckDb())("who took a path's edge", () => {
	it("each time they took it, as PostHog's paths actors count `pathStartKey` and `pathEndKey`", async () => {
		const page = (person: string, url: string, at: string): Made => ({
			person,
			event: "$pageview",
			at,
			properties: { $current_url: url },
		});
		const events = [
			page("p1", "/", "2024-06-01 10:00:00"),
			page("p1", "/about", "2024-06-01 10:01:00"),
			page("p2", "/", "2024-06-01 10:00:00"),
			page("p2", "/pricing", "2024-06-01 10:01:00"),
		];
		const answer = await trend(
			events,
			{
				kind: "actors",
				question: { kind: "paths_v1", window: { from: "2024-06-01", to: "2024-06-01" } },
				source: "1_/",
				target: "2_/about",
			},
			"2024-06-02T12:00:00Z",
			[],
			[{ key: "p1" }, { key: "p2" }],
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(
			(answer.body.results as { actors: Array<{ id: string; events: number }> }).actors,
		).toMatchObject([{ id: "p1", events: 1 }]);
	});
});

describe.skipIf(!hasDuckDb())(
	"what was clicked, as PostHog's element filters read the chain",
	() => {
		const click = (person: string, chain: string): Made => ({
			person,
			event: "$autocapture",
			at: "2024-06-01 10:00:00",
			elements_chain: chain,
		});
		const events = [
			click("p1", 'button.btn:text="Sign up";form;body'),
			click("p2", 'a:href="/pricing"text="Pricing";nav;body'),
			click("p3", 'button:text="Log in";body'),
			{ person: "p4", event: "$pageview", at: "2024-06-01 10:00:00" },
		];
		const total = async (filters: Json[]) =>
			resultsOf(
				await trend(
					events,
					{
						window: { from: "2024-06-01", to: "2024-06-01" },
						interval: "day",
						series: [{ event: null, math: "total" }],
						filters,
					},
					"2024-06-02T12:00:00Z",
				),
			).series[0]?.total;

		it("by a selector, a tag, the first href, or a text", async () => {
			expect(await total([{ type: "element", key: "selector", value: ".btn" }])).toBe(1);
			expect(
				await total([
					{ type: "element", key: "tag_name", operator: "exact", value: ["a", "button"] },
				]),
			).toBe(3);
			expect(
				await total([{ type: "element", key: "href", operator: "icontains", value: "PRIC" }]),
			).toBe(1);
			expect(
				await total([{ type: "element", key: "text", operator: "exact", value: "Sign up" }]),
			).toBe(1);
			expect(
				await total([{ type: "element", key: "$el_text", operator: "regex", value: "(?i)^log" }]),
			).toBe(1);
		});

		it("negated per element's text, as PostHog's arrayExists is: a chain with no text passes none", async () => {
			expect(
				await total([{ type: "element", key: "text", operator: "is_not", value: "Sign up" }]),
			).toBe(2);
			expect(
				await total([{ type: "element", key: "selector", operator: "is_not", value: ".btn" }]),
			).toBe(3);
		});

		it("refuses an operator PostHog does not read for one", async () => {
			const answer = await trend(
				events,
				{
					window: { from: "2024-06-01", to: "2024-06-01" },
					series: [{ event: null }],
					filters: [{ type: "element", key: "selector", operator: "icontains", value: "btn" }],
				},
				"2024-06-02T12:00:00Z",
			);
			expect(answer.status).toBe(400);
			expect(answer.body).toMatchObject({ code: "invalid_value", attr: "filters[0].operator" });
		});
	},
);

describe.skipIf(!hasDuckDb())("an event's own fields, as PostHog's event metadata", () => {
	// `_create_test_events_for_groups` of `test_trends_query_runner.py`: `$group_0`
	// is the organization (index 0), `$group_1` the company (index 1).
	const views = (person: string, days: string[], groups: Record<string, string>): Made[] =>
		days.map((day) => ({ person, event: "$pageview", at: `2020-01-${day}T12:00:00Z`, groups }));
	const P1 = "01890000-0000-7000-8000-000000000001";
	const events: Made[] = [
		...views(personKeyFor(P1), ["11", "12", "13", "15", "17", "19"], { organization: "org:5" }),
		...views("p2", ["09", "12"], { organization: "org:6" }),
		...views("p3", ["12"], { organization: "org:7", company: "company:10" }),
		...views("p4", ["15"], { organization: "company:10" }),
		{
			person: "p4",
			event: "$pageleave",
			at: "2020-01-16T12:00:00Z",
			person_created_at: "2020-01-02",
		},
	];
	const count = async (filters: Json[]) =>
		resultsOf(
			await trend(
				events,
				{
					window: { from: "2020-01-09", to: "2020-01-20" },
					interval: "day",
					series: [{ event: null, filters }],
				},
				"2020-01-21T00:00:00Z",
				[],
				[],
				["organization", "company"],
			),
		).series[0]?.total;

	it("by its key in a group type: test_trends_event_metadata_filter_group", async () => {
		const pageviews = { type: "event", key: "$current_url", operator: "is_not_set" };
		const group0 = (operator: string, value?: string) => ({
			type: "event_metadata",
			key: "$group_0",
			operator,
			...(value === undefined ? {} : { value }),
		});
		expect(await count([group0("exact", "org:5"), pageviews])).toBe(6);
		expect(await count([group0("is_not", "org:5")])).toBe(5);
		// '' where an event is in no group of the type, as PostHog's column is.
		expect(await count([{ type: "event_metadata", key: "$group_1", value: "" }])).toBe(10);
		expect(await count([{ type: "event_metadata", key: "$group_1", operator: "is_set" }])).toBe(11);
	});

	it("by its name, distinct id, person mode, time and person", async () => {
		const meta = (key: string, operator: string, value?: unknown) => ({
			type: "event_metadata",
			key,
			operator,
			...(value === undefined ? {} : { value }),
		});
		expect(await count([meta("event", "exact", "$pageleave")])).toBe(1);
		expect(await count([meta("distinct_id", "exact", ["d-p2", "d-p3"])])).toBe(3);
		expect(await count([meta("person_mode", "exact", "full")])).toBe(11);
		expect(await count([meta("timestamp", "is_date_after", "2020-01-14")])).toBe(5);
		expect(await count([meta("person_id", "exact", P1)])).toBe(6);
		expect(await count([meta("person_id", "is_not", P1)])).toBe(5);
	});

	it("by when its person was first seen, a personless event's at 1970, as PostHog stamps it", async () => {
		const firstSeen = (operator: string, value: string) => ({
			type: "person_metadata",
			key: "created_at",
			operator,
			value,
		});
		expect(await count([firstSeen("is_date_after", "2020-01-01")])).toBe(1);
		expect(await count([firstSeen("is_date_before", "2020-01-01")])).toBe(10);
	});

	it("refuses what PostHog does not compare them by", async () => {
		const refused = async (filter: Json) => {
			const answer = await trend(
				events,
				{
					window: { from: "2020-01-09", to: "2020-01-20" },
					series: [{ event: null }],
					filters: [filter],
				},
				"2020-01-21T00:00:00Z",
				[],
				[],
				["organization", "company"],
			);
			return { status: answer.status, ...(answer.body as Json) };
		};
		expect(
			await refused({ type: "event_metadata", key: "timestamp", operator: "exact", value: "x" }),
		).toMatchObject({
			status: 400,
			attr: "filters[0].operator",
		});
		expect(
			await refused({
				type: "event_metadata",
				key: "person_id",
				operator: "icontains",
				value: "x",
			}),
		).toMatchObject({
			status: 400,
			attr: "filters[0].operator",
		});
		expect(await refused({ type: "event_metadata", key: "$group_3", value: "x" })).toMatchObject({
			status: 400,
			attr: "filters[0].key",
		});
	});
});

describe.skipIf(!hasDuckDb())("what the person did, as PostHog's inline behavioral filter", () => {
	const NOW = "2024-05-15T12:00:00Z";
	const did = (person: string, event: string, at: string, properties: Json = {}): Made => ({
		person,
		event,
		at,
		properties,
	});
	// Each person signs in once, in the window counted; before it, they did other things.
	const events: Made[] = [
		...["p1", "p2", "p3", "p4"].map((person) => did(person, "sign in", "2024-05-15T09:00:00Z")),
		did("p1", "$pageview", "2024-05-05T10:00:00Z", { $browser: "Chrome" }),
		did("p1", "$pageview", "2024-05-06T10:00:00Z", { $browser: "Chrome" }),
		did("p1", "$pageview", "2024-05-07T10:00:00Z", { $browser: "Safari" }),
		did("p2", "$pageview", "2024-04-01T10:00:00Z"),
		// Seven days and an hour back, and seven days less an hour.
		did("p3", "$pageview", "2024-05-08T11:00:00Z"),
		did("p4", "$pageview", "2024-05-08T13:00:00Z"),
		// Exactly at an explicit start, which PostHog's `>` leaves out.
		did("p2", "purchase", "2024-05-01T00:00:00Z"),
	];
	const signedIn = async (
		filters: Json[],
		setup?: (flags: MemoryFlagStore) => Promise<unknown>,
	) => {
		const answer = await trend(
			events,
			{
				window: { from: "2024-05-15", to: "2024-05-15" },
				series: [{ event: "sign in", math: "dau" }],
				filters,
			},
			NOW,
			[],
			[],
			["organization"],
			{},
			setup,
		);
		return resultsOf(answer).series[0]?.total;
	};
	const behavioral = (fields: Json) => ({
		type: "behavioral",
		key: "$pageview",
		value: "performed_event",
		event_type: "events",
		time_value: 30,
		time_interval: "day",
		...fields,
	});

	it("by an event in the window, or not: test_behavioral_performed_event", async () => {
		expect(await signedIn([behavioral({})])).toBe(3);
		expect(await signedIn([behavioral({ negation: true })])).toBe(1);
	});

	it("so many times: test_behavioral_performed_event_multiple_count_operators", async () => {
		const times = (operator: string | undefined, operator_value: number) =>
			behavioral({
				value: "performed_event_multiple",
				...(operator ? { operator } : {}),
				operator_value,
			});
		expect(await signedIn([times("gte", 3)])).toBe(1);
		expect(await signedIn([times(undefined, 1)])).toBe(2);
		expect(await signedIn([times("lt", 3)])).toBe(2);
	});

	it("its own events filtered: test_behavioral_event_filters_apply_to_matching_events", async () => {
		const chrome = [{ type: "event", key: "$browser", value: "Chrome" }];
		expect(await signedIn([behavioral({ event_filters: chrome })])).toBe(1);
	});

	it("from `explicit_datetime`, to the millisecond, after it and not at it: test_behavioral_explicit_datetime_bounds", async () => {
		const since = (explicit_datetime: string, more: Json = {}) =>
			behavioral({ time_value: null, time_interval: null, explicit_datetime, ...more });
		// Seven days back is 2024-05-08T12:00:00Z, not that day's midnight: `-7dStart` is.
		expect(await signedIn([since("-7d")])).toBe(1);
		expect(await signedIn([since("-7dStart")])).toBe(2);
		expect(await signedIn([since("2024-05-01", { key: "purchase" })])).toBe(0);
		expect(await signedIn([since("2024-04-30", { key: "purchase" })])).toBe(1);
	});

	it("before `explicit_datetime_to`: test_behavioral_explicit_datetime_to_bounds_a_relative_window", async () => {
		expect(await signedIn([behavioral({ explicit_datetime_to: "2024-05-07" })])).toBe(1);
	});

	it("by an action: test_behavioral_performed_event_with_action", async () => {
		const action = behavioral({ event_type: "actions", key: 1 });
		const views = (flags: MemoryFlagStore) =>
			flags.createAction(
				{ name: "Viewed", steps: [{ event: "$pageview" }] },
				"admin",
				Date.parse(NOW),
			);
		expect(await signedIn([action], views)).toBe(3);
	});

	it("refuses one PostHog refuses: no window, no count, an action not there", async () => {
		const refused = async (filter: Json) => {
			const answer = await trend(
				events,
				{
					window: { from: "2024-05-15", to: "2024-05-15" },
					series: [{ event: "sign in" }],
					filters: [filter],
				},
				NOW,
			);
			return { status: answer.status, ...(answer.body as Json) };
		};
		expect(await refused(behavioral({ time_value: null, time_interval: null }))).toMatchObject({
			status: 400,
			code: "missing_field",
		});
		expect(await refused(behavioral({ value: "performed_event_multiple" }))).toMatchObject({
			status: 400,
			attr: "filters[0].operator_value",
		});
		expect(await refused(behavioral({ event_type: "actions", key: 999999 }))).toMatchObject({
			status: 400,
			detail: "Action '999999' in behavioral filter not found",
		});
		expect(await refused(behavioral({ value: "performed_event_sequence" }))).toMatchObject({
			status: 400,
		});
	});
});

describe.skipIf(!hasDuckDb())("breakdowns, as PostHog's trends break down", () => {
	// `_create_test_events` of `test_trends_query_runner.py`: each person's events carry their properties.
	const series = (
		person: string,
		views: string[],
		leaves: string[],
		properties: Json,
		groups?: Record<string, string>,
	): Made[] =>
		[
			...views.map((day) => ({ event: "$pageview", day })),
			...leaves.map((day) => ({ event: "$pageleave", day })),
		].map(({ event, day }) => ({
			person,
			event,
			at: `2020-01-${day}T12:00:00Z`,
			properties,
			person_properties: {
				name: person,
				...(person === "p1" ? { email: "test@posthog.com" } : {}),
			},
			...(groups ? { groups } : {}),
		}));
	const TEST_EVENTS: Made[] = [
		...series("p1", ["11", "12", "13", "15", "17", "19"], ["11", "12", "13"], {
			$browser: "Chrome",
			prop: 10,
			bool_field: true,
		}),
		...series("p2", ["09", "12"], ["13"], { $browser: "Firefox", prop: 20, bool_field: false }),
		...series("p3", ["12"], ["13"], { $browser: "Edge", prop: 30, bool_field: true }),
		...series("p4", ["15"], ["16"], { $browser: "Safari", prop: 40, bool_field: false }),
	];
	// `_create_test_events_for_groups`, with `_create_test_groups`.
	const GROUP_EVENTS: Made[] = [
		...series(
			"p1",
			["11", "12", "13", "15", "17", "19"],
			["11", "12", "13"],
			{ $browser: "Chrome" },
			{
				organization: "org:5",
			},
		),
		...series("p2", ["09", "12"], ["13"], { $browser: "Firefox" }, { organization: "org:6" }),
		...series(
			"p3",
			["12"],
			["13"],
			{ $browser: "Edge" },
			{
				organization: "org:7",
				company: "company:10",
			},
		),
		...series("p4", ["15"], ["16"], { $browser: "Safari" }, { organization: "company:10" }),
	];
	const GROUPS: MadeGroup[] = [
		{
			type: "organization",
			key: "org:5",
			at: "2020-01-01",
			properties: { name: "Hedgeflix", industry: "finance" },
		},
		{
			type: "organization",
			key: "org:6",
			at: "2020-01-01",
			properties: { name: "Hedgebox", industry: "technology" },
		},
		{
			type: "organization",
			key: "org:7",
			at: "2020-01-01",
			properties: { name: "Hedgebank", industry: "finance" },
		},
		{
			type: "company",
			key: "company:10",
			at: "2020-01-01",
			properties: { name: "Hedgeheadquarters", industry: "service", employee_count: "50-249" },
		},
	];
	const lines = async (
		events: Made[],
		breakdowns: Json[],
		more: Json = {},
		groups: MadeGroup[] = [],
	) => {
		const answer = await trend(
			events,
			{
				window: { from: "2020-01-09", to: "2020-01-20" },
				interval: "day",
				series: [{ event: "$pageview" }],
				breakdowns,
				...more,
			},
			"2020-01-21T00:00:00Z",
			groups,
			[],
			["organization", "company"],
		);
		return resultsOf(answer).series.map((line) => ({
			breakdown: line.breakdown ?? "other",
			total: line.total,
		}));
	};
	const event = (property: string) => ({ type: "event", property });

	it("by two and three event properties: test_trends_multiple_event_breakdowns", async () => {
		expect(await lines(TEST_EVENTS, [event("$browser"), event("prop")])).toEqual([
			{ breakdown: ["Chrome", "10"], total: 6 },
			{ breakdown: ["Firefox", "20"], total: 2 },
			{ breakdown: ["Edge", "30"], total: 1 },
			{ breakdown: ["Safari", "40"], total: 1 },
		]);
		expect(
			await lines(TEST_EVENTS, [event("$browser"), event("prop"), event("bool_field")]),
		).toEqual([
			{ breakdown: ["Chrome", "10", "true"], total: 6 },
			{ breakdown: ["Firefox", "20", "false"], total: 2 },
			{ breakdown: ["Edge", "30", "true"], total: 1 },
			{ breakdown: ["Safari", "40", "false"], total: 1 },
		]);
	});

	it("by an event's property and a person's: test_trends_event_and_person_breakdowns", async () => {
		expect(
			await lines(TEST_EVENTS, [event("$browser"), { type: "person", property: "name" }]),
		).toEqual([
			{ breakdown: ["Chrome", "p1"], total: 6 },
			{ breakdown: ["Firefox", "p2"], total: 2 },
			{ breakdown: ["Edge", "p3"], total: 1 },
			{ breakdown: ["Safari", "p4"], total: 1 },
		]);
	});

	it("by an event's property and a group's: test_trends_event_person_group_breakdowns", async () => {
		const industry = { type: "group", group_type_index: 0, property: "industry" };
		expect(await lines(GROUP_EVENTS, [event("$browser"), industry], {}, GROUPS)).toEqual([
			{ breakdown: ["Chrome", "finance"], total: 6 },
			{ breakdown: ["Firefox", "technology"], total: 2 },
			{ breakdown: ["Edge", "finance"], total: 1 },
			{ breakdown: ["Safari", null], total: 1 },
		]);
	});

	it("values with a part that has none after the rest: test_trends_event_with_two_group_breakdowns", async () => {
		const employees = { type: "group", group_type_index: 1, property: "employee_count" };
		const industry = { type: "group", group_type_index: 0, property: "industry" };
		expect(await lines(GROUP_EVENTS, [employees, industry], {}, GROUPS)).toEqual([
			{ breakdown: ["50-249", "finance"], total: 1 },
			{ breakdown: [null, "finance"], total: 6 },
			{ breakdown: [null, "technology"], total: 2 },
			{ breakdown: [null, null], total: 1 },
		]);
	});

	it("by three groups' properties: test_trends_event_with_three_group_breakdowns", async () => {
		const org = (property: string) => ({ type: "group", group_type_index: 0, property });
		const employees = { type: "group", group_type_index: 1, property: "employee_count" };
		expect(
			await lines(GROUP_EVENTS, [org("industry"), org("name"), employees], {}, GROUPS),
		).toEqual([
			{ breakdown: ["finance", "Hedgebank", "50-249"], total: 1 },
			{ breakdown: ["finance", "Hedgeflix", null], total: 6 },
			{ breakdown: ["technology", "Hedgebox", null], total: 2 },
			{ breakdown: [null, null, null], total: 1 },
		]);
	});

	it("by a URL, normalized: test_trends_event_multiple_breakdowns_normalizes_url", async () => {
		const urls: Made[] = [
			...series("p1", ["11", "12", "13", "15", "17", "19"], [], { $url: "https://posthog.com/?" }),
			...series("p2", ["09", "12"], [], { $url: "https://posthog.com" }),
			...series("p3", ["12"], [], { $url: "https://posthog.com/foo/bar/#" }),
			...series("p4", ["15"], [], { $url: "https://posthog.com/foo/bar/" }),
		];
		const normalized = await lines(urls, [{ ...event("$url"), normalize_url: true }]);
		expect(normalized.map((line) => line.breakdown)).toEqual([
			["https://posthog.com"],
			["https://posthog.com/foo/bar"],
		]);
		expect(await lines(urls, [{ ...event("$url"), normalize_url: false }])).toHaveLength(4);
		expect(await lines(urls, [event("$url")])).toHaveLength(4);
	});

	it("keeps `breakdown_limit` values, then other: test_multiple_breakdowns_values_limit", async () => {
		const thirty: Made[] = Array.from({ length: 30 }, (_, value) => ({
			person: `person_${value}`,
			event: "$pageview",
			at: "2020-01-11T12:00:00Z",
			properties: { breakdown_value: `${value}` },
		}));
		expect(await lines(thirty, [event("breakdown_value")])).toHaveLength(26);
		expect(await lines(thirty, [event("breakdown_value")], { breakdown_limit: 10 })).toHaveLength(
			11,
		);
		expect(
			await lines(thirty, [event("breakdown_value")], {
				breakdown_limit: 10,
				breakdown_hide_other: true,
			}),
		).toHaveLength(10);
	});

	it("takes three at most: test_trends_multiple_breakdowns_have_max_limit", async () => {
		const answer = await trend(
			TEST_EVENTS,
			{
				series: [{ event: "$pageview" }],
				breakdowns: [event("$browser"), event("prop"), event("bool_field"), event("bool_field")],
			},
			"2020-01-21T00:00:00Z",
		);
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr: "breakdowns" });
	});

	it("by an event's own field: test_breakdown_by_event_metadata", async () => {
		const views: Made[] = [
			{ person: "p1", event: "$pageview", at: "2020-01-04T12:00:00Z" },
			{ person: "p2", event: "$pageview", at: "2020-01-04T12:00:00Z" },
			{ person: "p1", event: "$pageview", at: "2020-01-04T12:00:00Z", id: "second" },
		];
		const answer = await trend(
			views,
			{
				window: { from: "-7d" },
				interval: "hour",
				series: [{ event: "$pageview" }],
				breakdowns: [{ type: "event_metadata", property: "distinct_id" }],
			},
			"2020-01-04T13:01:01Z",
		);
		expect(resultsOf(answer).series.map((line) => [line.breakdown, line.total])).toEqual([
			[["d-p1"], 2],
			[["d-p2"], 1],
		]);
	});

	it("into bins of a number: test_trends_breakdowns_histogram", async () => {
		const binned = await trend(
			TEST_EVENTS,
			{
				window: { from: "2020-01-09", to: "2020-01-20" },
				interval: "day",
				series: [{ event: "$pageview" }],
				breakdowns: [{ ...event("prop"), histogram_bin_count: 4 }],
			},
			"2020-01-21T00:00:00Z",
		);
		const got = resultsOf(binned).series;
		expect(got.map((line) => line.breakdown)).toEqual([
			["[10,17.5]"],
			["[17.5,25]"],
			["[25,32.5]"],
			["[32.5,40.01]"],
		]);
		expect(got.map((line) => line.values)).toEqual([
			[0, 0, 1, 1, 1, 0, 1, 0, 1, 0, 1, 0],
			[1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0],
			[0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0],
		]);
	});

	it("a number with none, and one value alone: test_trends_event_breakdowns_handle_null", async () => {
		const bins: Made[] = [
			...series("p1", ["11", "12", "13", "15", "17", "19"], [], { $bin: 4 }),
			...series("p2", ["09", "12"], [], { $second_bin: 2 }),
		];
		const binned = (part: string) => ({ ...event(part), histogram_bin_count: 10 });
		expect((await lines(bins, [binned("$bin")])).map((line) => line.breakdown)).toEqual([
			["[4,4.01]"],
			[null],
		]);
		expect(
			(await lines(bins, [binned("$bin"), binned("$second_bin")])).map((line) => line.breakdown),
		).toEqual([
			["[4,4.01]", null],
			[null, "[2,2.01]"],
		]);
	});

	it("each bin's max, of its events: test_trends_breakdown_histogram_with_max_aggregation", async () => {
		const three: Made[] = [1, 2, 3].map((value, i) => ({
			person: `p${i + 1}`,
			event: "$pageview",
			at: "2020-01-12T12:00:00Z",
			properties: { breakdown_prop: value, agg_prop: [100, 200, 150][i] },
		}));
		const answer = await trend(
			three,
			{
				window: { from: "2020-01-11", to: "2020-01-13" },
				interval: "day",
				series: [{ event: "$pageview", math: "max", math_property: "agg_prop" }],
				breakdowns: [{ ...event("breakdown_prop"), histogram_bin_count: 2 }],
			},
			"2020-01-14T00:00:00Z",
		);
		const byBin = Object.fromEntries(
			resultsOf(answer).series.map((line) => [line.breakdown?.[0], line.values]),
		);
		expect(byBin).toEqual({ "[1,2]": [0, 100, 0], "[2,3.01]": [0, 200, 0] });
	});

	it.each([
		["numeric_strings", ["10", "40"], ["[10,25]", "[25,40.01]"]],
		["mixed_with_non_numeric", ["10", "40", "abc"], ["[10,25]", "[25,40.01]", null]],
		["mixed_with_missing", ["10", "40", null], ["[10,25]", "[25,40.01]", null]],
	] as const)(
		"a number written as text: test_trends_histogram_breakdown_on_string_typed_property, %s",
		async (_name, values, expected) => {
			const events: Made[] = values.map((value, i) => ({
				person: `p${i}`,
				event: "$pageview",
				at: `2020-01-1${1 + i}T12:00:00Z`,
				properties: value === null ? {} : { str_amount: value },
			}));
			const answer = await trend(
				events,
				{
					window: { from: "2020-01-11", to: "2020-01-15" },
					series: [{ event: "$pageview" }],
					breakdowns: [{ ...event("str_amount"), histogram_bin_count: 2 }],
				},
				"2020-01-16T00:00:00Z",
			);
			expect(new Set(resultsOf(answer).series.map((line) => line.breakdown?.[0] ?? null))).toEqual(
				new Set(expected),
			);
		},
	);

	it("a formula over several, one binned: test_multiple_series_and_multiple_breakdowns_work_with_formula", async () => {
		const answer = await trend(
			TEST_EVENTS,
			{
				window: { from: "2020-01-09", to: "2020-01-20" },
				interval: "day",
				series: [{ event: "$pageview" }, { event: "$pageview" }],
				formulas: [{ formula: "A/B*100" }],
				breakdowns: [event("$browser"), { ...event("prop"), histogram_bin_count: 2 }],
			},
			"2020-01-21T00:00:00Z",
		);
		const formulas = resultsOf(answer).formulas ?? [];
		expect(formulas.map((line) => line.breakdown)).toEqual([
			["Chrome", "[10,25]"],
			["Firefox", "[10,25]"],
			["Edge", "[25,40.01]"],
			["Safari", "[25,40.01]"],
		]);
		expect(formulas.map((line) => line.values)).toEqual([
			[0, 0, 100, 100, 100, 0, 100, 0, 100, 0, 100, 0],
			[100, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0],
			[0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0],
			[0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 0, 0],
		]);
	});

	it("first-time users, into bins: test_trends_math_first_time_for_user_breakdowns_with_bins", async () => {
		const answer = await trend(
			TEST_EVENTS,
			{
				window: { from: "2020-01-09", to: "2020-01-20" },
				interval: "day",
				series: [{ event: "$pageview", math: "first_time_for_user" }],
				breakdowns: [{ ...event("prop"), histogram_bin_count: 2 }],
			},
			"2020-01-21T00:00:00Z",
		);
		const got = resultsOf(answer).series;
		expect(got.map((line) => [line.breakdown, line.total])).toEqual([
			[["[10,25]"], 2],
			[["[25,40.01]"], 2],
		]);
		expect(got.map((line) => line.values)).toEqual([
			[1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
			[0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0],
		]);
	});

	it("who is in a bin: test_trends_histogram_breakdown_on_string_typed_property_actors_drill_in", async () => {
		const two: Made[] = [
			{
				person: "p1",
				event: "$pageview",
				at: "2020-01-11T12:00:00Z",
				properties: { str_amount: "10" },
			},
			{
				person: "p2",
				event: "$pageview",
				at: "2020-01-12T12:00:00Z",
				properties: { str_amount: "40" },
			},
		];
		const answer = await trend(
			two,
			{
				kind: "actors",
				question: {
					kind: "trend",
					window: { from: "2020-01-11", to: "2020-01-13" },
					interval: "day",
					series: [{ event: "$pageview" }],
					breakdowns: [{ ...event("str_amount"), histogram_bin_count: 2 }],
				},
				period: "2020-01-11T00:00:00Z",
				breakdown: ["[10,25]"],
			},
			"2020-01-14T00:00:00Z",
			[],
			[{ key: "p1" }, { key: "p2" }],
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(
			(answer.body.results as { actors: Array<{ id: string }> }).actors.map((a) => a.id),
		).toEqual(["p1"]);
	});

	const PEOPLE = ["p1", "p2", "p3", "p4"].map((key) => ({ key, properties: { name: key } }));
	const named = (name: string) => (flags: MemoryFlagStore) =>
		flags.createCohort(
			{
				name: `cohort ${name}`,
				filters: {
					properties: {
						type: "AND",
						values: [{ type: "person", key: "name", value: name }],
					},
				},
			},
			"admin",
			Date.parse("2020-01-01T00:00:00Z"),
		);

	it("by a cohort: test_trends_breakdowns_cohort", async () => {
		const answer = await trend(
			TEST_EVENTS,
			{
				window: { from: "2020-01-09", to: "2020-01-20" },
				interval: "day",
				series: [{ event: "$pageview" }],
				breakdowns: [{ type: "cohort", cohorts: [1] }],
			},
			"2020-01-21T00:00:00Z",
			[],
			PEOPLE,
			["organization"],
			{},
			named("p1"),
		);
		const got = resultsOf(answer).series;
		expect(got.map((line) => [line.breakdown, line.total])).toEqual([[["1"], 6]]);
		expect(got[0]?.values).toEqual([0, 0, 1, 1, 1, 0, 1, 0, 1, 0, 1, 0]);
	});

	it("a formula over two cohorts, and everyone: test_formula_with_multi_cohort_breakdown", async () => {
		const both = async (flags: MemoryFlagStore) => {
			await named("p1")(flags);
			await named("p2")(flags);
		};
		const answer = await trend(
			TEST_EVENTS,
			{
				window: { from: "2020-01-09", to: "2020-01-20" },
				interval: "day",
				series: [{ event: "$pageview" }, { event: "$pageleave" }],
				formulas: [{ formula: "A+B" }],
				breakdowns: [{ type: "cohort", cohorts: [1, 2, "all"] }],
			},
			"2020-01-21T00:00:00Z",
			[],
			PEOPLE,
			["organization"],
			{},
			both,
		);
		const formulas = resultsOf(answer).formulas ?? [];
		expect(formulas.map((line) => [line.breakdown, line.total])).toEqual([
			[["all"], 16],
			[["1"], 9],
			[["2"], 3],
		]);
		expect(formulas[1]?.values).toEqual([0, 0, 2, 2, 2, 0, 1, 0, 1, 0, 1, 0]);
	});

	it("refuses a cohort breakdown beside another", async () => {
		const answer = await trend(
			TEST_EVENTS,
			{
				series: [{ event: "$pageview" }],
				breakdowns: [{ type: "cohort", cohorts: ["all"] }, event("$browser")],
			},
			"2020-01-21T00:00:00Z",
		);
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr: "breakdowns" });
	});

	it("by an event's key in a group type: test_retention_with_breakdown_event_metadata's `$group_0`", async () => {
		expect(
			await lines(GROUP_EVENTS, [{ type: "event_metadata", property: "$group_0" }], {}, GROUPS),
		).toEqual([
			{ breakdown: ["org:5"], total: 6 },
			{ breakdown: ["org:6"], total: 2 },
			{ breakdown: ["company:10"], total: 1 },
			{ breakdown: ["org:7"], total: 1 },
		]);
	});
});

describe.skipIf(!hasDuckDb())("a funnel by cohort, as PostHog's", () => {
	const step = (person: string, event: string, at: string): Made => ({ person, event, at });
	const events: Made[] = [
		step("p1", "sign up", "2024-06-01T10:00:00Z"),
		step("p1", "pay", "2024-06-01T11:00:00Z"),
		step("p2", "sign up", "2024-06-01T10:00:00Z"),
		step("p3", "sign up", "2024-06-01T10:00:00Z"),
		step("p3", "pay", "2024-06-01T12:00:00Z"),
	];
	const PEOPLE = [
		{ key: "p1", properties: { plan: "pro" } },
		{ key: "p2", properties: { plan: "pro" } },
		{ key: "p3", properties: { plan: "free" } },
	];
	const pro = (flags: MemoryFlagStore) =>
		flags.createCohort(
			{
				name: "Pro",
				filters: {
					properties: { type: "AND", values: [{ type: "person", key: "plan", value: "pro" }] },
				},
			},
			"admin",
			Date.parse("2024-06-01T00:00:00Z"),
		);
	const funnel = async (cohorts: Array<number | "all">) => {
		const answer = await trend(
			events,
			{
				kind: "funnel",
				window: { from: "2024-06-01", to: "2024-06-01" },
				steps: [{ event: "sign up" }, { event: "pay" }],
				breakdowns: [{ type: "cohort", cohorts }],
			},
			"2024-06-02T00:00:00Z",
			[],
			PEOPLE,
			["organization"],
			{},
			pro,
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		// Each line's persons at each step, in the answer's order.
		const lines = new Map<string, [string[], number[]]>();
		for (const step of (
			answer.body.results as { steps: Array<{ breakdown: string[]; persons: number }> }
		).steps) {
			const key = JSON.stringify(step.breakdown);
			const line = lines.get(key) ?? [step.breakdown, []];
			line[1].push(step.persons);
			lines.set(key, line);
		}
		return [...lines.values()];
	};

	it("each person's funnel in each cohort they are in, and everyone's", async () => {
		expect(await funnel([1, "all"])).toEqual([
			[["all"], [3, 2]],
			[["1"], [2, 1]],
		]);
	});

	it("one cohort alone, and those not in it", async () => {
		expect(await funnel([1])).toEqual([
			[["1"], [2, 1]],
			[["not_in"], [1, 1]],
		]);
	});
});

describe.skipIf(!hasDuckDb())("expressions in SQL, as PostHog's HogQL ones are used", () => {
	const series = (person: string, views: string[], leaves: string[], properties: Json): Made[] =>
		[
			...views.map((day) => ({ event: "$pageview", day })),
			...leaves.map((day) => ({ event: "$pageleave", day })),
		].map(({ event, day }) => ({ person, event, at: `2020-01-${day}T12:00:00Z`, properties }));
	const TEST_EVENTS: Made[] = [
		...series("p1", ["11", "12", "13", "15", "17", "19"], ["11", "12", "13"], {
			$browser: "Chrome",
			prop: 10,
		}),
		...series("p2", ["09", "12"], ["13"], { $browser: "Firefox", prop: 20 }),
		...series("p3", ["12"], ["13"], { $browser: "Edge", prop: 30 }),
		...series("p4", ["15"], ["16"], { $browser: "Safari", prop: 40 }),
	];
	const ask = (body: Json) =>
		trend(
			TEST_EVENTS,
			{ window: { from: "2020-01-09", to: "2020-01-20" }, interval: "day", ...body },
			"2020-01-21T00:00:00Z",
		);

	it("a math: test_trends_aggregation_hogql, `sum(properties.prop)`", async () => {
		const answer = await ask({
			series: [
				{ event: "$pageview", math: "sql", math_sql: "sum(try_cast(properties.prop AS DOUBLE))" },
			],
		});
		expect(resultsOf(answer).series[0]?.values).toEqual([
			20, 0, 10, 60, 10, 0, 50, 0, 10, 0, 10, 0,
		]);
	});

	it("a breakdown: test_trends_breakdowns_hogql, test_trends_multiple_breakdowns_hogql", async () => {
		const answer = await ask({
			series: [{ event: "$pageview" }],
			breakdowns: [{ type: "sql", property: "properties.$browser" }],
		});
		expect(resultsOf(answer).series.map((line) => [line.breakdown, line.total])).toEqual([
			[["Chrome"], 6],
			[["Firefox"], 2],
			[["Edge"], 1],
			[["Safari"], 1],
		]);
	});

	it("a breakdown, of two series: test_trends_breakdowns_multiple_hogql", async () => {
		const answer = await ask({
			series: [{ event: "$pageview" }, { event: "$pageleave" }],
			breakdowns: [{ type: "sql", property: "properties.$browser" }],
		});
		expect(resultsOf(answer).series.map((line) => [line.breakdown?.[0], line.total])).toEqual([
			["Chrome", 6],
			["Firefox", 2],
			["Edge", 1],
			["Safari", 1],
			["Chrome", 3],
			["Edge", 1],
			["Firefox", 1],
			["Safari", 1],
		]);
	});

	it("a filter: the events a boolean holds for", async () => {
		const total = async (sql: string) =>
			resultsOf(await ask({ series: [{ event: null }], filters: [{ type: "sql", key: sql }] }))
				.series[0]?.total;
		expect(await total("properties.$browser = 'Chrome' AND event = '$pageview'")).toBe(6);
		expect(await total("try_cast(properties.prop AS DOUBLE) >= 30")).toBe(4);
		expect(await total("lower(properties.$browser) LIKE '%fire%'")).toBe(3);
	});

	it("refuses what is not one expression over the event, saying where", async () => {
		const refused = async (body: Json) => {
			const answer = await ask(body);
			return { status: answer.status, ...(answer.body as Json) };
		};
		expect(
			await refused({
				series: [{ event: null }],
				filters: [{ type: "sql", key: "1) FROM persons --" }],
			}),
		).toMatchObject({ status: 400, attr: "filters[0].key" });
		expect(
			await refused({
				series: [{ event: null }],
				filters: [{ type: "sql", key: "event IN (SELECT event FROM events)" }],
			}),
		).toMatchObject({ status: 400, attr: "filters[0].key" });
		expect(
			await refused({ series: [{ event: null, math: "sql", math_sql: "properties.prop" }] }),
		).toMatchObject({ status: 400, attr: "series[0].math_sql" });
		expect(
			await refused({
				series: [{ event: null }],
				breakdowns: [{ type: "sql", property: "count(*)" }],
			}),
		).toMatchObject({ status: 400, attr: "breakdowns[0].property" });
	});
});

describe.skipIf(!hasDuckDb())("days of the week, and smoothing, as PostHog's trends", () => {
	const views = (person: string, ats: string[]): Made[] =>
		ats.map((at) => ({ person, event: "$pageview", at }));
	const ask = (events: Made[], body: Json, zone?: string) =>
		trend(
			events,
			{ series: [{ event: "$pageview" }], ...body },
			"2020-03-01T00:00:00Z",
			[],
			[],
			["organization"],
			zone ? { PROJECT_TIMEZONE: zone } : {},
		);

	it("only those days' events, and by the day only their periods: test_days_of_week_filters_events_and_day_buckets", async () => {
		const events = views("p1", [
			"2020-01-06T12:00:00Z",
			"2020-01-07T12:00:00Z",
			"2020-01-11T12:00:00Z",
		]);
		const got = resultsOf(
			await ask(events, {
				window: { from: "2020-01-06", to: "2020-01-12" },
				interval: "day",
				days_of_week: [1, 2],
			}),
		);
		expect(days(got)).toEqual(["2020-01-06", "2020-01-07"]);
		expect(got.series[0]?.values).toEqual([1, 1]);
		expect(got.series[0]?.total).toBe(2);
	});

	it("within longer periods, every period kept: test_days_of_week_restricts_events_within_longer_buckets", async () => {
		const events = views("p1", [
			"2020-01-11T12:00:00Z",
			"2020-01-12T12:00:00Z",
			"2020-01-15T12:00:00Z",
			"2020-02-08T12:00:00Z",
		]);
		const got = resultsOf(
			await ask(events, {
				window: { from: "2020-01-01", to: "2020-02-29" },
				interval: "month",
				days_of_week: [6, 7],
			}),
		);
		expect(days(got)).toEqual(["2020-01-01", "2020-02-01"]);
		expect(got.series[0]?.values).toEqual([2, 1]);
	});

	it("in the project's zone: test_days_of_week_uses_project_timezone", async () => {
		const got = resultsOf(
			await ask(
				views("p1", ["2020-01-12T06:00:00Z"]),
				{ window: { from: "2020-01-06", to: "2020-01-12" }, interval: "day", days_of_week: [6] },
				"US/Pacific",
			),
		);
		expect(got.series[0]?.total).toBe(1);
		expect(days(got)).toEqual(["2020-01-11"]);
	});

	it("an active math over those days' events: test_days_of_week_wau_counts_only_monday_events", async () => {
		const got = resultsOf(
			await ask(views("p1", ["2020-01-13T12:00:00Z", "2020-01-14T12:00:00Z"]), {
				window: { from: "2020-01-13", to: "2020-01-20" },
				interval: "day",
				series: [{ event: "$pageview", math: "weekly_active" }],
				days_of_week: [1],
			}),
		);
		expect(days(got)).toEqual(["2020-01-13", "2020-01-20"]);
		expect(got.series[0]?.values).toEqual([1, 0]);
	});

	it("refuses smoothing with them: test_days_of_week_with_smoothing_is_rejected", async () => {
		const answer = await ask([], {
			window: { from: "2020-01-06", to: "2020-01-12" },
			interval: "day",
			days_of_week: [1, 2],
			smoothing_intervals: 7,
		});
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr: "smoothing_intervals" });
	});

	it("a moving average, rounded down: test_smoothing", async () => {
		const events: Made[] = [
			...views(
				"p1",
				[11, 12, 13, 15, 17, 19].map((d) => `2020-01-${d}T12:00:00Z`),
			),
			...views("p2", ["2020-01-09T12:00:00Z", "2020-01-12T12:00:00Z"]),
			...views("p3", ["2020-01-12T12:00:00Z"]),
			...views("p4", ["2020-01-15T12:00:00Z"]),
		];
		const got = resultsOf(
			await ask(events, {
				window: { from: "2020-01-09", to: "2020-01-20" },
				interval: "day",
				smoothing_intervals: 7,
			}),
		);
		expect(got.series[0]?.values).toEqual([1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 0, 0]);
	});
});

describe.skipIf(!hasDuckDb())("paths of an expression's values, as PostHog's HogQL paths", () => {
	it("each step an expression's value: test_custom_hogql_paths", async () => {
		let minute = 0;
		const at = (person: string, event: string, properties: Json): Made => ({
			person,
			event,
			at: `2024-06-01T10:${String(minute++).padStart(2, "0")}:00Z`,
			properties,
		});
		const a = { a: "!" };
		const events: Made[] = [
			at("person_1", "custom_event_1", a),
			at("person_1", "custom_event_3", a),
			at("person_1", "$pageview", { $current_url: "/" }),
			at("person_2", "custom_event_1", a),
			at("person_2", "custom_event_2", a),
			at("person_2", "custom_event_3", a),
			at("person_3", "custom_event_2", a),
			at("person_3", "custom_event_1", a),
			at("person_4", "custom_event_1", a),
			at("person_4", "custom_event_2", a),
		];
		const answer = await trend(
			events,
			{
				kind: "paths_v1",
				window: { from: "2024-06-01", to: "2024-06-01" },
				include_event_types: ["sql"],
				paths_sql: "event || properties.a",
			},
			"2024-06-02T00:00:00Z",
		);
		const edges = (
			answer.body.results as { edges: Array<{ source: string; target: string; value: number }> }
		).edges;
		expect(edges.slice(0, 4).map((e) => [e.source, e.target, e.value])).toEqual([
			["1_custom_event_1!", "2_custom_event_2!", 2],
			["1_custom_event_1!", "2_custom_event_3!", 1],
			["1_custom_event_2!", "2_custom_event_1!", 1],
			["2_custom_event_2!", "3_custom_event_3!", 1],
		]);
	});
});

describe.skipIf(!hasDuckDb())(
	"paths around a funnel's step, as PostHog's funnelPathsFilter",
	() => {
		// `TestClickhousePathsFunnelSource`'s events, each person's group their own.
		const at = (person: string, time: string, event: string, url?: string): Made => ({
			person,
			event,
			at: `2021-05-01T${time}:00Z`,
			properties: url ? { $current_url: url } : {},
			groups: { organization: `org:${person}` },
		});
		const EVENTS: Made[] = [
			at("completed", "01:00", "$pageview", "/before"),
			at("completed", "01:01", "step one"),
			at("completed", "01:02", "$pageview", "/between"),
			at("completed", "01:03", "step two"),
			at("completed", "01:04", "$pageview", "/after"),
			at("incomplete", "03:00", "$pageview", "/before"),
			at("incomplete", "03:01", "step one"),
			at("incomplete", "03:02", "$pageview", "/after"),
		];
		const ask = (funnelPaths: Json) =>
			trend(
				EVENTS,
				{
					kind: "paths_v1",
					window: { from: "2021-05-01", to: "2021-05-07" },
					include_event_types: ["$pageview", "custom_event"],
					funnel_paths: funnelPaths,
				},
				"2021-05-08T00:00:00Z",
			);
		const FUNNEL = {
			kind: "funnel",
			window: { from: "2021-05-01", to: "2021-05-07" },
			steps: [{ event: "step one" }, { event: "step two" }],
			conversion_window: { value: 7, unit: "day" },
			aggregation_group_type_index: 0,
		};

		it("between a group's two steps: test_funnel_paths_group_aggregation", async () => {
			const answer = await ask({ type: "between_steps", step: 2, funnel: FUNNEL });
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			const edges = (
				answer.body.results as { edges: Array<{ source: string; target: string; value: number }> }
			).edges;
			expect(edges.map((e) => [e.source, e.target, e.value])).toEqual([
				["1_step one", "2_/between", 1],
				["2_/between", "3_step two", 1],
			]);
		});

		it("names a fault in the funnel where it stands", async () => {
			const missing = await ask({
				type: "after_step",
				step: 1,
				funnel: { ...FUNNEL, aggregation_group_type_index: 3 },
			});
			expect(missing.status).toBe(400);
			expect(missing.body).toMatchObject({
				attr: "funnel_paths.funnel.aggregation_group_type_index",
			});
			const first = await ask({ type: "between_steps", step: 1, funnel: FUNNEL });
			expect(first.status).toBe(400);
			expect(first.body).toMatchObject({ attr: "funnel_paths.step" });
			const beyond = await ask({ type: "after_step", step: 3, funnel: FUNNEL });
			expect(beyond.body).toMatchObject({ attr: "funnel_paths.step" });
		});
	},
);

// ---------------------------------------------------------------------------
// A trend's other displays: `test_boxplot_trends_query_runner.py`,
// `test_calendar_heatmap_query_runner.py` and `test_slope_graph_trends_query_runner.py`.

interface Box {
	min: number;
	p25: number;
	median: number;
	p75: number;
	max: number;
	mean: number;
	count: number;
}
interface BoxPlot {
	display: string;
	periods: string[];
	series: Array<{ series: number; label: string; boxes: Box[] }>;
}

describe.skipIf(!hasDuckDb())("a box plot of a property, as PostHog's", () => {
	const NOW = "2024-01-01T00:00:00Z";
	const revenue = (person: string, at: string, properties: Json, event = "$pageview"): Made => ({
		person,
		event,
		at,
		properties,
	});
	const plot = async (events: Made[], body: Json) => {
		const answer = await trend(
			events,
			{
				interval: "day",
				series: [{ event: null, math: "sum", math_property: "revenue" }],
				display: "box_plot",
				...body,
			},
			NOW,
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return answer.body.results as BoxPlot;
	};
	const ZERO = { min: 0, p25: 0, median: 0, p75: 0, max: 0, mean: 0, count: 0 };

	it("fills a period without events with 0: test_no_data_fills_all_dates_with_zeros", async () => {
		const got = await plot([], { window: { from: "2023-12-08", to: "2023-12-10" } });
		expect(got.periods.map((p) => p.slice(0, 10))).toEqual([
			"2023-12-08",
			"2023-12-09",
			"2023-12-10",
		]);
		expect(got.series[0]?.boxes).toEqual([ZERO, ZERO, ZERO]);
	});

	it.each([
		["uniform_distribution", ["10", "20", "30", "40", "50"], 10, 50, 30, [20, 30, 40]],
		["single_value", ["42"], 42, 42, 42, [42, 42, 42]],
		["two_values", ["100", "200"], 100, 200, 150, [125, 150, 175]],
		["identical_values", ["7", "7", "7", "7"], 7, 7, 7, [7, 7, 7]],
		["negative_values", ["-30", "-20", "-10", "0", "10"], -30, 10, -10, [-20, -10, 0]],
		["large_values", ["1000000", "2000000", "3000000"], 1e6, 3e6, 2e6, [1.5e6, 2e6, 2.5e6]],
		["decimal_values", ["1.5", "2.5", "3.5", "4.5", "5.5"], 1.5, 5.5, 3.5, [2.5, 3.5, 4.5]],
	] as const)(
		"%s: test_statistics_for_distribution, its quartiles interpolated as ClickHouse's",
		async (_name, values, min, max, mean, [p25, median, p75]) => {
			const events = values.map((value, i) =>
				revenue("user1", `2023-12-02T${10 + i}:00:00Z`, { revenue: value }),
			);
			const got = await plot(events, { window: { from: "2023-12-02", to: "2023-12-02" } });
			const box = got.series[0]?.boxes[0] as Box;
			expect(box.min).toBe(min);
			expect(box.max).toBe(max);
			expect(box.mean).toBeCloseTo(mean, 2);
			expect([box.p25, box.median, box.p75].map((v) => Math.round(v * 1000) / 1000)).toEqual([
				p25,
				median,
				p75,
			]);
		},
	);

	it("a box each day: test_multiple_days_produce_separate_buckets_with_correct_stats", async () => {
		const got = await plot(
			[
				revenue("user1", "2023-12-02T10:00:00Z", { revenue: "100" }),
				revenue("user1", "2023-12-02T11:00:00Z", { revenue: "200" }),
				revenue("user1", "2023-12-03T10:00:00Z", { revenue: "500" }),
				revenue("user1", "2023-12-03T11:00:00Z", { revenue: "600" }),
			],
			{ window: { from: "2023-12-02", to: "2023-12-03" } },
		);
		const [day1, day2] = got.series[0]?.boxes ?? [];
		expect([day1?.min, day1?.max, day1?.mean]).toEqual([100, 200, 150]);
		expect([day2?.min, day2?.max, day2?.mean]).toEqual([500, 600, 550]);
	});

	it("over everyone's events: test_multiple_users_aggregate_within_same_day", async () => {
		const got = await plot(
			[
				revenue("user1", "2023-12-02T10:00:00Z", { revenue: "10" }),
				revenue("user2", "2023-12-02T11:00:00Z", { revenue: "50" }),
				revenue("user3", "2023-12-02T12:00:00Z", { revenue: "90" }),
			],
			{ window: { from: "2023-12-02", to: "2023-12-02" } },
		);
		const box = got.series[0]?.boxes[0];
		expect([box?.min, box?.max, box?.mean]).toEqual([10, 90, 50]);
	});

	it("days without events are 0, in order: test_sparse_data_fills_missing_dates_with_zeros, test_results_are_ordered_by_day_ascending", async () => {
		const got = await plot(
			[
				revenue("user1", "2023-12-05T10:00:00Z", { revenue: "500" }),
				revenue("user1", "2023-12-01T10:00:00Z", { revenue: "100" }),
				revenue("user1", "2023-12-03T10:00:00Z", { revenue: "300" }),
			],
			{ window: { from: "2023-12-01", to: "2023-12-07" } },
		);
		expect(got.periods).toHaveLength(7);
		expect(got.series[0]?.boxes.map((box) => box.min)).toEqual([100, 0, 300, 0, 500, 0, 0]);
	});

	it.each([
		[
			"filter_chrome_only",
			[{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }],
			100,
			100,
		],
		[
			"filter_firefox_only",
			[{ type: "event", key: "$browser", operator: "exact", value: "Firefox" }],
			9999,
			9999,
		],
		["no_filter_sees_both", [], 100, 9999],
	])("%s: test_property_filters", async (_name, filters, min, max) => {
		const got = await plot(
			[
				revenue("user1", "2023-12-02T10:00:00Z", { revenue: "100", $browser: "Chrome" }),
				revenue("user1", "2023-12-02T11:00:00Z", { revenue: "9999", $browser: "Firefox" }),
			],
			{ window: { from: "2023-12-02", to: "2023-12-02" }, filters },
		);
		const box = got.series[0]?.boxes[0];
		expect([box?.min, box?.max]).toEqual([min, max]);
	});

	it("each series its own: test_multiple_series_returns_data_for_each, test_custom_event_name", async () => {
		const got = await plot(
			[
				revenue("user1", "2023-12-02T10:00:00Z", { revenue: "100" }),
				revenue("user2", "2023-12-02T10:00:00Z", { other_prop: "9999" }, "other_event"),
			],
			{
				window: { from: "2023-12-02", to: "2023-12-02" },
				series: [
					{ event: null, math: "sum", math_property: "revenue" },
					{ event: "other_event", math: "sum", math_property: "other_prop" },
				],
			},
		);
		expect(got.series.map((line) => [line.boxes[0]?.min, line.boxes[0]?.max])).toEqual([
			[100, 100],
			[9999, 9999],
		]);
		expect(got.series.map((line) => line.label)).toEqual(["All events", "other_event"]);
	});

	it.each([
		["all_missing", [{}, {}]],
		["single_missing", [{}]],
	])(
		"a value missing is no value: test_none_property_values_become_zero, %s",
		async (_n, props) => {
			const got = await plot(
				props.map((properties, i) => revenue("user1", `2023-12-02T${10 + i}:00:00Z`, properties)),
				{ window: { from: "2023-12-02", to: "2023-12-02" } },
			);
			expect(got.series[0]?.boxes[0]).toEqual(ZERO);
		},
	);

	it("of each session once: test_session_duration_produces_boxplot_data", async () => {
		// Sessions are UUIDv7s, as PostHog's.
		const S1 = "018c2a9e-a5c0-7000-8000-000000000001";
		const S2 = "018c2ad5-9440-7000-8000-000000000002";
		const at = (person: string, when: string, session: string): Made => ({
			person,
			event: "$pageview",
			at: `2023-12-02T${when}:00Z`,
			session,
		});
		const got = await plot(
			[
				at("user1", "10:00", S1),
				at("user1", "10:05", S1),
				at("user2", "11:00", S2),
				at("user2", "11:10", S2),
			],
			{
				window: { from: "2023-12-02", to: "2023-12-02" },
				series: [
					{
						event: null,
						math: "avg",
						math_property: "$session_duration",
						math_property_type: "session_properties",
					},
				],
			},
		);
		const box = got.series[0]?.boxes[0];
		expect([box?.min, box?.max, box?.count]).toEqual([300, 600, 2]);
	});

	it("refuses a series of no property, as PostHog: test_data_warehouse_series_without_property_returns_error", async () => {
		const answer = await trend(
			[],
			{
				window: { from: "2023-12-02", to: "2023-12-02" },
				series: [{ event: null }],
				display: "box_plot",
			},
			NOW,
		);
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr: "series[0].math_property" });
	});
});

interface HeatmapAnswer {
	cells: Array<{ day: number; hour: number; value: number }>;
	days: Array<{ day: number; value: number }>;
	hours: Array<{ hour: number; value: number }>;
	total: number;
}

describe.skipIf(!hasDuckDb())("a calendar heatmap, as PostHog's", () => {
	const NOW = "2024-01-01T00:00:00Z";
	let n = 0;
	// Each event in a session of its own, as the tests' `_create_events`.
	const made = (person: string, at: string, properties: Json = {}, event = "$pageview"): Made => ({
		person,
		event,
		at,
		session: `s${n++}`,
		properties,
	});
	const ask = (events: Made[], body: Json, setup?: (flags: MemoryFlagStore) => Promise<unknown>) =>
		trend(
			events,
			{
				window: { from: "2023-12-01", to: "2023-12-04" },
				series: [{ event: null }],
				display: "calendar_heatmap",
				...body,
			},
			NOW,
			[],
			[],
			["organization"],
			{},
			setup,
		);
	const heatmap = async (
		events: Made[],
		body: Json = {},
		setup?: (flags: MemoryFlagStore) => Promise<unknown>,
	) => {
		const answer = await ask(events, body, setup);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return answer.body.results as HeatmapAnswer;
	};
	const cells = (got: HeatmapAnswer) =>
		Object.fromEntries(got.cells.map((c) => [`${c.day},${c.hour}`, c.value]));
	const days = (got: HeatmapAnswer) => Object.fromEntries(got.days.map((d) => [d.day, d.value]));
	const hours = (got: HeatmapAnswer) => Object.fromEntries(got.hours.map((h) => [h.hour, h.value]));

	it("is empty without events: test_empty_results_when_no_data, test_empty_results_structure", async () => {
		const got = await heatmap([], { window: { from: "2023-12-08", to: "2023-12-15" } });
		expect(got).toMatchObject({ cells: [], days: [], hours: [], total: 0 });
	});

	it("counts events by day and hour: test_basic_active_hours", async () => {
		const got = await heatmap([
			made("user1", "2023-12-02T10:00:00Z"),
			made("user1", "2023-12-02T10:30:00Z"),
			made("user1", "2023-12-02T11:00:00Z"),
			made("user2", "2023-12-02T10:00:00Z"),
			made("user2", "2023-12-03T15:00:00Z"),
		]);
		expect(cells(got)).toEqual({ "6,10": 3, "6,11": 1, "7,15": 1 });
		expect(days(got)).toEqual({ 6: 4, 7: 1 });
		expect(hours(got)).toEqual({ 10: 3, 11: 1, 15: 1 });
		expect(got.total).toBe(5);
	});

	it("over all time: test_all_time_range", async () => {
		const got = await heatmap(
			[made("user1", "2023-12-02T10:00:00Z"), made("user1", "2024-01-15T11:00:00Z")],
			{ window: { from: "all", to: "2024-01-20" } },
		);
		expect(cells(got)).toEqual({ "6,10": 1, "1,11": 1 });
	});

	it("filters: test_with_properties, test_comprehensive_property_filtering, test_property_filter_validation", async () => {
		const events = [
			made("u1", "2023-12-02T10:00:00Z", { $browser: "Chrome", $os: "Windows", plan: "premium" }),
			made("u1", "2023-12-02T11:00:00Z", { $browser: "Chrome", $os: "Mac", plan: "free" }),
			made("u2", "2023-12-02T10:30:00Z", { $browser: "Firefox", $os: "Windows", plan: "premium" }),
			made("u2", "2023-12-02T12:00:00Z", { $browser: "Safari", $os: "Mac", plan: "premium" }),
		];
		const chrome = await heatmap(events, {
			filters: [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }],
		});
		expect([cells(chrome), chrome.total]).toEqual([{ "6,10": 1, "6,11": 1 }, 2]);
		const both = await heatmap(events, {
			filters: [
				{ type: "event", key: "$browser", operator: "exact", value: "Chrome" },
				{ type: "event", key: "$os", operator: "exact", value: "Windows" },
			],
		});
		expect([cells(both), both.total]).toEqual([{ "6,10": 1 }, 1]);
		const premium = await heatmap(events, {
			filters: [{ type: "event", key: "plan", operator: "exact", value: "premium" }],
		});
		expect([cells(premium), premium.total]).toEqual([{ "6,10": 2, "6,12": 1 }, 3]);
		const none = await heatmap(events, {
			filters: [{ type: "event", key: "nonexistent", operator: "exact", value: "anything" }],
		});
		expect([none.cells, none.total]).toEqual([[], 0]);
	});

	it("day and hour totals: test_aggregations, test_cross_day_boundary_events, test_timezone_handling", async () => {
		const got = await heatmap([
			made("u1", "2023-12-01T23:30:00Z"),
			made("u1", "2023-12-02T00:30:00Z"),
			made("u1", "2023-12-02T23:45:00Z"),
			made("u1", "2023-12-03T00:15:00Z"),
			made("u2", "2023-12-02T23:59:59Z"),
		]);
		expect(cells(got)).toEqual({ "5,23": 1, "6,0": 1, "6,23": 2, "7,0": 1 });
		expect(days(got)).toEqual({ 5: 1, 6: 3, 7: 1 });
	});

	it("of an event, or of an action's: test_custom_event, test_multiple_event_types_comprehensive, test_complex_actions_with_multiple_steps", async () => {
		const events = [
			made("c1", "2023-12-02T10:00:00Z", { $browser: "Chrome" }, "sign_up"),
			made("c2", "2023-12-02T11:00:00Z", { $browser: "Firefox" }, "sign_up"),
			made("c3", "2023-12-02T14:00:00Z", { amount: "150" }, "purchase"),
			made("c4", "2023-12-02T15:00:00Z", { amount: "050" }, "purchase"),
		];
		const signups = await heatmap(events, { series: [{ event: "sign_up" }] });
		expect([cells(signups), signups.total]).toEqual([{ "6,10": 1, "6,11": 1 }, 2]);
		const journey = (flags: MemoryFlagStore) =>
			flags.createAction(
				{
					name: "Complex User Journey",
					steps: [
						{
							event: "sign_up",
							properties: [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }],
						},
						{
							event: "purchase",
							properties: [{ type: "event", key: "amount", operator: "gt", value: "100" }],
						},
					],
				},
				"admin",
				Date.parse(NOW),
			);
		const got = await heatmap(events, { series: [{ action: 1 }] }, journey);
		expect([cells(got), got.total]).toEqual([{ "6,10": 1, "6,14": 1 }, 2]);
	});

	it("counts people with `dau`: test_unique_users_vs_total_events, test_unique_users_across_hours, test_unique_users_across_days", async () => {
		const events = [
			made("user1", "2023-12-02T10:00:00Z"),
			made("user1", "2023-12-02T10:30:00Z"),
			made("user1", "2023-12-02T11:00:00Z"),
			made("user1", "2023-12-03T10:00:00Z"),
			made("user1", "2023-12-04T10:00:00Z"),
			made("user2", "2023-12-02T10:15:00Z"),
			made("user2", "2023-12-02T10:45:00Z"),
			made("user2", "2023-12-03T10:00:00Z"),
		];
		const all = await heatmap(events, { window: { from: "2023-12-01", to: "2023-12-05" } });
		expect([cells(all), all.total]).toEqual([{ "6,10": 4, "6,11": 1, "7,10": 2, "1,10": 1 }, 8]);
		const people = await heatmap(events, {
			window: { from: "2023-12-01", to: "2023-12-05" },
			series: [{ event: null, math: "dau" }],
		});
		expect(cells(people)).toEqual({ "6,10": 2, "6,11": 1, "7,10": 2, "1,10": 1 });
		expect(days(people)).toEqual({ 6: 2, 7: 2, 1: 1 });
		expect(hours(people)).toEqual({ 10: 2, 11: 1 });
		expect(people.total).toBe(2);
	});

	it("of a thousand events: test_large_dataset_performance", async () => {
		const events: Made[] = [];
		for (let user = 1; user <= 100; user++) {
			for (let hour = 9; hour < 18; hour++) {
				events.push(made(`perf_user${user}`, `2023-12-02T${String(hour).padStart(2, "0")}:00:00Z`));
			}
		}
		const got = await heatmap(events, { window: { from: "2023-12-01", to: "2023-12-03" } });
		expect([cells(got)["6,9"], cells(got)["6,17"], got.total]).toEqual([100, 100, 900]);
		expect([hours(got)[9], hours(got)[17]]).toEqual([100, 100]);
	});

	it("filters of the series and the question, both: test_series_level_properties_support, test_combined_top_level_and_series_level_properties, test_edge_cases_special_characters_and_unicode", async () => {
		const events = [
			made(
				"u1",
				"2023-12-02T10:00:00Z",
				{ $browser: "Chrome", $os: "Windows" },
				"special_event_🎯",
			),
			made(
				"u1",
				"2023-12-02T11:00:00Z",
				{ $browser: "Chrome", $os: "Mac", unicode: "测试" },
				"special_event_🎯",
			),
			made(
				"u1",
				"2023-12-02T12:00:00Z",
				{ $browser: "Firefox", $os: "Windows" },
				"special_event_🎯",
			),
		];
		const got = await heatmap(events, {
			filters: [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }],
			series: [
				{
					event: "special_event_🎯",
					filters: [{ type: "event", key: "$os", operator: "exact", value: "Windows" }],
				},
			],
		});
		expect([cells(got), got.total]).toEqual([{ "6,10": 1 }, 1]);
		const unicode = await heatmap(events, {
			filters: [{ type: "event", key: "unicode", operator: "exact", value: "测试" }],
			series: [{ event: "special_event_🎯" }],
		});
		expect([cells(unicode), unicode.total]).toEqual([{ "6,11": 1 }, 1]);
	});

	it.each([
		["per_event_bucket_default", undefined, { "6,23": 1, "7,0": 1, "7,1": 1 }],
		["per_event_bucket_explicit_false", false, { "6,23": 1, "7,0": 1, "7,1": 1 }],
		["per_session_bucket_when_opted_in", true, { "6,23": 1 }],
	] as const)(
		"a person by their session's start where asked: test_unique_users_bucket_attribution, %s",
		async (_n, start, expected) => {
			const at = (when: string): Made => ({
				person: "userA",
				event: "$pageview",
				at: when,
				session: "shared",
			});
			const got = await heatmap(
				[at("2023-12-02T23:50:00Z"), at("2023-12-03T00:10:00Z"), at("2023-12-03T01:30:00Z")],
				{
					series: [{ event: null, math: "dau" }],
					...(start === undefined ? {} : { by_session_start: start }),
				},
			);
			expect(cells(got)).toEqual(expected);
			expect(got.total).toBe(1);
		},
	);

	it("by a session's start, events in no session left out: test_session_bucket_does_not_collapse_missing_session_ids", async () => {
		const at = (person: string): Made => ({
			person,
			event: "$pageview",
			at: "2023-12-03T01:30:00Z",
			session: null,
		});
		const got = await heatmap([at("userA"), at("userB")], {
			series: [{ event: null, math: "dau" }],
			by_session_start: true,
		});
		expect([got.cells, got.total]).toEqual([[], 0]);
	});

	it("by a session's start, read a day back: test_session_bucket_ignores_pre_lookback_session_start", async () => {
		const at = (when: string): Made => ({
			person: "userA",
			event: "$pageview",
			at: when,
			session: "shared",
		});
		const got = await heatmap([at("2023-11-29T12:00:00Z"), at("2023-12-03T01:30:00Z")], {
			series: [{ event: null, math: "dau" }],
			by_session_start: true,
		});
		expect([cells(got), got.total]).toEqual([{ "7,1": 1 }, 1]);
	});

	it("refuses what it cannot answer: another math, two series, `by_session_start` without `dau`", async () => {
		const refused = async (body: Json) => {
			const answer = await ask([], body);
			expect(answer.status).toBe(400);
			return (answer.body as Json).attr;
		};
		// PostHog counts events whatever the math (test_math_types_comprehensive); here it is refused.
		expect(
			await refused({ series: [{ event: null, math: "sum", math_property: "revenue" }] }),
		).toBe("series[0].math");
		// PostHog reads the first series alone (test_multiple_series_support); here, one is asked.
		expect(await refused({ series: [{ event: null }, { event: null }] })).toBe("series");
		expect(await refused({ by_session_start: true })).toBe("by_session_start");
		expect(await refused({ breakdowns: [{ type: "event", property: "$browser" }] })).toBe(
			"breakdowns",
		);
	});
});

describe.skipIf(!hasDuckDb())("a slope, as PostHog's", () => {
	const NOW = "2024-06-15T12:00:00Z";
	const views = (person: string, ats: string[], properties: Json = {}): Made[] =>
		ats.map((at) => ({ person, event: "$pageview", at, properties }));
	const slope = async (events: Made[], body: Json) => {
		const answer = await trend(
			events,
			{ series: [{ event: "$pageview" }], interval: "day", display: "slope", ...body },
			NOW,
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return answer.body.results as Results & { incomplete_end: boolean; display: string };
	};
	const SPREAD = [
		...views("first_day", ["2024-05-01T10:00:00Z", "2024-05-01T11:00:00Z"]),
		...views("middle", ["2024-05-05T10:00:00Z", "2024-05-06T10:00:00Z"]),
		...views("last_day", ["2024-05-10T08:00:00Z", "2024-05-10T09:00:00Z", "2024-05-10T10:00:00Z"]),
	];

	it("the first day and the last: test_returns_first_and_last_day_buckets_ignoring_the_middle", async () => {
		const got = await slope(SPREAD, { window: { from: "2024-05-01", to: "2024-05-10" } });
		expect(got.series[0]?.values).toEqual([2, 3]);
		expect(got.incomplete_end).toBe(false);
	});

	it("the first month and the last: test_groups_by_month_returning_first_and_last_month", async () => {
		const got = await slope(
			[
				...views("jan", ["2024-01-05T10:00:00Z", "2024-01-20T10:00:00Z"]),
				...views("feb", ["2024-02-10T10:00:00Z"]),
				...views("mar", ["2024-03-01T10:00:00Z", "2024-03-10T10:00:00Z", "2024-03-20T10:00:00Z"]),
			],
			{ window: { from: "2024-01-01", to: "2024-03-31" }, interval: "month" },
		);
		expect(got.series[0]?.values).toEqual([2, 3]);
		expect(days(got)).toEqual(["2024-01-01", "2024-03-01"]);
	});

	it("0 at each end without events: test_no_events_yields_zero_endpoints", async () => {
		const got = await slope([], { window: { from: "2024-05-01", to: "2024-05-10" } });
		expect(got.series[0]?.values).toEqual([0, 0]);
	});

	it("a line of two points for each value: test_breakdown_produces_one_two_point_line_per_value", async () => {
		const got = await slope(
			[
				...views("a", ["2024-05-01T10:00:00Z"], { plan: "free" }),
				...views("b", ["2024-05-10T10:00:00Z", "2024-05-10T11:00:00Z"], { plan: "paid" }),
			],
			{
				window: { from: "2024-05-01", to: "2024-05-10" },
				breakdowns: [{ type: "event", property: "plan" }],
			},
		);
		expect(got.series.length).toBeGreaterThanOrEqual(2);
		for (const line of got.series) expect(line.values).toHaveLength(2);
	});

	it("the period under way, kept: test_last_bucket_is_the_current_partial_period_not_trimmed", async () => {
		const got = await slope([], {
			window: { from: "2024-04-01", to: "2024-06-15" },
			interval: "month",
		});
		expect(days(got)).toEqual(["2024-04-01", "2024-06-01"]);
		expect(got.incomplete_end).toBe(true);
	});

	it("one point for one period: test_single_bucket_range_yields_a_one_point_series", async () => {
		const got = await slope(views("a", ["2024-05-03T10:00:00Z", "2024-05-04T10:00:00Z"]), {
			window: { from: "2024-05-01", to: "2024-05-31" },
			interval: "month",
		});
		expect(got.series[0]?.values).toEqual([2]);
	});

	it("the question's filters kept: test_keeps_the_query_property_filter_alongside_the_bucket_restriction, test_preserves_a_property_group_filter", async () => {
		const got = await slope(
			[
				...views("paid_first", ["2024-05-01T10:00:00Z"], { plan: "paid" }),
				...views("free_first", ["2024-05-01T11:00:00Z"], { plan: "free" }),
				...views("paid_last", ["2024-05-10T10:00:00Z"], { plan: "paid" }),
			],
			{
				window: { from: "2024-05-01", to: "2024-05-10" },
				filters: [{ type: "event", key: "plan", operator: "exact", value: ["paid"] }],
			},
		);
		expect(got.series[0]?.values).toEqual([1, 1]);
	});

	it("an active math reads the days between: test_active_users_math_keeps_its_trailing_window, test_monthly_active_math_keeps_its_trailing_window", async () => {
		const weekly = await slope(views("u", ["2024-05-10T10:00:00Z"]), {
			window: { from: "2024-05-01", to: "2024-05-14" },
			series: [{ event: "$pageview", math: "weekly_active" }],
		});
		expect(weekly.series[0]?.values).toEqual([0, 1]);
		const monthly = await slope(views("u", ["2024-04-20T10:00:00Z"]), {
			window: { from: "2024-04-01", to: "2024-05-13" },
			series: [{ event: "$pageview", math: "monthly_active" }],
		});
		expect(monthly.series[0]?.values).toEqual([0, 1]);
	});

	it("weeks and hours as the trend cuts them: test_week_interval_scan_filter_aligns_with_the_buckets, test_hour_interval_first_and_last_hour", async () => {
		const weeks = await slope(
			[
				...views("first_week", ["2024-05-02T10:00:00Z"]),
				...views("middle_week", ["2024-05-15T10:00:00Z"]),
				...views("last_week", ["2024-05-27T10:00:00Z"]),
			],
			{ window: { from: "2024-05-01", to: "2024-05-28" }, interval: "week" },
		);
		expect(weeks.series[0]?.values).toEqual([1, 1]);
		const hours = await slope(
			[
				...views("first_hour", ["2024-06-14T00:15:00Z"]),
				...views("middle_hour", ["2024-06-14T02:15:00Z"]),
				...views("last_hour", ["2024-06-14T04:15:00Z"]),
			],
			{
				window: { from: "2024-06-14T00:00:00Z", to: "2024-06-14T04:30:00Z" },
				interval: "hour",
			},
		);
		expect(hours.series[0]?.values).toEqual([1, 1]);
	});

	it("people per period, and formulas over the two: test_unique_users_math_is_per_bucket, test_formula_series", async () => {
		const people = await slope(
			[
				...views("u1", ["2024-05-01T10:00:00Z", "2024-05-10T10:00:00Z"]),
				...views("u2", ["2024-05-01T11:00:00Z"]),
			],
			{
				window: { from: "2024-05-01", to: "2024-05-10" },
				series: [{ event: "$pageview", math: "dau" }],
			},
		);
		expect(people.series[0]?.values).toEqual([2, 1]);
		const doubled = await slope(
			views("a", ["2024-05-01T10:00:00Z", "2024-05-10T10:00:00Z", "2024-05-10T11:00:00Z"]),
			{ window: { from: "2024-05-01", to: "2024-05-10" }, formulas: [{ formula: "A * 2" }] },
		);
		expect(doubled.formulas?.[0]?.values).toEqual([2, 4]);
	});

	it("in the question's zone, and a relative window: test_non_utc_team_timezone, test_relative_date_range", async () => {
		const pacific = await slope(
			[
				...views("first", ["2024-05-01T20:00:00Z"]),
				...views("middle", ["2024-05-05T20:00:00Z"]),
				...views("last", ["2024-05-10T20:00:00Z"]),
			],
			{ window: { from: "2024-05-01", to: "2024-05-10" }, timezone: "US/Pacific" },
		);
		expect(pacific.series[0]?.values).toEqual([1, 1]);
		const recent = await slope(
			[
				...views("first", ["2024-06-08T10:00:00Z"]),
				...views("middle", ["2024-06-11T10:00:00Z"]),
				...views("last", ["2024-06-15T10:00:00Z"]),
			],
			{ window: { from: "-7d" } },
		);
		expect(recent.series[0]?.values).toEqual([1, 1]);
	});

	it("refuses what PostHog clears: smoothing, a comparison: test_smoothing_does_not_starve_the_last_point", async () => {
		const answer = await trend(
			SPREAD,
			{
				series: [{ event: "$pageview" }],
				window: { from: "2024-05-01", to: "2024-05-10" },
				display: "slope",
				smoothing_intervals: 7,
			},
			NOW,
		);
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr: "smoothing_intervals" });
	});
});
