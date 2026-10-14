/**
 * What a trace or session evaluation reads of its unit, in a Worker
 * (`evaluationunits.ts`), through DuckDB over events made by hand, held to
 * PostHog's tests at 019dfc5109 that reach these reads, each named as
 * PostHog names it:
 *
 * - posthog/temporal/ai_observability/test_run_trace_evaluation.py:
 *   `TestRunHogEvalOverRecentTraces.test_samples_the_first_matching_generation_timestamp`
 *   (1), its sample read here rather than its HogQL inspected.
 * - test_run_session_evaluation.py: `TestCountSessionEvents` (3). Its
 *   `test_never_falls_back_to_the_stripped_events_table` keeps what the count
 *   answers; its `fall_back_to_events` has no counterpart, as plovent reads
 *   one table, every event's properties whole.
 * - test_evaluation_payload.py:
 *   `test_expression_covers_every_column_the_fetch_materializes` (1): the sum
 *   held to what the fetch reads, where PostHog's names its columns.
 *
 * The rest of those files is `packages/evaluations/src/trace.test.ts`,
 * `session.test.ts` and `payload.test.ts`, over reads made in memory.
 *
 * Then plovent's own, marked so: a trace read as `ai_trace` reads it, put
 * together as `LLMTrace`, the same as the `ai_trace` question answers it,
 * and judged end to end; a session's caps; a dry run of Hog over the reads;
 * the settle reads; and the reads without an events table.
 */

import { execFileSync } from "node:child_process";
import {
	type EvaluationResult,
	executeSessionLlmJudge,
	executeTraceLlmJudge,
	fetchSessionForEvaluation,
	fetchTraceForEvaluation,
	formatTraceForJudge,
	type HogUnitTestRequest,
	type JudgeCall,
	MAX_SESSION_EVAL_EVENTS,
	MAX_TRACE_EVAL_EVENTS,
	payloadBudgetBytes,
	JUDGE_SESSION_MAX_CHARS,
	runHogEvalOverRecentSessions,
	runHogEvalOverRecentTraces,
	type StoredEvaluation,
	compileEvaluationHog,
} from "@plovent/evaluations";
import { MemoryFlagStore } from "@plovent/flags";
import {
	aiSessionEventCountQuery,
	type FilterNode,
	LOCAL_CATALOG,
	QueryError,
	type QueryEngine,
	type QueryPlan,
} from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { ApiError } from "./errors.ts";
import { evaluationUnitReads } from "./evaluationunits.ts";
import type { Answering } from "./question.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

const PROJECT = "test";
const at = (time: string) => `2025-01-15 ${time}`;
const ms = (time: string) => Date.parse(`2025-01-15T${time}Z`);
/** When the reads are made: the afternoon after the events. */
const NOW = ms("16:00:00");
const HOUR = 3_600_000;
/** What the made fixture adds to an event's time for its arrival. */
const ARRIVAL_MS = 2000;

/** An AI event of the project's, as an SDK sends one. */
const ai = (
	id: string,
	event: string,
	time: string,
	properties: Record<string, unknown>,
): Made => ({
	person: "u1",
	event,
	at: at(time),
	id,
	properties,
});

const ROOT = {
	$ai_trace_id: "t-1",
	$ai_session_id: "s-1",
	$ai_span_name: "support bot",
	$ai_input_state: { question: "Where is my order?" },
	$ai_output_state: "It ships today.",
};
const SPAN = { $ai_trace_id: "t-1", $ai_parent_id: "t-1", $ai_span_name: "lookup" };
const GENERATION = {
	$ai_trace_id: "t-1",
	$ai_parent_id: "t-1",
	$ai_model: "gpt-4o",
	$ai_provider: "openai",
	$ai_input: [{ role: "user", content: "Where is my order?" }],
	$ai_output_choices: [{ role: "assistant", content: "It ships today." }],
	$ai_total_cost_usd: 0.01,
	$ai_latency: 1.5,
};

/**
 * Trace `t-1` is session `s-1`'s, though only its root says so, and `t-2`'s
 * generation says so of itself; `t-3` is session `s-2`'s; `t-4` has none.
 * `t-1`'s generation is stored twice, and a metric annotates it after.
 */
