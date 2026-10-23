/**
 * A session evaluated whole once it has gone quiet: PostHog's
 * posthog/temporal/ai_observability/run_session_evaluation.py at
 * 019dfc5109.
 *
 * - **The fetch** reads every trace one of whose events carries the
 *   session's `$ai_session_id`, each whole, not the session's tagged events
 *   alone, so a producer that tags only a trace's root still has the trace
 *   graded. Not bounded by the run's maximum age, a forward budget that says
 *   nothing of how long the session ran before: a count reaches back 30 days,
 *   PostHog's retention, finds where the session really started, and the
 *   traces are read from there. A session of no events, more than 2,500 — a
 *   shared session id — or more bytes than one run may hold is skipped, each
 *   with its own remedy said, before its traces are read; one with no traces,
 *   or more than 10,000, after. Traces come oldest first, as the judge is
 *   told they are.
 * - **The judge** reads a section a trace, `=== Trace i of n (id: …) ===`,
 *   rendered whole while the session fits 500,000 characters, then with the
 *   inputs' history cut, then each trace sampled to an even share of the
 *   budget. A transcript that still overruns is never cut at its end, which
 *   would drop the session's close unseen: the session is skipped
 *   (`session_too_long_to_judge`).
 * - **Hog** runs over the session's globals (`hog.ts`'s
 *   `runHogEvalForSession`), which have no transcript limit.
 * - **A dry run** (`run_hog_eval_over_recent_sessions`) samples sessions
 *   that have gone quiet for the quiet period, at most three, each read
 *   whole.
 *
 * Where Plovent differs: there is no property access control, so PostHog's
 * `property_access_restricted` skip has no counterpart; and the dry run holds
 * its sample to three sessions itself, where PostHog's callers each do.
 */

import type { Bytecode } from "@plovent/hog";
import {
	EVALUATION_TEST_LOOKBACK_DAYS,
	MAX_SESSION_EVAL_EVENTS,
	SESSION_TEST_HOG_MAX_SAMPLES,
} from "./configs.ts";
import { hogEvaluationBytecode, runHogEvalForSession } from "./hog.ts";
import { type HogTestSample, sessionHogSample } from "./hogsamples.ts";
import { getOutputTypeConfig, type OutputTypeOptions } from "./judge.ts";
import { payloadBudgetBytes, shouldSkipForPayload } from "./payload.ts";
import { buildSkippedEvaluationResult } from "./results.ts";
import {
	formatTraceTextRepr,
	llmTraceToFormatterFormat,
	RenderBudgetExceeded,
} from "./textrepr.ts";
import { pythonLen } from "./textsampling.ts";
import {
	type HogUnitTestRequest,
	hogUnitSettings,
	judgedSettings,
	judgeOptions,
	skippedUnitSample,
	type UnitRunDeps,
} from "./trace.ts";
import type { EvaluationResult } from "./types.ts";
import type { ExecuteSessionEvaluationInputs } from "./unitinputs.ts";
import { llmTraceOf, type UnitReads, type UnitTrace } from "./unitreads.ts";

const DAY_MS = 86_400_000;

/**
 * How long the judge's transcript of a session may run
 * (`JUDGE_SESSION_MAX_CHARS`): a session runs some three and a half traces
 * at the 90th percentile, and a trace's budget would hand the judge a
 * shredded transcript.
 */
export const JUDGE_SESSION_MAX_CHARS = 500_000;

/** The least share of the budget a trace's section gets (`_MIN_TRACE_CHARS_IN_SESSION`), however many there are. */
export const MIN_TRACE_CHARS_IN_SESSION = 2_000;

/**
 * How far back a session's count reaches (`AI_EVENTS_RETENTION_DAYS`):
 * PostHog's `ai_events` keep 30 days, so a session older than that cannot be
 * read whole however its window is chosen. Plovent keeps events longer, but
 * reads no further back, as a read further back costs more for the rare
 * session that old.
 */
export const AI_EVENTS_RETENTION_DAYS = 30;

/** The most traces a session's fetch reads (`MAX_SELECT_TRACES_LIMIT_EXPORT`): more, and it is skipped, not cut. */
export const MAX_SESSION_TRACES = 10_000;

/** What a skipped session says (`_SESSION_SKIP_REASONING`): two reasons for size, as their remedies differ. */
export const SESSION_SKIP_REASONING: Readonly<Record<string, string>> = {
	session_not_found:
		"No session events were found within the evaluation window; evaluation skipped.",
	session_has_no_traces:
		"This session's events have no trace id, so there was nothing to evaluate. Set $ai_trace_id on the events you want graded.",
	session_too_large: `This session holds more than ${MAX_SESSION_EVAL_EVENTS} events, which is more than one evaluation can read. This usually means one session id is shared across several conversations, so give each conversation its own $ai_session_id.`,
	session_payload_too_large:
		"This session's events carry more data than one evaluation can hold, so it was not graded. Trim the largest inputs and outputs, or evaluate each trace instead.",
	session_truncated: `This session has more than ${MAX_SESSION_TRACES} traces, which is more than one evaluation can read, so it was not graded.`,
	session_too_long_to_judge:
		"This session's transcript is too long to grade in one piece. A Hog evaluation has no transcript limit, or you can evaluate each trace instead.",
};

