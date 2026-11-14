/**
 * Saved experiments' day-by-day points (API.md §5.39): the flags object's
 * schedule of them, the `EXPERIMENT_POINTS` Workflow's run of a day and of a
 * backfill, what a point keeps and how a day reads, and the significance
 * event. Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 019dfc51092f0ffbee804bc3f7156de9402ef964:
 * - `posthog/temporal/experiments/test_significance_transition.py`, all 16:
 *   the event of PostHog's fixtures, and the transition through the flags
 *   object's record of a day, a failed point passed over;
 * - `posthog/temporal/experiments/test_cache_warming.py`, 8 of its 10: a
 *   point pinned to its experiment's end, the cache its question shares with
 *   the results, refusals and retried failures. Not the malformed-config
 *   pair: no metric kept here is malformed, every write being read by the
 *   question's reader;
 * - `posthog/temporal/experiments/test_recalculation_time_filter.py`, 1 of
 *   6: what a day asks. Not the team's recalculation hours, not built;
 * - `products/experiments/backend/test/test_timeseries_backfill.py`, both;
 * - `products/experiments/backend/test/test_experiment_service.py`'s eight
 *   timeseries cases, read and backfill.
 * PostHog's Temporal activities are `runPoints` here, over steps in memory
 * that retry as a Workflow's do, and its query runner the kit's `ask`.
 * Then this API's own: the alarm's schedule, statistics restated as they are
 * read, a backfill's price, the daily budget, points dropped with the
 * question they answered, and experiments on another service's flag.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
	MemoryFlagStore,
	type PointParams,
	type PointSteps,
	type PointSums,
	type PointsKit,
	type ResolvedMetric,
	runPoints,
	significanceEvents,
} from "@plovent/flags";
import { type ExperimentAnswer, LOCAL_CATALOG, MemoryQueryCache } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { askSaved } from "./api.ts";
import { ApiError } from "./errors.ts";
import { type Json, meanOf, project } from "./savedexperiments.fixture.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

type Project = ReturnType<typeof project>;

// ---------------------------------------------------------------------------
// Significance: PostHog's fixtures, as this API's answers carry them.

/** PostHog's `METRIC_DICT`, resolved: a mean of `$pageview`, its goal `increase`. */
const METRIC: ResolvedMetric = {
	uuid: "metric-123",
	role: "primary",
	saved_metric: null,
	name: null,
	goal: "increase",
	metric: { type: "mean", source: { event: "$pageview" } },
	breakdowns: null,
};

const EXPERIMENT = { id: 7, name: "Test Experiment" };

/** PostHog's `_make_result`: control and test, each significant or not. */
function made(significant: string[]): ExperimentAnswer {
	const variant = (key: string) => ({
		key,
		significant: significant.includes(key),
		chance_to_win: significant.includes(key) ? 0.99 : 0.01,
		sum: key === "test" ? 477 : 268,
		number_of_samples: 1000,
		credible_interval: key === "test" ? [0.6, 0.96] : null,
	});
	return {
		variant_results: [variant("control"), variant("test")],
		baseline: { key: "control", sum: 268, number_of_samples: 1000 },
	} as unknown as ExperimentAnswer;
}

/** A day's sums as the flags object keeps them: control's 268 of 1000, test's `test` of 1000. */
function sumsOf(test: number): PointSums {
	const row = (key: string, sum: number) => ({
		breakdown: null,
		sums: { key, number_of_samples: 1000, sum, sum_squares: sum },
	});
	return {
		kind: { kind: "mean" },
		keys: ["control", "test"],
		rows: [row("control", 268), row("test", test)],
	} as unknown as PointSums;
}

/**
 * PostHog's previous row, kept as the day before's point — completed,
 * significant or not, or failed — and the day's recorded after it: the
 * events the flags object says of it. Test is significant at 477 of 1000
 * against 268, and not at 270.
 */
async function throughTheDesk(previous: string[] | null | "no_result", current: string[]) {
	const p = project({ now: "2024-01-01T00:00:00Z" });
	const experiment = await p.create({
		name: "Test Experiment",
		feature_flag_key: "test-flag",
		metrics: [meanOf("$pageview", { uuid: "metric-123", goal: "increase" })],
	});
	expect((await p.action(experiment.id, "launch")).status).toBe(200);
	const plan = await p.flags.experiments({
		op: "point_plan",
		id: experiment.id,
		as_of: Date.parse("2024-01-10T00:00:00Z"),
	});
	const fingerprint = plan?.asks[0]?.fingerprint as string;
	const record = (day: string, asOf: string, sums: PointSums | null) =>
		p.flags.experiments({
			op: "point_record",
			id: experiment.id,
			metric: "metric-123",
			fingerprint,
			day,
			as_of: Date.parse(asOf),
			sums,
			error: sums ? null : { code: "engine_failed", detail: "the query failed" },
			bytes: 0,
			now: Date.parse("2024-01-10T00:15:00Z"),
		});
	if (previous !== null) {
		const before = previous === "no_result" ? null : sumsOf(previous.includes("test") ? 477 : 270);
		expect((await record("2024-01-08", "2024-01-09T00:00:00Z", before)).recorded).toBe(true);
	}
	const { events } = await record(
		"2024-01-09",
		"2024-01-10T00:00:00Z",
		sumsOf(current.includes("test") ? 477 : 270),
	);
	return { id: experiment.id, events };
}

