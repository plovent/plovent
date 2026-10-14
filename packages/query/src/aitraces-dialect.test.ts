/**
 * AI observability's SQL (API.md §5.34) as Basin SQL takes it, and run in
 * DataFusion, its engine, over the rows DuckDB answers from, with the same
 * answers. PostHog's own cases are the API's (`aitraces.node.test.ts`); this
 * holds the two engines to each other, and the sessions and users
 * aggregates' error rule, in SQL, to `aitree.ts`'s.
 */

import { afterAll, describe, expect, it } from "vitest";
import { flagOf, isTruthyJson, jsonOf } from "./aitree.ts";
import {
	aiSessionsQuery,
	aiSessionToolsQuery,
	aiTraceQuery,
	aiTraceRowsQuery,
	aiTracesPageQuery,
	aiUsersQuery,
} from "./aitraces.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import type { FilterNode } from "./filters.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { unkept } from "./project.fixture.ts";

const at = (time: string) => `2025-01-15 ${time}`;

const GENERATION: Made = {
	person: "u1",
	event: "$ai_generation",
	at: at("10:00:01"),
	id: "gen-1",
	properties: {
		$ai_trace_id: "t-chat",
		$ai_parent_id: "t-chat",
		$ai_generation_id: "g1",
		$ai_model: "gpt-4o",
		$ai_provider: "openai",
		$ai_input_tokens: 12,
		$ai_output_tokens: { total: 7 },
		$ai_input_cost_usd: 0.05,
		$ai_output_cost_usd: 0.2,
		$ai_total_cost_usd: 0.25,
		$ai_latency: 1.5,
		$ai_input: [{ role: "user", content: "Where does the walrus sleep?" }],
		$ai_output_choices: [{ role: "assistant", content: "On the ice." }],
		$ai_tools_called: "search,lookup",
		$ai_error: "",
	},
};

const EVENTS: Made[] = [
	{
		person: "u1",
		event: "$ai_trace",
		at: at("10:00:00"),
		id: "trace-1",
		properties: {
			$ai_trace_id: "t-chat",
			$ai_session_id: "s-1",
			$ai_span_name: "chat",
			$ai_latency: 2.5,
			$ai_input_state: { messages: [{ role: "user", content: "Hello" }] },
			$ai_output_state: { messages: [{ role: "assistant", content: "Hi" }] },
		},
	},
	GENERATION,
	// Stored twice, as Pipelines may deliver it.
	GENERATION,
	{
		person: "u1",
		event: "$ai_span",
		at: at("10:00:02"),
		id: "span-1",
		properties: {
			$ai_trace_id: "t-chat",
			$ai_parent_id: "g1",
			$ai_span_id: "sp1",
			$ai_span_name: "search",
			$ai_latency: 0.5,
			$ai_is_error: true,
			$ai_error: { message: "boom" },
		},
	},
	{
		person: "u1",
		event: "$ai_feedback",
		at: at("10:00:03"),
		id: "feedback-1",
		properties: { $ai_trace_id: "t-chat", $ai_feedback_text: "good" },
	},
	{
		person: "u2",
		event: "$ai_span",
		at: at("11:00:00"),
		id: "span-2",
		properties: {
			$ai_trace_id: 12345,
			$ai_parent_id: 12345,
			$ai_span_id: "s",
			$ai_latency: 5,
			$ai_is_error: "TRUE",
		},
	},
	{
		person: "u2",
		event: "$ai_generation",
		at: at("11:00:01"),
		id: "gen-2",
		properties: {
			$ai_trace_id: "12345",
			$ai_parent_id: "s",
			$ai_session_id: "s-2",
			$ai_latency: 2,
			$ai_is_error: 1,
			$ai_error: 0,
			$ai_tools_called: "lookup",
			$ai_input: "A walrus?",
		},
	},
	{
		person: "u2",
		event: "$ai_metric",
		at: at("11:00:02"),
		id: "metric-1",
		properties: { $ai_trace_id: "12345", $ai_error: "null" },
	},
	{
		person: "u1",
		event: "$ai_embedding",
		at: at("12:00:00"),
		id: "embedding-1",
		properties: {
			$ai_trace_id: "t-embed",
			$ai_session_id: "s-1",
			$ai_input_tokens: 19,
			$ai_total_cost_usd: 0.0019,
			$ai_error: [],
		},
	},
	{
		person: "u3",
		event: "$ai_embedding",
		at: at("12:01:00"),
		id: "embedding-2",
		properties: {
			$ai_trace_id: "t-embed",
			$ai_input_tokens: 20,
			$ai_total_cost_usd: 0.002,
			$ai_error: {},
			$ai_is_error: "1",
		},
	},
	// Neither is read: not an AI event, and an AI event of no trace.
	{ person: "u1", event: "$pageview", at: at("10:30:00"), properties: { $ai_trace_id: "t-chat" } },
	{ person: "u1", event: "$ai_generation", at: at("10:30:00"), properties: { $ai_trace_id: "" } },
];

