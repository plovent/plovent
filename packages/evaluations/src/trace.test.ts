/**
 * A trace evaluated whole (`trace.ts`, `unitevent.ts`), held to PostHog's
 * tests at `019dfc5109`
 * (`posthog/temporal/ai_observability/test_run_trace_evaluation.py`). Each
 * test is named after PostHog's, a parameterized row after pytest's id.
 *
 * Counts: 95 cases, a parameterized row each. 78 are ported: 71 here; one
 * in `packages/api/src/evaluationunits.node.test.ts`,
 * `test_samples_the_first_matching_generation_timestamp`, whose sample is a
 * read through DuckDB there; and 6 with the Hog runs in `hog.test.ts`,
 * `TestBuildTraceHogGlobals` (3) and three of `TestExecuteTraceHogEvalActivity`.
 * Left out, 17:
 * - `TestBackgroundEvaluationPropertyAccess` (10), and the
 *   `property_access_restricted` rows of `test_skips_without_llm_call` and
 *   `test_skips_without_running_hog` (2): Plovent has no property access
 *   control, so no fetch is ever skipped for it.
 * - `TestRunTraceEvaluationWorkflowInputs` (2): the inputs of PostHog's
 *   older trace workflow, Temporal's; a unit's Workflow is `aggregate.ts`'s.
 * - `test_emits_event_billing_limit` (2): PostHog's capture refusing a team
 *   over its billing quota, which Plovent has none of.
 * - `test_rewrites_promoted_ai_property_conditions` (1): PostHog's HogQL
 *   rewrite of a condition onto `ai_events`' columns; Plovent's conditions
 *   read the events' properties, as stored.
 *
 * How PostHog's setup maps here: a patched `fetch_trace_for_evaluation`,
 * `_count_trace_events`, `TraceQueryRunner` or sampler is a `UnitReads`
 * answering what the patch answers, its calls kept (`unitreads.fixture.ts`);
 * a patched judge `Client` is an OpenAI key whose `fetch` answers the
 * judge's reply, so the real judge reads it; `LLMTrace` is `UnitTrace`, its
 * `traceName`, `inputState`, `outputState`, `totalCost` and `totalLatency`
 * named `name`, `input_state`, `output_state`, `total_cost` and
 * `total_latency`; `compile_hog` is destinations' `compileDestinationCode`;
 * a patched `capture_ai_internal` is the emitter's `capture`.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - `test_upper_bound_is_the_given_window_end_or_now` holds the read's
 *   window, and the count's, the same; `bound_events_to_date_range` has no
 *   counterpart, as a live read is bounded too, at now.
 * - `test_oversized_messages_do_not_allocate_the_full_transcript` holds the
 *   transcript, not Python's `tracemalloc` peak, which has no counterpart.
 * - `test_uses_the_sampled_trigger_and_configured_aggregation_window` reads
 *   no payload sum: PostHog's for a trace only feeds a metric. Its `user`
 *   is access control's.
 *
 * Then Plovent's own: a trace whose properties no read can hold is skipped;
 * the count's bound, and a read that finds nothing; a sampled trace the
 * fetch skips says why; an evaluation no run can run is refused before
 * anything is read; and the event's id is the Workflow's.
 */

import { compileDestinationCode } from "@plovent/destinations";
import { describe, expect, it } from "vitest";
import { backfillVerdictTimestamp, type EvaluationEvent } from "./event.ts";
import type { HogUnitEvent } from "./hog.ts";
import { chatCompletion, jsonResponse } from "./models/fetch.fixture.ts";
import { NonRetryableRunError } from "./runerror.ts";
import {
	buildTraceSkipResult,
	buildTraceSystemPrompt,
	executeTraceHogEval,
	executeTraceLlmJudge,
	fetchTraceForEvaluation,
	formatTraceForJudge,
	JUDGE_TRACE_MAX_CHARS,
	MAX_TRACE_EVAL_EVENTS,
	runHogEvalOverRecentTraces,
} from "./trace.ts";
import type { EvaluationResult, StoredEvaluation } from "./types.ts";
import { unitEmitter } from "./unitevent.ts";
import type { EmitTraceEvaluationEventInputs, ExecuteTraceEvaluationInputs } from "./unitinputs.ts";
import {
	memoryReads,
	neverJudged,
	openAiJudge,
	sentMessage,
	unitEvaluation,
} from "./unitreads.fixture.ts";
import type { UnitTrace } from "./unitreads.ts";

const FROZEN_NOW = Date.parse("2024-01-01T12:00:00Z");
const HOUR = 3_600_000;

/** PostHog's `create_trace_event`. */
const createTraceEvent = (
	event = "$ai_generation",
	properties: Record<string, unknown> = {},
): HogUnitEvent => ({
	uuid: crypto.randomUUID(),
	event,
	timestamp: new Date(FROZEN_NOW).toISOString(),
	properties,
});

