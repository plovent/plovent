/**
 * A session evaluated whole (`session.ts`), held to PostHog's tests at
 * `019dfc5109`
 * (`posthog/temporal/ai_observability/test_run_session_evaluation.py`). Each
 * test is named after PostHog's, a parameterized row after pytest's id;
 * `test_outputs_across_targets`' rows as `hog.test.ts` names its Hog half.
 *
 * Counts: 74 cases, a parameterized row each. 70 are ported: 46 here;
 * `TestCountSessionEvents` (3) in
 * `packages/api/src/evaluationunits.node.test.ts`, as the count is a read
 * through DuckDB there; and 21 with the Hog runs in `hog.test.ts`,
 * `TestBuildSessionHogGlobals` (5), the Hog half of
 * `TestExecuteSessionActivities.test_outputs_across_targets` (15) and
 * `test_our_bug_page_names_the_session_target` (1). Left out, 4: the
 * `property_access_restricted` rows of
 * `test_hog_skips_carry_a_session_specific_reason` and
 * `test_judge_skips_without_judging` (2 each), as Plovent has no property
 * access control.
 *
 * How PostHog's setup maps here: a patched `fetch_session_for_evaluation`,
 * `_count_session_events`, `_sum_session_payload_bytes`,
 * `SessionQueryRunner` or `query_ai_events` is a `UnitReads` answering what
 * the patch answers, its calls kept (`unitreads.fixture.ts`), and a patched
 * fetch outcome the reads that make it; `_trace` is `sessionTrace`; a
 * patched `JUDGE_SESSION_MAX_CHARS` is `formatSessionForJudge`'s budget; the
 * judge's patched `model_spec` and `Client` are an OpenAI key, the model
 * named, whose `fetch` answers the judge's reply.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - `test_queries_in_evaluation_mode_with_both_date_bounds`: the runner's
 *   evaluation mode, which refuses an unbounded read and the events table's
 *   stripped fallback, has no counterpart: every read here is bounded, of
 *   one table. Held: both bounds, and the 10,000 traces asked for.
 * - `test_preview_applies_user_to_sampling_and_session_reads`: its `user`
 *   is access control's. Held instead: the windows the sample and the fetch
 *   read.
 *
 * Then Plovent's own: an evaluation no session run can run is refused
 * before anything is read; a sampled session the fetch skips says why; the
 * fetch's bounds, and a session of no traces; the judge's framing; the
 * Workflow's four runs (`unitruns.ts`); and the dry run's three sessions.
 */

import { compileDestinationCode } from "@plovent/destinations";
import { describe, expect, it } from "vitest";
import { sessionFetchLookbackSeconds } from "./aggregate.ts";
import { compileEvaluationHog } from "./compile.ts";
import type { HogUnitEvent } from "./hog.ts";
import { executeLlmJudge } from "./judge.ts";
import { chatCompletion, jsonResponse } from "./models/fetch.fixture.ts";
import { payloadBudgetBytes } from "./payload.ts";
import { NonRetryableRunError } from "./runerror.ts";
import { MAX_SESSION_EVAL_EVENTS } from "./configs.ts";
import {
	executeSessionHogEval,
	executeSessionLlmJudge,
	fetchSessionForEvaluation,
	formatSessionForJudge,
	JUDGE_SESSION_MAX_CHARS,
	MAX_SESSION_TRACES,
	runHogEvalOverRecentSessions,
	SESSION_SKIP_REASONING,
} from "./session.ts";
import { executeTraceLlmJudge } from "./trace.ts";
import type { EvaluationResult, StoredEvaluation } from "./types.ts";
import type { ExecuteSessionEvaluationInputs } from "./unitinputs.ts";
import { unitExecutors } from "./unitruns.ts";
import {
	memoryReads,
	neverJudged,
	openAiJudge,
	type UnitReadAnswers,
	unitEvaluation,
} from "./unitreads.fixture.ts";
import type { UnitTrace } from "./unitreads.ts";