const EVENTS: Made[] = [
	ai("t1-root", "$ai_trace", "10:00:00", ROOT),
	ai("t1-span", "$ai_span", "10:00:03", SPAN),
	ai("t1-gen", "$ai_generation", "10:00:05", GENERATION),
	ai("t1-gen", "$ai_generation", "10:00:05", GENERATION),
	ai("t1-metric", "$ai_metric", "10:00:10", { $ai_trace_id: "t-1", $ai_metric_name: "helpful" }),
	ai("t2-gen", "$ai_generation", "10:05:00", {
		$ai_trace_id: "t-2",
		$ai_session_id: "s-1",
		$ai_model: "gpt-4o",
		$ai_input: "Thanks!",
		$ai_output: "You're welcome.",
	}),
	ai("t3-gen", "$ai_generation", "11:00:00", {
		$ai_trace_id: "t-3",
		$ai_session_id: "s-2",
		$ai_model: "claude-haiku-4-5",
		$ai_input: "Hello",
		$ai_output: "Hi",
	}),
	ai("t4-gen", "$ai_generation", "10:30:00", {
		$ai_trace_id: "t-4",
		$ai_model: "claude-haiku-4-5",
		$ai_input: "Hey",
		$ai_output: "Yo",
	}),
];

/** The Answering a Worker asks with, over an engine: the project's, its budget unbounded. */
function answeringOf(engine: QueryEngine): Answering {
	return {
		engine,
		project: PROJECT,
		now: () => NOW,
		weekStart: "sunday",
		zone: "UTC",
		maxBytes: 1e15,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
	};
}

/** DuckDB over `events`, and its Worker reads. */
function made(events: Made[], limits?: Parameters<typeof evaluationUnitReads>[1]) {
	const { engine, done } = madeEngine(events);
	cleanups.push(done);
	return { engine, reads: evaluationUnitReads(answeringOf(engine), limits) };
}

/** A whole day, both ends included: every event above. */
const DAY = { from: ms("00:00:00"), to: ms("23:59:59") };

/** An evaluation of a unit, as PostHog's tests write one: a judge, unless told. */
function evaluation(fields: Partial<StoredEvaluation> = {}): StoredEvaluation {
	return {
		id: "0198f6d2-0000-7000-8000-00000000e001",
		name: "Unit Evaluation",
		description: "",
		directory_id: null,
		enabled: true,
		status: "active",
		status_reason: null,
		status_reason_detail: null,
		evaluation_type: "llm_judge",
		evaluation_config: { prompt: "Did the agent resolve the user's request?" },
		output_type: "boolean",
		output_config: {},
		conditions: [],
		target: "trace",
		target_config: {},
		model_configuration: null,
		created_at: NOW,
		updated_at: NOW,
		created_by: null,
		deleted: false,
		...fields,
	};
}

/** A judge that keeps what it was asked, and answers yes. */
function keptJudge() {
	const calls: JudgeCall[] = [];
	const judge = async (call: JudgeCall): Promise<EvaluationResult> => {
		calls.push(call);
		return { result_type: "boolean", verdict: true, reasoning: "Resolved." };
	};
	return { calls, judge };
}

describe.skipIf(!hasDuckDb())("TestRunHogEvalOverRecentTraces", () => {
	it("test_samples_the_first_matching_generation_timestamp", async () => {
		const { reads } = made([
			ai("first", "$ai_generation", "10:00:00", { $ai_trace_id: "trace-123", $ai_model: "gpt-4o" }),
			ai("second", "$ai_generation", "12:00:00", {
				$ai_trace_id: "trace-123",
				$ai_model: "gpt-4o",
			}),
		]);

		const samples = await reads.recentTraces({ window: DAY, limit: 1, filter: undefined });

		// When the online run would have started: the first matching generation, not the latest.
		expect(samples).toEqual([{ trace_id: "trace-123", trigger_timestamp: ms("10:00:00") }]);
	});
});

