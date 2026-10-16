/**
 * AI evaluations' results (API.md §5.43), and the trace questions'
 * `include_sentiment`, held to PostHog's tests (MIT, (c) PostHog Inc.) at
 * 019dfc51092f0ffbee804bc3f7156de9402ef964, each named as PostHog names it,
 * through the API over DuckDB:
 *
 * - products/ai_observability/frontend/evaluations/constants.test.ts, 13 of
 *   its 21 cases: the categorical rules, as `ai_evaluation_runs`' outcomes and
 *   `ai_evaluation_summary`'s counts. Not its 8 rows of
 *   `categoricalOptionsError` and `categoricalPassingRuleError`, which check
 *   an evaluation's settings, not its results: the evaluations API's.
 * - evaluationMetricsLogic.test.ts, 10 of its 12, as `ai_evaluation_summary`.
 *   Not its 2 of the browser's loading (once on mount; an older request
 *   finishing last), nor its overview's figures across evaluations
 *   (`overall_pass_rate`, rounded to one place, and the "failing" count),
 *   which this API leaves to clients; its chart's HogQL is asserted as what
 *   that HogQL counts.
 * - utils.test.ts: `mapEvaluationRunRow`, 37 of its 40, as a page's rows,
 *   and `queryEvaluationRuns`, its 2. Not System One's `probability` (3): a
 *   row here does not carry it, nor a run's `start_time` or score bounds,
 *   which 8 of the ported cases check beside what is ported.
 * - posthog/hogql_queries/ai/test/: the 5 `includeSentiment` cases of
 *   test_trace_query_runner.py, test_traces_query_runner.py and
 *   test_session_query_runner.py, as `ai_trace`, `ai_traces`, and
 *   `ai_traces` with `ai_session_id` and `events: "all"`, as
 *   `aitraces.node.test.ts` translates those runners. Not
 *   `test_member_property_denial_survives_reconstruction_and_cache` (5):
 *   per-member property access, where scopes here are a token's.
 *   test_sentiment_evaluations.py's 7 are `@plovent/evaluations`'
 *   (`sentiment.test.ts`), on the rows this reads.
 *
 * **Translated**: PostHog's web app tests assert the HogQL it would send, or
 * hand its logic the rows a mocked query answers. Here each is the
 * `$ai_evaluation` events that would give those rows, as
 * `packages/evaluations/src/event.ts` writes them (`emitted`) or as PostHog's
 * rows hold them where a case reads odd values (`result`), and what the API
 * answers of them. An evaluation is its document in the flags object, its
 * rule as it is now; PostHog's `evaluation()` is `evaluation()` below. A
 * distinct id is `d-` and the person's key, as the made fixture writes it.
 * PostHog's frozen now is the `now` option, and a window is `[from, to)`.
 *
 * **Where this differs from PostHog's, on purpose**: a result's `outcome` is
 * `na` wherever it has no verdict — not applicable, a sentiment, or a score
 * or category its evaluation has no passing rule for — where PostHog's rows
 * carry `applicable` and leave the rest to each view. A row's `result` is
 * read as PostHog's runs table reads it, and its `outcome` as PostHog's
 * counts take it, as the two read it apart there too: `"True"` and `"1"` are
 * a true `result` but not a pass (`EVALUATION_RESULT_TRUE_HOGQL` takes
 * `true` alone), and a verdict marked not applicable is no `result` but is
 * graded (`EVALUATION_BOOLEAN_GRADED_HOGQL` does not read applicability);
 * neither is written by any run. And PostHog reads a trace's sentiment from
 * its table of AI events kept by trace, unbounded; here the events table is
 * read by time, from the trace's first event to the lag and ten minutes past
 * its last (`aiSentimentQuery`).
 *
 * This file's own cases, beyond PostHog's, are marked so.
 */

import { execFileSync } from "node:child_process";
import { generationEvaluationEvent, type EvaluationResult } from "@plovent/evaluations";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG, type QueryEngine } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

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

interface RunJson {
	uuid: string;
	timestamp: string;
	evaluation_id: string;
	evaluation_name: string | null;
	runtime: string | null;
	result_type: string | null;
	outcome: "pass" | "fail" | "na" | "skipped";
	result: boolean | null;
	numeric_result: number | null;
	categories: string[] | null;
	sentiment_label: string | null;
	reasoning: string | null;
	skip_reason: string | null;
	target_type: string | null;
	target_id: string | null;
	trace_id: string | null;
	ai_session_id: string | null;
	session_id: string | null;
	distinct_id: string;
	trigger: string | null;
	backfill_id: string | null;
	model: string | null;
	provider: string | null;
	input_tokens: number | null;
	output_tokens: number | null;
	cost_usd: number | null;
}

interface SummaryJson {
	evaluation_id: string;
	evaluation_name: string | null;
	interval_start?: string;
	runs: number;
	graded: number;
	passed: number;
	failed: number;
	not_applicable: number;
	skipped: number;
	pass_rate: number | null;
	numeric_mean: number | null;
	categories: Record<string, number>;
	input_tokens: number;
	output_tokens: number;
	cost_usd: number | null;
}

interface SentimentJson {
	label: string;
	score: number;
	scores: Record<string, number>;
	messages: Record<string, { label: string; score: number; scores: Record<string, number> }>;
	message_count: number;
}

interface TraceEventJson {
	uuid: string;
	event: string;
	sentiment?: SentimentJson | null;
}

interface TraceJson {
	id: string;
	events: TraceEventJson[];
	sentiment?: SentimentJson | null;
}

/** PostHog's frozen now, where its test freezes one. */
const NOW = "2025-01-16T00:00:00Z";

/** The day PostHog's tests make their events on, and a window holding it. */
const DAY = { from: "2025-01-15T00:00:00Z", to: "2025-01-16T00:00:00Z" };

let made = 0;

/** PostHog's `evaluation(id, directoryId, name)`: an LLM judge's, boolean unless said. */
interface EvaluationDoc {
	id: string;
	name?: string;
	output_type?: string;
	output_config?: Json;
	evaluation_type?: string;
	/** Which is listed first: the newest change. */
	updated_at?: number;
}