const FROZEN_NOW = Date.parse("2024-01-01T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** PostHog's `_trace`: one generation a trace unless said, made now unless said. */
function sessionTrace(
	traceId: string,
	options: { cost: number; latency: number; eventCount?: number; createdAt?: number },
): UnitTrace {
	return {
		id: traceId,
		created_at: new Date(options.createdAt ?? FROZEN_NOW).toISOString(),
		name: null,
		ai_session_id: null,
		input_state: null,
		output_state: null,
		total_cost: options.cost,
		total_latency: options.latency,
		events: Array.from({ length: options.eventCount ?? 1 }, (): HogUnitEvent => ({
			uuid: crypto.randomUUID(),
			event: "$ai_generation",
			timestamp: new Date(FROZEN_NOW).toISOString(),
			properties: {
				$ai_input: [{ role: "user", content: "hi" }],
				$ai_model: "gpt-4",
				$ai_latency: 0.5,
				$ai_total_cost_usd: 0.002,
			},
		})),
	};
}

/** The first event of a trace, whose properties a test changes. */
const firstEvent = (trace: UnitTrace) => trace.events[0] as HogUnitEvent;

const sessionInputs = (evaluation: StoredEvaluation): ExecuteSessionEvaluationInputs => ({
	evaluation,
	project: "test",
	session_id: "s-1",
	window_start: FROZEN_NOW,
	window_end: null,
});

/** The reads that answer a session's fetch with its traces: one event a trace, a small payload. */
const fetchedTraces = (traces: UnitTrace[], hasMore = false): UnitReadAnswers => ({
	sessionCount: { event_count: traces.length, first_seen: FROZEN_NOW },
	payloadBytes: 0,
	sessionTraces: { traces, has_more: hasMore },
});

/** Python's `str` of a boolean, as pytest writes it in an id. */
const py = (value: boolean) => (value ? "True" : "False");

describe("TestSessionFetchLookback", () => {
	it.each([
		// Never shorter than the trace lookback, so a short-window session still sees the
		// events that arrived before its first matching generation.
		["60-expected0", 60, DAY / 1000],
		["86400-expected1", 86_400, DAY / 1000],
		["604800-expected2", 7 * 24 * 3600, (7 * DAY) / 1000],
	])("test_covers_the_whole_settle_budget[%s]", (_id, maxAgeSeconds, expected) => {
		expect(sessionFetchLookbackSeconds(maxAgeSeconds)).toBe(expected);
	});
});

describe("TestFormatSessionForJudge", () => {
	it("test_returns_none_rather_than_silently_dropping_trailing_traces", () => {
		// A final cut to JUDGE_SESSION_MAX_CHARS would drop the closing traces with no marker, so the
		// caller must skip the session instead of judging a partial transcript.
		const traces = Array.from({ length: 260 }, (_, i) =>
			sessionTrace(`t${i}`, { cost: 0, latency: 0, eventCount: 100 }),
		);

		expect(formatSessionForJudge(traces)).toBeNull();
	});

	it("test_many_small_traces_are_judged_rather_than_skipped_on_count_alone", () => {
		// The overflow check must measure the rendered transcript, not `per_trace_budget * n`. The
		// product form made this a hard cliff at 251 traces however little they contained, so a long
		// thin conversation was skipped while its content sat far inside the budget.
		const traces = Array.from({ length: 400 }, (_, i) =>
			sessionTrace(`t${i}`, { cost: 0, latency: 0 }),
		);

		const rendered = formatSessionForJudge(traces);

		expect(rendered).not.toBeNull();
		expect(rendered?.length).toBeLessThanOrEqual(JUDGE_SESSION_MAX_CHARS);
		expect(rendered).toContain("t399");
	});

	it.each(
		(
			[
				[300_000, 4_000, false, false],
				[600_000, 300_000, true, false],
				[600_000, 600_000, true, true],
			] as const
		).map((row) => [`${row[0]}-${row[1]}-${py(row[2])}-${py(row[3])}`, ...row] as const),
	)(
		"test_preserves_every_trace_and_only_truncates_content_when_the_session_exceeds_budget[%s]",
		(_id, contentLength, outputLength, shouldTruncate, shouldTruncateOutput) => {
			const traces = [
				sessionTrace("t-alpha", { cost: 0, latency: 0 }),
				sessionTrace("t-beta", { cost: 0, latency: 0 }),
			];
			const content = `start ${"x".repeat(contentLength / 2)} critical evidence ${"y".repeat(contentLength / 2)} end`;
			firstEvent(traces[0] as UnitTrace).properties.$ai_input = [{ role: "user", content }];
			const output = `${"a".repeat(outputLength / 2)}\n- Required output evidence.\n${"b".repeat(outputLength / 2)}`;
			firstEvent(traces[0] as UnitTrace).properties.$ai_output_choices = [
				{ role: "assistant", content: output },
			];

			const rendered = formatSessionForJudge(traces);

			expect(rendered).not.toBeNull();
			const text = rendered ?? "";
			expect(text).toContain("t-alpha");
			expect(text).toContain("t-beta");
			expect(text.includes("chars truncated")).toBe(shouldTruncate);
			expect(text.includes("critical evidence")).toBe(!shouldTruncate);
			expect(text.includes("- Required output evidence.")).toBe(!shouldTruncateOutput);
			if (!shouldTruncateOutput)
				expect(output.split("\n").every((line) => text.includes(line))).toBe(true);
			expect(text).toContain("start ");
			expect(text).toContain(" end");
			expect(text.length).toBeLessThanOrEqual(JUDGE_SESSION_MAX_CHARS);
		},
	);

	it.each([
		["-1", -1],
		["0", 0],
	])("test_session_budget_includes_trace_headers_and_separators[%s]", (_id, budgetDelta) => {
		const traces = [
			sessionTrace("t-alpha", { cost: 0, latency: 0 }),
			sessionTrace("t-beta", { cost: 0, latency: 0 }),
		];
		const content = `start ${"x".repeat(2_000)} critical evidence ${"y".repeat(2_000)} end`;
		firstEvent(traces[0] as UnitTrace).properties.$ai_input = [{ role: "user", content }];
		const expected = formatSessionForJudge(traces);
		expect(expected).not.toBeNull();

		const rendered = formatSessionForJudge(traces, (expected ?? "").length + budgetDelta);

		expect(rendered).not.toBeNull();
		expect(rendered).toContain("t-beta");
		if (budgetDelta < 0) {
			expect(rendered).toContain("chars truncated");
			expect(rendered).not.toContain("critical evidence");
		} else {
			expect(rendered).toBe(expected);
		}
	});
});

describe("TestRunHogEvalOverRecentSessions", () => {
	it("test_preview_applies_user_to_sampling_and_session_reads", async () => {
		const trace = sessionTrace("t1", { cost: 0, latency: 0, eventCount: 2 });
		const bytecode = compileDestinationCode(
			"return target.type == 'session' and length(evaluation_events) == 2",
		);
		const { reads, calls } = memoryReads({
			quietSessions: ["s-1"],
			sessionCount: { event_count: 2, first_seen: FROZEN_NOW - HOUR },
			payloadBytes: 0,
			sessionTraces: { traces: [trace], has_more: false },
		});

		const results = await runHogEvalOverRecentSessions(
			{
				sample_count: 1,
				allows_na: false,
				output_type: "boolean",
				output_config: {},
				target_config: { window_seconds: 1800, quiet_period_seconds: 120 },
			},
			bytecode,
			undefined,
			reads,
			FROZEN_NOW,
		);

		expect(results).toHaveLength(1);
		expect(results[0]?.sample_id).toBe("s-1");
		expect(results[0]?.result).toBe(true);
		expect(results[0]?.error).toBeNull();
		expect(calls.quiet).toEqual([
			{
				window: { from: FROZEN_NOW - 7 * DAY, to: FROZEN_NOW },
				quiet_cutoff: FROZEN_NOW - 120_000,
				limit: 1,
				filter: undefined,
			},
		]);
		// Each sampled session is read as an online run reads it, from now.
		expect(calls.sessionCounts[0]?.window).toEqual({ from: FROZEN_NOW - 30 * DAY, to: FROZEN_NOW });
		expect(calls.sessionReads[0]?.window).toEqual({ from: FROZEN_NOW - HOUR, to: FROZEN_NOW });
	});
});

describe("TestFetchSessionForEvaluation", () => {
	const JULY_19 = Date.parse("2026-07-19T00:00:00Z");
	const JULY_20 = Date.parse("2026-07-20T00:00:00Z");
	const NOW = Date.parse("2026-07-21T00:00:00Z");
	const counted = (firstSeen: number, eventCount = 3): UnitReadAnswers => ({
		sessionCount: { event_count: eventCount, first_seen: firstSeen },
		payloadBytes: 0,
		sessionTraces: { traces: [sessionTrace("t1", { cost: 0, latency: 0 })], has_more: false },
	});

	it("test_queries_in_evaluation_mode_with_both_date_bounds", async () => {
		const { reads, calls } = memoryReads(counted(JULY_19));

		await fetchSessionForEvaluation(reads, "s-1", JULY_20, null, NOW);

		const [read] = calls.sessionReads;
		expect(read?.window.from).toBe(JULY_19);
		expect(read?.window.to).toBe(NOW);
		// A read of 100 traces would drop the tail of any session past them, so the fetch must ask
		// for the most an evaluation reads instead.
		expect(read?.limit).toBe(MAX_SESSION_TRACES);
		expect(MAX_SESSION_TRACES).toBe(10_000);
	});

	it.each([
		["None", null],
		["window_end1", Date.parse("2026-07-20T06:00:00Z")],
	] as const)("test_upper_bound_is_the_given_window_end_or_now[%s]", async (_id, windowEnd) => {
		const { reads, calls } = memoryReads(counted(JULY_19));

		await fetchSessionForEvaluation(reads, "s-1", JULY_20, windowEnd, NOW);

		expect(calls.sessionReads[0]?.window.to).toBe(windowEnd ?? NOW);
	});

	it("test_skips_a_small_session_whose_payload_is_enormous", async () => {
		// The event count cannot see this: a handful of events carrying megabytes each sits far
		// under the row cap while being exactly the payload the cap exists to keep out of the worker.
		const { reads, calls } = memoryReads({
			sessionCount: { event_count: 14, first_seen: JULY_19 },
			payloadBytes: payloadBudgetBytes(JUDGE_SESSION_MAX_CHARS) + 1,
		});

		const outcome = await fetchSessionForEvaluation(reads, "s-1", JULY_20, null, NOW);

		expect(outcome.skip_reason).toBe("session_payload_too_large");
		expect(outcome.traces).toBeNull();
		expect(calls.sessionReads).toEqual([]);
	});

	it("test_widens_date_from_to_the_sessions_real_start", async () => {
		// A session that had been running for days before window_start must not have its opening
		// cut just because a forward-looking budget (max_age) happened to be shorter than that.
		const firstSeen = Date.parse("2026-07-10T00:00:00Z");
		const { reads, calls } = memoryReads(counted(firstSeen));

		await fetchSessionForEvaluation(reads, "s-1", JULY_20, null, NOW);

		expect(calls.sessionReads[0]?.window.from).toBe(firstSeen);
	});

	it("test_floors_date_from_at_retention_for_a_session_older_than_retention", async () => {
		// A session's real start is unreachable past retention regardless of the lookback math, so
		// the fetch must not ask for data it can never return.
		const firstSeen = JULY_20 - 40 * DAY;
		const { reads, calls } = memoryReads(counted(firstSeen));

		await fetchSessionForEvaluation(reads, "s-1", JULY_20, null, NOW);

		expect(calls.sessionReads[0]?.window.from).toBe(JULY_20 - 30 * DAY);
	});

	it("test_returns_traces_oldest_first_even_though_the_runner_orders_newest_first", async () => {
		// The runner orders a session's traces newest first. The judge's system prompt claims the
		// traces it's handed are "in order", so the fetch must reverse that ordering rather than
		// passing them straight through.
		const at = (hour: number) => Date.parse(`2026-07-20T${String(hour).padStart(2, "0")}:00:00Z`);
		const oldest = sessionTrace("t-oldest", { cost: 0, latency: 0, createdAt: at(9) });
		const middle = sessionTrace("t-middle", { cost: 0, latency: 0, createdAt: at(10) });
		const newest = sessionTrace("t-newest", { cost: 0, latency: 0, createdAt: at(11) });
		const { reads } = memoryReads({
			...counted(JULY_19),
			sessionTraces: { traces: [newest, middle, oldest], has_more: false },
		});

		const outcome = await fetchSessionForEvaluation(reads, "s-1", JULY_20, null, NOW);

		expect(outcome.traces).not.toBeNull();
		expect(outcome.traces?.map((trace) => trace.id)).toEqual(["t-oldest", "t-middle", "t-newest"]);
	});

	it("test_treats_a_truncated_result_as_a_skip_rather_than_a_partial_grade", async () => {
		const { reads } = memoryReads({
			...counted(JULY_19),
			sessionTraces: { traces: [sessionTrace("t1", { cost: 0, latency: 0 })], has_more: true },
		});

		const outcome = await fetchSessionForEvaluation(reads, "s-1", JULY_20, null, NOW);

		expect(outcome.traces).toBeNull();
		expect(outcome.skip_reason).toBe("session_truncated");
	});
});

describe("TestExecuteSessionActivities", () => {
	const ROWS = [
		["numeric", 0.25],
		["numeric", null],
		["categorical", ["resolved"]],
		["categorical", []],
		["categorical", null],
	] as const;
	const cases = (["generation", "trace", "session"] as const).flatMap((target) =>
		ROWS.map(([outputType, score]) => [target, outputType, score] as const),
	);

	it.each(cases)(
		"test_outputs_across_targets[llm_judge-%s-%s-%j]",
		async (target, outputType, score) => {
			const outputConfig = {
				allows_na: true,
				...(outputType === "numeric"
					? { min: 0, max: 1 }
					: { options: [{ key: "resolved", label: "Resolved" }], selection_mode: "multiple" }),
			};
			const resultKey = outputType === "numeric" ? "score" : "categories";
			const trace = sessionTrace("trace-1", { cost: 0, latency: 0 });
			const source =
				score === null
					? "return null"
					: `return ${typeof score === "number" ? String(score) : `[${score.map((key) => `'${key}'`).join(", ")}]`}`;
			const evaluation = unitEvaluation({
				id: "numeric-eval",
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Rate quality", bytecode: compileEvaluationHog(source) },
				output_type: outputType,
				output_config: outputConfig,
				model_configuration: { provider: "openai", model: "gpt-4o-mini", provider_key_id: null },
			});
			const { judge, context, kit } = await openAiJudge([
				jsonResponse(chatCompletion(JSON.stringify({ reasoning: "Quality", [resultKey]: score }))),
			]);
			const now = () => FROZEN_NOW;

			let result: EvaluationResult;
			if (target === "generation") {
				result = await executeLlmJudge(
					evaluation,
					{
						uuid: "generation-1",
						event: "$ai_generation",
						distinct_id: "person1",
						timestamp: firstEvent(trace).timestamp,
						properties: firstEvent(trace).properties,
					},
					context,
					kit,
				);
			} else if (target === "trace") {
				const { reads } = memoryReads({ counts: [1], trace: { trace, truncated: false } });
				result = await executeTraceLlmJudge(
					{
						evaluation,
						project: "test",
						trace_id: "trace-1",
						window_start: FROZEN_NOW,
						window_end: null,
					},
					{ reads, judge, now },
				);
			} else {
				const { reads } = memoryReads(fetchedTraces([trace]));
				result = await executeSessionLlmJudge(
					{
						evaluation,
						project: "test",
						session_id: "session-1",
						window_start: FROZEN_NOW,
						window_end: null,
					},
					{ reads, judge, now },
				);
			}

			expect(result.result_type).toBe(outputType);
			expect(Object.hasOwn(result, "verdict")).toBe(false);
			expect(result.applicable).toBe(score !== null);
			if (score === null) {
				expect(Object.hasOwn(result, resultKey)).toBe(false);
			} else {
				expect(result[resultKey]).toEqual(score);
				if (outputType === "numeric") {
					expect(result.score_min).toBe(0);
					expect(result.score_max).toBe(1);
				}
			}
		},
	);

	/** The reads that make the fetch skip for each reason, as PostHog's patched outcome says it. */
	const SKIPPING: Record<string, UnitReadAnswers> = {
		session_not_found: { sessionCount: { event_count: 0, first_seen: null } },
		session_too_large: { sessionCount: { event_count: 2_501, first_seen: FROZEN_NOW } },
		session_payload_too_large: {
			sessionCount: { event_count: 1, first_seen: FROZEN_NOW },
			payloadBytes: payloadBudgetBytes(JUDGE_SESSION_MAX_CHARS) + 1,
		},
		session_truncated: fetchedTraces([sessionTrace("t1", { cost: 0, latency: 0 })], true),
	};
	const hogSkipRows = (["boolean", "numeric"] as const).flatMap((outputType) =>
		Object.keys(SKIPPING).map(
			(skipReason) => [`${outputType}-${skipReason}`, outputType, skipReason] as const,
		),
	);

	it.each(hogSkipRows)(
		"test_hog_skips_carry_a_session_specific_reason[%s]",
		async (_id, outputType, skipReason) => {
			const { reads } = memoryReads(SKIPPING[skipReason]);

			const result = await executeSessionHogEval(
				sessionInputs(
					unitEvaluation({
						evaluation_type: "hog",
						evaluation_config: { bytecode: ["_H", 1, 32, true] },
						output_config: { allows_na: false },
						output_type: outputType,
					}),
				),
				{ reads, judge: neverJudged, now: () => FROZEN_NOW },
			);

			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe(skipReason);
			expect(result.reasoning.toLowerCase()).toContain("session");
			expect(result.result_type).toBe(outputType);
			expect(Object.hasOwn(result, "score")).toBe(false);
			if (outputType === "numeric") expect(Object.hasOwn(result, "verdict")).toBe(false);
		},
	);

	it("test_judge_rejects_a_non_judge_evaluation", async () => {
		const { reads } = memoryReads();

		await expect(
			executeSessionLlmJudge(
				sessionInputs(unitEvaluation({ evaluation_type: "hog", output_type: "boolean" })),
				{ reads, judge: neverJudged, now: () => FROZEN_NOW },
			),
		).rejects.toThrow(new NonRetryableRunError("Unsupported evaluation type: hog"));
	});

	it.each([
		["session_truncated-boolean", "boolean"],
		["session_truncated-numeric", "numeric"],
	] as const)("test_judge_skips_without_judging[%s]", async (_id, outputType) => {
		const { reads } = memoryReads(SKIPPING.session_truncated);

		const result = await executeSessionLlmJudge(
			sessionInputs(
				unitEvaluation({
					evaluation_config: { prompt: "Did the user accomplish their goal?" },
					output_type: outputType,
					output_config: { allows_na: false },
				}),
			),
			{ reads, judge: neverJudged, now: () => FROZEN_NOW },
		);

		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("session_truncated");
		expect(result.result_type).toBe(outputType);
		expect(Object.hasOwn(result, "score")).toBe(false);
		if (outputType === "numeric") expect(Object.hasOwn(result, "verdict")).toBe(false);
	});

	it("test_judge_skips_without_judging_when_the_rendered_transcript_would_overflow", async () => {
		// The fetch itself succeeds, but the session has enough traces that the transcript's budget
		// cannot fit all of them: the overflow the fetch's own truncation check cannot catch.
		const traces = Array.from({ length: 260 }, (_, i) =>
			sessionTrace(`t${i}`, { cost: 0, latency: 0, eventCount: 100 }),
		);
		const { reads } = memoryReads(fetchedTraces(traces));

		const result = await executeSessionLlmJudge(
			sessionInputs(
				unitEvaluation({
					evaluation_config: { prompt: "Did the user accomplish their goal?" },
					output_type: "boolean",
					output_config: { allows_na: false },
				}),
			),
			{ reads, judge: neverJudged, now: () => FROZEN_NOW },
		);

		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("session_too_long_to_judge");
	});
});

// ---- Plovent's own ----------------------------------------------------------------------

describe("session runs (Plovent's own)", () => {
	it("refuses, before reading anything, an evaluation a session's run cannot run", async () => {
		const { reads, calls } = memoryReads();
		const deps = { reads, judge: neverJudged, now: () => FROZEN_NOW };

		await expect(
			executeSessionLlmJudge(sessionInputs(unitEvaluation({ evaluation_config: {} })), deps),
		).rejects.toThrow("Missing prompt in evaluation_config");
		await expect(
			executeSessionLlmJudge(sessionInputs(unitEvaluation({ output_type: "sentiment" })), deps),
		).rejects.toThrow(
			"Unsupported output type: sentiment. Supported types: 'boolean', 'numeric', 'categorical'.",
		);
		await expect(executeSessionHogEval(sessionInputs(unitEvaluation()), deps)).rejects.toThrow(
			"Unsupported evaluation type: llm_judge",
		);
		await expect(
			executeSessionHogEval(
				sessionInputs(unitEvaluation({ evaluation_type: "hog", evaluation_config: {} })),
				deps,
			),
		).rejects.toThrow("Missing bytecode in evaluation_config");
		expect(calls.sessionCounts).toEqual([]);
	});

	it.each(["boolean", "numeric", "categorical"] as const)(
		"says why a sampled session was skipped, with no result, as `test_hog` answers it [%s]",
		async (outputType) => {
			const { reads } = memoryReads({
				quietSessions: ["s-1"],
				sessionCount: { event_count: 0, first_seen: null },
			});

			const [sample] = await runHogEvalOverRecentSessions(
				{
					sample_count: 5,
					allows_na: false,
					output_type: outputType,
					output_config: {},
					target_config: { window_seconds: 1800, quiet_period_seconds: 120 },
				},
				compileDestinationCode("return true"),
				undefined,
				reads,
				FROZEN_NOW,
			);

			expect(sample).toEqual({
				sample_id: "s-1",
				sample_type: "session",
				event_uuid: null,
				trace_id: null,
				input_preview: "",
				output_preview: "",
				result: null,
				...(outputType === "numeric" ? { score: null } : {}),
				...(outputType === "categorical" ? { categories: null } : {}),
				reasoning: "",
				error: SESSION_SKIP_REASONING.session_not_found,
			});
		},
	);

	it("reads a session of as many events as an evaluation reads, and skips one with no traces", async () => {
		const trace = sessionTrace("t1", { cost: 0, latency: 0 });
		const most = memoryReads({
			sessionCount: { event_count: MAX_SESSION_EVAL_EVENTS, first_seen: FROZEN_NOW },
			payloadBytes: payloadBudgetBytes(JUDGE_SESSION_MAX_CHARS),
			sessionTraces: { traces: [trace], has_more: false },
		});
		// Events were counted, but none of a trace: PostHog's "no trace id" case.
		const traceless = memoryReads({
			...fetchedTraces([]),
			sessionCount: { event_count: 3, first_seen: FROZEN_NOW },
		});

		const read = await fetchSessionForEvaluation(most.reads, "s-1", FROZEN_NOW, null, FROZEN_NOW);
		const none = await fetchSessionForEvaluation(
			traceless.reads,
			"s-1",
			FROZEN_NOW,
			null,
			FROZEN_NOW,
		);

		// At the cap and at the budget, the session is read.
		expect(read).toEqual({
			traces: [trace],
			skip_reason: null,
			event_count: MAX_SESSION_EVAL_EVENTS,
		});
		expect(none).toEqual({ traces: null, skip_reason: "session_has_no_traces", event_count: 3 });
		expect(SESSION_SKIP_REASONING.session_has_no_traces).toContain("Set $ai_trace_id");
	});

	it("renders a session that fits only sampled, each trace sampled to its share of the budget", () => {
		// Whole, or with its inputs' history cut, the long trace alone overruns the session's budget;
		// sampled to half of it, it fits beside the short one, which is not cut.
		const short = sessionTrace("t-short", { cost: 0, latency: 0 });
		const long = sessionTrace("t-long", { cost: 0, latency: 0, eventCount: 8_000 });
		for (const [i, event] of long.events.entries())
			event.properties.$ai_input = [{ role: "user", content: `question number ${i}` }];

		const rendered = formatSessionForJudge([short, long]);

		expect(rendered).not.toBeNull();
		const text = rendered ?? "";
		expect(text.length).toBeLessThanOrEqual(JUDGE_SESSION_MAX_CHARS);
		expect(text.startsWith("=== Trace 1 of 2 (id: t-short) ===\n")).toBe(true);
		const [first, second] = text.split("=== Trace 2 of 2 (id: t-long) ===\n");
		expect(first).not.toContain("SAMPLED VIEW");
		expect(second).toContain("SAMPLED VIEW");
		expect(second?.length).toBeLessThanOrEqual(JUDGE_SESSION_MAX_CHARS / 2);
	});

	it("frames the session, not one trace, as what the judge grades", async () => {
		const { reads } = memoryReads(fetchedTraces([sessionTrace("t1", { cost: 0, latency: 0 })]));
		const asked: string[] = [];

		await executeSessionLlmJudge(sessionInputs(unitEvaluation({ target: "session" })), {
			reads,
			judge: async (call) => {
				asked.push(call.systemPrompt, call.userPrompt);
				return { result_type: "boolean", verdict: true, reasoning: "" };
			},
			now: () => FROZEN_NOW,
		});

		expect(asked[0]).toContain(
			"Evaluate the following AI session — every trace in one user's conversation, in order — according to this criteria:",
		);
		expect(asked[0]).toContain("Did the agent resolve the user's request?");
		expect(asked[1]?.startsWith("=== Trace 1 of 1 (id: t1) ===\n")).toBe(true);
	});

	it("runs each of the Workflow's four runs as its target and kind say", async () => {
		const hog = unitEvaluation({
			evaluation_type: "hog",
			evaluation_config: { bytecode: compileDestinationCode("return true") },
		});
		const { reads } = memoryReads({
			counts: [0, 0],
			sessionCount: { event_count: 0, first_seen: null },
		});
		const runs = unitExecutors({ reads, judge: neverJudged, now: () => FROZEN_NOW });
		const traceInputs = { ...sessionInputs(unitEvaluation()), trace_id: "trace-1" };

		const skips = [
			await runs.traceJudge(traceInputs),
			await runs.traceHog({ ...traceInputs, evaluation: hog }),
			await runs.sessionJudge(sessionInputs(unitEvaluation())),
			await runs.sessionHog(sessionInputs(hog)),
		].map((result) => result.skip_reason);

		expect(skips).toEqual([
			"trace_not_found",
			"trace_not_found",
			"session_not_found",
			"session_not_found",
		]);
		await expect(runs.traceHog(traceInputs)).rejects.toThrow(
			"Unsupported evaluation type: llm_judge",
		);
		await expect(runs.sessionJudge(sessionInputs(hog))).rejects.toThrow(
			"Unsupported evaluation type: hog",
		);
	});

	it("samples at most three sessions, as each is read whole", async () => {
		const { reads, calls } = memoryReads({ quietSessions: [] });

		await runHogEvalOverRecentSessions(
			{
				sample_count: 10,
				allows_na: false,
				output_type: "boolean",
				output_config: {},
				target_config: { window_seconds: 1800, quiet_period_seconds: 120 },
			},
			compileDestinationCode("return true"),
			undefined,
			reads,
			FROZEN_NOW,
		);

		expect(calls.quiet[0]?.limit).toBe(3);
	});
});