describe("TestCheckSignificanceTransition", () => {
	const rows: Array<[string, string[] | null | "no_result", string[], boolean]> = [
		["no_previous_significant", null, ["test"], true],
		["no_previous_not_significant", null, [], false],
		["previous_not_significant_new_significant", [], ["test"], true],
		["previous_significant_new_significant", ["test"], ["test"], false],
		["previous_failed_new_significant", "no_result", ["test"], true],
		["previous_significant_new_not_significant", ["test"], [], false],
	];
	for (const [name, previous, current, expected] of rows) {
		it(`test_significance_transition: ${name}`, async () => {
			// The event, of PostHog's fixtures: a failed point is no completed one to compare with.
			const before = previous === null || previous === "no_result" ? null : made(previous);
			const events = significanceEvents(EXPERIMENT, METRIC, made(current), before);
			// The transition, through the flags object: the last completed point before the day's.
			const desk = await throughTheDesk(previous, current);
			if (!expected) {
				expect(events).toEqual([]);
				expect(desk.events).toEqual([]);
				return;
			}
			expect(events).toEqual([
				{
					event: "$experiment_metric_significant",
					properties: {
						experiment_id: 7,
						experiment_name: "Test Experiment",
						metric_uuid: "metric-123",
						variant_key: "test",
						metric_name: "$pageview",
						goal_direction: "increase",
						chance_to_win: "99%",
						relative_change: "(+78%)",
						// PostHog's `/experiments/{id}` is its app's page; this API's path to it.
						experiment_url: "/v0/experiments/7",
					},
				},
			]);
			expect(desk.events).toHaveLength(1);
			expect(desk.events[0]).toMatchObject({
				event: "$experiment_metric_significant",
				properties: {
					experiment_id: desk.id,
					experiment_name: "Test Experiment",
					metric_uuid: "metric-123",
					variant_key: "test",
					metric_name: "$pageview",
					goal_direction: "increase",
					experiment_url: `/v0/experiments/${desk.id}`,
				},
			});
		});
	}

	it("test_only_newly_significant_variants_fire: one already significant says nothing", () => {
		const events = significanceEvents(
			EXPERIMENT,
			METRIC,
			made(["test", "control"]),
			made(["test"]),
		);
		expect(events.map((event) => (event.properties as Json).variant_key)).toEqual(["control"]);
	});

	for (const [goal, chance] of [
		["increase", "99%"],
		["decrease", "1%"],
	] as const) {
		it(`test_goal_direction_and_chance_to_win: ${goal}_goal`, () => {
			const events = significanceEvents(EXPERIMENT, { ...METRIC, goal }, made(["test"]), null);
			expect(events).toHaveLength(1);
			const properties = events[0]?.properties as Json;
			expect([properties.goal_direction, properties.chance_to_win]).toEqual([goal, chance]);
		});
	}

	// The stats layer produced each fixture. Its sums per sample give a different change than its
	// interval, because of CUPED (mean, funnel) or the denominator (ratio, retention).
	const kinds: Array<[string, Json, Json, string]> = [
		[
			"mean_with_cuped",
			{
				key: "control",
				number_of_samples: 1000,
				sum: 5000,
				sum_squares: 40000,
				covariate_sum: 4000,
				covariate_sum_squares: 30000,
				covariate_sum_product: 30000,
			},
			{
				key: "test",
				method: "frequentist",
				number_of_samples: 1000,
				sum: 6000,
				sum_squares: 50000,
				covariate_sum: 4400,
				covariate_sum_squares: 33000,
				covariate_sum_product: 35000,
				p_value: 1.4e-11,
				significant: true,
				confidence_interval: [0.1037, 0.1878],
			},
			"(+15%)",
		],
		[
			"funnel_with_cuped",
			{
				key: "control",
				number_of_samples: 1000,
				sum: 268,
				sum_squares: 268,
				step_counts: [500, 268],
				covariate_sum: 250,
				covariate_sum_squares: 250,
				covariate_sum_product: 150,
			},
			{
				key: "test",
				method: "bayesian",
				number_of_samples: 1000,
				sum: 331,
				sum_squares: 331,
				step_counts: [560, 331],
				covariate_sum: 290,
				covariate_sum_squares: 290,
				covariate_sum_product: 180,
				chance_to_win: 0.9969,
				significant: true,
				credible_interval: [0.0484, 0.2943],
			},
			"(+17%)",
		],
		[
			"ratio",
			{
				key: "control",
				number_of_samples: 1000,
				sum: 268,
				sum_squares: 400,
				denominator_sum: 1000,
				denominator_sum_squares: 1400,
				numerator_denominator_sum_product: 600,
			},
			{
				key: "test",
				method: "bayesian",
				number_of_samples: 1000,
				sum: 477,
				sum_squares: 700,
				denominator_sum: 1500,
				denominator_sum_squares: 2600,
				numerator_denominator_sum_product: 1100,
				chance_to_win: 0.9954,
				significant: true,
				credible_interval: [0.046, 0.3271],
			},
			"(+19%)",
		],
		[
			"retention",
			{
				key: "control",
				number_of_samples: 1000,
				sum: 200,
				sum_squares: 200,
				denominator_sum: 800,
				denominator_sum_squares: 800,
				numerator_denominator_sum_product: 200,
			},
			{
				key: "test",
				method: "frequentist",
				number_of_samples: 1000,
				sum: 260,
				sum_squares: 260,
				denominator_sum: 820,
				denominator_sum_squares: 820,
				numerator_denominator_sum_product: 260,
				p_value: 0.0082,
				significant: true,
				confidence_interval: [0.0696, 0.467],
			},
			"(+27%)",
		],
	];
	for (const [name, baseline, variant, change] of kinds) {
		it(`test_relative_change_matches_results_page_per_metric_kind: ${name}`, () => {
			const answer = { baseline, variant_results: [variant] } as unknown as ExperimentAnswer;
			const events = significanceEvents(EXPERIMENT, METRIC, answer, null);
			expect(events).toHaveLength(1);
			expect(((events[0] as Json).properties as Json).relative_change).toBe(change);
		});
	}

	for (const goal of ["increase", "decrease"] as const) {
		it(`test_missing_chance_to_win_reports_na: ${goal}`, () => {
			// Frequentist results have no chance to win; it must not be turned into a made-up 100%.
			const answer = made(["test"]);
			for (const one of answer.variant_results as unknown as Json[]) delete one.chance_to_win;
			const events = significanceEvents(EXPERIMENT, { ...METRIC, goal }, answer, null);
			expect(events).toHaveLength(1);
			expect(((events[0] as Json).properties as Json).chance_to_win).toBe("N/A");
		});
	}

	it("test_metric_name_fallback_to_event_name: an unnamed mean is named by its event", () => {
		const events = significanceEvents(
			EXPERIMENT,
			{
				...METRIC,
				uuid: "metric-456",
				metric: { type: "mean", source: { event: "purchase_completed" } },
			},
			made(["test"]),
			null,
		);
		expect(events).toHaveLength(1);
		expect(((events[0] as Json).properties as Json).metric_name).toBe("purchase_completed");
	});
});

// ---------------------------------------------------------------------------
// A day's run, in memory.

/** A Workflow's `step.do`: each step tried as its config says, every try logged. */
function stepsOf(log: string[] = []): PointSteps {
	return {
		async do<T>(
			name: string,
			config: { retries?: { limit: number } },
			run: () => Promise<T>,
		): Promise<T> {
			const tries = (config.retries?.limit ?? 0) + 1;
			let last: unknown;
			for (let i = 0; i < tries; i++) {
				log.push(name);
				try {
					return await run();
				} catch (error) {
					last = error;
				}
			}
			throw last;
		},
	};
}

/** A variant's sums, as an answer carries them, with what a point leaves behind. */
const variantOf = (key: string, n: number, sum: number): Json => ({
	key,
	number_of_samples: n,
	sum,
	sum_squares: sum,
	step_sessions: [[{ event_uuid: "u", person_id: "p", session_id: "s", timestamp: "t" }]],
});

/** An answer to an `experiment` question, as `ask` gives one: control's and test's. */
function answerOf(control: [number, number], test: [number, number]): Json {
	return {
		kind: "experiment",
		results: {
			baseline: variantOf("control", ...control),
			variant_results: [
				{
					...variantOf("test", ...test),
					method: "bayesian",
					chance_to_win: 0.9,
					significant: true,
				},
			],
		},
		meta: {},
	};
}

interface Kit extends PointsKit {
	asked: Json[];
	emitted: Array<{ event: string; properties: Json; uuid: string }>;
}

function kitOf(
	answer: (question: Json) => unknown = () => answerOf([100, 10], [100, 30]),
	zone = "UTC",
	// What each asking reads, as Basin reports it; and what a dry run prices it at, or null.
	reads = 1_000_000,
	price: number | null = 1_000_000,
): Kit {
	const asked: Json[] = [];
	const emitted: Kit["emitted"] = [];
	return {
		asked,
		emitted,
		ask: async (question, read) => {
			asked.push(question);
			read?.(reads);
			return answer(question);
		},
		price: async () => price,
		emit: async (event) => {
			emitted.push(event);
		},
		dailyBytes: 100_000_000_000,
		zone,
	};
}

/** An experiment made and launched at `start`, with these settings. */
async function launched(
	p: Project,
	start: string,
	body: Json = { metrics: [meanOf("purchase")] },
	key = "flag",
) {
	p.clock.now = Date.parse(start);
	const experiment = await p.create({ name: `Experiment ${key}`, feature_flag_key: key, ...body });
	const launch = await p.action(experiment.id, "launch");
	expect(launch.status, JSON.stringify(launch.body)).toBe(200);
	return experiment;
}