/** PostHog's `create_trace`: no name, no states, nothing priced, unless a test says. */
const createTrace = (events: HogUnitEvent[], overrides: Partial<UnitTrace> = {}): UnitTrace => ({
	id: "trace-123",
	created_at: new Date(FROZEN_NOW).toISOString(),
	name: null,
	ai_session_id: null,
	input_state: null,
	output_state: null,
	total_cost: null,
	total_latency: null,
	events,
	...overrides,
});

/** A trace read whole: what `TraceQueryRunner` answers. */
const whole = (trace: UnitTrace) => ({ trace, truncated: false });

const traceInputs = (
	evaluation: StoredEvaluation,
	windowEnd: number | null = null,
): ExecuteTraceEvaluationInputs => ({
	evaluation,
	project: "test",
	trace_id: "trace-123",
	window_start: FROZEN_NOW,
	window_end: windowEnd,
});

const deps = (reads: ReturnType<typeof memoryReads>["reads"], judge = neverJudged) => ({
	reads,
	judge,
	now: () => FROZEN_NOW,
});

/** Python's `str` of a boolean, as pytest writes it in an id. */
const py = (value: boolean) => (value ? "True" : "False");

/** Rows titled by their pytest ids, each id first. */
const rowsOf = <Row extends { id: string }>(rows: readonly Row[]): Array<[string, Row]> =>
	rows.map((row) => [row.id, row]);

describe("TestFormatTraceForJudge", () => {
	it("test_renders_trace_hierarchy_with_event_content", () => {
		const trace = createTrace(
			[
				createTraceEvent("$ai_span", {
					$ai_span_name: "retrieval",
					$ai_input_state: "query",
					$ai_output_state: "3 docs",
				}),
				createTraceEvent("$ai_generation", {
					$ai_model: "gpt-4o",
					$ai_latency: 1.5,
					$ai_input: [{ role: "user", content: "What is 2+2?" }],
					$ai_output_choices: [{ role: "assistant", content: "4" }],
				}),
			],
			{ name: "math-agent" },
		);

		const transcript = formatTraceForJudge(trace);

		expect(transcript).toContain("MATH-AGENT");
		expect(transcript).toContain("TRACE HIERARCHY");
		expect(transcript).toContain("[GEN]");
		expect(transcript).toContain("[SPAN]");
		expect(transcript).toContain("gpt-4o");
		expect(transcript).toContain("What is 2+2?");
	});

	it("test_includes_tool_catalog", () => {
		const tools = [
			{ type: "function", function: { name: "search_docs", description: "Search the docs" } },
		];
		const trace = createTrace([
			createTraceEvent("$ai_generation", { $ai_input: "hi", $ai_output: "hello" }),
			createTraceEvent("$ai_generation", { $ai_tools: tools, $ai_input: "x", $ai_output: "y" }),
		]);

		const transcript = formatTraceForJudge(trace);

		expect(transcript).toContain("search_docs");
	});

	const truncationRows = (
		[
			[50_000, 4_000, false, false],
			[200_000, 4_000, true, false],
			[200_000, 200_000, true, true],
		] as const
	).flatMap(([contentLength, outputLength, shouldTruncate, shouldTruncateOutput]) =>
		(["$ai_output", "$ai_output_choices"] as const).map((outputProperty) => ({
			id: `${contentLength}-${outputLength}-${py(shouldTruncate)}-${py(shouldTruncateOutput)}-${outputProperty}`,
			outputProperty,
			contentLength,
			outputLength,
			shouldTruncate,
			shouldTruncateOutput,
		})),
	);

	it.each(rowsOf(truncationRows))(
		"test_truncates_long_event_io_only_when_the_trace_exceeds_budget[%s]",
		(
			_id,
			{ outputProperty, contentLength, outputLength, shouldTruncate, shouldTruncateOutput },
		) => {
			const content = `start ${"x".repeat(contentLength / 2)} critical evidence ${"y".repeat(contentLength / 2)} end`;
			const output = `${"a".repeat(outputLength / 2)}\n- Required output evidence.\n${"b".repeat(outputLength / 2)}`;
			const outputValue =
				outputProperty === "$ai_output"
					? output
					: [{ role: "assistant", content: [{ type: "text", text: output }] }];
			const trace = createTrace([
				createTraceEvent("$ai_generation", {
					$ai_input: [{ role: "user", content }],
					[outputProperty]: outputValue,
				}),
			]);

			const transcript = formatTraceForJudge(trace);

			expect(transcript.includes("chars truncated")).toBe(shouldTruncate);
			expect(transcript.includes("critical evidence")).toBe(!shouldTruncate);
			expect(transcript.includes("- Required output evidence.")).toBe(!shouldTruncateOutput);
			if (!shouldTruncateOutput)
				expect(output.split("\n").every((line) => transcript.includes(line))).toBe(true);
			expect(transcript).toContain("start ");
			expect(transcript).toContain(" end");
			expect(transcript.length).toBeLessThanOrEqual(JUDGE_TRACE_MAX_CHARS);
		},
	);

	it("test_bounds_output_to_max_chars", () => {
		// 200 large generations would blow well past the cap without sampling.
		const events = Array.from({ length: 200 }, (_, i) =>
			createTraceEvent("$ai_generation", { $ai_input: `question ${i} ${"x".repeat(2_000)}` }),
		);

		const transcript = formatTraceForJudge(createTrace(events));

		expect(transcript.length).toBeLessThanOrEqual(JUDGE_TRACE_MAX_CHARS);
		expect(transcript).toContain("SAMPLED VIEW");
	});

	const oversizedRows = (["content", "parts"] as const).flatMap((messageFormat) =>
		(
			[
				[50, 1],
				[1, 50],
			] as const
		).flatMap(([eventCount, messageCount]) =>
			(["$ai_input", "$ai_output_choices"] as const).map((messageProperty) => ({
				id: `${messageFormat}-${eventCount}-${messageCount}-${messageProperty}`,
				messageFormat,
				eventCount,
				messageCount,
				messageProperty,
			})),
		),
	);

	it.each(rowsOf(oversizedRows))(
		"test_oversized_messages_do_not_allocate_the_full_transcript[%s]",
		(_id, { messageFormat, eventCount, messageCount, messageProperty }) => {
			const content = `start ${"x".repeat(500_000)} end`;
			const messageContent =
				messageFormat === "content"
					? { content }
					: {
							parts: [
								{ type: "text", content: content.slice(0, 250_000) },
								{ type: "text", content: content.slice(250_000) },
							],
						};
			const messages = Array.from({ length: messageCount }, () => ({
				role: "user",
				...messageContent,
			}));
			const trace = createTrace(
				Array.from({ length: eventCount }, () =>
					createTraceEvent("$ai_generation", { [messageProperty]: messages }),
				),
			);

			const transcript = formatTraceForJudge(trace);

			expect(transcript).toContain("chars truncated");
			expect(transcript.length).toBeLessThanOrEqual(JUDGE_TRACE_MAX_CHARS);
		},
	);

	it("test_marks_errored_events", () => {
		const trace = createTrace([
			createTraceEvent("$ai_generation", { $ai_is_error: true, $ai_error: "rate limited" }),
		]);

		const transcript = formatTraceForJudge(trace);

		expect(transcript).toContain("rate limited");
	});
});

