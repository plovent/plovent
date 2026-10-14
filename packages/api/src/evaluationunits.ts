/**
 * What a trace or session evaluation reads of its unit, in a Worker, over
 * the events table: `@plovent/evaluations`' `UnitReads` — a trace's count
 * and its events; a session's count, payload and traces; the recent traces
 * and quiet sessions a dry run of Hog samples — and the two reads a unit's
 * Workflow settles it by (`AggregateDeps`' `latestArrival` and
 * `unitTimestamps`). They are PostHog's reads of `ai_events` in
 * posthog/temporal/ai_observability/run_trace_evaluation.py,
 * run_session_evaluation.py and run_aggregate_evaluation.py at 019dfc5109,
 * as `@plovent/query`'s plans (`aievalunits.ts`, and `ai_trace`'s
 * `aiTraceQuery`); a trace is put together as `ai_trace` puts one together
 * (`AiTrace`), then named as PostHog's `LLMTrace` names it.
 *
 * Each read is priced as a question is — against the deployment's
 * `QUERY_MAX_BYTES`, and against the asking token's hour where a token asks,
 * as a dry run of Hog does — then read a row at a time, uncached: a unit is
 * read once it has settled, and an answer cached before then could miss its
 * last events. They are the project's, its test accounts included: an
 * evaluation grades every unit its conditions match, as PostHog's runs read
 * theirs.
 *
 * A read holds what an answer holds, 32 MB of properties and states, and a
 * trace's most events, 50,000: a trace or session past either says so
 * (`truncated`, `has_more`), an event past the budget without its content,
 * and its run skips it rather than grade part of it.
 *
 * Without an events table — a deployment yet to keep an event — every read
 * answers as an empty table would: no events, no samples, nothing arrived.
 */

import {
	LIVENESS_EVENTS,
	QUIET_POINT_MAX_EVENTS,
	type SessionEventCount,
	type SessionTraces,
	type SettleProbe,
	type TraceRead,
	type TraceSample,
	type UnitActivity,
	type UnitParams,
	type UnitReads,
	type UnitTrace,
} from "@plovent/evaluations";
import {
	AiTrace,
	type AiRow,
	aiQuietSessionsQuery,
	aiRecentTracesQuery,
	aiSessionEventCountQuery,
	aiSessionPayloadQuery,
	aiSessionRowsQuery,
	aiTraceEventCountQuery,
	aiTraceQuery,
	aiUnitArrivalQuery,
	aiUnitTimestampsQuery,
	AnswerError,
	type BuildOptions,
	compareText,
	type FilterNode,
	lateBuilt,
	MAX_TRACE_EVENTS,
	QueryError,
	type QueryPlan,
	readAiRow,
	readTime,
	streamOf,
} from "@plovent/query";
import { ANSWER_BUDGET_BYTES } from "./aitraces.ts";
import { type Answering, buildOf, engineError, priced } from "./question.ts";

/** What one read may hold. */
export interface UnitReadLimits {
	/** Characters of properties, states and previews, as an answer's budget counts them. */
	content: number;
	/** Events. */
	events: number;
}

/** An answer's: `ANSWER_BUDGET_BYTES` of content, and a trace's most events, `MAX_TRACE_EVENTS`. */
export const UNIT_READ_LIMITS: Readonly<UnitReadLimits> = {
	content: ANSWER_BUDGET_BYTES,
	events: MAX_TRACE_EVENTS,
};

/** A unit's reads, and the two a unit's Workflow settles it by. */
export interface EvaluationUnitReads extends UnitReads<FilterNode> {
	/**
	 * A settle probe's read (`AggregateDeps.latestArrival`): of the unit's
	 * events named in the probe, those that arrived at or after its bound —
	 * the latest arrival, and how many.
	 */
	latestArrival(probe: SettleProbe): Promise<UnitActivity>;
	/**
	 * A backfill's quiet point's read (`AggregateDeps.unitTimestamps`): the
	 * times of the unit's liveness events from `from` to `to`, both included,
	 * earliest first, `QUIET_POINT_MAX_EVENTS` at most.
	 */
	unitTimestamps(
		unit: Pick<UnitParams, "target" | "unit">,
		from: number,
		to: number,
	): Promise<number[]>;
}