/** The experiment-days due now, started, as the flags object's alarm starts them. */
async function due(p: Project) {
	return (await p.flags.experiments({ op: "runs_due", now: p.clock.now, project: "test" })).due;
}

async function run(p: Project, params: PointParams, kit: Kit, log: string[] = []) {
	await runPoints(
		stepsOf(log),
		p.flags,
		kit,
		params,
		`instance-${params.experimentId}-${params.day}`,
		() => p.clock.now,
	);
}

/** A point's metric: an inline one's uuid, or the linked shared one's. */
const metricUuid = (experiment: Json, shared: boolean) =>
	(shared
		? (((experiment.saved_metrics as Json[])[0] as Json).metric as Json).uuid
		: ((experiment.metrics as Json[])[0] as Json).uuid) as string;

/** An experiment of a purchase mean, inline or shared, made at PostHog's start and ended at its end. */
async function ended(p: Project, shared: boolean) {
	let body: Json = { metrics: [meanOf("purchase")] };
	if (shared) {
		const metric = await p.call("POST", "/v0/experiment_saved_metrics", {
			name: "test saved metric",
			metric: meanOf("purchase"),
		});
		expect(metric.status, JSON.stringify(metric.body)).toBe(201);
		body = { saved_metrics: [{ id: metric.body.id, type: "primary" }] };
	}
	const experiment = await launched(p, "2020-01-01T00:00:00Z", body);
	p.clock.now = Date.parse("2020-01-05T00:00:00Z");
	expect((await p.action(experiment.id, "end")).status).toBe(200);
	p.clock.now = Date.parse("2020-01-10T12:00:00Z");
	return p.get(experiment.id);
}

describe("TestTemporalRecalcWarmsResponseCache", () => {
	for (const shared of [false, true]) {
		const which = shared ? "saved" : "regular";
		it(`test_${which}_metric_activity_pins_runner_to_stored_query_to: an ended experiment's last point is as of its end`, async () => {
			const p = project();
			const experiment = await ended(p, shared);
			const [day, ...rest] = await due(p);
			expect(rest).toEqual([]);
			expect(day).toMatchObject({
				experiment_id: experiment.id,
				day: "2020-01-05",
				as_of: Date.parse("2020-01-05T00:00:00Z"),
			});
			const kit = kitOf();
			await run(
				p,
				{
					project: "test",
					experimentId: experiment.id,
					day: "2020-01-05",
					as_of: day?.as_of as number,
				},
				kit,
			);
			expect(kit.asked).toHaveLength(1);
			expect(((kit.asked[0] as Json).window as Json).to).toBe("2020-01-05T00:00:00.000Z");
			const points = await p.flags.experiments({
				op: "points",
				id: experiment.id,
				metric: metricUuid(experiment, shared),
			});
			expect(points?.points.map((point) => [point.day, point.as_of, point.status])).toEqual([
				["2020-01-05", Date.parse("2020-01-05T00:00:00Z"), "completed"],
			]);
		});
	}

	for (const shared of [false, true]) {
		const which = shared ? "_for_saved_metric" : "";
		it.skipIf(!hasDuckDb())(
			`test_temporal_activity_warms_query_cache${which}: the end's point asks the results' question, which the cache then answers`,
			async () => {
				const events: Made[] = [];
				for (const variant of ["control", "test"]) {
					for (let i = 0; i < 5; i++) {
						const person = `user_${variant}_${i}`;
						events.push({
							person,
							event: "$feature_flag_called",
							at: "2020-01-02T12:00:00Z",
							properties: {
								"$feature/flag": variant,
								$feature_flag_response: variant,
								$feature_flag: "flag",
							},
						});
						events.push({
							person,
							event: "purchase",
							at: "2020-01-02T12:01:00Z",
							properties: { "$feature/flag": variant },
						});
					}
				}
				const { engine, done } = madeEngine(events);
				cleanups.push(done);
				const options = {
					engine,
					cache: new MemoryQueryCache(),
					build: { catalog: LOCAL_CATALOG, dialect: "duckdb" as const },
				};
				const p = project({ options });
				// PostHog's running experiment's daily point asks what `/query` asks, to now; a day's
				// point here is as of its end, so it is the end's point that the results then share.
				const experiment = await ended(p, shared);
				const [day] = await due(p);
				const kit = kitOf();
				kit.ask = async (question) =>
					askSaved(p.env, { ...options, flags: p.flags, now: () => p.clock.now }, question);
				await run(
					p,
					{
						project: "test",
						experimentId: experiment.id,
						day: "2020-01-05",
						as_of: day?.as_of as number,
					},
					kit,
				);
				const points = await p.flags.experiments({
					op: "points",
					id: experiment.id,
					metric: metricUuid(experiment, shared),
				});
				expect(points?.points.map((point) => point.status)).toEqual(["completed"]);
				const results = await p.call("GET", `/v0/experiments/${experiment.id}/results`);
				expect(results.status, JSON.stringify(results.body)).toBe(200);
				const [result] = results.body.results as Json[];
				expect(result?.error, JSON.stringify(result?.error)).toBeUndefined();
				expect((((result as Json).answer as Json).meta as Json).cached).toBe(true);
			},
		);
	}

	for (const shared of [false, true]) {
		const which = shared ? "saved" : "regular";
		it(`test_${which}_metric_activity_returns_permanent_failure_on_validation_error: a refusal is a failed point, asked once`, async () => {
			const p = project();
			const experiment = await ended(p, shared);
			const [day] = await due(p);
			const kit = kitOf(() => {
				throw new ApiError(400, {
					type: "validation_error",
					code: "invalid_value",
					detail: "compound expressions not supported",
				});
			});
			const log: string[] = [];
			await run(
				p,
				{
					project: "test",
					experimentId: experiment.id,
					day: "2020-01-05",
					as_of: day?.as_of as number,
				},
				kit,
				log,
			);
			const uuid = metricUuid(experiment, shared);
			// No other try would answer it.
			expect(log.filter((step) => step === `ask ${uuid}`)).toHaveLength(1);
			const points = await p.flags.experiments({ op: "points", id: experiment.id, metric: uuid });
			expect(points?.points.map((point) => [point.status, point.error])).toEqual([
				["failed", { code: "invalid_value", detail: "compound expressions not supported" }],
			]);
			// PostHog's error event is its own analytics; a failed point says nothing to destinations.
			expect(kit.emitted).toEqual([]);
		});
	}

	for (const shared of [false, true]) {
		const which = shared ? "saved" : "regular";
		it(`test_${which}_metric_activity_still_raises_transient_errors: tried three times, then a failed point`, async () => {
			const p = project();
			const experiment = await ended(p, shared);
			const [day] = await due(p);
			let tries = 0;
			const kit = kitOf(() => {
				tries++;
				throw new ApiError(502, {
					type: "server_error",
					code: "engine_failed",
					detail: "transient query failure",
				});
			});
			const params = {
				project: "test",
				experimentId: experiment.id,
				day: "2020-01-05",
				as_of: day?.as_of as number,
			};
			await run(p, params, kit);
			// PostHog's `TIMESERIES_METRIC_MAX_ATTEMPTS`.
			expect(tries).toBe(3);
			const uuid = metricUuid(experiment, shared);
			const points = await p.flags.experiments({ op: "points", id: experiment.id, metric: uuid });
			expect(points?.points.map((point) => [point.status, point.error?.code])).toEqual([
				["failed", "engine_failed"],
			]);
			// One that answers on its second try is a completed point.
			let second = 0;
			const flaky = kitOf(() => {
				second++;
				if (second === 1)
					throw new ApiError(429, {
						type: "throttled_error",
						code: "throttled",
						detail: "slow down",
					});
				return answerOf([100, 10], [100, 20]);
			});
			await run(p, params, flaky);
			expect(second).toBe(2);
			const after = await p.flags.experiments({ op: "points", id: experiment.id, metric: uuid });
			expect(after?.points.map((point) => point.status)).toEqual(["completed"]);
		});
	}
});