describe("TestBuildTraceSkipResult", () => {
	it("test_skip_result_without_na", () => {
		const result = buildTraceSkipResult(false, "trace_too_large");

		expect(result.verdict).toBe(false);
		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("trace_too_large");
		expect(Object.hasOwn(result, "applicable")).toBe(false);
	});

	it("test_skip_result_with_na", () => {
		const result = buildTraceSkipResult(true, "trace_not_found");

		expect(result.verdict).toBeNull();
		expect(result.applicable).toBe(false);
		expect(result.skip_reason).toBe("trace_not_found");
	});
});

describe("TestFetchTraceForEvaluation", () => {
	const WINDOW_END = FROZEN_NOW + 30 * 60_000;

	it("test_skips_when_no_events_found", async () => {
		const { reads } = memoryReads({ counts: [0] });

		const outcome = await fetchTraceForEvaluation(reads, "trace-123", FROZEN_NOW, null, FROZEN_NOW);

		expect(outcome.skip_reason).toBe("trace_not_found");
		expect(outcome.trace).toBeNull();
	});

	it("test_skips_oversized_traces_without_fetching", async () => {
		const { reads, calls } = memoryReads({ counts: [MAX_TRACE_EVAL_EVENTS + 1] });

		const outcome = await fetchTraceForEvaluation(reads, "trace-123", FROZEN_NOW, null, FROZEN_NOW);

		expect(outcome.skip_reason).toBe("trace_too_large");
		expect(outcome.event_count).toBe(MAX_TRACE_EVAL_EVENTS + 1);
		expect(calls.traces).toEqual([]);
	});

	it.each([
		["None", null],
		["window_end1", WINDOW_END],
	] as const)("test_upper_bound_is_the_given_window_end_or_now[%s]", async (_id, windowEnd) => {
		const trace = createTrace([
			createTraceEvent("$ai_generation", { $ai_input: "q", $ai_output: "a" }),
		]);
		const { reads, calls } = memoryReads({ counts: [1], trace: whole(trace) });

		await fetchTraceForEvaluation(reads, "trace-123", FROZEN_NOW, windowEnd, FROZEN_NOW);

		expect(calls.traces[0]?.window.to).toBe(windowEnd ?? FROZEN_NOW);
		// The count reads what the trace is read from, so its cap bounds what the read holds.
		expect(calls.counts[0]?.window).toEqual({
			from: FROZEN_NOW - 24 * HOUR,
			to: windowEnd ?? FROZEN_NOW,
		});
		expect(calls.traces[0]?.window).toEqual(calls.counts[0]?.window);
	});

	it("test_returns_trace_when_found", async () => {
		const trace = createTrace([
			createTraceEvent("$ai_generation", { $ai_input: "q", $ai_output: "a" }),
		]);
		const { reads } = memoryReads({ counts: [1], trace: whole(trace) });

		const outcome = await fetchTraceForEvaluation(reads, "trace-123", FROZEN_NOW, null, FROZEN_NOW);

		expect(outcome.skip_reason).toBeNull();
		expect(outcome.trace).toBe(trace);
	});

	const eventLessRows = (
		[
			["trace_state0", {}],
			["trace_state1", { input_state: "what is the weather?" }],
		] as const
	).flatMap(([state, traceState]) =>
		(
			[
				["None", null],
				["window_end1", WINDOW_END],
			] as const
		).map(([end, windowEnd]) => ({ id: `${state}-${end}`, traceState, windowEnd })),
	);

	it.each(rowsOf(eventLessRows))(
		"test_an_event_less_trace_is_returned_when_the_read_saw_everything[%s]",
		async (_id, { traceState, windowEnd }) => {
			const rootOnlyTrace = createTrace([], traceState);

			// The count preflight sees the `$ai_trace` root row, which never reaches `events`, so the
			// read can answer a trace with no events. Whether that is enough to grade depends on the
			// evaluation, so the fetch hands it back and lets each run decide.
			// The preflight count, then the renderable-event count.
			const { reads } = memoryReads({ counts: [1, 0], trace: whole(rootOnlyTrace) });
			const outcome = await fetchTraceForEvaluation(
				reads,
				"trace-123",
				FROZEN_NOW,
				windowEnd,
				FROZEN_NOW,
			);

			expect(outcome.skip_reason).toBeNull();
			expect(outcome.trace).toBe(rootOnlyTrace);
		},
	);

	it("test_a_partial_read_is_skipped_rather_than_graded", async () => {
		const rootOnlyTrace = createTrace([], { input_state: "what is the weather?" });

		// The count finds events the read did not return, so the read missed part of the trace.
		// Grading the remainder would hide those events from every evaluation.
		// The preflight count, then the renderable-event count.
		const { reads, calls } = memoryReads({ counts: [1, 3], trace: whole(rootOnlyTrace) });
		const outcome = await fetchTraceForEvaluation(reads, "trace-123", FROZEN_NOW, null, FROZEN_NOW);

		expect(outcome.skip_reason).toBe("trace_not_found");
		expect(outcome.trace).toBeNull();
		// The second count is of the events that render, which the root never does.
		expect(calls.counts[1]?.events).not.toContain("$ai_trace");
	});
});

