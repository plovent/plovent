/**
 * AI evaluations' results' SQL (API.md §5.43) as Basin SQL takes it, and run
 * in DataFusion, its engine, over the rows DuckDB answers from, with the
 * same answers. PostHog's own cases are the API's
 * (`packages/api/src/aievaluations.node.test.ts`); this holds the two
 * engines to each other, and the pass rules as the SQL writes them to
 * PostHog's own in TypeScript: `numericScorePasses` and
 * `categoricalResultPasses` from
 * products/ai_observability/frontend/evaluations/constants.ts at
 * 019dfc5109 (MIT, (c) PostHog Inc.), copied below as the oracle.
 */

import { afterAll, describe, expect, it } from "vitest";
import {
	aiEvaluationRunsQuery,
	aiEvaluationSummaryQuery,
	type AiEvaluationsScope,
	aiSentimentQuery,
	type EvaluationRule,
} from "./aievaluations.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const at = (time: string) => `2025-01-15 ${time}`;

/** The evaluations' rules as their documents have them now. */
const RULES: EvaluationRule[] = [
	{ id: "bool" },
	{ id: "detector", true_is_failure: true },
	{ id: "num-gte", numeric: { operator: "gte", threshold: 7 } },
	{ id: "num-lte", numeric: { operator: "lte", threshold: 0.05 } },
	{ id: "num-free" },
	{ id: "cat", categories: ["fast", "cheap"] },
	{ id: "cat-empty", categories: [] },
	{ id: "cat-free" },
	{ id: "sentiment" },
];

let made = 0;

/** An `$ai_evaluation`, as `packages/evaluations/src/event.ts` writes one. */
function result(
	evaluation: string,
	time: string,
	properties: Record<string, unknown>,
	more: Partial<Made> = {},
): Made {
	made++;
	return {
		person: "u1",
		event: "$ai_evaluation",
		at: at(time),
		id: `run-${String(made).padStart(3, "0")}`,
		properties: {
			$ai_evaluation_id: evaluation,
			$ai_evaluation_name: `Evaluation ${evaluation}`,
			$ai_evaluation_type: "online",
			$ai_evaluation_runtime: "llm_judge",
			$ai_evaluation_reasoning: "Because.",
			$ai_evaluation_trigger: "live",
			$ai_target_type: "generation_uuid",
			...properties,
		},
		...more,
	};
}

const boolean = (verdict: unknown, more: Record<string, unknown> = {}) => ({
	$ai_evaluation_result_type: "boolean",
	$ai_evaluation_allows_na: false,
	$ai_evaluation_result: verdict,
	...more,
});
const numeric = (score: unknown, more: Record<string, unknown> = {}) => ({
	$ai_evaluation_result_type: "numeric",
	$ai_evaluation_allows_na: false,
	...(score === undefined ? {} : { $ai_evaluation_numeric_result: score }),
	...more,
});
const categorical = (categories: unknown, more: Record<string, unknown> = {}) => ({
	$ai_evaluation_result_type: "categorical",
	$ai_evaluation_allows_na: false,
	$ai_evaluation_applicable: true,
	...(categories === undefined ? {} : { $ai_evaluation_categorical_result: categories }),
	...more,
});
const sentiment = (label: string, score: number, more: Record<string, unknown> = {}) => ({
	$ai_evaluation_runtime: "sentiment",
	$ai_evaluation_result_type: "sentiment",
	$ai_sentiment_label: label,
	$ai_sentiment_score: score,
	$ai_sentiment_scores: { positive: 0.05, neutral: 1 - score - 0.05, negative: score },
	$ai_sentiment_messages: {
		"0": { label, score, scores: { positive: 0.05, neutral: 0.15, negative: 0.8 } },
	},
	$ai_sentiment_message_count: 1,
	...more,
});

const REJUDGED: Made = result("bool", "10:00:00", boolean(true), { id: "rejudged" });
const STORED_TWICE = result("bool", "10:30:00", boolean(true), { id: "stored-twice" });