describe("TestRecalculationTimeFilter", () => {
	it("test_discovery_skips_metrics_that_cannot_be_scheduled: a day asks each metric, inline and shared; a legacy one is never kept", async () => {
		const p = project();
		const legacy = {
			kind: "ExperimentTrendsQuery",
			count_query: { kind: "TrendsQuery", series: [{ event: "test" }] },
		};
		// PostHog keeps a legacy metric and skips it when a day is asked; here it is refused when written.
		const savedLegacy = await p.call("POST", "/v0/experiment_saved_metrics", {
			name: "saved-legacy",
			metric: legacy,
		});
		expect(savedLegacy.status).toBe(400);
		const inlineLegacy = await p.call("POST", "/v0/experiments", {
			name: "Experiment legacy-metrics",
			feature_flag_key: "legacy-metrics",
			metrics: [meanOf("test", { uuid: "inline-mean" }), { ...legacy, uuid: "inline-legacy" }],
		});
		expect(inlineLegacy.status).toBe(400);
		const saved = await p.call("POST", "/v0/experiment_saved_metrics", {
			name: "saved-mean",
			metric: meanOf("test"),
		});
		expect(saved.status).toBe(201);
		const experiment = await launched(
			p,
			"2026-01-01T09:00:00Z",
			{
				metrics: [meanOf("test", { uuid: "inline-mean" })],
				saved_metrics: [{ id: saved.body.id }],
			},
			"legacy-metrics",
		);
		const plan = await p.flags.experiments({
			op: "point_plan",
			id: experiment.id,
			as_of: Date.parse("2026-01-02T00:00:00Z"),
		});
		expect(plan?.asks.map((ask) => ask.uuid)).toEqual([
			"inline-mean",
			(saved.body.metric as Json).uuid,
		]);
	});
});

describe("TestBackfillExperimentTimeseries", () => {
	it("test_backfill_processes_all_days_and_creates_correct_records: each of the project's days, as of its end", async () => {
		const started: Json[] = [];
		const p = project({
			store: new MemoryFlagStore(undefined, { zone: "America/New_York" }),
			env: { PROJECT_TIMEZONE: "America/New_York" },
			options: {
				experimentPoints: {
					start: async (_project, backfill) => void started.push(backfill as unknown as Json),
				},
			},
		});
		const experiment = await launched(p, "2024-12-25T10:00:00Z", {
			metrics: [meanOf("test_event", { uuid: "test-metric-uuid" })],
		});
		p.clock.now = Date.parse("2024-12-27T10:00:00Z");
		expect((await p.action(experiment.id, "end")).status).toBe(200);
		p.clock.now = Date.parse("2025-01-02T00:00:00Z");
		const asked = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "test-metric-uuid",
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		const backfill = asked.body.backfill as Json;
		expect([backfill.from, backfill.to, backfill.status]).toEqual([
			"2024-12-25",
			"2024-12-27",
			"pending",
		]);
		expect(started.map((one) => one.id)).toEqual([backfill.id]);
		const kit = kitOf(() => answerOf([100, 1000], [110, 1100]), "America/New_York");
		await runPoints(
			stepsOf(),
			p.flags,
			kit,
			{
				project: "test",
				experimentId: experiment.id,
				day: "2024-12-25",
				as_of: 0,
				backfill: backfill.id as string,
			},
			"backfill",
			() => p.clock.now,
		);
		const points = await p.flags.experiments({
			op: "points",
			id: experiment.id,
			metric: "test-metric-uuid",
		});
		// New York is UTC-5 in December, so each day ends at 05:00 UTC.
		expect(
			points?.points.map((point) => [point.day, new Date(point.as_of).toISOString(), point.status]),
		).toEqual([
			["2024-12-25", "2024-12-26T05:00:00.000Z", "completed"],
			["2024-12-26", "2024-12-27T05:00:00.000Z", "completed"],
			["2024-12-27", "2024-12-28T05:00:00.000Z", "completed"],
		]);
		// Each asked from the start: to its day's end, the last to the experiment's end.
		expect(kit.asked.map((question) => question.window)).toEqual([
			{ from: "2024-12-25T10:00:00.000Z", to: "2024-12-26T04:59:59.999Z" },
			{ from: "2024-12-25T10:00:00.000Z", to: "2024-12-27T04:59:59.999Z" },
			{ from: "2024-12-25T10:00:00.000Z", to: "2024-12-27T10:00:00.000Z" },
		]);
		const read = await p.call(
			"GET",
			`/v0/experiments/${experiment.id}/timeseries?metric=test-metric-uuid`,
		);
		expect(read.body.status).toBe("completed");
		expect(read.body.backfill).toMatchObject({ status: "completed", last_day: "2024-12-27" });
		// A backfill's points notify nobody, as PostHog's backfill does not.
		expect(kit.emitted).toEqual([]);
	});

	it("test_backfill_until_caps_running_experiment_at_given_date: a running experiment's last day is the day it is asked, as of then", async () => {
		const p = project({ options: { experimentPoints: { start: async () => undefined } } });
		const experiment = await launched(p, "2024-10-25T10:00:00Z", {
			metrics: [meanOf("test_event", { uuid: "test-metric-uuid" })],
		});
		// PostHog's `backfill_until`, its demo's simulated clock: here the day it is asked.
		p.clock.now = Date.parse("2024-10-27T15:00:00Z");
		const asked = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "test-metric-uuid",
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		const backfill = asked.body.backfill as Json;
		expect([backfill.from, backfill.to]).toEqual(["2024-10-25", "2024-10-27"]);
		await runPoints(
			stepsOf(),
			p.flags,
			kitOf(() => answerOf([100, 1000], [100, 1000])),
			{
				project: "test",
				experimentId: experiment.id,
				day: "2024-10-25",
				as_of: 0,
				backfill: backfill.id as string,
			},
			"backfill",
			() => p.clock.now,
		);
		const points = await p.flags.experiments({
			op: "points",
			id: experiment.id,
			metric: "test-metric-uuid",
		});
		expect(points?.points.map((point) => point.day)).toEqual([
			"2024-10-25",
			"2024-10-26",
			"2024-10-27",
		]);
		// Today's as of now.
		expect(points?.points.at(-1)?.as_of).toBe(Date.parse("2024-10-27T15:00:00Z"));
		expect(points?.backfill).toMatchObject({ status: "completed", last_day: "2024-10-27" });
	});
});

// ---------------------------------------------------------------------------
// The service's timeseries cases: `GET …/timeseries` and `POST …/timeseries/backfill`.

/** PostHog's experiment of two days from yesterday's midnight to today's: made with its dates. */
async function twoDays(p: Project, name: string, key: string) {
	return p.create({
		name,
		feature_flag_key: key,
		metrics: [meanOf("e", { uuid: "m1" })],
		start_date: "2026-03-09T00:00:00Z",
		end_date: "2026-03-10T00:00:00Z",
	});
}

