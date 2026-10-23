/**
 * A trace evaluated whole once it has settled: PostHog's
 * posthog/temporal/ai_observability/run_trace_evaluation.py at 019dfc5109.
 *
 * - **The fetch** reads the trace from a day before its run began
 *   (`TRACE_EVENTS_LOOKBACK`: the generation that started it is rarely the
 *   trace's first event) to where the run stops: now, live; a backfill's end,
 *   so an old trace is graded over the span the live path would have seen.
 *   A count comes first, so a trace with no events or more than 500 — a
 *   shared or runaway trace id — is skipped without its conversations being
 *   read. A trace whose events came back empty though the count saw some was
 *   read in part, and is skipped rather than graded on the rest.
 * - **The judge** reads the trace as text, PostHog's transcript of it
 *   (`textrepr`): whole if it fits 150,000 characters, then with the inputs'
 *   history cut, then its lines sampled. A trace with nothing to read — no
 *   events and only empty or blank states — is skipped without a model call.
 * - **Hog** runs over the trace's globals (`hog.ts`'s
 *   `runHogEvalForTrace`), which need no transcript: a trace of a root alone
 *   is graded on its cost and latency.
 * - **A dry run** (`run_hog_eval_over_recent_traces`) samples recent traces
 *   whose first matching generation is a whole window old, and runs the code
 *   over each as it would run online, emitting nothing.
 *
 * Where Plovent differs: there is no property access control, so PostHog's
 * `property_access_restricted` skip has no counterpart; a trace's payload is
 * not summed, as PostHog sums it only to record what an enforced budget would
 * have done; the trace is read over the window its count read, from a day
 * before the run began to its end, where PostHog's runner reads a live trace
 * whatever its dates and a backfilled one up to its end, from any start —
 * Plovent reads what it counted, so the count's 500 bound what the read
 * holds and costs; and a trace whose properties are more than one read may
 * hold is skipped (`trace_payload_too_large`), where PostHog's would be read
 * whole.
 */

import type { Bytecode } from "@plovent/hog";
import { TRACE_EVENTS_LOOKBACK_SECONDS } from "./aggregate.ts";
import { EVALUATION_TEST_LOOKBACK_DAYS } from "./configs.ts";
import { hogEvaluationBytecode, runHogEvalForTrace } from "./hog.ts";
import { type HogTestSample, traceHogSample } from "./hogsamples.ts";
import { getOutputTypeConfig, type JudgeCall, type OutputTypeOptions } from "./judge.ts";
import { pythonGet, pythonTruthy } from "./messages.ts";
import { pythonStr } from "./python.ts";
import { buildSkippedEvaluationResult } from "./results.ts";
import { NonRetryableRunError } from "./runerror.ts";
import {
	type FormatterOptions,
	formatTraceTextRepr,
	hasMessageContent,
	llmTraceToFormatterFormat,
	RenderBudgetExceeded,
} from "./textrepr.ts";
import { pyIsBlank } from "./textrepr/pytext.ts";
import type { EvaluationResult, StoredEvaluation } from "./types.ts";
import type { ExecuteTraceEvaluationInputs } from "./unitinputs.ts";
import { llmTraceOf, type UnitReads, type UnitTrace, type UnitWindow } from "./unitreads.ts";

const DAY_MS = 86_400_000;

/**
 * The most events a trace may have to be evaluated (`MAX_TRACE_EVAL_EVENTS`):
 * past it, the trace id is likely shared by everything, a bug's `"0"`.
 */
export const MAX_TRACE_EVAL_EVENTS = 500;

/**
 * How long the judge's transcript of a trace may run
 * (`JUDGE_TRACE_MAX_CHARS`): a verdict needs far less than the 2,000,000
 * characters the formatter fills a model's context with by default.
 */
export const JUDGE_TRACE_MAX_CHARS = 150_000;

/** The events a trace is read from (`_TRACE_EVENT_NAMES`). */
export const TRACE_EVENT_NAMES = [
	"$ai_span",
	"$ai_generation",
	"$ai_embedding",
	"$ai_metric",
	"$ai_feedback",
	"$ai_trace",
] as const;

/** Those that can put a line in the transcript: all but the root, which the read leaves out of the events. */
export const RENDERABLE_TRACE_EVENT_NAMES = TRACE_EVENT_NAMES.filter(
	(name) => name !== "$ai_trace",
);