const EVENTS: Made[] = [
	result(
		"bool",
		"01:00:00",
		boolean(true, { $ai_input_tokens: 100, $ai_output_tokens: 20, $ai_total_cost_usd: 0.001 }),
	),
	result("bool", "02:00:00", boolean(false, { $ai_model: "@cf/google/gemma-4-26b-a4b-it" })),
	result(
		"bool",
		"03:00:00",
		boolean(false, { $ai_evaluation_skipped: true, $ai_evaluation_skip_reason: "context_window" }),
	),
	result("bool", "04:00:00", {
		$ai_evaluation_result_type: "boolean",
		$ai_evaluation_allows_na: true,
		$ai_evaluation_applicable: false,
	}),
	// Judged twice under one uuid: the later copy is the result.
	REJUDGED,
	{
		...REJUDGED,
		at: at("10:00:05"),
		properties: { ...REJUDGED.properties, $ai_evaluation_result: false },
	},
	// Stored twice by Pipelines: one result.
	STORED_TWICE,
	STORED_TWICE,
	result("detector", "05:00:00", boolean(true)),
	result("detector", "05:30:00", boolean(false)),
	// A result from before result types: boolean.
	result("unknown", "06:00:00", { $ai_evaluation_result: true }),
	result(
		"num-gte",
		"07:00:00",
		numeric(8, { $ai_evaluation_numeric_result_min: 0, $ai_evaluation_numeric_result_max: 10 }),
	),
	result("num-gte", "07:10:00", numeric(6.5)),
	result(
		"num-gte",
		"07:20:00",
		numeric(undefined, { $ai_evaluation_allows_na: true, $ai_evaluation_applicable: false }),
	),
	result("num-gte", "07:30:00", numeric("not a number")),
	result("num-lte", "08:00:00", numeric(0.04)),
	result("num-lte", "08:10:00", numeric(0.06)),
	result("num-free", "08:20:00", numeric(5)),
	result("cat", "09:00:00", categorical(["fast"])),
	result("cat", "09:05:00", categorical(["fast", "cheap"])),
	result("cat", "09:10:00", categorical(["fast", "slow"])),
	result("cat", "09:15:00", categorical([])),
	result(
		"cat",
		"09:20:00",
		categorical(undefined, { $ai_evaluation_allows_na: true, $ai_evaluation_applicable: false }),
	),
	result("cat-empty", "09:30:00", categorical([])),
	result("cat-empty", "09:35:00", categorical(["fast"])),
	result("cat-empty", "09:40:00", categorical(undefined)),
	result("cat-free", "09:45:00", categorical(["fast"])),
	// A trace's generations, one of them in a session, and their results.
	{
		person: "u2",
		event: "$ai_generation",
		at: at("11:00:00"),
		id: "gen-1",
		properties: { $ai_trace_id: "t-1", $ai_session_id: "s-1" },
	},
	{
		person: "u2",
		event: "$ai_generation",
		at: at("11:00:30"),
		id: "gen-2",
		properties: { $ai_trace_id: "t-1" },
	},
	{
		person: "u2",
		event: "$ai_generation",
		at: at("11:30:00"),
		id: "gen-3",
		properties: { $ai_trace_id: "t-2" },
	},
	result(
		"bool",
		"11:01:00",
		boolean(true, { $ai_trace_id: "t-1", $ai_target_id: "gen-2", $ai_target_event_id: "gen-2" }),
		{ person: "u2", session: "web-1" },
	),
	result(
		"bool",
		"11:31:00",
		boolean(false, { $ai_trace_id: "t-2", $ai_target_id: "gen-3", $ai_target_event_id: "gen-3" }),
		{ person: "u2" },
	),
	result(
		"bool",
		"12:00:00",
		boolean(true, { $ai_trace_id: "t-1", $ai_target_type: "trace_id", $ai_target_id: "t-1" }),
		{ person: "u2" },
	),
	result(
		"bool",
		"12:30:00",
		boolean(false, { $ai_session_id: "s-1", $ai_target_type: "session_id", $ai_target_id: "s-1" }),
		{ person: "u2" },
	),
	result(
		"bool",
		"13:00:00",
		boolean(true, { $ai_evaluation_trigger: "backfill", $ai_evaluation_backfill_id: "bf-1" }),
	),
	// Sentiment: a generation's, twice, the later skipped; another's, its count 0; another trace's.
	result(
		"sentiment",
		"11:00:10",
		sentiment("negative", 0.8, { $ai_trace_id: "t-1", $ai_target_event_id: "gen-1" }),
	),
	result("sentiment", "11:05:00", {
		$ai_evaluation_runtime: "sentiment",
		$ai_evaluation_result_type: "sentiment",
		$ai_evaluation_skipped: true,
		$ai_trace_id: "t-1",
		$ai_target_event_id: "gen-1",
	}),
	result(
		"sentiment",
		"11:00:40",
		sentiment("neutral", 0.1, {
			$ai_trace_id: "t-1",
			$ai_target_event_id: "gen-2",
			$ai_sentiment_message_count: 0,
		}),
	),
	result(
		"sentiment",
		"11:30:10",
		sentiment("positive", 0.0, {
			$ai_trace_id: "t-2",
			$ai_target_event_id: "gen-3",
			$ai_sentiment_label: "positive",
			$ai_sentiment_score: "0.9",
			$ai_sentiment_scores: '{"positive":0.9,"neutral":0.05,"negative":0.05}',
		}),
	),
	// Not results: another event, and another day's.
	{
		person: "u1",
		event: "$pageview",
		at: at("10:00:00"),
		properties: { $ai_evaluation_id: "bool" },
	},
	{
		person: "u1",
		event: "$ai_evaluation",
		at: "2025-01-17 10:00:00",
		properties: { $ai_evaluation_id: "bool", $ai_evaluation_result: true },
	},
];