/** A session's fetch: its traces, oldest first, or why it is skipped (`SessionFetchOutcome`). */
export interface SessionFetchOutcome {
	traces: UnitTrace[] | null;
	skip_reason: string | null;
	event_count: number;
}

/**
 * Every trace of a session, for an online run
 * (`fetch_session_for_evaluation`): counted from 30 days before the run
 * began, sized, then read from the session's real start to the run's end —
 * now, on a live run.
 */
export async function fetchSessionForEvaluation(
	reads: Pick<UnitReads, "sessionEventCount" | "sessionPayloadBytes" | "sessionTraces">,
	sessionId: string,
	windowStart: number,
	windowEnd: number | null,
	now: number,
): Promise<SessionFetchOutcome> {
	const retentionFloor = windowStart - AI_EVENTS_RETENTION_DAYS * DAY_MS;
	const to = windowEnd ?? now;
	const preflight = await reads.sessionEventCount(sessionId, { from: retentionFloor, to });
	if (preflight.event_count === 0)
		return { traces: null, skip_reason: "session_not_found", event_count: 0 };
	if (preflight.event_count > MAX_SESSION_EVAL_EVENTS)
		return { traces: null, skip_reason: "session_too_large", event_count: preflight.event_count };

	// Only now that the count looks plausible is it worth reading the conversations to size them.
	const payloadBytes = await reads.sessionPayloadBytes(sessionId, { from: retentionFloor, to });
	if (
		shouldSkipForPayload({
			target: "session",
			payloadBytes,
			budgetBytes: payloadBudgetBytes(JUDGE_SESSION_MAX_CHARS),
		})
	)
		return {
			traces: null,
			skip_reason: "session_payload_too_large",
			event_count: preflight.event_count,
		};

	const from = Math.max(preflight.first_seen ?? retentionFloor, retentionFloor);
	const read = await reads.sessionTraces(sessionId, { from, to }, MAX_SESSION_TRACES);
	if (read.traces.length === 0)
		return {
			traces: null,
			skip_reason: "session_has_no_traces",
			event_count: preflight.event_count,
		};
	// A session graded on part of itself must not look like one graded whole.
	if (read.has_more)
		return { traces: null, skip_reason: "session_truncated", event_count: preflight.event_count };
	const traces = [...read.traces].sort(
		(a, b) => Date.parse(a.created_at) - Date.parse(b.created_at),
	);
	return { traces, skip_reason: null, event_count: preflight.event_count };
}

/** The judge's system prompt for a session (`build_session_system_prompt`): every trace of one conversation, in order. */
export function buildSessionSystemPrompt(
	prompt: string,
	allowsNa: boolean,
	options: OutputTypeOptions = {},
): string {
	const config = getOutputTypeConfig(allowsNa, options);
	return `You are an evaluator. Evaluate the following AI session — every trace in one user's conversation, in order — according to this criteria:

${prompt}

${config.instructions}`;
}

/** The three ways a session is rendered, in turn: whole, the inputs' history cut, each trace sampled. */
const SESSION_RENDERINGS = [
	{ truncated: false, preserve: true },
	{ truncated: true, preserve: true },
	{ truncated: true, preserve: false },
] as const;

/**
 * The session as the judge reads it (`format_session_for_judge`): a section
 * a trace, in order, each rendered as a trace's transcript is. The budget is
 * measured on what was rendered, headers and separators counted, not on a
 * trace's share times their number, which would skip a long thin
 * conversation that fits. Null where even the sampled rendering overruns:
 * cutting it would drop its closing traces unseen.
 */
export function formatSessionForJudge(
	traces: readonly UnitTrace[],
	budget = JUDGE_SESSION_MAX_CHARS,
): string | null {
	if (traces.length === 0) return "";
	const perTraceBudget = Math.max(Math.floor(budget / traces.length), MIN_TRACE_CHARS_IN_SESSION);
	for (const { truncated, preserve } of SESSION_RENDERINGS) {
		const sections: string[] = [];
		let renderedLength = 0;
		let complete = true;
		for (const [index, trace] of traces.entries()) {
			const header = `=== Trace ${index + 1} of ${traces.length} (id: ${trace.id}) ===\n`;
			renderedLength += pythonLen(header) + (sections.length > 0 ? 2 : 0);
			const options = judgeOptions({
				truncated,
				preserve_generation_output: preserve,
				max_length: preserve ? null : perTraceBudget,
				...(preserve ? { max_render_length: budget - renderedLength } : {}),
			});
			const [traceDict, hierarchy] = llmTraceToFormatterFormat(llmTraceOf(trace));
			let text: string;
			try {
				[text] = formatTraceTextRepr(traceDict, hierarchy, options);
			} catch (error) {
				if (!(error instanceof RenderBudgetExceeded)) throw error;
				complete = false;
				break;
			}
			sections.push(header + text);
			renderedLength += pythonLen(text);
		}
		if (!complete) continue;
		const rendered = sections.join("\n\n");
		if (pythonLen(rendered) <= budget) return rendered;
	}
	return null;
}