describe("TestRunHogEvalOverRecentTraces", () => {
	it.each(["boolean", "numeric", "categorical"] as const)(
		"test_uses_the_sampled_trigger_and_configured_aggregation_window[%s]",
		async (outputType) => {
			const triggerTimestamp = FROZEN_NOW - 2 * HOUR;
			const trace = createTrace([
				createTraceEvent("$ai_generation", { $ai_input: "first", $ai_output: "one" }),
				createTraceEvent("$ai_generation", { $ai_input: "second", $ai_output: "two" }),
			]);
			const bytecode = compileDestinationCode(
				outputType === "numeric"
					? "return length(evaluation_events) / 4"
					: outputType === "categorical"
						? "return ['resolved']"
						: "return target.type == 'trace' and length(evaluation_events) == 2",
			);
			const { reads, calls } = memoryReads({
				counts: [2],
				trace: whole(trace),
				samples: [{ trace_id: "trace-123", trigger_timestamp: triggerTimestamp }],
			});

			const results = await runHogEvalOverRecentTraces(
				{
					sample_count: 1,
					allows_na: false,
					output_type: outputType,
					output_config:
						outputType === "numeric"
							? { min: 0, max: 1 }
							: outputType === "categorical"
								? { options: [{ key: "resolved", label: "Resolved" }] }
								: {},
					target_config: { window_seconds: 120, quiet_period_seconds: 3600 },
				},
				bytecode,
				undefined,
				reads,
				FROZEN_NOW,
			);

			expect(calls.samples).toEqual([
				{
					window: { from: FROZEN_NOW - 120_000 - 7 * 24 * HOUR, to: FROZEN_NOW - 120_000 },
					limit: 1,
					filter: undefined,
				},
			]);
			expect(calls.traces.map((read) => read.traceId)).toEqual(["trace-123"]);
			expect(calls.traces[0]?.window).toEqual({
				from: triggerTimestamp - 24 * HOUR,
				to: triggerTimestamp + 120_000,
			});
			const [sample] = results;
			if (outputType === "numeric") {
				expect(sample?.score).toBe(0.5);
				expect(sample?.result).toBeNull();
			} else if (outputType === "categorical") {
				expect(sample?.categories).toEqual(["resolved"]);
				expect(sample?.result).toBeNull();
			} else {
				expect(sample?.result).toBe(true);
			}
			expect(sample?.input_preview).toBe("first");
			expect(sample?.output_preview).toBe("two");
		},
	);
});