/** Whether the engine said the events table is not there: R2 SQL's 404. */
function missingTable(error: unknown): boolean {
	const cause = error instanceof AnswerError ? error.cause : error;
	return cause instanceof QueryError && cause.status === 404;
}

/**
 * A plan's rows, each handed to `take`: built with the late index, priced as
 * a question is, read uncached, what it read charged to the asking token's
 * hour. None where the events table is missing.
 */
async function readRows(
	build: (given: BuildOptions) => QueryPlan,
	answering: Answering,
	take: (row: Record<string, unknown>) => void,
): Promise<void> {
	const plan = await lateBuilt(build, buildOf(answering), answering.late_index);
	await priced(plan, {}, { max_bytes: answering.maxBytes }, answering);
	let answer: Awaited<ReturnType<typeof streamOf>>;
	try {
		answer = await streamOf(answering.engine, plan);
		for await (const row of answer.rows) take(row);
	} catch (error) {
		if (missingTable(error)) return;
		throw engineError(error);
	}
	const read = answer.tail().scanned_bytes ?? 0;
	if (answering.meter && read > 0) answering.meter.charge(read);
}

/** What a row carries beside its fields: what a read's budget counts. */
const CONTENT = ["properties", "input_state", "output_state", "input_preview", "output_preview"];

function contentSize(raw: Record<string, unknown>): number {
	let size = 0;
	for (const key of CONTENT) {
		const value = raw[key];
		if (typeof value === "string") size += value.length;
	}
	return size;
}

/**
 * The rows a read holds, each as `ai_trace` reads one, to its limits: past
 * the most events, none more; a row whose content would take it past the
 * budget, without its content, as `ai_trace` answers it. Either makes it
 * `truncated`.
 */
function holder(limits: UnitReadLimits) {
	let events = 0;
	let content = 0;
	let truncated = false;
	return {
		get truncated() {
			return truncated;
		},
		take(raw: Record<string, unknown>): AiRow | null {
			if (events === limits.events) {
				truncated = true;
				return null;
			}
			events += 1;
			const size = contentSize(raw);
			if (content + size > limits.content) {
				truncated = true;
				return readAiRow({ ...raw, ...Object.fromEntries(CONTENT.map((key) => [key, null])) });
			}
			content += size;
			return readAiRow(raw);
		},
	};
}

/**
 * A trace as a run reads it (`UnitTrace`, PostHog's `LLMTrace`), from
 * `ai_trace`'s: its name, session and states, its cost and latency as the
 * trace answer totals them, and every event but its `$ai_trace` ones, by
 * time, each with its properties as sent.
 */
export function unitTraceOf(trace: AiTrace): UnitTrace {
	return {
		id: trace.id,
		created_at: new Date(trace.createdAt).toISOString(),
		name: trace.name,
		ai_session_id: trace.sessionId,
		input_state: trace.inputState,
		output_state: trace.outputState,
		total_cost: trace.totals.cost_usd,
		total_latency: trace.totalLatencyS,
		events: trace.events
			.filter((event) => !event.isTraceEvent)
			.map((event) => ({
				uuid: event.id,
				event: event.row.event,
				timestamp: new Date(event.row.timestamp).toISOString(),
				properties: event.row.properties ?? {},
			})),
	};
}

const count = (value: unknown): number => Number(value ?? 0);

/**
 * The reads, as the project of `answering` (`route.answering()` in a
 * request; the deployment's, as an alert's check asks, in a Workflow).
 */