describe.skipIf(!hasDuckDb())("TestCountSessionEvents", () => {
	it("test_the_count_stays_an_ungrouped_aggregate", async () => {
		// An ungrouped aggregate answers one row whatever it finds, so a session with nothing in the
		// window is a count of 0, never an empty answer read as something else.
		for (const dialect of ["duckdb", "r2sql"] as const) {
			const plan = aiSessionEventCountQuery(
				{ session_id: "s-1", from: DAY.from, to: DAY.to },
				{ project: PROJECT, dialect },
			);
			const outer = plan.sql.slice(plan.sql.lastIndexOf("SELECT count("));
			const normalized = outer.split(/\s+/).join(" ").toUpperCase();
			expect(normalized).not.toContain("GROUP BY");
			expect(normalized).not.toContain("HAVING");
		}
		const { reads } = made(EVENTS);
		expect(await reads.sessionEventCount("s-missing", DAY)).toEqual({
			event_count: 0,
			first_seen: null,
		});
	});

	it("test_counts_the_rows_the_fetch_will_read_not_just_the_tagged_ones", async () => {
		const { reads } = made(EVENTS);

		const counted = await reads.sessionEventCount("s-1", DAY);
		const read = await reads.sessionTraces("s-1", DAY, 10_000);

		// `MAX_SESSION_EVAL_EVENTS` bounds the read only if the count selects the rows it reads: t-1's
		// every event, though only its root carries the session; its root's states read as the trace's.
		const readRows = read.traces.reduce(
			(sum, trace) => sum + trace.events.length + (trace.input_state === null ? 0 : 1),
			0,
		);
		expect(counted.event_count).toBe(5);
		expect(readRows).toBe(counted.event_count);
		expect(read.traces.map((trace) => trace.id).sort()).toEqual(["t-1", "t-2"]);
	});

	it("test_never_falls_back_to_the_stripped_events_table", async () => {
		const { reads } = made(EVENTS);

		const result = await reads.sessionEventCount("s-1", DAY);

		expect(result.event_count).toBe(5);
		expect(result.first_seen).toBe(ms("10:00:00"));
	});
});

describe.skipIf(!hasDuckDb())("TestPayloadBudget", () => {
	it("test_expression_covers_every_column_the_fetch_materializes", async () => {
		// Every property a conversation is held in, on a trace of the session.
		const span = {
			$ai_trace_id: "t-pay",
			$ai_session_id: "s-pay",
			$ai_input_state: { question: "Où est ma commande ?" },
			$ai_output_state: { answer: "Elle part aujourd'hui." },
		};
		const generation = {
			$ai_trace_id: "t-pay",
			$ai_input: [{ role: "user", content: "Où est ma commande ?" }],
			$ai_output: "Elle part aujourd'hui.",
			$ai_output_choices: [{ role: "assistant", content: "Elle part aujourd'hui." }],
			$ai_tools: [{ type: "function", function: { name: "track_order" } }],
		};
		const { reads } = made([
			ai("pay-span", "$ai_span", "10:00:00", span),
			ai("pay-gen", "$ai_generation", "10:00:01", generation),
		]);

		const payload = await reads.sessionPayloadBytes("s-pay", DAY);
		const { traces } = await reads.sessionTraces("s-pay", DAY, 10_000);

		// A property the fetch reads but the sum leaves out is payload the cap cannot see.
		const fetched = (traces[0]?.events ?? []).map((event) => event.properties);
		expect(fetched).toEqual([span, generation]);
		const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
		expect(payload).toBe(bytes(span) + bytes(generation));
	});
});

// ---- plovent's own ----------------------------------------------------------------------

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: PROJECT };

/** `ai_trace`, asked of the API over the same engine. */
async function aiTraceAnswer(engine: QueryEngine, traceId: string, atTime: number) {
	const flags = new MemoryFlagStore();
	const response = await handleApi(
		new Request("https://example.com/v0/query", {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify({
				kind: "ai_trace",
				trace_id: traceId,
				at: new Date(atTime).toISOString(),
			}),
		}),
		ENV,
		{
			tokens: new MemoryTokenStore(),
			flags,
			now: () => NOW,
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		},
	);
	if (!response) throw new Error("not an API path");
	const body = (await response.json()) as { results: { trace: Record<string, unknown> | null } };
	expect(response.status, JSON.stringify(body)).toBe(200);
	return body.results.trace;
}