/** What a skipped trace says (`_SKIP_REASONING`), and Plovent's own for a trace no read can hold. */
export const TRACE_SKIP_REASONING: Readonly<Record<string, string>> = {
	trace_not_found: "No trace events were found within the evaluation window; evaluation skipped.",
	trace_too_large: `Trace exceeds ${MAX_TRACE_EVAL_EVENTS} events — likely a shared or runaway trace id; evaluation skipped.`,
	trace_payload_too_large:
		"This trace's events carry more data than one evaluation can hold, so it was not graded. Trim the largest inputs and outputs.",
};

/** A trace's fetch: the trace, or why it is skipped, and how many events its count saw (`TraceFetchOutcome`). */
export interface TraceFetchOutcome {
	trace: UnitTrace | null;
	skip_reason: string | null;
	event_count: number;
}

/**
 * One trace read over a window (`_fetch_trace`): its count first, then its
 * events, each skip said by its reason.
 */
export async function fetchTrace(
	reads: Pick<UnitReads, "traceEventCount" | "trace">,
	traceId: string,
	window: UnitWindow,
): Promise<TraceFetchOutcome> {
	const eventCount = await reads.traceEventCount(traceId, window, TRACE_EVENT_NAMES);
	if (eventCount === 0) return { trace: null, skip_reason: "trace_not_found", event_count: 0 };
	if (eventCount > MAX_TRACE_EVAL_EVENTS)
		return { trace: null, skip_reason: "trace_too_large", event_count: eventCount };
	const read = await reads.trace(traceId, window);
	if (read.truncated)
		return { trace: null, skip_reason: "trace_payload_too_large", event_count: eventCount };
	if (read.trace === null)
		return { trace: null, skip_reason: "trace_not_found", event_count: eventCount };
	// The count saw the root, which never reaches the events: a trace with none is whole only if no
	// event the transcript could show was missed by the read.
	if (
		read.trace.events.length === 0 &&
		(await reads.traceEventCount(traceId, window, RENDERABLE_TRACE_EVENT_NAMES)) > 0
	)
		return { trace: null, skip_reason: "trace_not_found", event_count: eventCount };
	return { trace: read.trace, skip_reason: null, event_count: eventCount };
}

/**
 * The trace an online run grades (`fetch_trace_for_evaluation`): from a day
 * before the run began to its end — now, on a live run.
 */
export function fetchTraceForEvaluation(
	reads: Pick<UnitReads, "traceEventCount" | "trace">,
	traceId: string,
	windowStart: number,
	windowEnd: number | null,
	now: number,
): Promise<TraceFetchOutcome> {
	return fetchTrace(reads, traceId, {
		from: windowStart - TRACE_EVENTS_LOOKBACK_SECONDS * 1000,
		to: windowEnd ?? now,
	});
}

/** A skipped trace's result, no model called and none named (`_build_trace_skip_result`). */
export function buildTraceSkipResult(
	allowsNa: boolean,
	skipReason: string,
	outputType = "boolean",
): EvaluationResult {
	return buildSkippedEvaluationResult({
		outputType,
		allowsNa,
		reasoning: TRACE_SKIP_REASONING[skipReason] ?? "Evaluation skipped.",
		skipReason,
	});
}

/** The judge's system prompt for a trace (`build_trace_system_prompt`): the whole trace is the unit judged. */
export function buildTraceSystemPrompt(
	prompt: string,
	allowsNa: boolean,
	options: OutputTypeOptions = {},
): string {
	const config = getOutputTypeConfig(allowsNa, options);
	return `You are an evaluator. Evaluate the following AI trace — the full sequence of LLM calls and operations from one execution — according to this criteria:

${prompt}

${config.instructions}`;
}

/** The formatter's options for a judge's transcript, its line numbers on and the trace view's markers off. */
export function judgeOptions(overrides: FormatterOptions): FormatterOptions {
	return {
		include_markers: false,
		collapsed: false,
		include_line_numbers: true,
		...overrides,
	};
}

/**
 * The trace as the judge reads it (`format_trace_for_judge`): rendered whole
 * with every generation's output kept whole; if that would run past the
 * budget, again with the inputs' history cut; if still, its outputs cut too
 * and its lines sampled to fit.
 */