const WINDOW = { from: new Date("2025-01-15T00:00:00Z"), to: new Date("2025-01-16T00:00:00Z") };
const SCOPE: AiEvaluationsScope = { window: WINDOW, rules: RULES };

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		["a page of results", aiEvaluationRunsQuery({ ...SCOPE, limit: 100 }, given)],
		["a page of passes", aiEvaluationRunsQuery({ ...SCOPE, outcome: "pass", limit: 100 }, given)],
		["a page of failures", aiEvaluationRunsQuery({ ...SCOPE, outcome: "fail", limit: 100 }, given)],
		[
			"a page of no verdicts",
			aiEvaluationRunsQuery({ ...SCOPE, outcome: "na", limit: 100 }, given),
		],
		["a page of skips", aiEvaluationRunsQuery({ ...SCOPE, outcome: "skipped", limit: 100 }, given)],
		[
			"some evaluations' results",
			aiEvaluationRunsQuery({ ...SCOPE, evaluation_ids: ["cat", "num-gte"], limit: 100 }, given),
		],
		["a trace's results", aiEvaluationRunsQuery({ ...SCOPE, trace_id: "t-1", limit: 100 }, given)],
		[
			"a session's results",
			aiEvaluationRunsQuery({ ...SCOPE, ai_session_id: "s-1", limit: 100 }, given),
		],
		[
			"a backfill's results",
			aiEvaluationRunsQuery({ ...SCOPE, backfill_id: "bf-1", limit: 100 }, given),
		],
		[
			"the page after a cursor",
			aiEvaluationRunsQuery(
				{ ...SCOPE, limit: 3, after: { at: Date.parse("2025-01-15T09:15:00Z"), uuid: "run-020" } },
				given,
			),
		],
		["results counted", aiEvaluationSummaryQuery(SCOPE, given)],
		[
			"results counted by hour",
			aiEvaluationSummaryQuery(
				{ ...SCOPE, interval: { unit: "hour", zone: "UTC", week_start: "sunday" } },
				given,
			),
		],
		[
			"results counted by day, in New York",
			aiEvaluationSummaryQuery(
				{ ...SCOPE, interval: { unit: "day", zone: "America/New_York", week_start: "sunday" } },
				given,
			),
		],
		[
			"results counted by week and month, in Kolkata",
			aiEvaluationSummaryQuery(
				{ ...SCOPE, interval: { unit: "month", zone: "Asia/Kolkata", week_start: "monday" } },
				given,
			),
		],
		[
			"a session's results counted",
			aiEvaluationSummaryQuery({ ...SCOPE, ai_session_id: "s-1" }, given),
		],
		[
			"traces' sentiment",
			aiSentimentQuery(
				{
					traces: ["t-1", "t-2"],
					between: {
						from: Date.parse("2025-01-15T11:00:00Z"),
						to: Date.parse("2025-01-15T11:30:00Z"),
					},
					limit: 2000,
				},
				given,
			),
		],
	];
}

describe("AI evaluations' results' SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("AI evaluations' results' SQL, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = madeFusionTables(EVENTS);
	for (const [i, [name, plan]] of duckPlans.entries()) {
		it(name, async () => {
			const duck = comparable((await engine.run(plan)).rows);
			const fusion = comparable(
				datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables),
			);
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(fusion).toEqual(duck);
		});
	}
});

// ---------------------------------------------------------------------------
// The pass rules, in SQL, against PostHog's own.

type PassingRule = { operator: "gte" | "lte"; threshold: number } | { categories: string[] } | null;

/** PostHog's `numericScorePasses` (constants.ts:94-108). */
function numericScorePasses(score: number | null | undefined, rule: PassingRule): boolean | null {
	if (
		score == null ||
		!Number.isFinite(score) ||
		!rule ||
		!("threshold" in rule) ||
		!Number.isFinite(rule.threshold)
	) {
		return null;
	}
	return rule.operator === "gte" ? score >= rule.threshold : score <= rule.threshold;
}