describe.skipIf(!hasDuckDb())("a trace, as `ai_trace` reads it (plovent's own)", () => {
	it("is put together as `LLMTrace` names it, the same as `ai_trace` answers it", async () => {
		const { engine, reads } = made(EVENTS);

		const { trace, truncated } = await reads.trace("t-1", DAY);
		const answered = await aiTraceAnswer(engine, "t-1", ms("10:00:00"));

		expect(truncated).toBe(false);
		expect(trace).toMatchObject({
			id: "t-1",
			created_at: "2025-01-15T10:00:00.000Z",
			name: "support bot",
			ai_session_id: "s-1",
			input_state: { question: "Where is my order?" },
			output_state: "It ships today.",
			total_cost: 0.01,
			total_latency: 1.5,
		});
		// Its root's states are the trace's; the root itself, and an event stored twice, are not events.
		expect(trace?.events.map((event) => [event.uuid, event.event, event.timestamp])).toEqual([
			["t1-span", "$ai_span", "2025-01-15T10:00:03.000Z"],
			["t1-gen", "$ai_generation", "2025-01-15T10:00:05.000Z"],
			["t1-metric", "$ai_metric", "2025-01-15T10:00:10.000Z"],
		]);
		expect(trace?.events[1]?.properties).toEqual(GENERATION);
		expect(answered).toMatchObject({
			id: trace?.id,
			name: trace?.name,
			ai_session_id: trace?.ai_session_id,
			input_state: trace?.input_state,
			output_state: trace?.output_state,
			total_cost: trace?.total_cost,
			total_latency: trace?.total_latency,
		});
		expect(Date.parse(String(answered?.created_at))).toBe(Date.parse(trace?.created_at ?? ""));
		const answeredEvents = answered?.events as Array<Record<string, unknown>>;
		expect(answeredEvents.map((event) => [event.uuid, event.properties])).toEqual(
			trace?.events.map((event) => [event.uuid, event.properties]),
		);
	});

	it("is judged end to end: read through the Worker, formatted, and asked of the judge", async () => {
		const { reads } = made(EVENTS);
		const { calls, judge } = keptJudge();

		const result = await executeTraceLlmJudge(
			{
				evaluation: evaluation(),
				project: PROJECT,
				trace_id: "t-1",
				window_start: ms("10:00:05"),
				window_end: null,
			},
			{ reads, judge, now: () => NOW },
		);

		expect(result.verdict).toBe(true);
		const [call] = calls;
		expect(call?.systemPrompt).toContain("AI trace");
		const transcript = call?.userPrompt ?? "";
		const { trace } = await reads.trace("t-1", { from: ms("10:00:05") - 24 * HOUR, to: NOW });
		expect(trace).not.toBeNull();
		expect(transcript).toBe(formatTraceForJudge(trace as NonNullable<typeof trace>));
		for (const fragment of ["SUPPORT BOT", "TRACE HIERARCHY", "[SPAN]", "[GEN]", "gpt-4o"])
			expect(transcript).toContain(fragment);
		expect(transcript).toContain("Where is my order?");
		expect(transcript).toContain("It ships today.");
	});

	it("skips a trace of more events than one evaluation reads, before reading them", async () => {
		const many = Array.from({ length: MAX_TRACE_EVAL_EVENTS + 1 }, (_, i) =>
			ai(
				`busy-${i}`,
				"$ai_span",
				`10:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`,
				{
					$ai_trace_id: "t-busy",
				},
			),
		);
		const { reads } = made(many);

		const outcome = await fetchTraceForEvaluation(reads, "t-busy", ms("10:00:00"), null, NOW);

		expect(outcome).toEqual({
			trace: null,
			skip_reason: "trace_too_large",
			event_count: MAX_TRACE_EVAL_EVENTS + 1,
		});
	});

	it("skips a trace whose properties are more than one read holds", async () => {
		const { reads } = made(EVENTS, { content: 200, events: 50_000 });

		const read = await reads.trace("t-1", DAY);
		const outcome = await fetchTraceForEvaluation(reads, "t-1", ms("10:00:05"), null, NOW);

		// The generation is past the budget: it comes without its content, and the trace says so.
		expect(read.truncated).toBe(true);
		expect(read.trace?.events.map((event) => [event.uuid, event.properties])).toEqual([
			["t1-span", SPAN],
			["t1-gen", {}],
			["t1-metric", { $ai_trace_id: "t-1", $ai_metric_name: "helpful" }],
		]);
		expect(outcome.skip_reason).toBe("trace_payload_too_large");
	});

	it("reads a live trace up to now, and a backfill's to its end", async () => {
		const { reads } = made(EVENTS);

		const live = await fetchTraceForEvaluation(reads, "t-1", ms("10:00:05"), null, NOW);
		const bounded = await fetchTraceForEvaluation(
			reads,
			"t-1",
			ms("10:00:05"),
			ms("10:00:05"),
			NOW,
		);

		expect(live.trace?.events.map((event) => event.uuid)).toEqual([
			"t1-span",
			"t1-gen",
			"t1-metric",
		]);
		// A backfill grades the trace as the live run would have seen it: not the metric after.
		expect(bounded.trace?.events.map((event) => event.uuid)).toEqual(["t1-span", "t1-gen"]);
		expect(bounded.event_count).toBe(3);
	});
});