/** A skipped session's result, no model called (`build_session_skip_result`). */
export function buildSessionSkipResult(
	allowsNa: boolean,
	skipReason: string,
	outputType = "boolean",
): EvaluationResult {
	return buildSkippedEvaluationResult({
		outputType,
		allowsNa,
		reasoning: SESSION_SKIP_REASONING[skipReason] ?? "Evaluation skipped.",
		skipReason,
	});
}

/**
 * A quiet session judged (`execute_session_llm_judge_activity`): refused as
 * a trace's judge refuses; skipped by its fetch, or where its transcript
 * cannot fit, without a model call; otherwise judged whole.
 */
export async function executeSessionLlmJudge(
	inputs: ExecuteSessionEvaluationInputs,
	deps: UnitRunDeps,
): Promise<EvaluationResult> {
	const { evaluation } = inputs;
	const { prompt, outputType, outputConfig, allowsNa } = judgedSettings(evaluation);
	const outcome = await fetchSessionForEvaluation(
		deps.reads,
		inputs.session_id,
		inputs.window_start,
		inputs.window_end,
		deps.now(),
	);
	if (outcome.skip_reason !== null || outcome.traces === null)
		return buildSessionSkipResult(allowsNa, outcome.skip_reason ?? "session_not_found", outputType);
	const transcript = formatSessionForJudge(outcome.traces);
	if (transcript === null)
		return buildSessionSkipResult(allowsNa, "session_too_long_to_judge", outputType);
	return deps.judge({
		evaluation,
		systemPrompt: buildSessionSystemPrompt(prompt, allowsNa, { outputType, outputConfig }),
		userPrompt: transcript,
		allowsNa,
	});
}

/**
 * A quiet session's Hog run (`execute_session_hog_eval_activity`): the
 * evaluation checked first, a fetch's skip answered without running the
 * code, else the code run over the session's globals.
 */
export async function executeSessionHogEval(
	inputs: ExecuteSessionEvaluationInputs,
	deps: UnitRunDeps,
): Promise<EvaluationResult> {
	const { evaluation } = inputs;
	hogEvaluationBytecode(evaluation);
	const { outputType, allowsNa } = hogUnitSettings(evaluation);
	const outcome = await fetchSessionForEvaluation(
		deps.reads,
		inputs.session_id,
		inputs.window_start,
		inputs.window_end,
		deps.now(),
	);
	if (outcome.skip_reason !== null || outcome.traces === null)
		return buildSessionSkipResult(allowsNa, outcome.skip_reason ?? "session_not_found", outputType);
	return runHogEvalForSession(evaluation, outcome.traces, inputs.session_id);
}

/**
 * Hog tried on recent sessions before it is saved
 * (`run_hog_eval_over_recent_sessions`): those quiet for the request's quiet
 * period, with a matching generation in the last seven days, at most three
 * as each is read whole, each read as an online run reads it and the code
 * run over its globals. A session whose read is skipped says why.
 */
export async function runHogEvalOverRecentSessions<Filter>(
	request: HogUnitTestRequest,
	bytecode: Bytecode,
	filter: Filter | undefined,
	reads: UnitReads<Filter>,
	now: number,
): Promise<HogTestSample[]> {
	const sessionIds = await reads.quietSessions({
		window: { from: now - EVALUATION_TEST_LOOKBACK_DAYS * DAY_MS, to: now },
		quiet_cutoff: now - request.target_config.quiet_period_seconds * 1000,
		limit: Math.min(request.sample_count, SESSION_TEST_HOG_MAX_SAMPLES),
		filter,
	});
	const options = {
		allowsNa: request.allows_na,
		outputType: request.output_type,
		outputConfig: request.output_config,
	};
	const results: HogTestSample[] = [];
	for (const sessionId of sessionIds) {
		const outcome = await fetchSessionForEvaluation(reads, sessionId, now, null, now);
		if (outcome.skip_reason !== null || outcome.traces === null) {
			const reason = outcome.skip_reason ?? "session_not_found";
			results.push(
				skippedUnitSample(
					"session",
					sessionId,
					SESSION_SKIP_REASONING[reason] ?? "Evaluation skipped.",
					request.output_type,
				),
			);
			continue;
		}
		results.push(sessionHogSample(bytecode, outcome.traces, sessionId, options));
	}
	return results;
}