describe("TestExecuteTraceLLMJudgeActivity", () => {
	const reply = (verdict: boolean, reasoning: string) =>
		jsonResponse(chatCompletion(JSON.stringify({ reasoning, verdict })));

	const transcriptRows: Array<{ id: string; trace: UnitTrace; expectedFragments: string[] }> = [
		{
			id: "trace0-expected_fragments0",
			trace: createTrace([
				createTraceEvent("$ai_generation", { $ai_input: "What is 2+2?", $ai_output: "4" }),
				createTraceEvent("$ai_generation", { $ai_input: "And times 3?", $ai_output: "12" }),
			]),
			expectedFragments: ["TRACE HIERARCHY", "What is 2+2?", "And times 3?"],
		},
		{
			id: "trace1-expected_fragments1",
			trace: createTrace([], {
				input_state: [
					{ role: "user", content: "" },
					{ role: "user", content: "2+2?" },
				],
			}),
			expectedFragments: ["2+2?"],
		},
		{
			id: "trace2-expected_fragments2",
			trace: createTrace([], {
				output_state: [
					{
						role: "assistant",
						parts: [{ type: "tool_call", name: "get_weather", arguments: {} }],
					},
				],
			}),
			expectedFragments: ["get_weather()"],
		},
		{
			id: "trace3-expected_fragments3",
			trace: createTrace([], { output_state: { score: 0 } }),
			expectedFragments: ['"score": 0'],
		},
		{
			id: "root_tool_call_with_whitespace",
			trace: createTrace([], {
				output_state: [
					{
						role: "assistant",
						content: [
							{ type: "text", text: "\n" },
							{
								type: "function",
								function: { name: "get_weather", arguments: { city: "Paris" } },
							},
						],
					},
				],
			}),
			expectedFragments: ['get_weather(city="Paris")'],
		},
	];

	it.each(rowsOf(transcriptRows))(
		"test_judges_full_trace_transcript[%s]",
		async (_id, { trace, expectedFragments }) => {
			// The fetch's count, and for a trace of no events, the count of those that render.
			const { reads } = memoryReads({ counts: [2, 0], trace: whole(trace) });
			const { judge, sent } = await openAiJudge([reply(true, "Resolved both questions")]);

			const result = await executeTraceLlmJudge(traceInputs(unitEvaluation()), deps(reads, judge));

			const [request] = sent;
			const content = sentMessage(request, ["user"]);
			expect(sentMessage(request, ["system", "developer"])).toContain("AI trace");
			expect(content.split("[GEN]").length - 1).toBe(trace.events.length);
			for (const fragment of expectedFragments) expect(content).toContain(fragment);
			expect(result.verdict).toBe(true);
			expect(result.reasoning).toBe("Resolved both questions");
		},
	);

	const traceStates: Array<Partial<UnitTrace>> = [
		{},
		{ input_state: "" },
		{ input_state: "   ", output_state: "\n" },
		{ input_state: [{ role: "user", content: "" }] },
		{ output_state: [{ role: "assistant", content: " \n " }] },
		{ input_state: [{ role: "user", content: [] }] },
		{ input_state: [{ role: "user", parts: [] }] },
		{ output_state: [{ role: "assistant", parts: [{ type: "text", content: " \n " }] }] },
	];
	const noTranscriptRows = (["boolean", "numeric", "categorical"] as const).flatMap((outputType) =>
		traceStates.map((traceState, i) => ({
			id: `${outputType}-trace_state${i}`,
			outputType,
			traceState,
		})),
	);

	it.each(rowsOf(noTranscriptRows))(
		"test_skips_without_llm_call_when_the_trace_has_no_transcript[%s]",
		async (_id, { outputType, traceState }) => {
			// With no events and no trace-level state the formatter emits the trace name alone, and the
			// judge would confidently report that there is nothing to grade. Whitespace state renders as
			// a heading above nothing, which reads the same way.
			const rootOnlyTrace = createTrace([], traceState);
			const { reads } = memoryReads({ counts: [1, 0], trace: whole(rootOnlyTrace) });

			const result = await executeTraceLlmJudge(
				traceInputs(
					unitEvaluation({
						evaluation_config: { prompt: "Is the response correct?" },
						output_type: outputType,
						output_config: {},
					}),
				),
				deps(reads),
			);

			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe("trace_not_found");
			expect(result.result_type).toBe(outputType);
		},
	);

	it("test_skips_without_llm_call[trace_not_found]", async () => {
		const { reads } = memoryReads({ counts: [0] });

		const result = await executeTraceLlmJudge(
			traceInputs(unitEvaluation({ evaluation_config: { prompt: "Is the response correct?" } })),
			deps(reads),
		);

		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("trace_not_found");
	});
});

