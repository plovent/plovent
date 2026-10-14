/**
 * What a trace or session evaluation reads of its unit, which the
 * deployment answers: PostHog's reads of `ai_events` in
 * posthog/temporal/ai_observability/run_trace_evaluation.py and
 * run_session_evaluation.py at 019dfc5109 — a trace's count and its events,
 * a session's count, payload and traces, and the recent traces and quiet
 * sessions a dry run samples — as an interface the runs take, so the runs
 * are pure and a Worker (`packages/api/src/evaluationunits.ts`) or a test
 * answers them. A trace comes back as PostHog's `LLMTrace` holds one, under
 * the names plovent's trace answer gives it (`ai_trace`): what the judge's
 * transcript, Hog's globals and a sample's preview read.
 *
 * Times are epoch ms; a window's ends are both included, as PostHog's
 * `timestamp >= date_from AND timestamp <= date_to`.
 */

import type { HogUnitEvent, HogUnitTrace } from "./hog.ts";
import type { LlmTrace } from "./textrepr.ts";

/** A window of event times, epoch ms, both ends included. */
export interface UnitWindow {
	from: number;
	to: number;
}

/**
 * A trace as a run reads it: PostHog's `LLMTrace`, its `$ai_trace` event's
 * name and states, its cost and latency, and every other event in time
 * order, each with its properties whole.
 */
export interface UnitTrace extends HogUnitTrace {
	id: string;
	/** Its earliest event's time, ISO 8601: `createdAt`. */
	created_at: string;
	/** The earliest named `$ai_trace` event's name, else the earliest named event's: `traceName`. */
	name: string | null;
	/** Its first `$ai_session_id`: `aiSessionId`. */
	ai_session_id: string | null;
	/** Its `$ai_trace` event's states, parsed: `inputState`, `outputState`. */
	input_state: unknown;
	output_state: unknown;
	/** Every event but `$ai_trace`, by time. */
	events: readonly HogUnitEvent[];
}

/** One trace read: the trace, null where it had no event in the window; and whether it was held back. */
export interface TraceRead {
	trace: UnitTrace | null;
	/**
	 * Whether its events' properties came to more than one run may hold, so
	 * some came without them: a trace graded so would be graded on part of
	 * itself.
	 */
	truncated: boolean;
}

/** A session's preflight: how many events its traces have, and when the earliest happened. */
export interface SessionEventCount {
	event_count: number;
	/** Epoch ms; null where it has none. */
	first_seen: number | null;
}

/** A session's traces, earliest first; `has_more` where there were more than the read may hold. */
export interface SessionTraces {
	traces: UnitTrace[];
	has_more: boolean;
}

/** A trace a dry run samples, and when its first matching generation happened, epoch ms. */
export interface TraceSample {
	trace_id: string;
	trigger_timestamp: number;
}

/**
 * What a trace or session run reads of the deployment. `Filter` is an
 * evaluation's conditions as the deployment applies them, which the dry
 * runs pass through to their samples untouched.
 */
export interface UnitReads<Filter = unknown> {
	/** How many of the trace's events named in `events` happened in the window (`_count_trace_events`). */
	traceEventCount(traceId: string, window: UnitWindow, events: readonly string[]): Promise<number>;
	/** The trace's events in the window (`TraceQueryRunner`). */
	trace(traceId: string, window: UnitWindow): Promise<TraceRead>;
	/** How many events the session's traces have in the window, and its earliest (`_count_session_events`). */
	sessionEventCount(sessionId: string, window: UnitWindow): Promise<SessionEventCount>;
	/** The bytes of the session's traces' events' properties in the window (`_sum_session_payload_bytes`). */
	sessionPayloadBytes(sessionId: string, window: UnitWindow): Promise<number>;
	/** The session's traces in the window, at most `limit` (`SessionQueryRunner`). */
	sessionTraces(sessionId: string, window: UnitWindow, limit: number): Promise<SessionTraces>;
	/** Traces with a generation in the window that matched the conditions, newest first (`_sample_recent_traces`). */
	recentTraces(sample: {
		window: UnitWindow;
		limit: number;
		filter: Filter | undefined;
	}): Promise<TraceSample[]>;
	/** Sessions with a matching generation in the window and no activity after the cutoff (`_sample_quiet_sessions`). */
	quietSessions(sample: {
		window: UnitWindow;
		quiet_cutoff: number;
		limit: number;
		filter: Filter | undefined;
	}): Promise<string[]>;
}

/** A trace as the transcript's formatter takes it: `LlmTrace`, PostHog's `LLMTrace` field names. */
export function llmTraceOf(trace: UnitTrace): LlmTrace {
	return {
		id: trace.id,
		traceName: trace.name,
		aiSessionId: trace.ai_session_id,
		inputState: trace.input_state,
		outputState: trace.output_state,
		events: trace.events.map((event) => ({
			id: event.uuid,
			event: event.event,
			createdAt: event.timestamp,
			properties: event.properties,
		})),
	};
}