/** PostHog's fixtures, and the questions asked of what they made. */
function project() {
	const events: Made[] = [];
	const docs: EvaluationDoc[] = [];
	let engine: { engine: QueryEngine; count: number } | null = null;
	const engineOf = () => {
		if (!engine || engine.count !== events.length) {
			const fresh = madeEngine(events);
			cleanups.push(fresh.done);
			engine = { engine: fresh.engine, count: events.length };
		}
		return engine.engine;
	};
	/** An evaluation's document, as the flags object keeps one. */
	const evaluation = (doc: EvaluationDoc) => docs.push(doc);
	/**
	 * An `$ai_evaluation` with the properties given, as PostHog's rows hold
	 * them: its own uuid unless given, on 2025-01-15 unless said.
	 */
	const result = (
		evaluationId: string,
		properties: Json,
		more: Partial<Made> & { time?: string } = {},
	) => {
		made++;
		const { time, ...rest } = more;
		events.push({
			person: "person1",
			event: "$ai_evaluation",
			at: `2025-01-15 ${time ?? "12:00:00"}`,
			id: `run-${String(made).padStart(5, "0")}`,
			properties: {
				$ai_evaluation_id: evaluationId,
				$ai_evaluation_name: `Evaluation ${evaluationId}`,
				$ai_evaluation_type: "online",
				$ai_evaluation_runtime: "llm_judge",
				$ai_evaluation_trigger: "live",
				...properties,
			},
			...rest,
		});
	};
	/**
	 * The `$ai_evaluation` a run of `evaluationId` over a generation emits, as
	 * `packages/evaluations/src/event.ts` builds it: `$session_id` moved to its
	 * column, as ingest moves it.
	 */
	const emitted = (
		evaluationId: string,
		generation: { uuid: string; person?: string; at: string; properties?: Json },
		judged: EvaluationResult,
		run: { start?: string; backfillId?: string; type?: "llm_judge" | "hog" | "sentiment" } = {},
	) => {
		const person = generation.person ?? "person1";
		const event = generationEvaluationEvent(
			{
				id: evaluationId,
				name: `Evaluation ${evaluationId}`,
				evaluation_type: run.type ?? "llm_judge",
			},
			{
				uuid: generation.uuid,
				event: "$ai_generation",
				distinct_id: `d-${person}`,
				timestamp: generation.at,
				properties: generation.properties ?? {},
			},
			judged,
			Date.parse(run.start ?? generation.at) + 60_000,
			run.backfillId ? { backfillId: run.backfillId } : {},
		);
		const { $session_id: session, ...properties } = event.properties;
		events.push({
			person,
			event: event.event,
			at: event.timestamp.replace("T", " ").replace("Z", ""),
			id: event.uuid,
			properties,
			...(typeof session === "string" ? { session } : {}),
		});
		return event.uuid;
	};
	/** A generation, `_create_ai_generation_event`'s, its tokens and costs left out. */
	const generation = (common: {
		uuid: string;
		trace: string;
		at: string;
		person?: string;
		properties?: Json;
	}) =>
		events.push({
			person: common.person ?? "person1",
			event: "$ai_generation",
			at: common.at,
			id: common.uuid,
			properties: {
				$ai_trace_id: common.trace,
				$ai_latency: 1,
				$ai_input: [{ role: "user", content: "Foo" }],
				$ai_output_choices: [{ role: "assistant", content: "Bar" }],
				...common.properties,
			},
		});
	const ask = async (
		question: Json,
		now = NOW,
		more: Pick<ApiOptions, "tableFiles" | "tokens"> & { token?: string } = {},
	) => {
		const flags = new MemoryFlagStore();
		for (const [i, doc] of docs.entries()) {
			await flags.putEvaluationDoc("evaluation", {
				evaluation_type: "llm_judge",
				output_type: "boolean",
				output_config: {},
				name: `Evaluation ${doc.id}`,
				deleted: false,
				...doc,
				updated_at: doc.updated_at ?? 1_000 + i,
			});
		}
		const response = await handleApi(
			new Request("https://example.com/v0/query", {
				method: "POST",
				headers: {
					authorization: `Bearer ${more.token ?? ADMIN}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(question),
			}),
			ENV,
			{
				tokens: more.tokens ?? new MemoryTokenStore(),
				flags,
				now: () => Date.parse(now),
				engine: engineOf(),
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				...(more.tableFiles ? { tableFiles: more.tableFiles } : {}),
			},
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	const answered = async (question: Json, now?: string) => {
		const answer = await ask(question, now);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return answer.body.results as Json;
	};
	/** A page of `ai_evaluation_runs`. */
	const runs = async (question: Json = {}, now?: string) =>
		(await answered({ kind: "ai_evaluation_runs", window: DAY, ...question }, now)) as {
			runs: RunJson[];
			next_cursor: string | null;
		};
	/** One result's row, by its evaluation: the newest. */
	const runOf = async (evaluationId: string) =>
		(await runs({ evaluation_ids: [evaluationId] })).runs[0] as RunJson;
	/** `ai_evaluation_summary`, its rows by evaluation where one row each. */
	const summary = async (question: Json = {}, now?: string) =>
		(
			(await answered({ kind: "ai_evaluation_summary", window: DAY, ...question }, now)) as {
				evaluations: SummaryJson[];
			}
		).evaluations;
	const summaryOf = async (evaluationId: string, question: Json = {}) =>
		(await summary({ evaluation_ids: [evaluationId], ...question }))[0] as SummaryJson;
	const traces = async (question: Json, now?: string) =>
		((await answered({ kind: "ai_traces", ...question }, now)) as { traces: TraceJson[] }).traces;
	const trace = async (question: Json, now?: string) =>
		((await answered({ kind: "ai_trace", ...question }, now)) as { trace: TraceJson | null }).trace;
	return {
		events,
		evaluation,
		result,
		emitted,
		generation,
		ask,
		runs,
		runOf,
		summary,
		summaryOf,
		traces,
		trace,
	};
}

/** A boolean judge's result: `build_evaluation_event_properties`' boolean branch. */
const verdict = (value: unknown, more: Json = {}): Json => ({
	$ai_evaluation_result_type: "boolean",
	$ai_evaluation_allows_na: false,
	$ai_evaluation_result: value,
	$ai_evaluation_reasoning: "Looks good",
	...more,
});

/** A numeric result: a score, or, `null`, an N/A one. */
const scored = (score: number | null, more: Json = {}): Json => ({
	$ai_evaluation_result_type: "numeric",
	$ai_evaluation_allows_na: true,
	...(score === null
		? { $ai_evaluation_applicable: false }
		: { $ai_evaluation_applicable: true, $ai_evaluation_numeric_result: score }),
	...more,
});

/** A categorical result: its keys, or, `null`, an N/A one. */
const chose = (categories: string[] | null, more: Json = {}): Json => ({
	$ai_evaluation_result_type: "categorical",
	$ai_evaluation_allows_na: true,
	...(categories === null
		? { $ai_evaluation_applicable: false }
		: { $ai_evaluation_applicable: true, $ai_evaluation_categorical_result: categories }),
	...more,
});

const categoricalConfig = (rule: { categories: string[] } | null): Json => ({
	options: [
		{ key: "fast", label: "Fast" },
		{ key: "slow", label: "Slow" },
		{ key: "resolved", label: "Resolved" },
		{ key: "other", label: "Other" },
	],
	selection_mode: "multiple",
	...(rule ? { passing_rule: rule } : {}),
});

// ---------------------------------------------------------------------------
// constants.test.ts

describe.skipIf(!hasDuckDb())("constants.test.ts: categorical evaluation rules", () => {
	it.each<{
		rule: { categories: string[] } | null;
		categories: string[] | null;
		passed: boolean | null;
	}>([
		{ rule: null, categories: ["fast"], passed: null },
		{ rule: { categories: [] }, categories: [], passed: true },
		{ rule: { categories: [] }, categories: ["fast"], passed: false },
		{ rule: { categories: ["fast"] }, categories: [], passed: false },
		{ rule: { categories: ["fast"] }, categories: ["fast"], passed: true },
		{ rule: { categories: ["fast"] }, categories: ["fast", "slow"], passed: false },
		{ rule: { categories: ["fast"] }, categories: null, passed: null },
	])("grades $categories using $rule as $passed", async ({ rule, categories, passed }) => {
		const p = project();
		p.evaluation({
			id: "eval",
			output_type: "categorical",
			output_config: categoricalConfig(rule),
		});
		p.result("eval", chose(categories));
		const run = await p.runOf("eval");
		expect(run.outcome).toBe(passed === null ? "na" : passed ? "pass" : "fail");
		expect(run.categories).toEqual(categories);
	});

	it.each<{ rule: { categories: string[] } | null; passed: number; rate: number | null }>([
		// `'false'`: nothing passes, and there is no rate.
		{ rule: null, passed: 0, rate: null },
		// `empty(…)`: the empty result alone.
		{ rule: { categories: [] }, passed: 1, rate: (1 / 3) * 100 },
		// `notEmpty(…) AND hasAll(['fast'], …)`: a non-empty result of passing keys.
		{ rule: { categories: ["fast"] }, passed: 1, rate: (1 / 3) * 100 },
	])("builds the single-evaluation predicate for $rule", async ({ rule, passed, rate }) => {
		const p = project();
		p.evaluation({
			id: "eval",
			output_type: "categorical",
			output_config: categoricalConfig(rule),
		});
		p.result("eval", chose([]));
		p.result("eval", chose(["fast"]));
		p.result("eval", chose(["fast", "slow"]));
		const counted = await p.summaryOf("eval");
		expect(counted).toMatchObject({ runs: 3, graded: 3, passed, pass_rate: rate });
		expect(counted.failed).toBe(rule ? 3 - passed : 0);
	});

	it.each([false, true])(
		"scopes mixed rules to their evaluation (empty rule first: %s)",
		async (emptyFirst) => {
			const p = project();
			const evaluations: EvaluationDoc[] = [
				{
					id: "empty",
					output_type: "categorical",
					output_config: categoricalConfig({ categories: [] }),
				},
				{
					id: "fast",
					output_type: "categorical",
					output_config: categoricalConfig({ categories: ["fast"] }),
				},
			];
			if (!emptyFirst) evaluations.reverse();
			evaluations.push(
				{ id: "ungraded", output_type: "categorical", output_config: categoricalConfig(null) },
				{
					id: "numeric",
					output_type: "numeric",
					output_config: { passing_rule: { operator: "lte", threshold: 50 } },
				},
			);
			// The order the documents are listed in: the newest change first.
			for (const [i, doc] of evaluations.entries()) p.evaluation({ ...doc, updated_at: 100 - i });
			for (const id of ["empty", "fast", "ungraded"]) {
				p.result(id, chose([]));
				p.result(id, chose(["fast"]));
			}
			p.result("numeric", scored(50));
			p.result("numeric", scored(51));
			const outcomes = Object.fromEntries(
				(await p.runs()).runs.map((run) => [
					`${run.evaluation_id} ${JSON.stringify(run.categories ?? run.numeric_result)}`,
					run.outcome,
				]),
			);
			expect(outcomes).toEqual({
				"empty []": "pass",
				'empty ["fast"]': "fail",
				"fast []": "fail",
				'fast ["fast"]': "pass",
				"ungraded []": "na",
				'ungraded ["fast"]': "na",
				"numeric 50": "pass",
				"numeric 51": "fail",
			});
		},
	);

	it("never counts ungraded evaluations as passing", async () => {
		const p = project();
		p.evaluation({ id: "ungraded", output_type: "categorical", output_config: {} });
		p.result("ungraded", chose(["fast"]));
		p.result("ungraded", chose([]));
		expect(await p.summaryOf("ungraded")).toMatchObject({
			runs: 2,
			graded: 2,
			passed: 0,
			failed: 0,
			pass_rate: null,
		});
	});
});

// ---------------------------------------------------------------------------
// evaluationMetricsLogic.test.ts

describe.skipIf(!hasDuckDb())("evaluationMetricsLogic.test.ts", () => {
	it("includes categorical pass rates while excluding N/A from their denominator", async () => {
		const p = project();
		p.evaluation({
			id: "categories",
			output_type: "categorical",
			output_config: {
				options: [{ key: "resolved", label: "Resolved" }],
				passing_rule: { categories: ["resolved"] },
			},
		});
		// Its stats row: 4 runs, 3 applicable, 2 passing.
		p.result("categories", chose(["resolved"]));
		p.result("categories", chose(["resolved"]));
		p.result("categories", chose(["other"]));
		p.result("categories", chose(null));
		expect(await p.summaryOf("categories")).toMatchObject({
			runs: 4,
			graded: 3,
			passed: 2,
			failed: 1,
			not_applicable: 1,
			pass_rate: (2 / 3) * 100,
			categories: { resolved: 2, other: 1 },
		});
	});

	it.each(["gte", "lte"] as const)(
		"includes numeric %s outcomes in the overview pass rate",
		async (operator) => {
			const p = project();
			p.evaluation({ id: "boolean" });
			p.evaluation({
				id: "numeric",
				output_type: "numeric",
				output_config: { passing_rule: { operator, threshold: 0 } },
			});
			p.evaluation({ id: "ungraded", output_type: "numeric", output_config: {} });
			// Its stats: the boolean's 10 runs all true; the numeric's 100, 80 scored at a mean of
			// 6.5, 40 passing either way; the ungraded's 20, all scored.
			for (let i = 0; i < 10; i++) p.result("boolean", verdict(true));
			for (let i = 0; i < 40; i++) p.result("numeric", scored(20));
			for (let i = 0; i < 40; i++) p.result("numeric", scored(-7));
			for (let i = 0; i < 20; i++) p.result("numeric", scored(null));
			for (let i = 0; i < 20; i++) p.result("ungraded", scored(5));
			const counted = Object.fromEntries(
				(await p.summary()).map((row) => [row.evaluation_id, row]),
			);
			expect(counted.numeric).toMatchObject({
				runs: 100,
				graded: 80,
				numeric_mean: 6.5,
				pass_rate: 50,
			});
			expect(counted.boolean).toMatchObject({ runs: 10, graded: 10, pass_rate: 100 });
			expect(counted.ungraded).toMatchObject({ runs: 20, graded: 20, pass_rate: null });
			// The overview's runs: every evaluation's added up.
			expect(Object.values(counted).reduce((sum, row) => sum + row.runs, 0)).toBe(130);
		},
	);

	it("keeps thresholds aligned with their evaluation IDs and comparison directions", async () => {
		const p = project();
		const rules = [
			{ id: "quality'check", operator: "gte", threshold: 7 },
			{ id: "cost", operator: "lte", threshold: 0.05 },
			{ id: "accuracy", operator: "gte", threshold: 0.9 },
			{ id: "invalid", operator: "gte", threshold: Number.NaN },
			{ id: "infinite", operator: "lte", threshold: Number.POSITIVE_INFINITY },
		] as const;
		for (const { id, operator, threshold } of rules) {
			p.evaluation({
				id,
				output_type: "numeric",
				output_config: { passing_rule: { operator, threshold } },
			});
		}
		p.evaluation({ id: "boolean" });
		const results: Array<[string, number, string]> = [
			["quality'check", 7, "pass"],
			["quality'check", 6.99, "fail"],
			["cost", 0.05, "pass"],
			["cost", 0.0501, "fail"],
			["accuracy", 0.9, "pass"],
			["accuracy", 0.89, "fail"],
			// No finite threshold: no rule, so neither passes nor fails.
			["invalid", 100, "na"],
			["infinite", -100, "na"],
		];
		for (const [id, score] of results) p.result(id, scored(score));
		p.result("boolean", verdict(true));
		const outcomes = (await p.runs()).runs.map((run) => [
			run.evaluation_id,
			run.numeric_result ?? run.result,
			run.outcome,
		]);
		expect(outcomes).toEqual(expect.arrayContaining([...results, ["boolean", true, "pass"]]));
		expect(outcomes).toHaveLength(results.length + 1);
	});

	it.each([false, true])(
		"has no pass rate when numeric runs have no graded outcomes (rule: %s)",
		async (hasRule) => {
			const p = project();
			p.evaluation({
				id: "numeric",
				output_type: "numeric",
				output_config: hasRule ? { passing_rule: { operator: "gte", threshold: 100 } } : {},
			});
			// With the rule, no run has a score; without, each has one and nothing to pass by.
			for (let i = 0; i < 4; i++) p.result("numeric", scored(hasRule ? null : 50));
			expect(await p.summaryOf("numeric")).toMatchObject({
				runs: 4,
				graded: hasRule ? 0 : 4,
				passed: 0,
				failed: 0,
				pass_rate: null,
			});
		},
	);

	it("uses one filtered breakdown query and scopes metrics to the selected directory", async () => {
		const p = project();
		p.evaluation({ id: "root-one", name: "Root's evaluation" });
		p.evaluation({ id: "root-two", name: "Root's evaluation" });
		p.evaluation({ id: "inside", name: "Evaluation inside" });
		for (let i = 0; i < 4; i++) p.result("root-one", verdict(true));
		for (let i = 0; i < 3; i++) p.result("root-two", verdict(true));
		for (let i = 0; i < 2; i++) p.result("inside", verdict(true));
		// Two evaluations of one name are two rows.
		expect(
			(await p.summary()).map((row) => [row.evaluation_id, row.evaluation_name, row.runs]),
		).toEqual([
			["inside", "Evaluation inside", 2],
			["root-one", "Root's evaluation", 4],
			["root-two", "Root's evaluation", 3],
		]);
		// A folder's evaluations, asked by their ids.
		expect(
			(await p.summary({ evaluation_ids: ["inside"] })).map((row) => [row.evaluation_id, row.runs]),
		).toEqual([["inside", 2]]);
	});

	it("reads a detector pass rate from its false results", async () => {
		const p = project();
		p.evaluation({ id: "detector", output_config: { true_is_failure: true } });
		p.evaluation({ id: "quality" });
		for (const id of ["detector", "quality"]) {
			for (let i = 0; i < 100; i++) p.result(id, verdict(i < 80));
		}
		const counted = Object.fromEntries((await p.summary()).map((row) => [row.evaluation_id, row]));
		expect(counted.detector?.pass_rate).toBe(20);
		expect(counted.quality?.pass_rate).toBe(80);
	});

	it("scopes the chart pass expression to a detector among the enabled evaluations", async () => {
		const p = project();
		p.evaluation({ id: "detector", output_config: { true_is_failure: true } });
		p.evaluation({ id: "quality" });
		// Their stats: 10 runs each, 2 and 8 true.
		for (let i = 0; i < 10; i++) p.result("detector", verdict(i < 2));
		for (let i = 0; i < 10; i++) p.result("quality", verdict(i < 8));
		// And a skip, which stores `false`: neither side of the ratio.
		p.result("detector", verdict(false, { $ai_evaluation_skipped: true }));
		const counted = Object.fromEntries((await p.summary()).map((row) => [row.evaluation_id, row]));
		expect(counted.detector).toMatchObject({ runs: 11, graded: 10, passed: 8, skipped: 1 });
		expect(counted.detector?.pass_rate).toBe(80);
		expect(counted.quality?.pass_rate).toBe(80);
	});

	it("excludes skipped runs from both counts, so a detector cannot count them as a pass", async () => {
		const p = project();
		p.evaluation({ id: "detector", output_config: { true_is_failure: true } });
		p.result("detector", verdict(true));
		p.result("detector", verdict(false));
		p.result("detector", verdict(false, { $ai_evaluation_skipped: true }));
		p.result("detector", verdict(false, { $ai_evaluation_skipped: true }));
		expect(await p.summaryOf("detector")).toMatchObject({
			runs: 4,
			graded: 2,
			passed: 1,
			failed: 1,
			skipped: 2,
			pass_rate: 50,
		});
		const outcomes = (await p.runs()).runs.map((run) => run.outcome).sort();
		expect(outcomes).toEqual(["fail", "pass", "skipped", "skipped"]);
	});
});

// ---------------------------------------------------------------------------
// utils.test.ts

/** PostHog's `makeEvaluationRunRow`'s defaults, as an event's properties. */
function runRow(
	overrides: {
		result?: unknown;
		applicable?: unknown;
		evaluationType?: string;
		resultType?: string | null;
		sentimentLabel?: string | null;
		sentimentScore?: unknown;
		skipped?: unknown;
	} = {},
): Json {
	const pick = <T>(key: keyof typeof overrides, fallback: T) =>
		key in overrides ? overrides[key] : fallback;
	const properties: Json = {
		$ai_target_event_id: "gen-1",
		$ai_target_id: "gen-1",
		$ai_target_type: "generation_uuid",
		$ai_trace_id: "trace-1",
		$ai_evaluation_reasoning: "Looks good",
		$ai_evaluation_result: pick("result", true),
		$ai_evaluation_applicable: pick("applicable", true),
		$ai_evaluation_runtime: pick("evaluationType", "llm_judge"),
		$ai_evaluation_result_type: pick("resultType", "boolean"),
		$ai_sentiment_label: pick("sentimentLabel", null),
		$ai_sentiment_score: pick("sentimentScore", null),
		$ai_evaluation_skipped: pick("skipped", null),
	};
	// A row's null is a property never set.
	return Object.fromEntries(Object.entries(properties).filter(([, value]) => value !== null));
}

describe.skipIf(!hasDuckDb())("utils.test.ts: mapEvaluationRunRow", () => {
	it.each<[unknown, string[] | null]>([
		[["resolved"], ["resolved"]],
		[[], []],
		[null, []],
		["invalid", null],
		[[1], null],
	])(
		"preserves categorical JSON %p without confusing empty and absent results",
		async (raw, expected) => {
			const p = project();
			p.result("eval-1", {
				...runRow({ result: null, resultType: "categorical" }),
				...(raw === null ? {} : { $ai_evaluation_categorical_result: raw }),
			});
			expect(await p.runOf("eval-1")).toMatchObject({
				result_type: "categorical",
				categories: expected,
				result: null,
			});
		},
	);

	it.each([false, "false"])(
		"keeps an inapplicable categorical result as N/A (%p)",
		async (applicable) => {
			const p = project();
			p.result("eval-1", runRow({ result: null, resultType: "categorical", applicable }));
			const run = await p.runOf("eval-1");
			expect(run.categories).toBeNull();
			expect(run.outcome).toBe("na");
		},
	);

	it.each([
		["a backfilled verdict", "backfill-1"],
		["a verdict written before these properties existed", null],
	])("maps the run time and backfill of %s", async (_case, backfillId) => {
		const p = project();
		p.result("eval-1", {
			...runRow(),
			...(backfillId
				? { $ai_evaluation_trigger: "backfill", $ai_evaluation_backfill_id: backfillId }
				: {}),
		});
		expect((await p.runOf("eval-1")).backfill_id).toBe(backfillId);
	});

	it.each([0, 0.5, -2, "0", "0.5", "-2"])(
		"keeps numeric score %p and its original bounds",
		async (score) => {
			const p = project();
			p.result("eval-1", {
				...runRow({ result: null, resultType: "numeric" }),
				$ai_evaluation_numeric_result: score,
				$ai_evaluation_numeric_result_min: -5,
				$ai_evaluation_numeric_result_max: 10,
			});
			expect(await p.runOf("eval-1")).toMatchObject({
				result_type: "numeric",
				result: null,
				numeric_result: Number(score),
			});
		},
	);

	it.each([null, true, false, "", "true", "false"])(
		"does not read a numeric score from the boolean result property (%p)",
		async (result) => {
			const p = project();
			p.result("eval-1", runRow({ result, resultType: "numeric" }));
			expect(await p.runOf("eval-1")).toMatchObject({ result: null, numeric_result: null });
		},
	);

	it("maps sentiment rows without coercing missing boolean results to false", async () => {
		const p = project();
		p.result(
			"eval-1",
			runRow({
				result: null,
				applicable: null,
				evaluationType: "sentiment",
				resultType: "sentiment",
				sentimentLabel: "positive",
				sentimentScore: "0.91",
			}),
		);
		const run = await p.runOf("eval-1");
		expect(run.result).toBeNull();
		expect(run.runtime).toBe("sentiment");
		expect(run.result_type).toBe("sentiment");
		expect(run.sentiment_label).toBe("positive");
		expect(run.outcome).toBe("na");
	});

	it("falls back to sentiment result type for older sentiment rows", async () => {
		const p = project();
		p.result(
			"eval-1",
			runRow({
				result: null,
				applicable: null,
				evaluationType: "sentiment",
				resultType: null,
				sentimentLabel: "negative",
			}),
		);
		const run = await p.runOf("eval-1");
		expect(run.result_type).toBe("sentiment");
		expect(run.result).toBeNull();
	});

	it("keeps absent boolean results as null instead of false", async () => {
		const p = project();
		p.result("eval-1", runRow({ result: null }));
		expect((await p.runOf("eval-1")).result).toBeNull();
	});

	// A skip carries result: false when the evaluation disallows N/A, so anything reading the
	// result alone reports a session that was never graded as one that failed.
	it.each([
		[true, true],
		["true", true],
		[false, false],
		[null, false],
	])("maps raw skipped %p to %p", async (skipped, expected) => {
		const p = project();
		p.result("eval-1", runRow({ skipped }));
		expect((await p.runOf("eval-1")).outcome === "skipped").toBe(expected);
	});

	it.each([true, "true", "True", "1"])("maps explicit pass result %p", async (result) => {
		const p = project();
		p.result("eval-1", runRow({ result }));
		expect((await p.runOf("eval-1")).result).toBe(true);
	});

	it.each([false, "false", "False", "0"])("maps explicit fail result %p", async (result) => {
		const p = project();
		p.result("eval-1", runRow({ result }));
		expect((await p.runOf("eval-1")).result).toBe(false);
	});

	it("maps explicitly non-applicable rows to null", async () => {
		const p = project();
		p.result("eval-1", runRow({ result: false, applicable: "false" }));
		expect((await p.runOf("eval-1")).result).toBeNull();
	});
});

describe.skipIf(!hasDuckDb())("utils.test.ts: queryEvaluationRuns", () => {
	it("narrows to one backfill as SQL rather than as a string", async () => {
		const p = project();
		p.result(
			"eval-1",
			verdict(true, { $ai_evaluation_trigger: "backfill", $ai_evaluation_backfill_id: "run-1" }),
		);
		p.result(
			"eval-1",
			verdict(true, { $ai_evaluation_trigger: "backfill", $ai_evaluation_backfill_id: "run-2" }),
		);
		p.result("eval-1", verdict(true));
		const { runs } = await p.runs({ evaluation_ids: ["eval-1"], backfill_id: "run-1" });
		expect(runs.map((run) => [run.backfill_id, run.trigger])).toEqual([["run-1", "backfill"]]);
	});

	it("leaves the runs unfiltered when no backfill is given", async () => {
		const p = project();
		p.result(
			"eval-1",
			verdict(true, { $ai_evaluation_trigger: "backfill", $ai_evaluation_backfill_id: "run-1" }),
		);
		p.result(
			"eval-1",
			scored(7, { $ai_evaluation_numeric_result_min: 0, $ai_evaluation_numeric_result_max: 10 }),
		);
		const { runs } = await p.runs({ evaluation_ids: ["eval-1"] });
		expect(runs).toHaveLength(2);
		expect(runs.map((run) => run.numeric_result).sort()).toEqual([7, null]);
	});
});

// ---------------------------------------------------------------------------
// The trace runners' `includeSentiment`.

/** `_create_ai_sentiment_evaluation_event`. */
function sentimentEvaluation(
	p: ReturnType<typeof project>,
	common: { trace: string; generation: string; at: string; person?: string; properties?: Json },
) {
	made++;
	p.events.push({
		person: common.person ?? "person1",
		event: "$ai_evaluation",
		at: common.at,
		id: `sentiment-${String(made).padStart(5, "0")}`,
		properties: {
			$ai_trace_id: common.trace,
			$ai_evaluation_runtime: "sentiment",
			$ai_target_event_id: common.generation,
			$ai_sentiment_label: "negative",
			$ai_sentiment_score: 0.8,
			$ai_sentiment_scores: { positive: 0.1, neutral: 0.1, negative: 0.8 },
			$ai_sentiment_messages: {
				"0": {
					label: "negative",
					score: 0.8,
					scores: { positive: 0.1, neutral: 0.1, negative: 0.8 },
				},
			},
			$ai_sentiment_message_count: 1,
			...common.properties,
		},
	});
}

describe.skipIf(!hasDuckDb())("test_trace_query_runner.py", () => {
	it("test_stored_sentiment_evaluations_are_mapped_to_trace_and_generation", async () => {
		const p = project();
		const generationId = "generation-id-1";
		p.generation({
			uuid: "0194b8f6-0000-7000-8000-000000000001",
			trace: "trace1",
			at: "2025-01-15T00:00:00Z",
			properties: { $ai_generation_id: generationId },
		});
		sentimentEvaluation(p, {
			trace: "trace1",
			generation: generationId,
			at: "2025-01-15T00:01:00Z",
		});
		const found = await p.trace({
			trace_id: "trace1",
			include_sentiment: true,
			window: { from: "2025-01-15T00:00:00Z", to: "2025-01-15T02:00:00Z" },
		});
		expect(found?.sentiment?.label).toBe("negative");
		expect(found?.sentiment?.score).toBe(0.8);
		expect(found?.sentiment?.messages[`${generationId}:0`]?.label).toBe("negative");
		expect(found?.events).toHaveLength(1);
		expect(found?.events[0]?.sentiment?.label).toBe("negative");
		expect(found?.events[0]?.sentiment?.messages["0"]?.score).toBe(0.8);
	});

	it("test_stored_sentiment_evaluation_lookup_is_opt_in", async () => {
		const p = project();
		p.generation({ uuid: "gen-1", trace: "trace1", at: "2025-01-15T00:00:00Z" });
		sentimentEvaluation(p, { trace: "trace1", generation: "gen-1", at: "2025-01-15T00:01:00Z" });
		const answer = await p.ask({
			kind: "ai_trace",
			trace_id: "trace1",
			window: { from: "2025-01-15T00:00:00Z", to: "2025-01-15T02:00:00Z" },
		});
		const found = (answer.body.results as { trace: TraceJson }).trace;
		expect(found).not.toHaveProperty("sentiment");
		expect(found.events[0]).not.toHaveProperty("sentiment");
		// Nothing read for it: one read, the trace's.
		expect(String((answer.body.meta as Json).sql).split(";\n")).toHaveLength(1);
	});
});

describe.skipIf(!hasDuckDb())("test_traces_query_runner.py", () => {
	it("test_stored_sentiment_evaluations_are_mapped_to_trace_and_generation", async () => {
		const p = project();
		const generationId = "generation-id-1";
		p.generation({
			uuid: "0194b8f6-0000-7000-8000-000000000001",
			trace: "trace1",
			at: "2025-01-15T00:00:00Z",
			properties: { $ai_parent_id: "trace1", $ai_generation_id: generationId },
		});
		sentimentEvaluation(p, {
			trace: "trace1",
			generation: generationId,
			at: "2025-01-15T00:01:00Z",
		});
		const listed = await p.traces({
			include_sentiment: true,
			window: { from: "2025-01-15T00:00:00Z", to: "2025-01-15T02:00:00Z" },
		});
		expect(listed).toHaveLength(1);
		const [found] = listed as [TraceJson];
		expect(found.sentiment?.label).toBe("negative");
		expect(found.sentiment?.score).toBe(0.8);
		expect(found.sentiment?.messages[`${generationId}:0`]?.label).toBe("negative");
		expect(found.events).toHaveLength(1);
		// The list gives a trace's sentiment alone.
		expect(found.events[0]?.sentiment ?? null).toBeNull();
	});

	it("test_stored_sentiment_evaluation_lookup_is_opt_in", async () => {
		const p = project();
		p.generation({
			uuid: "gen-1",
			trace: "trace1",
			at: "2025-01-15T00:00:00Z",
			properties: { $ai_parent_id: "trace1" },
		});
		sentimentEvaluation(p, { trace: "trace1", generation: "gen-1", at: "2025-01-15T00:01:00Z" });
		const answer = await p.ask({
			kind: "ai_traces",
			window: { from: "2025-01-15T00:00:00Z", to: "2025-01-15T02:00:00Z" },
		});
		const listed = (answer.body.results as { traces: TraceJson[] }).traces;
		expect(listed).toHaveLength(1);
		expect(listed[0]).not.toHaveProperty("sentiment");
		// Nothing read for it: the page's read and its rows'.
		expect(String((answer.body.meta as Json).sql).split(";\n")).toHaveLength(2);
	});
});

describe.skipIf(!hasDuckDb())("test_session_query_runner.py", () => {
	it("test_includes_sentiment_when_requested", async () => {
		const p = project();
		const generationId = "generation-session-sentiment";
		p.generation({
			uuid: "gen-session",
			trace: "trace-sentiment",
			at: "2025-01-15T00:00:00Z",
			properties: {
				$ai_session_id: "session-sentiment",
				$ai_generation_id: generationId,
				$ai_input: [{ role: "user", content: "hello" }],
				$ai_output_choices: [{ role: "assistant", content: "hi" }],
			},
		});
		sentimentEvaluation(p, {
			trace: "trace-sentiment",
			generation: generationId,
			at: "2025-01-15T00:01:00Z",
		});
		const listed = await p.traces({
			ai_session_id: "session-sentiment",
			events: "all",
			include_sentiment: true,
		});
		expect(listed).toHaveLength(1);
		const [found] = listed as [TraceJson];
		expect(found.sentiment?.label).toBe("negative");
		expect(found.sentiment?.score).toBe(0.8);
		expect(found.sentiment?.messages[`${generationId}:0`]?.label).toBe("negative");
		expect(found.events).toHaveLength(1);
		expect(found.events[0]?.sentiment?.label).toBe("negative");
		expect(found.events[0]?.sentiment?.messages["0"]?.score).toBe(0.8);
	});
});

// ---------------------------------------------------------------------------
// This file's own.

describe.skipIf(!hasDuckDb())("ai_evaluation_runs (this API's own)", () => {
	it("answers a judged generation's result as a run emits it", async () => {
		const p = project();
		p.evaluation({ id: "judge", name: "Helpful now" });
		p.generation({
			uuid: "gen-1",
			trace: "trace-1",
			at: "2025-01-15T10:00:00Z",
			properties: { $ai_session_id: "chat-1" },
		});
		p.emitted(
			"judge",
			{
				uuid: "gen-1",
				at: "2025-01-15T10:00:00Z",
				properties: { $ai_trace_id: "trace-1", $session_id: "web-1", $ai_prompt_name: "support" },
			},
			{
				result_type: "boolean",
				reasoning: "It answered the question.",
				verdict: true,
				model: "@cf/google/gemma-4-26b-a4b-it",
				provider: "workers_ai",
				input_tokens: 3000,
				output_tokens: 200,
				key_type: "workers_ai",
				input_cost_usd: 0.0003,
				output_cost_usd: 0.00006,
			},
		);
		const { runs } = await p.runs();
		expect(runs).toEqual([
			{
				uuid: expect.any(String),
				timestamp: "2025-01-15T10:01:00Z",
				evaluation_id: "judge",
				evaluation_name: "Helpful now",
				runtime: "llm_judge",
				result_type: "boolean",
				outcome: "pass",
				result: true,
				numeric_result: null,
				categories: null,
				sentiment_label: null,
				reasoning: "It answered the question.",
				skip_reason: null,
				target_type: "generation_uuid",
				target_id: "gen-1",
				trace_id: "trace-1",
				ai_session_id: null,
				session_id: "web-1",
				distinct_id: "d-person1",
				trigger: "live",
				backfill_id: null,
				model: "@cf/google/gemma-4-26b-a4b-it",
				provider: "workers_ai",
				input_tokens: 3000,
				output_tokens: 200,
				cost_usd: expect.closeTo(0.00036, 15),
			},
		]);
	});

	it("goes newest first, a page at a time, each page reading the first page's window", async () => {
		const p = project();
		for (let i = 0; i < 5; i++) p.result("eval", verdict(true), { time: `0${i + 1}:00:00` });
		const page = async (cursor: unknown, now: string) => {
			// The last 7 days, the window unless said.
			const answer = await p.ask({ kind: "ai_evaluation_runs", limit: 2, cursor }, now);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return answer.body.results as { runs: RunJson[]; next_cursor: string | null };
		};
		const first = await page(undefined, NOW);
		expect(first.runs.map((run) => run.timestamp)).toEqual([
			"2025-01-15T05:00:00Z",
			"2025-01-15T04:00:00Z",
		]);
		// Asked a month later, when the last 7 days hold none of them: the cursor's window is the
		// first page's.
		const second = await page(first.next_cursor, "2025-02-15T00:00:00Z");
		expect(second.runs.map((run) => run.timestamp)).toEqual([
			"2025-01-15T03:00:00Z",
			"2025-01-15T02:00:00Z",
		]);
		const third = await page(second.next_cursor, "2025-02-15T00:00:00Z");
		expect(third.runs.map((run) => run.timestamp)).toEqual(["2025-01-15T01:00:00Z"]);
		expect(third.next_cursor).toBeNull();
		// A cursor is the question's own.
		const refused = await p.ask({
			kind: "ai_evaluation_runs",
			limit: 2,
			outcome: "fail",
			cursor: first.next_cursor,
		});
		expect([refused.status, refused.body.attr]).toEqual([400, "cursor"]);
	});

	it("reads only what its filters name", async () => {
		const p = project();
		p.generation({
			uuid: "g-1",
			trace: "t-1",
			at: "2025-01-15T10:00:00Z",
			properties: { $ai_session_id: "s-1" },
		});
		p.generation({ uuid: "g-2", trace: "t-1", at: "2025-01-15T10:00:30Z" });
		p.generation({ uuid: "g-3", trace: "t-2", at: "2025-01-15T11:00:00Z" });
		p.result("a", verdict(true, { $ai_trace_id: "t-1", $ai_target_id: "g-2" }), {
			time: "10:01:00",
		});
		p.result("a", verdict(false, { $ai_trace_id: "t-2", $ai_target_id: "g-3" }), {
			time: "11:01:00",
		});
		p.result(
			"b",
			verdict(true, { $ai_trace_id: "t-1", $ai_target_type: "trace_id", $ai_target_id: "t-1" }),
			{ time: "10:40:00" },
		);
		p.result(
			"b",
			verdict(false, {
				$ai_session_id: "s-1",
				$ai_target_type: "session_id",
				$ai_target_id: "s-1",
			}),
			{ time: "11:30:00" },
		);
		p.result(
			"c",
			verdict(true, { $ai_evaluation_trigger: "backfill", $ai_evaluation_backfill_id: "bf-1" }),
			{ time: "09:00:00" },
		);
		const targets = async (question: Json) =>
			(await p.runs(question)).runs.map((run) => `${run.evaluation_id}:${run.target_id ?? "-"}`);
		expect(await targets({ evaluation_ids: ["b", "c"] })).toEqual(["b:s-1", "b:t-1", "c:-"]);
		// A trace's own results and its generations'.
		expect(await targets({ trace_id: "t-1" })).toEqual(["b:t-1", "a:g-2"]);
		// A session's own, and its traces' and their generations', a trace being the session's where
		// one of its events carries it.
		expect(await targets({ ai_session_id: "s-1" })).toEqual(["b:s-1", "b:t-1", "a:g-2"]);
		expect(await targets({ backfill_id: "bf-1" })).toEqual(["c:-"]);
		expect(await targets({ outcome: "fail" })).toEqual(["b:s-1", "a:g-3"]);
		expect(await targets({ outcome: "pass", trace_id: "t-1" })).toEqual(["b:t-1", "a:g-2"]);
	});

	it("counts a result stored twice once, and a result judged twice by its later copy", async () => {
		const p = project();
		p.result("eval", verdict(true), { id: "stored-twice", time: "10:00:00" });
		p.result("eval", verdict(true), { id: "stored-twice", time: "10:00:00" });
		// A queue's second delivery judged it again, under the one uuid the run derives.
		p.result("eval", verdict(true), { id: "judged-twice", time: "11:00:00" });
		p.result("eval", verdict(false, { $ai_evaluation_reasoning: "On second thought, no." }), {
			id: "judged-twice",
			time: "11:00:20",
		});
		const { runs } = await p.runs();
		expect(runs.map((run) => [run.uuid, run.outcome, run.reasoning])).toEqual([
			["judged-twice", "fail", "On second thought, no."],
			["stored-twice", "pass", "Looks good"],
		]);
		expect(await p.summaryOf("eval")).toMatchObject({ runs: 2, passed: 1, failed: 1 });
	});

	it("names a result by its evaluation's name now, else by the one it was emitted under", async () => {
		const p = project();
		p.evaluation({ id: "renamed", name: "Its name now" });
		p.result("renamed", verdict(true));
		p.result("gone", verdict(true));
		const names = (await p.runs()).runs.map((run) => [run.evaluation_id, run.evaluation_name]);
		expect(names.sort()).toEqual([
			["gone", "Evaluation gone"],
			["renamed", "Its name now"],
		]);
	});

	it("is priced, and on a dry run answers its price and SQL alone", async () => {
		const p = project();
		p.result("eval", verdict(true));
		const files = {
			snapshot_id: "1",
			files: [
				{
					content: 0 as const,
					file_size: 50_000_000,
					record_count: 1_000_000,
					ingest: {
						min: Date.parse("2025-01-01T00:00:00Z"),
						max: Date.parse("2025-02-01T00:00:00Z"),
					},
					columns: {
						event: 1_000_000,
						timestamp: 2_000_000,
						__ingest_ts: 1_000_000,
						properties: 30_000_000,
						event_id: 4_000_000,
					},
				},
			],
		};
		for (const kind of ["ai_evaluation_runs", "ai_evaluation_summary"]) {
			const dry = await p.ask({ kind, window: DAY, dry_run: true }, NOW, {
				tableFiles: async () => files,
			});
			expect(dry.status, JSON.stringify(dry.body)).toBe(200);
			expect(dry.body.results).toBeNull();
			const meta = dry.body.meta as { estimate: { bytes: number }; sql: string };
			expect(meta.sql).toContain("$ai_evaluation");
			expect(meta.estimate.bytes).toBeGreaterThan(30_000_000);
			const over = await p.ask({ kind, window: DAY, max_bytes: 1_000_000 }, NOW, {
				tableFiles: async () => files,
			});
			expect(over.status).toBe(422);
			expect(over.body).toMatchObject({ code: "over_budget", attr: "max_bytes" });
		}
	});

	it("needs `llm_analytics:read`", async () => {
		const p = project();
		const tokens = new MemoryTokenStore();
		const issued = async (scopes: string[]) => {
			const response = await handleApi(
				new Request("https://example.com/v0/tokens", {
					method: "POST",
					headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
					body: JSON.stringify({ label: "t", scopes }),
				}),
				ENV,
				{ tokens, now: () => Date.parse(NOW), engine: { run: async () => ({ rows: [] }) } },
			);
			if (!response) throw new Error("not an API path");
			return ((await response.json()) as Json).token as string;
		};
		const reader = await issued(["query:read", "evaluation:read"]);
		for (const kind of ["ai_evaluation_runs", "ai_evaluation_summary"]) {
			const refused = await p.ask({ kind }, NOW, { tokens, token: reader });
			expect(refused.status).toBe(403);
			expect((refused.body.extra as Json).scope).toBe("llm_analytics:read");
		}
		const allowed = await issued(["llm_analytics:read"]);
		expect(
			(await p.ask({ kind: "ai_evaluation_runs" }, NOW, { tokens, token: allowed })).status,
		).toBe(200);
	});
});

describe.skipIf(!hasDuckDb())("ai_evaluation_summary (this API's own)", () => {
	it("counts each evaluation's results, its scores' mean, its categories and its judges' spend", async () => {
		const p = project();
		p.evaluation({ id: "judge" });
		p.evaluation({
			id: "score",
			output_type: "numeric",
			output_config: { passing_rule: { operator: "gte", threshold: 3 } },
		});
		p.evaluation({
			id: "pick",
			output_type: "categorical",
			output_config: categoricalConfig({ categories: ["fast", "resolved"] }),
		});
		p.evaluation({ id: "mood", evaluation_type: "sentiment", output_type: "sentiment" });
		p.result(
			"judge",
			verdict(true, { $ai_input_tokens: 1000, $ai_output_tokens: 100, $ai_total_cost_usd: 0.0002 }),
		);
		p.result(
			"judge",
			verdict(false, { $ai_input_tokens: 2000, $ai_output_tokens: 50, $ai_total_cost_usd: 0.0003 }),
		);
		// A skip that reached the provider was billed.
		p.result(
			"judge",
			verdict(false, {
				$ai_evaluation_skipped: true,
				$ai_evaluation_skip_reason: "unparseable",
				$ai_input_tokens: 500,
				$ai_output_tokens: 0,
				$ai_total_cost_usd: 0.0001,
			}),
		);
		p.result("judge", {
			$ai_evaluation_result_type: "boolean",
			$ai_evaluation_allows_na: true,
			$ai_evaluation_applicable: false,
		});
		p.result("score", scored(4));
		p.result("score", scored(2.5));
		p.result("score", scored(5));
		p.result("score", scored(null));
		p.result("pick", chose(["fast", "resolved"]));
		p.result("pick", chose(["fast"]));
		p.result("pick", chose(["slow", "fast"]));
		p.result("pick", chose([]));
		p.result("mood", {
			$ai_evaluation_runtime: "sentiment",
			$ai_evaluation_result_type: "sentiment",
			$ai_sentiment_label: "positive",
		});
		const counted = Object.fromEntries((await p.summary()).map((row) => [row.evaluation_id, row]));
		expect(counted.judge).toEqual({
			evaluation_id: "judge",
			evaluation_name: "Evaluation judge",
			runs: 4,
			graded: 2,
			passed: 1,
			failed: 1,
			not_applicable: 1,
			skipped: 1,
			pass_rate: 50,
			numeric_mean: null,
			categories: {},
			input_tokens: 3500,
			output_tokens: 150,
			cost_usd: expect.closeTo(0.0006, 12),
		});
		expect(counted.score).toMatchObject({
			runs: 4,
			graded: 3,
			passed: 2,
			failed: 1,
			not_applicable: 1,
			numeric_mean: 11.5 / 3,
			cost_usd: null,
			input_tokens: 0,
		});
		expect(counted.score?.pass_rate).toBe((2 / 3) * 100);
		expect(counted.pick).toMatchObject({
			runs: 4,
			graded: 4,
			passed: 2,
			failed: 2,
			categories: { fast: 3, resolved: 1, slow: 1 },
		});
		expect(counted.mood).toMatchObject({
			runs: 1,
			graded: 0,
			passed: 0,
			failed: 0,
			not_applicable: 0,
			pass_rate: null,
		});
	});

	it("grades odd results by PostHog's rules", async () => {
		const p = project();
		p.evaluation({
			id: "score",
			output_type: "numeric",
			output_config: { passing_rule: { operator: "gte", threshold: 3 } },
		});
		p.evaluation({
			id: "pick",
			output_type: "categorical",
			output_config: categoricalConfig({ categories: ["fast"] }),
		});
		p.result("score", scored(4));
		// A score marked not applicable is not graded (`EVALUATION_NUMERIC_GRADED_HOGQL`).
		p.result("score", scored(9, { $ai_evaluation_applicable: false }));
		// A score that is no number is graded, and fails, but is no part of the mean (`toFloat`).
		p.result("score", {
			$ai_evaluation_result_type: "numeric",
			$ai_evaluation_numeric_result: "n/a",
		});
		// A key chosen twice is counted once.
		p.result("pick", chose(["fast", "fast"]));
		// A skip is skipped, though a categorical one is written not applicable too.
		p.result("pick", chose(["fast"]));
		p.result(
			"pick",
			chose(null, { $ai_evaluation_skipped: true, $ai_evaluation_skip_reason: "unparseable" }),
		);
		const counted = Object.fromEntries((await p.summary()).map((row) => [row.evaluation_id, row]));
		expect(counted.score).toMatchObject({
			runs: 3,
			graded: 2,
			passed: 1,
			failed: 1,
			not_applicable: 1,
			numeric_mean: 4,
		});
		expect(counted.pick).toMatchObject({
			runs: 3,
			graded: 2,
			passed: 2,
			not_applicable: 0,
			skipped: 1,
			categories: { fast: 2 },
		});
		// A result from before result types is a boolean's (`EVALUATION_BOOLEAN_GRADED_HOGQL`).
		p.result("untyped", { $ai_evaluation_result: true });
		p.result("untyped", { $ai_evaluation_result: false });
		expect(await p.summaryOf("untyped")).toMatchObject({ graded: 2, passed: 1, failed: 1 });
	});

	it("counts by interval, in the project's zone", async () => {
		const p = project();
		p.result("eval", verdict(true), { time: "03:00:00" });
		p.result("eval", verdict(false), { time: "03:30:00" });
		p.result("eval", verdict(true), { time: "12:00:00" });
		const hours = await p.summary({ interval: "hour" });
		expect(hours.map((row) => [row.interval_start, row.runs, row.passed])).toEqual([
			["2025-01-15T03:00:00Z", 2, 1],
			["2025-01-15T12:00:00Z", 1, 1],
		]);
		// New York's day starts at 05:00 UTC in January: 03:00 is the day before's.
		const days = await p.summary({ interval: "day", timezone: "America/New_York" });
		expect(days.map((row) => [row.interval_start, row.runs, row.pass_rate])).toEqual([
			["2025-01-14T00:00:00-05:00", 2, 50],
			["2025-01-15T00:00:00-05:00", 1, 100],
		]);
		// Without one, a row an evaluation.
		expect((await p.summary()).map((row) => [row.interval_start, row.runs])).toEqual([
			[undefined, 3],
		]);
	});

	it("refuses intervals more than one answer holds, before reading", async () => {
		const p = project();
		const refused = await p.ask({
			kind: "ai_evaluation_summary",
			window: { from: "2010-01-01T00:00:00Z", to: "2025-01-16T00:00:00Z" },
			interval: "hour",
		});
		expect([refused.status, refused.body.attr]).toEqual([400, "interval"]);
	});
});

describe.skipIf(!hasDuckDb())("include_sentiment's read (this API's own)", () => {
	const sentimentOf = (label: string, scores: Record<string, number>): Json => ({
		$ai_sentiment_label: label,
		$ai_sentiment_score: scores[label],
		$ai_sentiment_scores: scores,
		$ai_sentiment_messages: { "0": { label, score: scores[label], scores } },
		$ai_sentiment_message_count: 1,
	});

	it("reads each generation's latest result, a later skip hiding nothing", async () => {
		const p = project();
		p.generation({ uuid: "gen-1", trace: "t", at: "2025-01-15T00:00:00Z" });
		sentimentEvaluation(p, { trace: "t", generation: "gen-1", at: "2025-01-15T00:01:00Z" });
		sentimentEvaluation(p, {
			trace: "t",
			generation: "gen-1",
			at: "2025-01-15T00:02:00Z",
			properties: sentimentOf("positive", { positive: 0.9, neutral: 0.05, negative: 0.05 }),
		});
		// A rerun that skipped sets no sentiment.
		sentimentEvaluation(p, {
			trace: "t",
			generation: "gen-1",
			at: "2025-01-15T00:03:00Z",
			properties: {
				$ai_sentiment_label: null,
				$ai_sentiment_score: null,
				$ai_sentiment_scores: null,
				$ai_sentiment_messages: null,
				$ai_sentiment_message_count: null,
				$ai_evaluation_skipped: true,
			},
		});
		const found = await p.trace({
			trace_id: "t",
			at: "2025-01-15T00:00:00Z",
			include_sentiment: true,
		});
		expect(found?.events[0]?.sentiment).toMatchObject({ label: "positive", score: 0.9 });
		expect(found?.sentiment).toMatchObject({ label: "positive", score: 0.9 });
	});

	it("sums a trace up from its generations, by the 0.15 margin", async () => {
		const p = project();
		p.generation({ uuid: "gen-1", trace: "t", at: "2025-01-15T00:00:00Z" });
		p.generation({ uuid: "gen-2", trace: "t", at: "2025-01-15T00:00:10Z" });
		p.generation({ uuid: "gen-3", trace: "u", at: "2025-01-15T00:00:20Z" });
		p.generation({ uuid: "gen-4", trace: "u", at: "2025-01-15T00:00:30Z" });
		const at = "2025-01-15T00:01:00Z";
		sentimentEvaluation(p, {
			trace: "t",
			generation: "gen-1",
			at,
			properties: sentimentOf("negative", { positive: 0.1, neutral: 0.1, negative: 0.8 }),
		});
		sentimentEvaluation(p, {
			trace: "t",
			generation: "gen-2",
			at,
			properties: sentimentOf("positive", { positive: 0.7, neutral: 0.2, negative: 0.1 }),
		});
		// Polar, but within the margin of neutral: neutral.
		sentimentEvaluation(p, {
			trace: "u",
			generation: "gen-3",
			at,
			properties: sentimentOf("negative", { positive: 0.05, neutral: 0.4, negative: 0.55 }),
		});
		sentimentEvaluation(p, {
			trace: "u",
			generation: "gen-4",
			at,
			properties: sentimentOf("neutral", { positive: 0.05, neutral: 0.5, negative: 0.45 }),
		});
		const listed = Object.fromEntries(
			(await p.traces({ window: DAY, include_sentiment: true })).map((one) => [
				one.id,
				one.sentiment,
			]),
		);
		expect(listed.t).toMatchObject({
			label: "negative",
			score: 0.45,
			scores: { positive: 0.4, neutral: 0.15, negative: 0.45 },
			message_count: 2,
		});
		expect(Object.keys(listed.t?.messages ?? {}).sort()).toEqual(["gen-1:0", "gen-2:0"]);
		expect(listed.u).toMatchObject({
			label: "neutral",
			score: 0.45,
			scores: { negative: 0.5, neutral: 0.45 },
		});
	});

	it("reads values stored as text as PostHog reads them, and leaves out a count of 0", async () => {
		const p = project();
		p.generation({ uuid: "gen-1", trace: "t", at: "2025-01-15T00:00:00Z" });
		p.generation({ uuid: "gen-2", trace: "t", at: "2025-01-15T00:00:10Z" });
		sentimentEvaluation(p, {
			trace: "t",
			generation: "gen-1",
			at: "2025-01-15T00:01:00Z",
			properties: {
				$ai_sentiment_label: "positive",
				$ai_sentiment_score: "0.75",
				$ai_sentiment_scores: '{"positive":0.75,"neutral":0.2,"negative":0.05}',
				$ai_sentiment_messages: {},
				$ai_sentiment_message_count: "2",
			},
		});
		sentimentEvaluation(p, {
			trace: "t",
			generation: "gen-2",
			at: "2025-01-15T00:01:00Z",
			properties: { $ai_sentiment_message_count: 0 },
		});
		const found = await p.trace({
			trace_id: "t",
			at: "2025-01-15T00:00:00Z",
			include_sentiment: true,
		});
		const byUuid = Object.fromEntries(
			(found?.events ?? []).map((event) => [event.uuid, event.sentiment]),
		);
		expect(byUuid["gen-1"]).toMatchObject({ label: "positive", score: 0.75, message_count: 2 });
		expect(byUuid["gen-2"]).toBeNull();
		expect(found?.sentiment).toMatchObject({ label: "positive", score: 0.75, message_count: 0 });
	});

	it("reads evaluations up to the lag and a run's start after the trace's last event", async () => {
		const p = project();
		p.generation({ uuid: "gen-1", trace: "t", at: "2025-01-15T00:00:00Z" });
		p.generation({ uuid: "gen-2", trace: "t", at: "2025-01-15T00:00:10Z" });
		// An hour and five minutes after: within the lag and the ten minutes a run may take to start.
		sentimentEvaluation(p, { trace: "t", generation: "gen-1", at: "2025-01-15T01:05:10Z" });
		// Two hours after: past them.
		sentimentEvaluation(p, { trace: "t", generation: "gen-2", at: "2025-01-15T02:00:10Z" });
		const found = await p.trace({
			trace_id: "t",
			at: "2025-01-15T00:00:00Z",
			include_sentiment: true,
			// Without filters, which read the whole trace's evaluations, the project's default among them.
			filter_test_accounts: false,
		});
		const byUuid = Object.fromEntries(
			(found?.events ?? []).map((event) => [event.uuid, event.sentiment?.label ?? null]),
		);
		expect(byUuid).toEqual({ "gen-1": "negative", "gen-2": null });
	});

	it("sums a trace up whole, whichever of its events its filters read", async () => {
		const p = project();
		p.generation({
			uuid: "gen-1",
			trace: "t",
			at: "2025-01-15T00:00:00Z",
			properties: { $ai_model: "a" },
		});
		p.generation({
			uuid: "gen-2",
			trace: "t",
			at: "2025-01-15T03:00:00Z",
			properties: { $ai_model: "b" },
		});
		sentimentEvaluation(p, {
			trace: "t",
			generation: "gen-1",
			at: "2025-01-15T00:01:00Z",
			properties: sentimentOf("negative", { positive: 0.1, neutral: 0.1, negative: 0.8 }),
		});
		sentimentEvaluation(p, {
			trace: "t",
			generation: "gen-2",
			at: "2025-01-15T03:01:00Z",
			properties: sentimentOf("positive", { positive: 0.7, neutral: 0.2, negative: 0.1 }),
		});
		const found = await p.trace({
			trace_id: "t",
			at: "2025-01-15T00:00:00Z",
			include_sentiment: true,
			filters: [{ type: "event", key: "$ai_model", operator: "exact", value: "a" }],
		});
		expect(found?.events.map((event) => event.uuid)).toEqual(["gen-1"]);
		expect(found?.events[0]?.sentiment?.label).toBe("negative");
		expect(Object.keys(found?.sentiment?.messages ?? {}).sort()).toEqual(["gen-1:0", "gen-2:0"]);
	});

	it("prices its read with the trace questions' own", async () => {
		const p = project();
		p.generation({ uuid: "gen-1", trace: "t", at: "2025-01-15T00:00:00Z" });
		const files = {
			snapshot_id: "1",
			files: [
				{
					content: 0 as const,
					file_size: 50_000_000,
					record_count: 1_000_000,
					ingest: {
						min: Date.parse("2025-01-01T00:00:00Z"),
						max: Date.parse("2025-02-01T00:00:00Z"),
					},
					columns: {
						event: 1_000_000,
						timestamp: 2_000_000,
						__ingest_ts: 1_000_000,
						properties: 30_000_000,
						event_id: 4_000_000,
					},
				},
			],
		};
		const tableFiles = async () => files;
		for (const question of [{ kind: "ai_traces" }, { kind: "ai_trace", trace_id: "t" }]) {
			const plain = await p.ask({ ...question, dry_run: true }, NOW, { tableFiles });
			const felt = await p.ask({ ...question, dry_run: true, include_sentiment: true }, NOW, {
				tableFiles,
			});
			const sql = (answer: typeof plain) => String((answer.body.meta as Json).sql).split(";\n");
			const bytes = (answer: typeof plain) =>
				((answer.body.meta as Json).estimate as { bytes: number }).bytes;
			expect(sql(felt)).toHaveLength(sql(plain).length + 1);
			expect(bytes(felt)).toBeGreaterThan(bytes(plain));
		}
	});
});