describe("TestExecuteTraceHogEvalActivity", () => {
	it("test_skips_without_running_hog[trace_too_large]", async () => {
		const bytecode = compileDestinationCode("return true");
		const evaluation = unitEvaluation({
			evaluation_type: "hog",
			evaluation_config: { source: "return true", bytecode },
		});
		const { reads, calls } = memoryReads({ counts: [10_000] });

		const result = await executeTraceHogEval(traceInputs(evaluation), deps(reads));

		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("trace_too_large");
		expect(calls.traces).toEqual([]);
	});
});

// ---- The event --------------------------------------------------------------------------

function emitInputs(
	fields: Partial<EmitTraceEvaluationEventInputs>,
): EmitTraceEvaluationEventInputs {
	return {
		evaluation: unitEvaluation(),
		project: "test",
		trace_id: "trace-123",
		distinct_id: "test-user",
		session_id: null,
		result: { result_type: "boolean", verdict: true, reasoning: "Looks good", allows_na: false },
		start_time: Date.parse("2024-01-01T12:00:00Z"),
		target: "trace",
		ai_session_id: null,
		backfill_id: null,
		event_timestamp: null,
		uuid: "0198f6d2-0000-5000-8000-00000000e0e0",
		...fields,
	};
}

/** PostHog's patched `capture_ai_internal`: what was captured, into which project. */
async function captured(
	inputs: EmitTraceEvaluationEventInputs,
): Promise<Array<{ project: string; event: EvaluationEvent }>> {
	const kept: Array<{ project: string; event: EvaluationEvent }> = [];
	const emit = unitEmitter({
		capture: async (project, events) => {
			for (const event of events) kept.push({ project, event });
		},
		now: () => FROZEN_NOW,
	});
	await emit(inputs);
	return kept;
}

describe("TestEmitTraceEvaluationEventActivity", () => {
	it("test_emits_event_targeting_trace", async () => {
		const result: EvaluationResult = {
			result_type: "boolean",
			verdict: true,
			reasoning: "Looks good",
			allows_na: false,
			model: "gpt-5-mini",
			provider: "openai",
			input_tokens: 42,
			output_tokens: 18,
		};

		const kept = await captured(emitInputs({ session_id: "session-1", result }));

		expect(kept).toHaveLength(1);
		expect(kept[0]?.project).toBe("test");
		const event = kept[0]?.event;
		expect(event?.event).toBe("$ai_evaluation");
		expect(event?.distinct_id).toBe("test-user");
		const props = event?.properties ?? {};
		expect(props.$ai_target_id).toBe("trace-123");
		expect(props.$ai_target_type).toBe("trace_id");
		expect(props.$ai_trace_id).toBe("trace-123");
		expect(props.$session_id).toBe("session-1");
		expect(props.$ai_evaluation_result).toBe(true);
		expect(props.$ai_model).toBe("gpt-5-mini");
		expect(Object.hasOwn(props, "$ai_target_event_id")).toBe(false);
		expect(Object.hasOwn(props, "$ai_target_event_type")).toBe(false);
	});

	it.each([
		["live", "live", null, null],
		["backfill", "backfill", "bf-1", Date.parse("2026-08-01T12:00:00+00:00")],
	] as const)(
		"test_stamps_trigger_and_timestamp[%s]",
		async (_id, expectedTrigger, backfillId, eventTimestamp) => {
			const [kept] = await captured(
				emitInputs({ backfill_id: backfillId, event_timestamp: eventTimestamp }),
			);

			const props = kept?.event.properties ?? {};
			expect(props.$ai_evaluation_trigger).toBe(expectedTrigger);
			if (backfillId) expect(props.$ai_evaluation_backfill_id).toBe(backfillId);
			else expect(Object.hasOwn(props, "$ai_evaluation_backfill_id")).toBe(false);
			if (eventTimestamp !== null) {
				// Offset inside the unit's second, so verdicts that would share an ingestion dedup key no
				// longer do.
				expect(kept?.event.timestamp).toBe(
					new Date(
						backfillVerdictTimestamp(
							eventTimestamp,
							unitEvaluation().id,
							backfillId ?? "",
							"trace-123",
						),
					).toISOString(),
				);
			} else {
				// A live verdict is stamped when it is emitted.
				expect(kept?.event.timestamp).toBe(new Date(FROZEN_NOW).toISOString());
			}
		},
	);
});