export function formatTraceForJudge(trace: UnitTrace, budget = JUDGE_TRACE_MAX_CHARS): string {
	const [traceDict, hierarchy] = llmTraceToFormatterFormat(llmTraceOf(trace));
	for (const truncated of [false, true]) {
		const options = judgeOptions({
			truncated,
			preserve_generation_output: true,
			max_length: null,
			max_render_length: budget,
		});
		try {
			return formatTraceTextRepr(traceDict, hierarchy, options)[0];
		} catch (error) {
			if (!(error instanceof RenderBudgetExceeded)) throw error;
		}
	}
	const options = judgeOptions({
		truncated: true,
		preserve_generation_output: false,
		max_length: budget,
	});
	return formatTraceTextRepr(traceDict, hierarchy, options)[0];
}

/**
 * Whether a trace-level state has anything to read (`_has_state_content`):
 * messages with a non-blank body, text that is not blank, any other value
 * Python takes as true.
 */
export function hasStateContent(state: unknown, isOutput = false): boolean {
	if (Array.isArray(state) && state.length > 0) {
		const first: unknown = state[0];
		if (
			typeof first === "object" &&
			first !== null &&
			!Array.isArray(first) &&
			(Object.hasOwn(first, "role") || Object.hasOwn(first, "content"))
		)
			return hasMessageContent(state, { isOutput });
	}
	return typeof state === "string" ? !pyIsBlank(state) : pythonTruthy(state);
}

/**
 * Whether the trace formats into something the judge can read
 * (`_has_judge_transcript`): a trace with no events shows only its states,
 * and with those empty too, its name alone, which a judge would grade as
 * nothing to grade.
 */
export const hasJudgeTranscript = (trace: UnitTrace): boolean =>
	trace.events.length > 0 ||
	hasStateContent(trace.input_state) ||
	hasStateContent(trace.output_state, true);

/** One judgment, the model resolved and asked: `judge.ts`'s `callLlmJudge` with the project's keys. */
export type UnitJudge = (call: JudgeCall) => Promise<EvaluationResult>;

/** What a unit's runs need: its reads, the judge, and the clock. */
export interface UnitRunDeps {
	reads: UnitReads;
	judge: UnitJudge;
	now(): number;
}

/** What a judged unit's evaluation must be, refused as PostHog refuses it, with no retry. */
export function judgedSettings(evaluation: StoredEvaluation): {
	prompt: string;
	outputType: string;
	outputConfig: Record<string, unknown>;
	allowsNa: boolean;
} {
	if (evaluation.evaluation_type !== "llm_judge")
		throw new NonRetryableRunError(`Unsupported evaluation type: ${evaluation.evaluation_type}`);
	const prompt = pythonGet(evaluation.evaluation_config ?? {}, "prompt");
	if (!pythonTruthy(prompt)) throw new NonRetryableRunError("Missing prompt in evaluation_config");
	const outputType = evaluation.output_type;
	if (outputType !== "boolean" && outputType !== "numeric" && outputType !== "categorical")
		throw new NonRetryableRunError(
			`Unsupported output type: ${pythonStr(outputType)}. Supported types: 'boolean', 'numeric', 'categorical'.`,
		);
	const outputConfig = pythonTruthy(evaluation.output_config) ? evaluation.output_config : {};
	return {
		prompt: pythonStr(prompt),
		outputType,
		outputConfig,
		allowsNa: pythonTruthy(pythonGet(outputConfig, "allows_na", false)),
	};
}

/** A Hog unit's output settings, as its activities read them. */
export function hogUnitSettings(evaluation: StoredEvaluation): {
	outputType: string;
	allowsNa: boolean;
} {
	const outputConfig = pythonTruthy(evaluation.output_config) ? evaluation.output_config : {};
	return {
		outputType: evaluation.output_type ?? "boolean",
		allowsNa: pythonTruthy(pythonGet(outputConfig, "allows_na", false)),
	};
}

/**
 * A settled trace judged (`execute_trace_llm_judge_activity`): an evaluation
 * that is not a judge, has no prompt or asks for another output is refused;
 * a trace skipped by its fetch, or with nothing to read, is skipped without
 * a model call; otherwise the judge grades its transcript.
 */
export async function executeTraceLlmJudge(
	inputs: ExecuteTraceEvaluationInputs,
	deps: UnitRunDeps,
): Promise<EvaluationResult> {
	const { evaluation } = inputs;
	const { prompt, outputType, outputConfig, allowsNa } = judgedSettings(evaluation);
	const outcome = await fetchTraceForEvaluation(
		deps.reads,
		inputs.trace_id,
		inputs.window_start,
		inputs.window_end,
		deps.now(),
	);
	if (outcome.skip_reason !== null || outcome.trace === null)
		return buildTraceSkipResult(allowsNa, outcome.skip_reason ?? "trace_not_found", outputType);
	if (!hasJudgeTranscript(outcome.trace))
		return buildTraceSkipResult(allowsNa, "trace_not_found", outputType);
	return deps.judge({
		evaluation,
		systemPrompt: buildTraceSystemPrompt(prompt, allowsNa, { outputType, outputConfig }),
		userPrompt: formatTraceForJudge(outcome.trace),
		allowsNa,
	});
}