describe("TestExperimentService timeseries", () => {
	it("test_get_timeseries_results_no_start_date_raises: a draft has no days", async () => {
		const p = project();
		const experiment = await p.create({
			name: "No Start",
			feature_flag_key: "ts-no-start",
			metrics: [meanOf("e", { uuid: "m1" })],
		});
		const read = await p.call("GET", `/v0/experiments/${experiment.id}/timeseries?metric=m1`);
		expect(read.status).toBe(400);
		expect(read.body.detail).toContain("not been started");
	});

	it("test_get_timeseries_results_pending_when_no_records: every day from the start's to the end's, none computed", async () => {
		const p = project({ now: "2026-03-10T12:00:00Z" });
		const experiment = await p.create({
			name: "Pending",
			feature_flag_key: "ts-pending",
			metrics: [meanOf("e", { uuid: "m1" })],
			start_date: "2026-03-08T12:00:00Z",
			end_date: "2026-03-10T12:00:00Z",
		});
		const read = await p.call("GET", `/v0/experiments/${experiment.id}/timeseries?metric=m1`);
		expect(read.status, JSON.stringify(read.body)).toBe(200);
		expect([read.body.status, read.body.metric, (read.body.days as Json[]).length]).toEqual([
			"pending",
			"m1",
			3,
		]);
	});

	it("test_get_timeseries_results_completed: a point each day is completed, and says when", async () => {
		const p = project({ now: "2026-03-10T12:00:00Z" });
		const experiment = await twoDays(p, "Completed", "ts-completed");
		const kit = kitOf();
		// Each day as of its end; the second's, the experiment's end, is its own midnight.
		const [end] = await due(p);
		expect(end).toMatchObject({ day: "2026-03-10", as_of: Date.parse("2026-03-10T00:00:00Z") });
		await run(
			p,
			{
				project: "test",
				experimentId: experiment.id,
				day: "2026-03-09",
				as_of: Date.parse("2026-03-10T00:00:00Z"),
			},
			kit,
		);
		await run(
			p,
			{
				project: "test",
				experimentId: experiment.id,
				day: "2026-03-10",
				as_of: end?.as_of as number,
			},
			kit,
		);
		const read = await p.call("GET", `/v0/experiments/${experiment.id}/timeseries?metric=m1`);
		expect(read.body.status).toBe("completed");
		expect(read.body.computed_at).toBe("2026-03-10T12:00:00Z");
	});

	it("test_get_timeseries_results_strips_step_sessions_and_emits_formatted_results: a day's statistics, worked out from its sums as read", async () => {
		const p = project({ now: "2026-03-10T12:00:00Z" });
		const experiment = await twoDays(p, "Strip", "ts-strip");
		await run(
			p,
			{
				project: "test",
				experimentId: experiment.id,
				day: "2026-03-09",
				as_of: Date.parse("2026-03-10T00:00:00Z"),
			},
			kitOf(() => answerOf([100, 5], [110, 8])),
		);
		const read = await p.call("GET", `/v0/experiments/${experiment.id}/timeseries?metric=m1`);
		const days = read.body.days as Json[];
		const answer = days[0]?.answer as Json;
		expect((answer.baseline as Json).key).toBe("control");
		expect((answer.variant_results as Json[])[0]).toMatchObject({
			key: "test",
			method: "bayesian",
			number_of_samples: 110,
		});
		// A point keeps sums, never sessions: none to strip when read. PostHog's text summary is
		// its AI's, not built here.
		for (const day of days) expect(JSON.stringify(day)).not.toContain("step_sessions");
		const kept = await p.flags.experiments({ op: "points", id: experiment.id, metric: "m1" });
		expect(JSON.stringify(kept?.points)).not.toContain("step_sessions");
	});

	it("test_request_timeseries_recalculation: a backfill asked, pending", async () => {
		const p = project({ options: { experimentPoints: { start: async () => undefined } } });
		const experiment = await p.create({
			name: "Recalc",
			feature_flag_key: "ts-recalc",
			metrics: [meanOf("e", { uuid: "m1" })],
			start_date: "2026-01-01T00:00:00Z",
		});
		const asked = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "m1",
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body.backfill).toMatchObject({ status: "pending" });
		const read = await p.call("GET", `/v0/experiments/${experiment.id}/timeseries?metric=m1`);
		expect((read.body.backfill as Json).id).toBe((asked.body.backfill as Json).id);
	});

	it("test_request_timeseries_recalculation_idempotent: the active one, again, 200", async () => {
		const p = project({ options: { experimentPoints: { start: async () => undefined } } });
		const experiment = await p.create({
			name: "Idempotent",
			feature_flag_key: "ts-idempotent",
			metrics: [meanOf("e", { uuid: "m1" })],
			start_date: "2026-01-01T00:00:00Z",
		});
		const first = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "m1",
		});
		const second = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "m1",
		});
		expect([first.status, second.status]).toEqual([202, 200]);
		expect((second.body.backfill as Json).id).toBe((first.body.backfill as Json).id);
	});

	it("test_request_timeseries_recalculation_not_started_raises: a draft has no days to ask", async () => {
		const p = project({ options: { experimentPoints: { start: async () => undefined } } });
		const experiment = await p.create({
			name: "Not Started",
			feature_flag_key: "ts-not-started",
			metrics: [meanOf("e", { uuid: "m1" })],
		});
		const asked = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "m1",
		});
		expect(asked.status).toBe(400);
		expect(asked.body.detail).toContain("hasn't started");
	});

	it("test_request_timeseries_recalculation_deletes_old_results: its metric's points dropped", async () => {
		const p = project({
			now: "2026-03-10T12:00:00Z",
			options: { experimentPoints: { start: async () => undefined } },
		});
		const experiment = await twoDays(p, "Delete Old", "ts-delete-old");
		await run(
			p,
			{
				project: "test",
				experimentId: experiment.id,
				day: "2026-03-09",
				as_of: Date.parse("2026-03-10T00:00:00Z"),
			},
			kitOf(),
		);
		expect(
			(await p.flags.experiments({ op: "points", id: experiment.id, metric: "m1" }))?.points,
		).toHaveLength(1);
		const asked = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "m1",
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(
			(await p.flags.experiments({ op: "points", id: experiment.id, metric: "m1" }))?.points,
		).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// This API's own.

describe("the alarm's schedule of points", () => {
	it("a running experiment's day is due 15 minutes after it ends, as of its end, and started once", async () => {
		const p = project();
		const experiment = await launched(p, "2026-03-01T09:00:00Z");
		p.clock.now = Date.parse("2026-03-02T00:14:00Z");
		const early = await p.flags.experiments({ op: "runs_due", now: p.clock.now, project: "test" });
		expect(early).toEqual({ due: [], next: Date.parse("2026-03-02T00:15:00Z") });
		p.clock.now = Date.parse("2026-03-02T00:15:00Z");
		// Asking when the next is due, as the alarm is set, starts nothing.
		expect(await p.flags.experiments({ op: "points_next", now: p.clock.now })).toBe(p.clock.now);
		const now = await p.flags.experiments({ op: "runs_due", now: p.clock.now, project: "test" });
		expect(now.due).toEqual([
			{
				instance: expect.stringMatching(
					new RegExp(`^xp-[0-9a-f]{16}-${experiment.id}-2026-03-01-[0-9a-f]{8}$`),
				),
				experiment_id: experiment.id,
				day: "2026-03-01",
				as_of: Date.parse("2026-03-02T00:00:00Z"),
			},
		]);
		// Today's is next, at its end.
		expect(now.next).toBe(Date.parse("2026-03-03T00:15:00Z"));
		expect(await due(p)).toEqual([]);
		expect(await p.flags.experiments({ op: "points_next", now: p.clock.now })).toBe(
			Date.parse("2026-03-03T00:15:00Z"),
		);
		// One whose instance would not start is due again.
		expect(
			await p.flags.experiments({ op: "run_failed", id: experiment.id, day: "2026-03-01" }),
		).toBe(true);
		expect((await due(p)).map((one) => one.day)).toEqual(["2026-03-01"]);
	});

	it("days are the project's: New York's ends at 05:00 UTC in winter", async () => {
		const p = project({
			store: new MemoryFlagStore(undefined, { zone: "America/New_York" }),
			env: { PROJECT_TIMEZONE: "America/New_York" },
		});
		await launched(p, "2026-01-10T15:00:00Z");
		p.clock.now = Date.parse("2026-01-11T05:14:00Z");
		expect(await due(p)).toEqual([]);
		p.clock.now = Date.parse("2026-01-11T05:15:00Z");
		expect((await due(p)).map((one) => [one.day, new Date(one.as_of).toISOString()])).toEqual([
			["2026-01-10", "2026-01-11T05:00:00.000Z"],
		]);
	});

	it("an ended experiment's last point is as of its end; drafts, the deleted, the metricless and the 60 days' old have none", async () => {
		const p = project();
		const stopped = await launched(
			p,
			"2026-03-01T09:00:00Z",
			{ metrics: [meanOf("a")] },
			"stopped",
		);
		await launched(p, "2026-03-01T09:00:00Z", { metrics: [] }, "metricless");
		const gone = await launched(p, "2026-03-01T09:00:00Z", { metrics: [meanOf("a")] }, "gone");
		expect((await p.patch(gone.id, { deleted: true })).status).toBe(200);
		await p.create({ name: "Draft", feature_flag_key: "draft", metrics: [meanOf("a")] });
		p.clock.now = Date.parse("2026-03-03T12:00:00Z");
		expect((await p.action(stopped.id, "end")).status).toBe(200);
		p.clock.now = Date.parse("2026-03-03T12:14:00Z");
		const early = await p.flags.experiments({ op: "runs_due", now: p.clock.now, project: "test" });
		expect(early).toEqual({ due: [], next: Date.parse("2026-03-03T12:15:00Z") });
		p.clock.now = Date.parse("2026-03-03T12:15:00Z");
		expect((await due(p)).map((one) => [one.experiment_id, one.day, one.as_of])).toEqual([
			[stopped.id, "2026-03-03", Date.parse("2026-03-03T12:00:00Z")],
		]);
		// Nothing more for it, ever.
		p.clock.now = Date.parse("2026-03-09T00:15:00Z");
		expect(await due(p)).toEqual([]);

		// PostHog's `EXPERIMENT_RECALCULATION_MAX_AGE_DAYS`: 60 days after its start, no more.
		const q = project();
		await launched(q, "2026-01-01T00:00:00Z");
		q.clock.now = Date.parse("2026-03-01T00:15:00Z");
		expect((await due(q)).map((one) => one.day)).toEqual(["2026-02-28"]);
		q.clock.now = Date.parse("2026-03-03T00:15:00Z");
		expect(await due(q)).toEqual([]);
	});
});

describe("points as read", () => {
	it("restates every day's statistics with the experiment's settings now: a point keeps sums", async () => {
		const p = project({ now: "2026-03-10T12:00:00Z" });
		const experiment = await twoDays(p, "Restated", "restated");
		await run(
			p,
			{
				project: "test",
				experimentId: experiment.id,
				day: "2026-03-09",
				as_of: Date.parse("2026-03-10T00:00:00Z"),
			},
			kitOf(() => answerOf([100, 5], [110, 8])),
		);
		const before = await p.call("GET", `/v0/experiments/${experiment.id}/timeseries?metric=m1`);
		const variantOn = (read: typeof before) =>
			(
				(((read.body.days as Json[])[0] as Json).answer as Json).variant_results as Json[]
			)[0] as Json;
		expect(variantOn(before)).toMatchObject({ method: "bayesian" });
		expect(variantOn(before).p_value).toBeUndefined();
		const changed = await p.patch(experiment.id, { stats: { method: "frequentist" } });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const after = await p.call("GET", `/v0/experiments/${experiment.id}/timeseries?metric=m1`);
		// The same point, its statistics frequentist now.
		expect(after.body.computed_at).toBe(before.body.computed_at);
		expect(variantOn(after)).toMatchObject({ method: "frequentist", number_of_samples: 110 });
		expect(typeof variantOn(after).p_value).toBe("number");
	});

	it("drops a metric's points when its question changes: a shared metric's edit, the experiment's reset", async () => {
		const p = project({ now: "2026-03-10T12:00:00Z" });
		const metric = await p.call("POST", "/v0/experiment_saved_metrics", {
			name: "Shared",
			metric: meanOf("e"),
		});
		const shared = metric.body as Json;
		const uuid = (shared.metric as Json).uuid as string;
		const experiment = await p.create({
			name: "Dropped",
			feature_flag_key: "dropped",
			saved_metrics: [{ id: shared.id }],
			metrics: [meanOf("e", { uuid: "m1" })],
			start_date: "2026-03-09T00:00:00Z",
			end_date: "2026-03-10T00:00:00Z",
		});
		const day = {
			project: "test",
			experimentId: experiment.id,
			day: "2026-03-09",
			as_of: Date.parse("2026-03-10T00:00:00Z"),
		};
		await run(p, day, kitOf());
		const kept = async (metricUuid: string) =>
			(await p.flags.experiments({ op: "points", id: experiment.id, metric: metricUuid }))?.points
				.length;
		expect([await kept(uuid), await kept("m1")]).toEqual([1, 1]);
		// A rename asks nothing new: its points stand.
		expect(
			(await p.call("PATCH", `/v0/experiment_saved_metrics/${shared.id}`, { name: "Renamed" }))
				.status,
		).toBe(200);
		expect(await kept(uuid)).toBe(1);
		// Another event is another question: its points go, the inline metric's stay.
		const edited = await p.call("PATCH", `/v0/experiment_saved_metrics/${shared.id}`, {
			metric: meanOf("other"),
		});
		expect(edited.status, JSON.stringify(edited.body)).toBe(200);
		expect([await kept(uuid), await kept("m1")]).toEqual([0, 1]);
		// Dropped, not kept aside: the question back as it was finds none.
		const back = await p.call("PATCH", `/v0/experiment_saved_metrics/${shared.id}`, {
			metric: meanOf("e"),
		});
		expect(back.status, JSON.stringify(back.body)).toBe(200);
		expect(await kept(uuid)).toBe(0);
		// Reset, it is a draft again, whose questions are none.
		expect((await p.action(experiment.id, "reset")).status).toBe(200);
		const points = await p.flags.experiments({ op: "points", id: experiment.id, metric: "m1" });
		expect([points?.fingerprint, points?.points]).toEqual([null, []]);
	});

	it("drops the points from a variant's cut or restore on, keeping the days before (§5.45)", async () => {
		const p = project({ now: "2026-03-01T09:00:00Z" });
		const experiment = await p.create({
			name: "Cut",
			feature_flag_key: "cut",
			variants: [
				{ key: "control", rollout_percentage: 34 },
				{ key: "b", rollout_percentage: 33 },
				{ key: "c", rollout_percentage: 33 },
			],
			metrics: [meanOf("e", { uuid: "m1" })],
		});
		expect((await p.action(experiment.id, "launch")).status).toBe(200);
		const days = ["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04"];
		const runDays = async (list: readonly string[]) => {
			for (const day of list) {
				const as_of = Date.parse(`${day}T00:00:00Z`) + 86_400_000;
				await run(p, { project: "test", experimentId: experiment.id, day, as_of }, kitOf());
			}
		};
		const kept = async () =>
			(await p.flags.experiments({ op: "points", id: experiment.id, metric: "m1" }))?.points.map(
				(point) => point.day,
			);
		p.clock.now = Date.parse("2026-03-05T01:00:00Z");
		await runDays(days);
		expect(await kept()).toEqual(days);
		// Cut on the 3rd: its window ends then, so the 3rd on are taken again, the 1st and 2nd kept.
		const cut = await p.flags.experiments({
			op: "lifecycle",
			id: experiment.id,
			change: { action: "cut_variants", variant_keys: ["b"], reason: "r" },
			now: Date.parse("2026-03-03T10:00:00Z"),
		});
		expect(cut && "refused" in cut ? cut.refused : null).toBeNull();
		expect(await kept()).toEqual(["2026-03-01", "2026-03-02"]);
		await runDays(days.slice(2));
		// Restored on the 4th: the 4th on alone.
		const restored = await p.flags.experiments({
			op: "lifecycle",
			id: experiment.id,
			change: { action: "restore_variants", variant_keys: ["b"], by: "admin" },
			now: Date.parse("2026-03-04T10:00:00Z"),
		});
		expect(restored && "refused" in restored ? restored.refused : null).toBeNull();
		expect(await kept()).toEqual(days.slice(0, 3));
	});

	it("notifies a variant newly significant once, by an event of its own uuid whatever the try", async () => {
		const p = project({ now: "2026-03-01T09:00:00Z" });
		const experiment = await launched(p, "2026-03-01T09:00:00Z", {
			metrics: [meanOf("e", { uuid: "m1" })],
		});
		const first = {
			project: "test",
			experimentId: experiment.id,
			day: "2026-03-01",
			as_of: Date.parse("2026-03-02T00:00:00Z"),
		};
		const second = { ...first, day: "2026-03-02", as_of: Date.parse("2026-03-03T00:00:00Z") };
		const level = kitOf(() => answerOf([1000, 268], [1000, 270]));
		await run(p, first, level);
		expect(level.emitted).toEqual([]);
		const lift = kitOf(() => answerOf([1000, 268], [1000, 477]));
		const log: string[] = [];
		await run(p, second, lift, log);
		expect(log).toContain("notify m1");
		expect(lift.emitted).toHaveLength(1);
		expect(lift.emitted[0]).toMatchObject({
			event: "$experiment_metric_significant",
			properties: {
				experiment_id: experiment.id,
				metric_uuid: "m1",
				variant_key: "test",
				experiment_url: `/v0/experiments/${experiment.id}`,
			},
			uuid: expect.stringMatching(
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
			),
		});
		// The same day again: the same event, so a destination hears it once.
		const again = kitOf(() => answerOf([1000, 268], [1000, 477]));
		await run(p, second, again);
		expect(again.emitted.map((event) => event.uuid)).toEqual([lift.emitted[0]?.uuid]);
	});
});

/** A table's files as its manifests list them, for pricing a dry run, as the API's own pricing tests give them. */
const FILES = {
	snapshot_id: "1",
	files: [
		{
			content: 0 as const,
			file_size: 50_000_000,
			record_count: 1_000_000,
			ingest: { min: Date.parse("2026-02-01T00:00:00Z"), max: Date.parse("2026-03-30T00:00:00Z") },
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

describe("a backfill's price and the points' budget", () => {
	/** A project whose questions are priced from manifests, and never asked. */
	const priced = (env: Json = {}) => {
		const started: Json[] = [];
		const p = project({
			now: "2026-03-10T12:00:00Z",
			env,
			options: {
				engine: {
					run: async () => {
						throw new Error("a dry run asks nothing");
					},
				},
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				tableFiles: async () => FILES,
				experimentPoints: {
					start: async (_project, backfill) => void started.push(backfill as unknown as Json),
				},
			},
		});
		return Object.assign(p, { started });
	};

	it("prices every day dry, keeps the estimate, and holds it to the token's hour", async () => {
		const p = priced();
		const experiment = await twoDays(p, "Priced", "priced");
		const dry = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "m1",
			dry_run: true,
		});
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		const estimate = dry.body.estimate as { bytes: number; days: number };
		expect(dry.body.backfill).toBeNull();
		expect(estimate.days).toBe(2);
		expect(estimate.bytes).toBeGreaterThan(0);
		expect(p.started).toEqual([]);
		const made = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "m1",
		});
		expect(made.status, JSON.stringify(made.body)).toBe(202);
		expect((made.body.backfill as Json).estimate_bytes).toBe(estimate.bytes);

		const tight = priced({ TOKEN_HOURLY_BYTES: String(estimate.bytes - 1) });
		const other = await twoDays(tight, "Tight", "tight");
		const refused = await tight.call("POST", `/v0/experiments/${other.id}/timeseries/backfill`, {
			metric: "m1",
		});
		expect([refused.status, refused.body.code]).toEqual([429, "hourly_budget"]);
		expect(tight.started).toEqual([]);
	});

	it("unpriced where questions cannot be priced: no manifests, no estimate, still run", async () => {
		const p = project({
			now: "2026-03-10T12:00:00Z",
			options: { experimentPoints: { start: async () => undefined } },
		});
		const experiment = await twoDays(p, "Unpriced", "unpriced");
		const dry = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "m1",
			dry_run: true,
		});
		expect([dry.status, dry.body.estimate]).toEqual([200, { bytes: null, days: 2 }]);
	});

	it("needs the Workflow: without `EXPERIMENT_POINTS`, 404 not_configured", async () => {
		const p = project({ now: "2026-03-10T12:00:00Z" });
		const experiment = await twoDays(p, "Unbound", "unbound");
		const asked = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "m1",
		});
		expect([asked.status, asked.body.code]).toEqual([404, "not_configured"]);
	});

	it("holds a day's points to `EXPERIMENT_DAILY_BYTES`: one over it is a failed point, over_budget", async () => {
		const p = project({ now: "2026-03-10T12:00:00Z" });
		const experiment = await p.create({
			name: "Budget",
			feature_flag_key: "budget",
			metrics: [meanOf("a", { uuid: "first" }), meanOf("b", { uuid: "second" })],
			start_date: "2026-03-09T00:00:00Z",
			end_date: "2026-03-10T00:00:00Z",
		});
		const kit = { ...kitOf(), dailyBytes: 1_500_000 };
		await run(
			p,
			{
				project: "test",
				experimentId: experiment.id,
				day: "2026-03-09",
				as_of: Date.parse("2026-03-10T00:00:00Z"),
			},
			kit,
		);
		const status = async (uuid: string) =>
			(await p.flags.experiments({ op: "points", id: experiment.id, metric: uuid }))?.points.map(
				(point) => [point.status, point.error?.code ?? null],
			);
		expect(await status("first")).toEqual([["completed", null]]);
		expect(await status("second")).toEqual([["failed", "over_budget"]]);
		// The first was asked; the second, over, was not.
		expect(kit.asked).toHaveLength(1);
	});

	it("charges the day what Basin reports a point read, in place of its estimate", async () => {
		const p = project({ now: "2026-03-10T12:00:00Z" });
		const experiment = await p.create({
			name: "Settled",
			feature_flag_key: "settled",
			metrics: [meanOf("a", { uuid: "first" }), meanOf("b", { uuid: "second" })],
			start_date: "2026-03-09T00:00:00Z",
			end_date: "2026-03-10T00:00:00Z",
		});
		// Priced at 1 MB each, read 200 KB each: both fit 1.5 MB once the first is settled.
		const kit = { ...kitOf(undefined, "UTC", 200_000), dailyBytes: 1_500_000 };
		await run(
			p,
			{
				project: "test",
				experimentId: experiment.id,
				day: "2026-03-09",
				as_of: Date.parse("2026-03-10T00:00:00Z"),
			},
			kit,
		);
		const statuses = await Promise.all(
			["first", "second"].map(
				async (uuid) =>
					(await p.flags.experiments({ op: "points", id: experiment.id, metric: uuid }))?.points[0]
						?.status,
			),
		);
		expect(statuses).toEqual(["completed", "completed"]);
		const day = new Date(p.clock.now).toISOString().slice(0, 10);
		expect((await p.flags.experiments({ op: "point_settle", day, bytes: 0 })).spent).toBe(400_000);
	});

	it("admits an unpriced point only while the day has room, and charges it what it read", async () => {
		const p = project({ now: "2026-03-10T12:00:00Z" });
		const experiment = await p.create({
			name: "Unpriced day",
			feature_flag_key: "unpriced-day",
			metrics: [meanOf("a", { uuid: "first" }), meanOf("b", { uuid: "second" })],
			start_date: "2026-03-09T00:00:00Z",
			end_date: "2026-03-10T00:00:00Z",
		});
		// The catalog cannot price them: each reads 2 MB, past the day's 1.5 MB on its own.
		const kit = { ...kitOf(undefined, "UTC", 2_000_000, null), dailyBytes: 1_500_000 };
		await run(
			p,
			{
				project: "test",
				experimentId: experiment.id,
				day: "2026-03-09",
				as_of: Date.parse("2026-03-10T00:00:00Z"),
			},
			kit,
		);
		const errors = await Promise.all(
			["first", "second"].map(
				async (uuid) =>
					(await p.flags.experiments({ op: "points", id: experiment.id, metric: uuid }))?.points[0]
						?.error?.code ?? null,
			),
		);
		expect(errors).toEqual([null, "over_budget"]);
		expect(kit.asked).toHaveLength(1);
	});

	it("stops a backfill whose metric changed, and a finished one starts nothing again", async () => {
		const p = project({
			now: "2026-03-10T12:00:00Z",
			options: { experimentPoints: { start: async () => undefined } },
		});
		const experiment = await twoDays(p, "Changed", "changed");
		const asked = await p.call("POST", `/v0/experiments/${experiment.id}/timeseries/backfill`, {
			metric: "m1",
		});
		const id = (asked.body.backfill as Json).id as string;
		const changed = await p.patch(experiment.id, { metrics: [meanOf("other", { uuid: "m1" })] });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const read = await p.flags.experiments({ op: "points", id: experiment.id, metric: "m1" });
		expect(read?.backfill).toMatchObject({
			id,
			status: "failed",
			error: "The metric changed since this backfill started: its points were dropped.",
		});
		const kit = kitOf();
		await runPoints(
			stepsOf(),
			p.flags,
			kit,
			{ project: "test", experimentId: experiment.id, day: "2026-03-09", as_of: 0, backfill: id },
			"backfill",
			() => p.clock.now,
		);
		expect(kit.asked).toEqual([]);
		expect(
			(await p.flags.experiments({ op: "points", id: experiment.id, metric: "m1" }))?.backfill,
		).toMatchObject({
			status: "failed",
		});
	});
});