describe.skipIf(!hasDuckDb())("a session's caps (plovent's own)", () => {
	it("skips a session of more events than one evaluation reads", async () => {
		const many = Array.from({ length: MAX_SESSION_EVAL_EVENTS + 1 }, (_, i) =>
			ai(
				`chatty-${i}`,
				"$ai_generation",
				`10:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`,
				{
					$ai_trace_id: `t-chatty-${Math.floor(i / 50)}`,
					$ai_session_id: "s-chatty",
				},
			),
		);
		const { reads } = made(many);

		const outcome = await fetchSessionForEvaluation(reads, "s-chatty", NOW, null, NOW);

		expect(outcome).toEqual({
			traces: null,
			skip_reason: "session_too_large",
			event_count: MAX_SESSION_EVAL_EVENTS + 1,
		});
	});

	it("skips a short session whose payload is over its budget, and reads one under it", async () => {
		const half = Math.ceil(payloadBudgetBytes(JUDGE_SESSION_MAX_CHARS) / 2);
		const big = (id: string, time: string) =>
			ai(id, "$ai_generation", time, {
				$ai_trace_id: "t-big",
				$ai_session_id: "s-big",
				$ai_input: "x".repeat(half),
			});
		const { reads } = made([big("big-1", "10:00:00"), big("big-2", "10:00:01")]);

		const outcome = await fetchSessionForEvaluation(reads, "s-big", NOW, null, NOW);
		const under = await fetchSessionForEvaluation(made(EVENTS).reads, "s-1", NOW, null, NOW);

		expect(outcome).toEqual({
			traces: null,
			skip_reason: "session_payload_too_large",
			event_count: 2,
		});
		expect(under.skip_reason).toBeNull();
	});

	it("skips a session whose read holds less than it has, rather than grade part of it", async () => {
		const { reads } = made(EVENTS, { content: 32 * 1024 * 1024, events: 3 });

		const outcome = await fetchSessionForEvaluation(reads, "s-1", NOW, null, NOW);

		expect(outcome.skip_reason).toBe("session_truncated");
	});

	it("says there are more traces than the read takes, the newest it took", async () => {
		const { reads } = made(EVENTS);

		const read = await reads.sessionTraces("s-1", DAY, 1);

		expect(read.has_more).toBe(true);
		expect(read.traces.map((trace) => trace.id)).toEqual(["t-2"]);
	});

	it("reads a session's traces whole, from where it began, oldest first, and judges them", async () => {
		const { reads } = made(EVENTS);
		const { calls, judge } = keptJudge();

		const outcome = await fetchSessionForEvaluation(reads, "s-1", ms("10:05:00"), null, NOW);
		await executeSessionLlmJudge(
			{
				evaluation: evaluation({ target: "session" }),
				project: PROJECT,
				session_id: "s-1",
				window_start: ms("10:05:00"),
				window_end: null,
			},
			{ reads, judge, now: () => NOW },
		);

		expect(outcome.traces?.map((trace) => trace.id)).toEqual(["t-1", "t-2"]);
		expect(outcome.event_count).toBe(5);
		expect(calls[0]?.systemPrompt).toContain("AI session");
		const transcript = calls[0]?.userPrompt ?? "";
		expect(transcript.indexOf("=== Trace 1 of 2 (id: t-1) ===")).toBe(0);
		expect(transcript).toContain("=== Trace 2 of 2 (id: t-2) ===");
		expect(transcript).toContain("You're welcome.");
	});
});

