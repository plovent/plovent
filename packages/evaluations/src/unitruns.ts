/**
 * The runs a settled trace or session unit is given to, as the
 * `EVALUATION_UNITS` Workflow calls them (`aggregate.ts`'s
 * `AggregateDeps.execute`): PostHog's four activities,
 * `execute_trace_llm_judge_activity`, `execute_trace_hog_eval_activity`,
 * `execute_session_llm_judge_activity` and
 * `execute_session_hog_eval_activity` (posthog/temporal/ai_observability/
 * run_trace_evaluation.py and run_session_evaluation.py at 019dfc5109), each
 * reading its unit through the deployment's reads and judging through the
 * project's judge. What a Workflow keeps between steps is only each run's
 * small result: the unit's events are read inside the run, never handed
 * across a step, as PostHog's activities fetch theirs to keep Temporal's
 * payloads small.
 */

import { executeSessionHogEval, executeSessionLlmJudge } from "./session.ts";
import { executeTraceHogEval, executeTraceLlmJudge, type UnitRunDeps } from "./trace.ts";
import type { UnitExecutors } from "./unitinputs.ts";

/** A project's unit runs, over its reads, its judge and the clock. */
export function unitExecutors(deps: UnitRunDeps): UnitExecutors {
	return {
		traceJudge: (inputs) => executeTraceLlmJudge(inputs, deps),
		traceHog: (inputs) => executeTraceHogEval(inputs, deps),
		sessionJudge: (inputs) => executeSessionLlmJudge(inputs, deps),
		sessionHog: (inputs) => executeSessionHogEval(inputs, deps),
	};
}
