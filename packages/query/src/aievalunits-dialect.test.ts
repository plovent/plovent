/**
 * What a trace or session evaluation reads of its unit (`aievalunits.ts`),
 * as Basin SQL takes it, run in DuckDB and in DataFusion, Basin's engine,
 * with the same answers; and the answers themselves, over a few events made
 * by hand: Plovent's own, as PostHog's own tests of these reads mock the
 * query or the HogQL. PostHog's reads are at 019dfc5109, in
 * posthog/temporal/ai_observability/: run_aggregate_evaluation.py's settle
 * probes and quiet point, run_trace_evaluation.py's trace count and trace
 * sample, run_session_evaluation.py's session count, payload, fetch and
 * session sample. PostHog's own cases that reach these reads are
 * `packages/api/src/evaluationunits.node.test.ts`'s.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	AI_UNIT_LIVENESS_EVENTS,
	aiQuietSessionsQuery,
	aiRecentTracesQuery,
	aiSessionEventCountQuery,
	aiSessionPayloadQuery,
	aiSessionRowsQuery,
	aiTraceEventCountQuery,
	aiUnitArrivalQuery,
	aiUnitTimestampsQuery,
} from "./aievalunits.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { type Made, madeFixture, madeFusionTables } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import { writeFixture } from "./questions.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const at = (time: string) => `2025-01-15 ${time}`;
const ms = (time: string) => Date.parse(`2025-01-15T${time}Z`);

/** An AI event of the project's, as an SDK sends one. */
const ai = (
	id: string,
	event: string,
	time: string,
	properties: Record<string, unknown>,
	more: Partial<Made> = {},
): Made => ({ person: "u1", event, at: at(time), id, properties, ...more });

const ROOT_PROPERTIES = {
	$ai_trace_id: "t-1",
	$ai_session_id: "s-1",
	$ai_span_name: "support bot",
	$ai_input_state: { question: "Where is my order?" },
	$ai_output_state: "It ships today.",
};
const GENERATION_PROPERTIES = {
	$ai_trace_id: "t-1",
	$ai_parent_id: "t-1",
	$ai_model: "gpt-4o",
	$ai_input: [{ role: "user", content: "Where is my order? ünïcode" }],
	$ai_output_choices: [{ role: "assistant", content: "It ships today." }],
	$ai_total_cost_usd: 0.01,
	$ai_latency: 1.5,
};

/**
 * Trace `t-1` is session `s-1`'s, though only its root says so; `t-2`'s
 * every event does; `t-3` is session `s-2`'s; `t-4` has none. A generation
 * of `t-1` stored twice; a pageview and an evaluation naming the trace and
 * the session, which are not the unit's events; and `t-5`, a trace whose
 * generation was dated a day before it arrived.
 */
const EVENTS: Made[] = [
	ai("t1-root", "$ai_trace", "10:00:00", ROOT_PROPERTIES),
	ai("t1-span", "$ai_span", "10:00:03", { $ai_trace_id: "t-1", $ai_span_name: "lookup" }),
	ai("t1-gen", "$ai_generation", "10:00:05", GENERATION_PROPERTIES),
	ai("t1-gen", "$ai_generation", "10:00:05", GENERATION_PROPERTIES),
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
	ai("t5-gen", "$ai_generation", "09:00:00", { $ai_trace_id: "t-5", $ai_model: "gpt-4o" }),
	ai("pageview", "$pageview", "10:00:06", { $ai_trace_id: "t-1", $ai_session_id: "s-1" }),
	ai("verdict", "$ai_evaluation", "10:20:00", {
		$ai_session_id: "s-1",
		$ai_target_type: "session_id",
	}),
];

/** When the backdated generation arrived: an hour after the others, dated hours before. */
const ARRIVALS: Readonly<Record<string, number>> = { "t5-gen": ms("11:30:00") };