describe.skipIf(!hasDuckDb())("a dry run of Hog over the reads (plovent's own)", () => {
	const request = (fields: Partial<HogUnitTestRequest> = {}): HogUnitTestRequest => ({
		sample_count: 5,
		allows_na: false,
		output_type: "boolean",
		output_config: {},
		target_config: { window_seconds: 120, quiet_period_seconds: 3600 },
		...fields,
	});
	const GPT_4O: FilterNode = {
		type: "event",
		key: "$ai_model",
		operator: "exact",
		value: ["gpt-4o"],
	};

	it("samples the traces whose generation matched, and runs the code over each whole", async () => {
		const { reads } = made(EVENTS);
		const bytecode = compileEvaluationHog(
			"return target.type == 'trace' and length(evaluation_events) >= 1",
		);

		const results = await runHogEvalOverRecentTraces(request(), bytecode, GPT_4O, reads, NOW);

		expect(results.map((sample) => [sample.sample_id, sample.result, sample.error])).toEqual([
			["t-2", true, null],
			["t-1", true, null],
		]);
		expect(results[1]).toMatchObject({
			sample_type: "trace",
			trace_id: "t-1",
			input_preview: "user: Where is my order?",
			output_preview: "assistant: It ships today.",
		});
	});

	it("samples sessions gone quiet, and runs the code over each whole", async () => {
		const { reads } = made(EVENTS);
		const bytecode = compileEvaluationHog(
			"return target.type == 'session' and length(evaluation_events) == 4",
		);

		const results = await runHogEvalOverRecentSessions(request(), bytecode, GPT_4O, reads, NOW);

		// s-2's only generation is not gpt-4o's.
		expect(results.map((sample) => [sample.sample_id, sample.sample_type, sample.result])).toEqual([
			["s-1", "session", true],
		]);
	});
});

describe.skipIf(!hasDuckDb())("a dry run's samples (plovent's own)", () => {
	it("samples traces by their generations alone, as an online run starts from one", async () => {
		const { reads } = made([
			// A span before the generation does not start the run; a trace of spans alone is never one.
			ai("early-span", "$ai_span", "09:00:00", { $ai_trace_id: "trace-123" }),
			ai("generation", "$ai_generation", "10:00:00", { $ai_trace_id: "trace-123" }),
			ai("only-span", "$ai_span", "11:00:00", { $ai_trace_id: "trace-spans" }),
		]);

		const samples = await reads.recentTraces({ window: DAY, limit: 5, filter: undefined });

		expect(samples).toEqual([{ trace_id: "trace-123", trigger_timestamp: ms("10:00:00") }]);
	});
});

describe.skipIf(!hasDuckDb())("the settle reads (plovent's own)", () => {
	it("probes a unit's latest arrival among its liveness events, by trace or by session", async () => {
		const { reads } = made(EVENTS);
		const probe = {
			project: PROJECT,
			events: ["$ai_generation", "$ai_span", "$ai_embedding", "$ai_trace"],
		};

		const trace = await reads.latestArrival({
			...probe,
			target: "trace",
			unit: "t-1",
			since: ms("09:00:00"),
		});
		const session = await reads.latestArrival({
			...probe,
			target: "session",
			unit: "s-1",
			since: ms("09:00:00"),
		});
		const later = await reads.latestArrival({
			...probe,
			target: "trace",
			unit: "t-1",
			since: ms("10:01:00"),
		});

		// The root, the span and both copies of the generation; not the metric, an annotation.
		expect(trace).toEqual({ last_seen: ms("10:00:05") + ARRIVAL_MS, event_count: 4 });
		// The events that carry the session: t-1's root and t-2's generation.
		expect(session).toEqual({ last_seen: ms("10:05:00") + ARRIVAL_MS, event_count: 2 });
		expect(later).toEqual({ last_seen: null, event_count: 0 });
	});

	it("reads a unit's event times for a backfill's quiet point, earliest first", async () => {
		const { reads } = made(EVENTS);
		const trace = { target: "trace", unit: "t-1" } as const;

		const all = await reads.unitTimestamps(trace, ms("10:00:00"), ms("10:00:30"));
		const toTheSpan = await reads.unitTimestamps(trace, ms("10:00:00"), ms("10:00:03"));
		const session = await reads.unitTimestamps(
			{ target: "session", unit: "s-1" },
			ms("10:00:00"),
			ms("10:30:00"),
		);

		// Its liveness events, every copy; not the metric, an annotation.
		expect(all).toEqual([ms("10:00:00"), ms("10:00:03"), ms("10:00:05"), ms("10:00:05")]);
		// Both ends included.
		expect(toTheSpan).toEqual([ms("10:00:00"), ms("10:00:03")]);
		// A session's: the events that carry it.
		expect(session).toEqual([ms("10:00:00"), ms("10:05:00")]);
	});
});