const WINDOW = { from: new Date("2025-01-15T00:00:00Z"), to: new Date("2025-01-16T00:00:00Z") };
const ALL_TRACES = ["t-embed", "12345", "t-chat"];
const BETWEEN = {
	from: Date.parse("2025-01-15T10:00:00Z"),
	to: Date.parse("2025-01-15T12:01:00Z"),
};

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	const model: FilterNode = {
		type: "event",
		key: "$ai_model",
		operator: "exact",
		value: ["gpt-4o"],
	};
	return [
		["a page of the list", aiTracesPageQuery({ window: WINDOW, limit: 10 }, given)],
		[
			"a page, filtered on one event",
			aiTracesPageQuery({ window: WINDOW, limit: 10, filters: model }, given),
		],
		["a page, searched", aiTracesPageQuery({ window: WINDOW, limit: 10, search: "WALRUS" }, given)],
		["a session's traces", aiTracesPageQuery({ window: WINDOW, limit: 10, session: "s-2" }, given)],
		[
			"the page after a cursor",
			aiTracesPageQuery(
				{
					window: WINDOW,
					limit: 1,
					after: { first_at: Date.parse("2025-01-15T11:00:00Z"), trace_id: "12345" },
				},
				given,
			),
		],
		[
			"a page's rows, in full",
			aiTraceRowsQuery(
				{ window: WINDOW, traces: ALL_TRACES, between: BETWEEN, events: "summary", detail: "full" },
				given,
			),
		],
		[
			"a page's rows, every event, in summary",
			aiTraceRowsQuery(
				{ window: WINDOW, traces: ALL_TRACES, between: BETWEEN, events: "all", detail: "summary" },
				given,
			),
		],
		[
			"one trace",
			aiTraceQuery({ trace_id: "t-chat", read: WINDOW, detail: "full", limit: 50_000 }, given),
		],
		[
			"one trace, filtered",
			aiTraceQuery(
				{
					trace_id: "12345",
					read: WINDOW,
					detail: "summary",
					limit: 50_000,
					where: { type: "event", key: "$ai_latency", operator: "gt", value: 1 },
				},
				given,
			),
		],
		[
			"sessions, by last seen",
			aiSessionsQuery(
				{ window: WINDOW, order_by: "last_seen", direction: "desc", limit: 50 },
				given,
			),
		],
		[
			"sessions, by cost, after a cursor",
			aiSessionsQuery(
				{
					window: WINDOW,
					order_by: "total_cost",
					direction: "asc",
					limit: 50,
					after: { value: -1, id: "s-0" },
				},
				given,
			),
		],
		[
			"sessions, by first seen, after a cursor",
			aiSessionsQuery(
				{
					window: WINDOW,
					order_by: "first_seen",
					direction: "desc",
					limit: 50,
					after: { value: Date.parse("2025-01-15T12:00:00Z"), id: "s-9" },
				},
				given,
			),
		],
		[
			"sessions' tools",
			aiSessionToolsQuery({ window: WINDOW, sessions: ["s-1", "s-2"], between: BETWEEN }, given),
		],
		[
			"users, by last seen",
			aiUsersQuery({ window: WINDOW, order_by: "last_seen", direction: "desc", limit: 50 }, given),
		],
		[
			"users, by errors, after a cursor",
			aiUsersQuery(
				{
					window: WINDOW,
					order_by: "errors",
					direction: "desc",
					limit: 50,
					after: { value: 1, id: "d-u9" },
				},
				given,
			),
		],
	];
}

describe("AI observability's SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("AI observability's SQL, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = madeFusionTables(EVENTS);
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

/** Every value PostHog's tests read a flag or an error from, each a user's one generation. */
const RAW_CASES: Array<[string, Record<string, unknown>]> = [
	["missing", {}],
	["null error", { $ai_error: null }],
	["empty error", { $ai_error: "" }],
	["false error", { $ai_error: false }],
	["zero error", { $ai_error: 0 }],
	["empty array error", { $ai_error: [] }],
	["empty object error", { $ai_error: {} }],
	["text error", { $ai_error: "boom" }],
	["text that reads null", { $ai_error: "null" }],
	["true error", { $ai_error: true }],
	["non-zero error", { $ai_error: -1.5 }],
	["array error", { $ai_error: ["boom"] }],
	["object error", { $ai_error: { message: "boom" } }],
	["flag true", { $ai_is_error: true }],
	["flag false", { $ai_is_error: false }],
	["flag 1", { $ai_is_error: 1 }],
	["flag 1.0 as text", { $ai_is_error: "1.0" }],
	["flag text", { $ai_is_error: " True " }],
	["flag text false", { $ai_is_error: "false" }],
	["flag 2", { $ai_is_error: 2 }],
];

describe.skipIf(!hasDuckDb() || !hasUv())(
	"the aggregates' error rule, in SQL, is the trace's",
	() => {
		const events: Made[] = RAW_CASES.map(([, properties], i) => ({
			person: `case-${String(i).padStart(2, "0")}`,
			event: "$ai_generation",
			at: at("09:00:00"),
			properties: { $ai_trace_id: `trace-${i}`, ...properties },
		}));
		const { engine, done } = madeEngine(events);
		afterAll(done);
		const page = { window: WINDOW, order_by: "last_seen", direction: "desc", limit: 100 } as const;
		const expected = Object.fromEntries(
			RAW_CASES.map(([, properties], i) => {
				const raw = (key: string) =>
					key in properties ? JSON.stringify(properties[key]) : undefined;
				const failed = flagOf(jsonOf(raw("$ai_is_error"))) || isTruthyJson(raw("$ai_error"));
				return [`d-case-${String(i).padStart(2, "0")}`, failed ? 1 : 0];
			}),
		);
		const errorsOf = (rows: Array<Record<string, unknown>>) =>
			Object.fromEntries(rows.map((row) => [row.distinct_id, Number(row.errors)]));

		it("in DuckDB", async () => {
			const plan = aiUsersQuery(page, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
			});
			expect(errorsOf((await engine.run(plan)).rows)).toEqual(expected);
		});

		it("in DataFusion", () => {
			const plan = aiUsersQuery(page, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "r2sql",
			});
			expect(errorsOf(datafusionWith(plan.sql, madeFusionTables(events)))).toEqual(expected);
		});
	},
);
