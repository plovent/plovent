/**
 * What the `EVALUATION_UNITS` Workflow (`aggregate.ts`) hands the run of one
 * trace or session once it has settled, and what it emits after: PostHog's
 * `ExecuteTraceEvaluationInputs`, `ExecuteSessionEvaluationInputs` and
 * `EmitTraceEvaluationEventInputs`
 * (posthog/temporal/ai_observability/run_trace_evaluation.py and
 * run_session_evaluation.py at 019dfc5109). The Workflow calls these; the
 * trace and session runs themselves — the fetch of the unit's events, the
 * judge's transcript, Hog's globals, the event's properties — are built
 * against them elsewhere, so both sides import this module and neither the
 * other.
 *
 * Times are epoch ms where PostHog passes ISO strings: a step's input and
 * result are kept as structured-cloneable values, and every time Plovent
 * stores is epoch ms.
 */

import type { EvaluationResult, StoredEvaluation } from "./types.ts";

/**
 * One trace to judge or run Hog on: PostHog's `ExecuteTraceEvaluationInputs`.
 * The fetch reads the trace's events from a day before `window_start`
 * (PostHog's `TRACE_EVENTS_LOOKBACK`: the first matching generation is not
 * the trace's first event) up to `window_end`.
 */
export interface ExecuteTraceEvaluationInputs {
	/** The evaluation as read once the trace settled. */
	evaluation: StoredEvaluation;
	project: string;
	trace_id: string;
	/** When the run began counting, epoch ms: a live run's start, a backfill's anchor. */
	window_start: number;
	/**
	 * Where the fetch stops, epoch ms. Null on a live run, which reads up to
	 * now; a backfilled run sets it, so an old unit is graded over the span
	 * the live path would have covered.
	 */
	window_end: number | null;
}

/** One session to judge or run Hog on: PostHog's `ExecuteSessionEvaluationInputs`. */
export interface ExecuteSessionEvaluationInputs {
	evaluation: StoredEvaluation;
	project: string;
	/** The session's `$ai_session_id`. */
	session_id: string;
	/** When the run began counting, epoch ms: a live run's start, a backfill's anchor. */
	window_start: number;
	/** Where the fetch stops, epoch ms; null on a live run, which reads up to now. */
	window_end: number | null;
}

/**
 * The runs of a settled unit, one for each kind of target and evaluation:
 * PostHog's `execute_trace_llm_judge_activity`,
 * `execute_trace_hog_eval_activity`, `execute_session_llm_judge_activity` and
 * `execute_session_hog_eval_activity`. Each answers a result — a judgment, a
 * skip (the unit too big, not found, unreadable), or the user's error that
 * turns the evaluation off — or throws: a `NonRetryableRunError` for what no
 * retry can fix (the judge's ones that name a user's error are made that
 * error), anything else for the step to try again.
 */
export interface UnitExecutors {
	traceJudge(inputs: ExecuteTraceEvaluationInputs): Promise<EvaluationResult>;
	traceHog(inputs: ExecuteTraceEvaluationInputs): Promise<EvaluationResult>;
	sessionJudge(inputs: ExecuteSessionEvaluationInputs): Promise<EvaluationResult>;
	sessionHog(inputs: ExecuteSessionEvaluationInputs): Promise<EvaluationResult>;
}

/**
 * The `$ai_evaluation` a unit's run emits: PostHog's
 * `EmitTraceEvaluationEventInputs`. Its properties are PostHog's
 * `emit_trace_evaluation_event_activity`'s — the evaluation's and the
 * result's, then a session's `$ai_target_id`, `$ai_target_type: session_id`,
 * `$ai_session_id` and `$session_id`, or a trace's `$ai_target_id`,
 * `$ai_target_type: trace_id`, `$ai_trace_id` and `$session_id` — captured
 * under `distinct_id` at the run's time, or a backfill's at its unit's time
 * spread inside that second (`event.ts`'s `backfillVerdictTimestamp`).
 */
export interface EmitTraceEvaluationEventInputs {
	evaluation: StoredEvaluation;
	project: string;
	trace_id: string;
	/** The first matching generation's, which the event is captured under. */
	distinct_id: string;
	/** The generation's `$session_id`, where it had one. */
	session_id: string | null;
	result: EvaluationResult;
	/** When the evaluation began, after settling, epoch ms: `$ai_evaluation_start_time`. */
	start_time: number;
	target: "trace" | "session";
	ai_session_id: string | null;
	backfill_id: string | null;
	/** A backfill's anchor, epoch ms, which its verdict's time is taken from; null on a live run. */
	event_timestamp: number | null;
	/**
	 * The event's uuid, `event.ts`'s `evaluationEventUuid` of the evaluation
	 * and the unit (a rerunning backfill's id added), so a retried emit is
	 * counted once.
	 */
	uuid: string;
}