describe("experiments on another service's flag", () => {
	it("keeps no flag: launch and end set its dates only; pause, resume and ship are another service's", async () => {
		const p = project({ now: "2026-03-01T09:00:00Z" });
		const experiment = await p.create({
			name: "Flagship",
			feature_flag_key: "flagship-checkout",
			external: true,
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "test", rollout_percentage: 50 },
			],
			metrics: [meanOf("purchase", { uuid: "m1" })],
		});
		expect([experiment.feature_flag, experiment.external]).toEqual([null, true]);
		expect((await p.call("GET", "/v0/flags/flagship-checkout")).status).toBe(404);
		const launch = await p.action(experiment.id, "launch");
		expect([launch.status, launch.body.start_date]).toEqual([200, "2026-03-01T09:00:00Z"]);
		expect((await p.call("GET", "/v0/flags/flagship-checkout")).status).toBe(404);
		for (const [action, body] of [
			["pause", {}],
			["resume", {}],
			["ship_variant", { variant_key: "test" }],
		] as const) {
			const refused = await p.action(experiment.id, action, body);
			expect(refused.status, action).toBe(409);
			expect(refused.body.detail).toMatch(
				/^This experiment's flag is another service's, which this server does not keep/,
			);
		}
		// Its points ask the question of its variants, as `@plovent/openfeature` reports them.
		const plan = await p.flags.experiments({
			op: "point_plan",
			id: experiment.id,
			as_of: Date.parse("2026-03-02T00:00:00Z"),
		});
		expect(plan?.asks[0]?.question).toMatchObject({
			flag: "flagship-checkout",
			external: true,
			variants: ["control", "test"],
		});
		p.clock.now = Date.parse("2026-03-05T09:00:00Z");
		const end = await p.action(experiment.id, "end");
		expect([end.status, end.body.end_date]).toEqual([200, "2026-03-05T09:00:00Z"]);
		expect((await p.call("GET", "/v0/flags/flagship-checkout")).status).toBe(404);
	});
});