/** PostHog's `categoricalResultPasses` (constants.ts:114-125). */
function categoricalResultPasses(
	categories: string[] | null | undefined,
	rule: PassingRule,
): boolean | null {
	if (categories == null || !rule || !("categories" in rule)) {
		return null;
	}
	if (categories.length === 0) {
		return rule.categories.length === 0;
	}
	return categories.every((category) => rule.categories.includes(category));
}

/** Each case one evaluation of its own, one result: its rule, and what it found. */
const RULE_CASES: Array<{ name: string; rule: PassingRule; result: unknown }> = [
	{ name: "gte at the threshold", rule: { operator: "gte", threshold: 7 }, result: 7 },
	{ name: "gte below", rule: { operator: "gte", threshold: 7 }, result: 6.999 },
	{ name: "gte above", rule: { operator: "gte", threshold: 7 }, result: 10 },
	{ name: "lte at the threshold", rule: { operator: "lte", threshold: 0.05 }, result: 0.05 },
	{ name: "lte above", rule: { operator: "lte", threshold: 0.05 }, result: 0.0500001 },
	{ name: "lte below zero", rule: { operator: "lte", threshold: 0 }, result: -1 },
	{ name: "gte negative threshold", rule: { operator: "gte", threshold: -2.5 }, result: -2.5 },
	{ name: "gte a tiny threshold", rule: { operator: "gte", threshold: 1e-7 }, result: 2e-7 },
	{ name: "one passing key", rule: { categories: ["fast"] }, result: ["fast"] },
	{ name: "a key not passing", rule: { categories: ["fast"] }, result: ["fast", "slow"] },
	{ name: "every key passing", rule: { categories: ["fast", "cheap"] }, result: ["cheap", "fast"] },
	{ name: "no key against passing keys", rule: { categories: ["fast"] }, result: [] },
	{ name: "no key, none passing", rule: { categories: [] }, result: [] },
	{ name: "a key, none passing", rule: { categories: [] }, result: ["fast"] },
	{ name: "a key that holds another", rule: { categories: ["fast"] }, result: ["fast-ish"] },
	{ name: "a key held by another", rule: { categories: ["fast-ish"] }, result: ["fast"] },
	{ name: "a key twice", rule: { categories: ["fast"] }, result: ["fast", "fast"] },
	{
		name: "keys with every separator",
		rule: { categories: ["a_b", "c-d", "e0"] },
		result: ["e0", "c-d", "a_b"],
	},
];

describe.skipIf(!hasDuckDb() || !hasUv())("the pass rules, in SQL, are PostHog's", () => {
	const events: Made[] = RULE_CASES.map(({ rule, result: found }, i) => ({
		person: "u1",
		event: "$ai_evaluation",
		at: at("09:00:00"),
		id: `case-${String(i).padStart(2, "0")}`,
		properties:
			rule && "categories" in rule
				? { $ai_evaluation_id: `case-${i}`, ...categorical(found) }
				: { $ai_evaluation_id: `case-${i}`, ...numeric(found) },
	}));
	const rules: EvaluationRule[] = RULE_CASES.map(({ rule }, i) =>
		rule && "categories" in rule
			? { id: `case-${i}`, categories: rule.categories }
			: { id: `case-${i}`, ...(rule ? { numeric: rule } : {}) },
	);
	const { engine, done } = madeEngine(events);
	afterAll(done);
	const scope = { window: WINDOW, rules, limit: 100 };
	const expected = Object.fromEntries(
		RULE_CASES.map(({ rule, result: found }, i) => {
			const passed =
				rule && "categories" in rule
					? categoricalResultPasses(found as string[], rule)
					: numericScorePasses(found as number, rule);
			return [
				`case-${String(i).padStart(2, "0")}`,
				passed === null ? "na" : passed ? "pass" : "fail",
			];
		}),
	);
	const outcomes = (rows: Array<Record<string, unknown>>) =>
		Object.fromEntries(rows.map((row) => [row.uuid, row.outcome]));

	it("in DuckDB", async () => {
		const plan = aiEvaluationRunsQuery(scope, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
		});
		expect(outcomes((await engine.run(plan)).rows)).toEqual(expected);
	});

	it("in DataFusion", () => {
		const plan = aiEvaluationRunsQuery(scope, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "r2sql",
		});
		expect(outcomes(datafusionWith(plan.sql, madeFusionTables(events)))).toEqual(expected);
	});
});