const PROJECT = "test";

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		[
			"a trace's arrivals since the probe's bound",
			aiUnitArrivalQuery(
				{
					target: "trace",
					unit: "t-1",
					events: AI_UNIT_LIVENESS_EVENTS,
					since: ms("09:00:00"),
					until: ms("12:00:00"),
				},
				given,
			),
		],
		[
			"a session's arrivals since the probe's bound",
			aiUnitArrivalQuery(
				{
					target: "session",
					unit: "s-1",
					events: AI_UNIT_LIVENESS_EVENTS,
					since: ms("09:00:00"),
					until: ms("12:00:00"),
				},
				given,
			),
		],
		[
			"a backdated event's arrival",
			aiUnitArrivalQuery(
				{
					target: "trace",
					unit: "t-5",
					events: AI_UNIT_LIVENESS_EVENTS,
					since: ms("11:00:00"),
					until: ms("12:00:00"),
				},
				given,
			),
		],
		[
			"a trace's event times for its quiet point",
			aiUnitTimestampsQuery(
				{
					target: "trace",
					unit: "t-1",
					events: AI_UNIT_LIVENESS_EVENTS,
					from: ms("10:00:00"),
					to: ms("10:30:00"),
					limit: 25_000,
				},
				given,
			),
		],
		[
			"a trace's count before its fetch",
			aiTraceEventCountQuery(
				{
					trace_id: "t-1",
					events: [
						"$ai_span",
						"$ai_generation",
						"$ai_embedding",
						"$ai_metric",
						"$ai_feedback",
						"$ai_trace",
					],
					from: ms("09:00:00"),
					to: ms("12:00:00"),
				},
				given,
			),
		],
		[
			"a session's count before its fetch",
			aiSessionEventCountQuery(
				{ session_id: "s-1", from: ms("09:00:00"), to: ms("12:00:00") },
				given,
			),
		],
		[
			"a session's payload",
			aiSessionPayloadQuery({ session_id: "s-1", from: ms("09:00:00"), to: ms("12:00:00") }, given),
		],
		[
			"a session's traces' events",
			aiSessionRowsQuery(
				{ session_id: "s-1", from: ms("09:00:00"), to: ms("12:00:00"), limit: 2500 },
				given,
			),
		],
		[
			"recent traces whose generation matched",
			aiRecentTracesQuery(
				{
					from: ms("09:30:00"),
					to: ms("12:00:00"),
					limit: 5,
					filters: { type: "event", key: "$ai_model", operator: "exact", value: ["gpt-4o"] },
				},
				given,
			),
		],
		[
			"quiet sessions",
			aiQuietSessionsQuery(
				{
					from: ms("09:00:00"),
					to: ms("12:00:00"),
					quiet_cutoff: ms("10:30:00"),
					limit: 3,
				},
				given,
			),
		],
	];
}