export function evaluationUnitReads(
	answering: Answering,
	limits: UnitReadLimits = UNIT_READ_LIMITS,
): EvaluationUnitReads {
	return {
		async traceEventCount(traceId, window, events) {
			let found = 0;
			await readRows(
				(given) =>
					aiTraceEventCountQuery(
						{ trace_id: traceId, events, from: window.from, to: window.to },
						given,
					),
				answering,
				(row) => {
					found = count(row.event_count);
				},
			);
			return found;
		},

		async trace(traceId, window): Promise<TraceRead> {
			const rows: AiRow[] = [];
			const held = holder(limits);
			await readRows(
				(given) =>
					aiTraceQuery(
						{
							trace_id: traceId,
							// `ai_trace` reads `[from, to)`: a window's end is included here.
							read: { from: new Date(window.from), to: new Date(window.to + 1) },
							detail: "full",
							limit: limits.events,
						},
						given,
					),
				answering,
				(raw) => {
					const row = held.take(raw);
					if (row) rows.push(row);
				},
			);
			return {
				trace: rows.length > 0 ? unitTraceOf(new AiTrace(traceId, rows)) : null,
				truncated: held.truncated,
			};
		},

		async sessionEventCount(sessionId, window): Promise<SessionEventCount> {
			let found: SessionEventCount = { event_count: 0, first_seen: null };
			await readRows(
				(given) =>
					aiSessionEventCountQuery(
						{ session_id: sessionId, from: window.from, to: window.to },
						given,
					),
				answering,
				(row) => {
					found = { event_count: count(row.event_count), first_seen: readTime(row.first_seen) };
				},
			);
			return found;
		},

		async sessionPayloadBytes(sessionId, window) {
			let bytes = 0;
			await readRows(
				(given) =>
					aiSessionPayloadQuery({ session_id: sessionId, from: window.from, to: window.to }, given),
				answering,
				(row) => {
					bytes = count(row.payload_bytes);
				},
			);
			return bytes;
		},

		async sessionTraces(sessionId, window, limit): Promise<SessionTraces> {
			const byTrace = new Map<string, AiRow[]>();
			const held = holder(limits);
			await readRows(
				(given) =>
					aiSessionRowsQuery(
						{ session_id: sessionId, from: window.from, to: window.to, limit: limits.events },
						given,
					),
				answering,
				(raw) => {
					const row = held.take(raw);
					if (!row) return;
					const traceId = String(raw.trace_id);
					const rows = byTrace.get(traceId);
					if (rows) rows.push(row);
					else byTrace.set(traceId, [row]);
				},
			);
			// Newest first, as PostHog's runner pages a session's traces; the fetch puts them in order.
			const traces = [...byTrace]
				.map(([id, rows]) => new AiTrace(id, rows))
				.sort((a, b) => b.createdAt - a.createdAt || compareText(b.id, a.id));
			return {
				traces: traces.slice(0, limit).map(unitTraceOf),
				has_more: held.truncated || traces.length > limit,
			};
		},

		async recentTraces({ window, limit, filter }): Promise<TraceSample[]> {
			const samples: TraceSample[] = [];
			await readRows(
				(given) =>
					aiRecentTracesQuery(
						{ from: window.from, to: window.to, limit, ...(filter ? { filters: filter } : {}) },
						given,
					),
				answering,
				(row) => {
					const at = readTime(row.trigger_timestamp);
					if (at !== null) samples.push({ trace_id: String(row.trace_id), trigger_timestamp: at });
				},
			);
			return samples;
		},

		async quietSessions({ window, quiet_cutoff, limit, filter }) {
			const sessions: string[] = [];
			await readRows(
				(given) =>
					aiQuietSessionsQuery(
						{
							from: window.from,
							to: window.to,
							quiet_cutoff,
							limit,
							...(filter ? { filters: filter } : {}),
						},
						given,
					),
				answering,
				(row) => {
					sessions.push(String(row.session_id));
				},
			);
			return sessions;
		},

		async latestArrival(probe) {
			let activity: UnitActivity = { last_seen: null, event_count: 0 };
			await readRows(
				(given) =>
					aiUnitArrivalQuery(
						{
							target: probe.target,
							unit: probe.unit,
							events: probe.events,
							since: probe.since,
							until: answering.now(),
						},
						given,
					),
				answering,
				(row) => {
					activity = { last_seen: readTime(row.last_seen), event_count: count(row.event_count) };
				},
			);
			return activity;
		},

		async unitTimestamps(unit, from, to) {
			const times: number[] = [];
			await readRows(
				(given) =>
					aiUnitTimestampsQuery(
						{
							target: unit.target,
							unit: unit.unit,
							events: LIVENESS_EVENTS,
							from,
							to,
							limit: QUIET_POINT_MAX_EVENTS,
						},
						given,
					),
				answering,
				(row) => {
					const at = readTime(row.timestamp);
					if (at !== null) times.push(at);
				},
			);
			return times;
		},
	};
}
