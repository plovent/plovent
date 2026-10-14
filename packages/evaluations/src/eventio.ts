/**
 * What a run reads of the event it evaluates: its raw input and output,
 * and the tools it could call. PostHog's `extract_event_io` and
 * `extract_event_tools`
 * (posthog/temporal/ai_observability/evaluation_event_io.py at 019dfc5109).
 * A generation's input is `$ai_input`, else `$ai_input_state`; its output
 * `$ai_output_choices`, else `$ai_output`, else `$ai_output_state`, each
 * passed over when empty, as Python's `or` passes over an empty string,
 * list or dict. Any other event is read from its two states alone.
 *
 * The properties must hold the `$ai_*` values the SDK sent, or a judge
 * grades an empty conversation. PostHog strips them from `events` and puts
 * them back from `ai_events` before a run; here a generation reaches a run
 * with its properties whole (`GenerationEvent`).
 */

import { pythonGet, pythonOr } from "./messages.ts";

/** An event's input and output as sent, for a judge, Hog or sentiment: PostHog's `EventIO`. */
export interface EventIo {
	input_raw: unknown;
	output_raw: unknown;
}

export function extractEventIo(eventType: string, properties: Record<string, unknown>): EventIo {
	if (eventType === "$ai_generation") {
		return {
			input_raw: pythonOr(
				pythonGet(properties, "$ai_input"),
				pythonGet(properties, "$ai_input_state", ""),
			),
			output_raw: pythonOr(
				pythonGet(properties, "$ai_output_choices"),
				pythonGet(properties, "$ai_output"),
				pythonGet(properties, "$ai_output_state", ""),
			),
		};
	}
	return {
		input_raw: pythonGet(properties, "$ai_input_state", ""),
		output_raw: pythonGet(properties, "$ai_output_state", ""),
	};
}

/**
 * The tool catalog captured on the event, `$ai_tools`, whatever the event:
 * a generation carries it, but an agent loop's own span may forward it too.
 * Null where there is none, and the judge's prompt then has no tools
 * section.
 */
export function extractEventTools(properties: Record<string, unknown>): unknown {
	return pythonGet(properties, "$ai_tools");
}