describe("the unit reads' SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: PROJECT, dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

/** DuckDB over the events, the backdated one arriving when `ARRIVALS` says. */
function duckEngine(): { engine: DuckDbEngine; done: () => void } {
	const fixture = madeFixture(EVENTS);
	fixture.events = fixture.events.map((event) => {
		const arrival = ARRIVALS[event.event_id];
		// `arrivalOf`: a second after its ingest time.
		return arrival === undefined ? event : { ...event, ingested_at: arrival - 1000 };
	});
	const dir = mkdtempSync(join(tmpdir(), "evalunits-"));
	const engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
	return { engine, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** DataFusion's tables, the backdated event's arrival as DuckDB's. */
function fusionTables() {
	const tables = madeFusionTables(EVENTS);
	const iso = (time: number) => new Date(time).toISOString().replace("T", " ").replace("Z", "");
	const events = tables.events;
	if (!events) throw new Error("no events table");
	events.rows = events.rows.map((row) => {
		const arrival = row.project_id === PROJECT ? ARRIVALS[String(row.event_id)] : undefined;
		return arrival === undefined ? row : { ...row, __ingest_ts: iso(arrival) };
	});
	return tables;
}

describe.skipIf(!hasDuckDb() || !hasUv())("the unit reads' SQL, in both engines", () => {
	const { engine, done } = duckEngine();
	afterAll(done);
	const local = { project: PROJECT, catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = fusionTables();
	for (const [i, [name, plan]] of duckPlans.entries()) {
		it(name, async () => {
			const duck = comparable((await engine.run(plan)).rows);
			const fusion = comparable(
				datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables),
			);
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(fusion).toEqual(duck);
		});
	}
});

/** UTF-8 bytes of the properties as stored: what a payload sums. */
const bytesOf = (properties: Record<string, unknown>) =>
	new TextEncoder().encode(JSON.stringify(properties)).length;

describe.skipIf(!hasDuckDb())("the unit reads' answers (Plovent's own)", () => {
	const { engine, done } = duckEngine();
	afterAll(done);
	const given = { project: PROJECT, catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
	const run = async (plan: QueryPlan) => (await engine.run(plan)).rows;
	const time = (value: unknown) => Date.parse(`${String(value).replace(" ", "T")}Z`);
	const named = Object.fromEntries(plans(given));
	const answer = async (name: string) => {
		const plan = named[name];
		if (!plan) throw new Error(`no plan ${name}`);
		return run(plan);
	};

	it("probes a trace's latest arrival among its liveness events, every copy counted", async () => {
		const [row] = await answer("a trace's arrivals since the probe's bound");
		// The root, the span and both copies of the generation; not the metric, an annotation.
		expect(Number(row?.event_count)).toBe(4);
		expect(time(row?.last_seen)).toBe(ms("10:00:05") + 2000);
	});

	it("probes a session by the events that carry its id, not its traces' others", async () => {
		const [row] = await answer("a session's arrivals since the probe's bound");
		expect(Number(row?.event_count)).toBe(2);
		expect(time(row?.last_seen)).toBe(ms("10:05:00") + 2000);
	});

	it("counts an event a client backdated by when it arrived", async () => {
		const [row] = await answer("a backdated event's arrival");
		expect(Number(row?.event_count)).toBe(1);
		expect(time(row?.last_seen)).toBe(ms("11:30:00"));
		const none = await run(
			aiUnitArrivalQuery(
				{
					target: "trace",
					unit: "t-5",
					events: AI_UNIT_LIVENESS_EVENTS,
					since: ms("11:31:00"),
					until: ms("12:00:00"),
				},
				given,
			),
		);
		expect(none).toEqual([{ last_seen: null, event_count: 0 }]);
	});

	it("reads a trace's event times earliest first, its liveness events only", async () => {
		const rows = await answer("a trace's event times for its quiet point");
		expect(rows.map((row) => time(row.timestamp))).toEqual([
			ms("10:00:00"),
			ms("10:00:03"),
			ms("10:00:05"),
			ms("10:00:05"),
		]);
	});

	it("counts a trace's events once each, its six kinds and nothing else", async () => {
		const [row] = await answer("a trace's count before its fetch");
		expect(Number(row?.event_count)).toBe(4);
	});

	it("counts a session's traces' every event, though only a root carries the session", async () => {
		const [row] = await answer("a session's count before its fetch");
		// t-1's root, span, generation and metric; t-2's generation.
		expect(Number(row?.event_count)).toBe(5);
		expect(time(row?.first_seen)).toBe(ms("10:00:00"));
	});

	it("sums the bytes of a session's events' properties, each event once", async () => {
		const [row] = await answer("a session's payload");
		const expected = [
			ROOT_PROPERTIES,
			{ $ai_trace_id: "t-1", $ai_span_name: "lookup" },
			GENERATION_PROPERTIES,
			{ $ai_trace_id: "t-1", $ai_metric_name: "helpful" },
			(EVENTS[5] as Made).properties ?? {},
		].reduce((sum, properties) => sum + bytesOf(properties), 0);
		expect(Number(row?.payload_bytes)).toBe(expected);
	});

	it("reads a session's traces' events once each, by trace then time", async () => {
		const rows = await answer("a session's traces' events");
		expect(rows.map((row) => [row.trace_id, row.uuid, row.event])).toEqual([
			["t-1", "t1-root", "$ai_trace"],
			["t-1", "t1-span", "$ai_span"],
			["t-1", "t1-gen", "$ai_generation"],
			["t-1", "t1-metric", "$ai_metric"],
			["t-2", "t2-gen", "$ai_generation"],
		]);
		const root = rows[0];
		// A root's states, not its properties; every other event's properties whole.
		expect(root?.properties).toBeNull();
		expect(JSON.parse(String(root?.input_state))).toEqual({ question: "Where is my order?" });
		expect(JSON.parse(String(rows[2]?.properties))).toEqual(GENERATION_PROPERTIES);
		expect(rows[2]?.session_id).toBeNull();
		expect(root?.session_id).toBe("s-1");
	});

	it("samples the traces whose generation matched, newest first, by their first match", async () => {
		const rows = await answer("recent traces whose generation matched");
		expect(rows.map((row) => [row.trace_id, time(row.trigger_timestamp)])).toEqual([
			["t-2", ms("10:05:00")],
			["t-1", ms("10:00:05")],
		]);
	});

	it("samples sessions gone quiet before the cutoff, with a generation", async () => {
		const rows = await answer("quiet sessions");
		// s-2's generation came after the cutoff.
		expect(rows.map((row) => [row.session_id, time(row.last_seen)])).toEqual([
			["s-1", ms("10:05:00")],
		]);
	});
});