/**
 * A settled trace's Hog run (`execute_trace_hog_eval_activity`): the
 * evaluation checked before the trace is read, a fetch's skip answered
 * without running the code, else the code run over the trace's globals.
 */
export async function executeTraceHogEval(
	inputs: ExecuteTraceEvaluationInputs,
	deps: UnitRunDeps,
): Promise<EvaluationResult> {
	const { evaluation } = inputs;
	hogEvaluationBytecode(evaluation);
	const { outputType, allowsNa } = hogUnitSettings(evaluation);
	const outcome = await fetchTraceForEvaluation(
		deps.reads,
		inputs.trace_id,
		inputs.window_start,
		inputs.window_end,
		deps.now(),
	);
	if (outcome.skip_reason !== null || outcome.trace === null)
		return buildTraceSkipResult(allowsNa, outcome.skip_reason ?? "trace_not_found", outputType);
	return runHogEvalForTrace(evaluation, outcome.trace, inputs.trace_id);
}

// ---- Dry runs ------------------------------------------------------------------------

/** What a dry run of Hog over traces or sessions reads of the request: `test_hog`'s, once checked. */
export interface HogUnitTestRequest {
	sample_count: number;
	allows_na: boolean;
	output_type: string;
	/** Checked as a Hog evaluation's, `allows_na` in it. */
	output_config: Record<string, unknown>;
	target_config: { window_seconds: number; quiet_period_seconds: number };
}

/**
 * A sampled unit the fetch skipped, as `test_hog` answers it: no result, no
 * previews, and why it was skipped as the error.
 */
export function skippedUnitSample(
	target: "trace" | "session",
	unitId: string,
	error: string,
	outputType: string,
): HogTestSample {
	return {
		sample_id: unitId,
		sample_type: target,
		event_uuid: null,
		trace_id: target === "trace" ? unitId : null,
		input_preview: "",
		output_preview: "",
		result: null,
		...(outputType === "numeric" ? { score: null } : {}),
		...(outputType === "categorical" ? { categories: null } : {}),
		reasoning: "",
		error,
	};
}

/**
 * Hog tried on recent traces before it is saved
 * (`run_hog_eval_over_recent_traces`): the traces whose first matching
 * generation is a whole window old, each read as an online run would read it
 * — from a day before that generation to a window after — and the code run
 * over its globals. A trace whose read is skipped says why. The request's
 * conditions are `filter`, as the deployment applies them.
 */
export async function runHogEvalOverRecentTraces<Filter>(
	request: HogUnitTestRequest,
	bytecode: Bytecode,
	filter: Filter | undefined,
	reads: UnitReads<Filter>,
	now: number,
): Promise<HogTestSample[]> {
	const windowMs = request.target_config.window_seconds * 1000;
	// Only triggers whose whole window has passed: a newer trace may not have all its events yet.
	const to = now - windowMs;
	const samples = await reads.recentTraces({
		window: { from: to - EVALUATION_TEST_LOOKBACK_DAYS * DAY_MS, to },
		limit: request.sample_count,
		filter,
	});
	const options = {
		allowsNa: request.allows_na,
		outputType: request.output_type,
		outputConfig: request.output_config,
	};
	const results: HogTestSample[] = [];
	for (const sample of samples) {
		const outcome = await fetchTrace(reads, sample.trace_id, {
			from: sample.trigger_timestamp - TRACE_EVENTS_LOOKBACK_SECONDS * 1000,
			to: sample.trigger_timestamp + windowMs,
		});
		if (outcome.skip_reason !== null || outcome.trace === null) {
			const reason = outcome.skip_reason ?? "trace_not_found";
			results.push(
				skippedUnitSample(
					"trace",
					sample.trace_id,
					TRACE_SKIP_REASONING[reason] ?? "Evaluation skipped.",
					request.output_type,
				),
			);
			continue;
		}
		results.push(traceHogSample(bytecode, outcome.trace, sample.trace_id, options));
	}
	return results;
}