describe("TestEmitSessionEvaluationEvent", () => {
	it.each([
		["trace-None-trace_id-trace-123", "trace", null, "trace_id", "trace-123"],
		[
			"session-session-abc-session_id-session-abc",
			"session",
			"session-abc",
			"session_id",
			"session-abc",
		],
	] as const)(
		"test_target_linkage_per_target[%s]",
		async (_id, target, aiSessionId, expectedTargetType, expectedTargetId) => {
			const [kept] = await captured(
				emitInputs({
					evaluation: unitEvaluation({ id: "eval-1", name: "n" }),
					distinct_id: "user-1",
					session_id: "ph-session-1",
					result: { verdict: true, reasoning: "", result_type: "boolean" },
					start_time: FROZEN_NOW,
					target,
					ai_session_id: aiSessionId,
				}),
			);

			const props = kept?.event.properties ?? {};
			expect(props.$ai_target_type).toBe(expectedTargetType);
			expect(props.$ai_target_id).toBe(expectedTargetId);
			// $session_id is the product-analytics session and is unrelated to $ai_session_id.
			expect(props.$session_id).toBe("ph-session-1");
			if (aiSessionId === null) expect(Object.hasOwn(props, "$ai_session_id")).toBe(false);
			else expect(props.$ai_session_id).toBe(aiSessionId);
		},
	);

	it("test_session_verdict_carries_no_trace_id", async () => {
		const [kept] = await captured(
			emitInputs({
				evaluation: unitEvaluation({ id: "eval-1", name: "n" }),
				distinct_id: "user-1",
				session_id: null,
				result: { verdict: true, reasoning: "", result_type: "boolean" },
				start_time: FROZEN_NOW,
				target: "session",
				ai_session_id: "session-abc",
			}),
		);

		const props = kept?.event.properties ?? {};
		expect(Object.hasOwn(props, "$ai_trace_id")).toBe(false);
		expect(props.$ai_session_id).toBe("session-abc");
	});
});

describe("TestBuildTraceSystemPrompt", () => {
	it("test_frames_trace_as_unit_under_evaluation", () => {
		const prompt = buildTraceSystemPrompt("Did the agent resolve the request?", false);

		expect(prompt).toContain("AI trace");
		expect(prompt).toContain("Did the agent resolve the request?");
		expect(prompt).toContain("boolean verdict");
	});
});

// ---- Plovent's own ----------------------------------------------------------------------