describe("the reads' price (plovent's own)", () => {
	it("prices each read as a question is, and refuses one over the deployment's budget unread", async () => {
		const asked: QueryPlan[] = [];
		const engine: QueryEngine = {
			run: async (plan) => {
				asked.push(plan);
				return { rows: [] };
			},
		};
		// The events table one file, its properties 30 MB, over January.
		const files = {
			snapshot_id: "1",
			files: [
				{
					content: 0 as const,
					file_size: 50_000_000,
					record_count: 1_000_000,
					ingest: {
						min: Date.parse("2025-01-01T00:00:00Z"),
						max: Date.parse("2025-02-01T00:00:00Z"),
					},
					columns: {
						event: 1_000_000,
						timestamp: 2_000_000,
						__ingest_ts: 1_000_000,
						properties: 30_000_000,
						event_id: 4_000_000,
					},
				},
			],
		};
		const reads = evaluationUnitReads({
			...answeringOf(engine),
			maxBytes: 1_000_000,
			tableFiles: async () => files,
		});

		const refusals = await Promise.all([
			reads
				.latestArrival({
					project: PROJECT,
					target: "trace",
					unit: "t-1",
					events: ["$ai_trace"],
					since: ms("09:00:00"),
				})
				.catch((error: unknown) => error),
			reads.trace("t-1", DAY).catch((error: unknown) => error),
			reads.sessionEventCount("s-1", DAY).catch((error: unknown) => error),
		]);

		for (const refusal of refusals) {
			expect(refusal).toBeInstanceOf(ApiError);
			expect((refusal as ApiError).status).toBe(422);
			expect((refusal as ApiError).body.code).toBe("over_budget");
		}
		expect(asked).toEqual([]);
	});
});

describe("without an events table (plovent's own)", () => {
	/** R2 SQL's answer for a table that is not there. */
	const missing: QueryEngine = {
		run: async (plan: QueryPlan) => {
			throw new QueryError("no such table: events", plan, 404);
		},
	};

	it("answers every read as an empty table would", async () => {
		const reads = evaluationUnitReads(answeringOf(missing));
		const probe = {
			project: PROJECT,
			target: "trace",
			unit: "t-1",
			events: ["$ai_trace"],
			since: 0,
		} as const;

		expect(await reads.traceEventCount("t-1", DAY, ["$ai_trace"])).toBe(0);
		expect(await reads.trace("t-1", DAY)).toEqual({ trace: null, truncated: false });
		expect(await reads.sessionEventCount("s-1", DAY)).toEqual({ event_count: 0, first_seen: null });
		expect(await reads.sessionPayloadBytes("s-1", DAY)).toBe(0);
		expect(await reads.sessionTraces("s-1", DAY, 10)).toEqual({ traces: [], has_more: false });
		expect(await reads.recentTraces({ window: DAY, limit: 5, filter: undefined })).toEqual([]);
		expect(
			await reads.quietSessions({ window: DAY, quiet_cutoff: NOW, limit: 3, filter: undefined }),
		).toEqual([]);
		expect(await reads.latestArrival(probe)).toEqual({ last_seen: null, event_count: 0 });
		expect(await reads.unitTimestamps({ target: "trace", unit: "t-1" }, 0, NOW)).toEqual([]);
	});

	it("says any other failure as a question's", async () => {
		const refusing: QueryEngine = {
			run: async (plan: QueryPlan) => {
				throw new QueryError("invalid query", plan, 400);
			},
		};
		const reads = evaluationUnitReads(answeringOf(refusing));

		const failure = await reads
			.traceEventCount("t-1", DAY, ["$ai_trace"])
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(ApiError);
		expect((failure as ApiError).status).toBe(422);
	});
});