describe("a day's point past what one row holds", () => {
	it("is kept failed, `limit_exceeded`, where its breakdowns' values would pass its row", async () => {
		const p = project({ now: "2024-01-01T00:00:00Z" });
		const experiment = await p.create({
			name: "Long values",
			feature_flag_key: "long-values",
			metrics: [meanOf("$pageview", { uuid: "metric-long", goal: "increase" })],
		});
		expect((await p.action(experiment.id, "launch")).status).toBe(200);
		const plan = await p.flags.experiments({
			op: "point_plan",
			id: experiment.id,
			as_of: Date.parse("2024-01-10T00:00:00Z"),
		});
		const record = (sums: PointSums) =>
			p.flags.experiments({
				op: "point_record",
				id: experiment.id,
				metric: "metric-long",
				fingerprint: plan?.asks[0]?.fingerprint as string,
				day: "2024-01-09",
				as_of: Date.parse("2024-01-10T00:00:00Z"),
				sums,
				error: null,
				bytes: 0,
				now: Date.parse("2024-01-10T00:15:00Z"),
			});
		// 25 combinations, as many as a point keeps, each value 100,000 characters: 5 MB.
		const rows = Array.from({ length: 25 }, (_, i) => `${i}`.padEnd(100_000, "v")).flatMap(
			(value) =>
				["control", "test"].map((key) => ({
					breakdown: [value],
					sums: { key, number_of_samples: 10, sum: 5, sum_squares: 5 },
				})),
		);
		const huge = {
			kind: { kind: "mean" },
			keys: ["control", "test"],
			rows,
		} as unknown as PointSums;
		expect(await record(huge)).toEqual({ recorded: true, events: [] });
		const kept = await p.flags.experiments({
			op: "points",
			id: experiment.id,
			metric: "metric-long",
		});
		expect(kept?.points).toMatchObject([
			{
				day: "2024-01-09",
				status: "failed",
				sums: null,
				error: {
					code: "limit_exceeded",
					detail: expect.stringContaining("A day's point holds at most"),
				},
			},
		]);
		// One that fits is kept as it came, completed.
		const fits = {
			...huge,
			rows: rows.map((row) => ({ ...row, breakdown: [row.breakdown[0]?.slice(0, 10) ?? ""] })),
		};
		expect((await record(fits)).recorded).toBe(true);
		const again = await p.flags.experiments({
			op: "points",
			id: experiment.id,
			metric: "metric-long",
		});
		expect(again?.points).toMatchObject([{ status: "completed", error: null }]);
	});
});