describe("trace runs (Plovent's own)", () => {
	it("skips a trace whose properties are more than one read holds, judging and running nothing", async () => {
		const trace = createTrace([createTraceEvent("$ai_generation", { $ai_input: "q" })]);
		const truncated = { trace, truncated: true };
		const judged = memoryReads({ counts: [1], trace: truncated });
		const run = memoryReads({ counts: [1], trace: truncated });

		const judgedResult = await executeTraceLlmJudge(
			traceInputs(unitEvaluation()),
			deps(judged.reads),
		);
		const hogResult = await executeTraceHogEval(
			traceInputs(
				unitEvaluation({
					evaluation_type: "hog",
					evaluation_config: { bytecode: compileDestinationCode("return true") },
				}),
			),
			deps(run.reads),
		);

		for (const result of [judgedResult, hogResult]) {
			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe("trace_payload_too_large");
			expect(result.reasoning).toContain("more data than one evaluation can hold");
		}
	});

	it.each(["numeric", "categorical"] as const)(
		"answers a trace its fetch skipped in the evaluation's output type, judged or run [%s]",
		async (outputType) => {
			const judged = memoryReads({ counts: [MAX_TRACE_EVAL_EVENTS + 1] });
			const run = memoryReads({ counts: [MAX_TRACE_EVAL_EVENTS + 1] });

			const judgedResult = await executeTraceLlmJudge(
				traceInputs(unitEvaluation({ output_type: outputType })),
				deps(judged.reads),
			);
			const hogResult = await executeTraceHogEval(
				traceInputs(
					unitEvaluation({
						evaluation_type: "hog",
						evaluation_config: { bytecode: compileDestinationCode("return true") },
						output_type: outputType,
					}),
				),
				deps(run.reads),
			);

			for (const result of [judgedResult, hogResult]) {
				expect(result.skip_reason).toBe("trace_too_large");
				expect(result.result_type).toBe(outputType);
				expect(Object.hasOwn(result, "verdict")).toBe(false);
			}
		},
	);

	it("reads a trace of as many events as an evaluation reads, and skips one its read finds empty", async () => {
		const trace = createTrace([createTraceEvent("$ai_generation", { $ai_input: "q" })]);
		const most = memoryReads({ counts: [MAX_TRACE_EVAL_EVENTS], trace: whole(trace) });
		// The count saw events the read no longer finds: there is nothing to grade.
		const gone = memoryReads({ counts: [1], trace: { trace: null, truncated: false } });

		const read = await fetchTraceForEvaluation(
			most.reads,
			"trace-123",
			FROZEN_NOW,
			null,
			FROZEN_NOW,
		);
		const empty = await fetchTraceForEvaluation(
			gone.reads,
			"trace-123",
			FROZEN_NOW,
			null,
			FROZEN_NOW,
		);

		expect(read).toEqual({ trace, skip_reason: null, event_count: MAX_TRACE_EVAL_EVENTS });
		expect(empty).toEqual({ trace: null, skip_reason: "trace_not_found", event_count: 1 });
	});

	it.each(["boolean", "numeric", "categorical"] as const)(
		"says why a sampled trace was skipped, with no result, as `test_hog` answers it [%s]",
		async (outputType) => {
			const { reads } = memoryReads({
				samples: [{ trace_id: "trace-123", trigger_timestamp: FROZEN_NOW - HOUR }],
				counts: [MAX_TRACE_EVAL_EVENTS + 1],
			});

			const [sample] = await runHogEvalOverRecentTraces(
				{
					sample_count: 5,
					allows_na: false,
					output_type: outputType,
					output_config: {},
					target_config: { window_seconds: 120, quiet_period_seconds: 3600 },
				},
				compileDestinationCode("return true"),
				undefined,
				reads,
				FROZEN_NOW,
			);

			expect(sample).toEqual({
				sample_id: "trace-123",
				sample_type: "trace",
				event_uuid: null,
				trace_id: "trace-123",
				input_preview: "",
				output_preview: "",
				result: null,
				...(outputType === "numeric" ? { score: null } : {}),
				...(outputType === "categorical" ? { categories: null } : {}),
				reasoning: "",
				error: `Trace exceeds ${MAX_TRACE_EVAL_EVENTS} events — likely a shared or runaway trace id; evaluation skipped.`,
			});
		},
	);

	it("refuses, before reading anything, an evaluation a trace's run cannot run", async () => {
		const { reads, calls } = memoryReads();
		const refused = (evaluation: StoredEvaluation, hog = false) =>
			(hog ? executeTraceHogEval : executeTraceLlmJudge)(traceInputs(evaluation), deps(reads));

		await expect(refused(unitEvaluation({ evaluation_type: "hog" }))).rejects.toThrow(
			new NonRetryableRunError("Unsupported evaluation type: hog"),
		);
		await expect(refused(unitEvaluation({ evaluation_config: { prompt: "" } }))).rejects.toThrow(
			"Missing prompt in evaluation_config",
		);
		await expect(refused(unitEvaluation({ output_type: "sentiment" }))).rejects.toThrow(
			"Unsupported output type: sentiment. Supported types: 'boolean', 'numeric', 'categorical'.",
		);
		await expect(refused(unitEvaluation(), true)).rejects.toThrow(
			"Unsupported evaluation type: llm_judge",
		);
		await expect(
			refused(unitEvaluation({ evaluation_type: "hog", evaluation_config: {} }), true),
		).rejects.toThrow("Missing bytecode in evaluation_config");
		expect(calls.counts).toEqual([]);
	});

	it("captures the event under the id the Workflow made, so a retried emit is counted once", async () => {
		const [kept] = await captured(emitInputs({ uuid: "0198f6d2-0000-5000-8000-0000000000aa" }));

		expect(kept?.event.uuid).toBe("0198f6d2-0000-5000-8000-0000000000aa");
	});

	it("spreads a session's backfilled verdict inside its second by the session, not a trace", async () => {
		const anchor = Date.parse("2026-08-01T12:00:00Z");

		const [kept] = await captured(
			emitInputs({
				target: "session",
				ai_session_id: "session-abc",
				backfill_id: "bf-1",
				event_timestamp: anchor,
			}),
		);

		expect(kept?.event.timestamp).toBe(
			new Date(
				backfillVerdictTimestamp(anchor, unitEvaluation().id, "bf-1", "session-abc"),
			).toISOString(),
		);
	});
});
