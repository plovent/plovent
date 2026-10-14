/**
 * The `$ai_evaluation` a trace or session run emits: PostHog's
 * `emit_trace_evaluation_event_activity`
 * (posthog/temporal/ai_observability/run_trace_evaluation.py at
 * 019dfc5109), over `event.ts`'s properties every verdict carries.
 *
 * A trace's verdict targets the trace and carries `$ai_trace_id`, so it
 * shows inside the trace's view. A session's targets the session and
 * carries `$ai_session_id` and no trace id: it belongs to the session, not to
 * any one of its traces, which an invented trace id would make it look like.
 * Both carry the generation's `$session_id`, the product's session, which is
 * no relation of `$ai_session_id`. There is no single event to inherit from,
 * so none of a generation's properties are copied, as a generation's verdict
 * copies them.
 *
 * It is captured under the first matching generation's `distinct_id`, at
 * the moment it is emitted; a backfill's at its unit's own time, spread
 * inside that second, so time-bucketed views line it up with what it grades
 * rather than with the day the backfill ran.
 *
 * Left out: PostHog's usage telemetry for a skipped run, and its capture's
 * billing-limit refusal, which plovent has no quota for.
 */

import {
	backfillVerdictTimestamp,
	buildEvaluationEventProperties,
	type EvaluationEvent,
} from "./event.ts";
import type { EmitTraceEvaluationEventInputs } from "./unitinputs.ts";

/** What links a unit's verdict to its unit: a session's id, or a trace's. */
export function unitLinkage(
	inputs: Pick<
		EmitTraceEvaluationEventInputs,
		"target" | "ai_session_id" | "trace_id" | "session_id"
	>,
): Record<string, unknown> {
	if (inputs.target === "session" && inputs.ai_session_id)
		return {
			$ai_target_id: inputs.ai_session_id,
			$ai_target_type: "session_id",
			$ai_session_id: inputs.ai_session_id,
			$session_id: inputs.session_id,
		};
	return {
		$ai_target_id: inputs.trace_id,
		$ai_target_type: "trace_id",
		$ai_trace_id: inputs.trace_id,
		$session_id: inputs.session_id,
	};
}

/** The event a trace or session run emits, `now` the moment it is emitted, epoch ms. */
export function unitEvaluationEvent(
	inputs: EmitTraceEvaluationEventInputs,
	now: number,
): EvaluationEvent {
	const { evaluation } = inputs;
	const properties = {
		...buildEvaluationEventProperties(
			evaluation,
			inputs.result,
			inputs.start_time,
			inputs.backfill_id,
		),
		...unitLinkage(inputs),
	};
	// A backfill sends its anchor and its id together, so there is no third case.
	const at =
		inputs.event_timestamp !== null && inputs.backfill_id
			? backfillVerdictTimestamp(
					inputs.event_timestamp,
					evaluation.id,
					inputs.backfill_id,
					String(properties.$ai_target_id),
				)
			: now;
	return {
		event: "$ai_evaluation",
		uuid: inputs.uuid,
		distinct_id: inputs.distinct_id,
		timestamp: new Date(at).toISOString(),
		properties,
	};
}

/**
 * The emit a unit's Workflow calls (`AggregateDeps.emit`): the event made,
 * at the deployment's clock, and captured into the project, as the consumer
 * captures a generation's verdict.
 */
export function unitEmitter(deps: {
	capture(project: string, events: EvaluationEvent[]): Promise<void>;
	now(): number;
}): (inputs: EmitTraceEvaluationEventInputs) => Promise<void> {
	return (inputs) => deps.capture(inputs.project, [unitEvaluationEvent(inputs, deps.now())]);
}
