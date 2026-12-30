/**
 * AI observability's traces (API.md §5.34), held to PostHog's tests (MIT,
 * (c) PostHog Inc.) at 938cae8f0d403267592e654158ea34577669c714, each named
 * as PostHog names it, through the API over DuckDB:
 *
 * - posthog/hogql_queries/ai/test/test_traces_query_runner.py, as `ai_traces`;
 * - test_trace_query_runner.py, as `ai_trace`;
 * - test_session_query_runner.py, as `ai_traces` with `ai_session_id` and
 *   `events: "all"`;
 * - test_sessions_aggregation.py, as `ai_sessions`;
 * - products/ai_observability/backend/tests/: test_facade_api.py,
 *   test_trace_views.py and logic/traces/test_trace_queries.py, as `ai_trace`.
 *
 * PostHog's users view has no tests; this file's own are marked so.
 *
 * **Translated** as `errorissues.node.test.ts` translates: a window here is
 * `[from, to)`, its ends floored to five minutes, so PostHog's inclusive
 * `date_to` at an event's minute is asked as the five minutes after it, and
 * an empty window (`date_from` = `date_to`) as `at`, the reach PostHog's
 * gives; PostHog's frozen now is the `now` option, and an event its
 * `_create_event` dates now is dated a minute before. A distinct id is `d-`
 * and the person's key, a person's id `p-` and it, as the made fixture
 * writes them. PostHog's helpers are the builders below: a generation's
 * tokens are its text's length and its costs its tokens, as its
 * `_calculate_tokens` makes them. Where PostHog says a trace's `person` is
 * null, its `person_id` is attached here (§5.34).
 *
 * **Not ported**: sentiment (evaluations); printing `GLOBAL IN`, and the
 * search's 100,000-candidate cap (ClickHouse's plumbing); the limit
 * contexts (an export's 10,000 is a `limit` here); random order; member
 * property denial (scopes here are a token's); the `events` fallback, and
 * `bound_events_to_date_range` (one table here; an evaluation-only flag);
 * the skipped latency case; the trace view's throttling, roles and
 * base64url path ids (HTTP plumbing a question's body and scope replace).
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG, type QueryEngine, type QueryPlan } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { personKeyFor } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { ANSWER_BUDGET_BYTES } from "./aitraces.ts";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

interface EventJson {
	uuid: string;
	event: string;
	timestamp: string;
	properties: Json | null;
}

interface TraceJson {
	id: string;
	name: string | null;
	created_at: string;
	ai_session_id: string | null;
	distinct_id: string | null;
	person_id: string | null;
	total_latency: number;
	input_tokens: number | null;
	output_tokens: number | null;
	input_cost: number | null;
	output_cost: number | null;
	request_cost: number | null;
	web_search_cost: number | null;
	total_cost: number | null;
	error_count: number;
	tools: string[];
	input_state: unknown;
	output_state: unknown;
	preview: { input: string | null; output: string | null } | null;
	events: EventJson[];
}

interface NodeJson {
	uuid: string;
	kind: string;
	name: string;
	model: string | null;
	has_error: boolean;
	stats: {
		cost_usd: number | null;
		input_tokens: number | null;
		output_tokens: number | null;
		cache_read_tokens: number | null;
		cache_write_tokens: number | null;
		latency_ms: number | null;
	};
	children: NodeJson[];
}

interface FullTraceJson extends TraceJson {
	tree: NodeJson[];
	timeline: Array<{ uuid: string; depth: number; start_ms: number; duration_ms: number | null }>;
	total_ms: number;
	thread: string | null;
}

/** PostHog's frozen now, where its test freezes one. */
const NOW = "2025-01-16T00:00:00Z";

/** A distinct id, and a person's id, as the made fixture writes a person's. */
const did = (person: string) => `d-${person}`;
const pid = (person: string) => `p-${person}`;

type Messages = string | Array<{ role: string; content: string }>;

/** PostHog's `_calculate_tokens`: a text's length, or its messages' contents'. */
const tokensOf = (messages: Messages) =>
	typeof messages === "string"
		? messages.length
		: messages.map((message) => message.content).join("").length;

interface Common {
	trace?: string;
	person?: string;
	at: string;
	properties?: Json;
	id?: string;
}

/** PostHog's fixture helpers, and the questions asked of what they made. */
function project() {
	const events: Made[] = [];
	let made: { engine: QueryEngine; count: number } | null = null;
	const push = (event: string, common: Common, properties: Json) => {
		events.push({
			person: common.person ?? "person1",
			event,
			at: common.at,
			...(common.id ? { id: common.id } : {}),
			properties: { ...properties, ...common.properties },
		});
	};
	/** `_create_ai_generation_event`. */
	const generation = (common: Common & { input?: Messages; output?: Messages }) => {
		const input = common.input ?? "Foo";
		const output = common.output ?? "Bar";
		const inputTokens = tokensOf(input);
		const outputTokens = tokensOf(output);
		push("$ai_generation", common, {
			$ai_trace_id: common.trace ?? crypto.randomUUID(),
			$ai_latency: 1,
			$ai_input: typeof input === "string" ? [{ role: "user", content: input }] : input,
			$ai_output_choices:
				typeof output === "string" ? [{ role: "assistant", content: output }] : output,
			$ai_input_tokens: inputTokens,
			$ai_output_tokens: outputTokens,
			$ai_input_cost_usd: inputTokens,
			$ai_output_cost_usd: outputTokens,
			$ai_total_cost_usd: inputTokens + outputTokens,
		});
	};
	/** `_create_ai_trace_event`. */
	const traceEvent = (
		common: Common & { trace: string; name: string | null; input?: unknown; output?: unknown },
	) =>
		push("$ai_trace", common, {
			$ai_trace_id: common.trace,
			$ai_span_name: common.name,
			$ai_input_state: common.input ?? {},
			$ai_output_state: common.output ?? {},
		});
	/** `_create_ai_span_event`. */
	const span = (
		common: Common & {
			trace: string;
			spanId?: string;
			parentId?: string | number;
			name?: string | null;
			input?: unknown;
			output?: unknown;
		},
	) =>
		push("$ai_span", common, {
			$ai_trace_id: common.trace,
			$ai_span_name: common.name ?? null,
			$ai_input_state: common.input ?? {},
			$ai_output_state: common.output ?? {},
			$ai_span_id: common.spanId ?? crypto.randomUUID(),
			$ai_parent_id: common.parentId ?? common.trace,
		});
	/** `_create_ai_embedding_event`. */
	const embedding = (common: Common & { input?: Messages }) => {
		const input = common.input ?? "Embed this text";
		const inputTokens = tokensOf(input);
		push("$ai_embedding", common, {
			$ai_trace_id: common.trace ?? crypto.randomUUID(),
			$ai_latency: 0.5,
			$ai_input: typeof input === "string" ? [{ role: "user", content: input }] : input,
			$ai_input_tokens: inputTokens,
			$ai_input_cost_usd: inputTokens * 0.0001,
			$ai_total_cost_usd: inputTokens * 0.0001,
			$ai_model: "text-embedding-3-small",
			$ai_provider: "openai",
		});
	};
	/** `_create_event`, as it is. */
	const event = (name: string, common: Common) => push(name, common, {});

	const engine = () => {
		if (!made || made.count !== events.length) {
			const fresh = madeEngine(events);
			cleanups.push(fresh.done);
			made = { engine: fresh.engine, count: events.length };
		}
		return made.engine;
	};
	const ask = async (
		question: Json,
		now = NOW,
		settings?: Json,
		more: Pick<ApiOptions, "tableFiles"> = {},
	) => {
		const flags = new MemoryFlagStore();
		if (settings) await flags.changeProjectSettings(settings, Date.parse(now));
		await flags.setGroupTypes({ "0": "organization", "1": "project" }, Date.parse(now));
		const response = await handleApi(
			new Request("https://example.com/v0/query", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify(question),
			}),
			ENV,
			{
				tokens: new MemoryTokenStore(),
				products: new Set(["ai_observability"]),
				flags,
				now: () => Date.parse(now),
				engine: engine(),
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				...more,
			},
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	const answered = async (question: Json, now?: string, settings?: Json) => {
		const answer = await ask(question, now, settings);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return answer.body.results as Json;
	};
	/** A page of `ai_traces`. */
	const traces = async (question: Json = {}, now?: string, settings?: Json) => {
		const results = await answered({ kind: "ai_traces", ...question }, now, settings);
		return results as { traces: TraceJson[]; next_cursor: string | null };
	};
	const ids = async (question: Json = {}, now?: string) =>
		(await traces(question, now)).traces.map((trace) => trace.id);
	/** One trace, `ai_trace`: null where it is not found. */
	const trace = async (question: Json, now?: string) =>
		((await answered({ kind: "ai_trace", ...question }, now)) as { trace: FullTraceJson | null })
			.trace;
	return {
		events,
		generation,
		traceEvent,
		span,
		embedding,
		event,
		ask,
		traces,
		ids,
		trace,
		answered,
	};
}

/** PostHog's window, its `date_to` included: the five minutes after it here. */
const DEC_1 = { from: "2024-12-01T00:00:00Z", to: "2024-12-01T00:15:00Z" };
const DEC_1_HOUR = { from: "2024-12-01T00:00:00Z", to: "2024-12-01T01:00:00Z" };

describe.skipIf(!hasDuckDb())("test_traces_query_runner.py", () => {
	it("test_field_mapping", async () => {
		const p = project();
		p.generation({
			person: "person1",
			trace: "trace1",
			input: "Foo",
			output: "Bar",
			at: "2025-01-15T00:00:00Z",
		});
		p.generation({
			person: "person1",
			trace: "trace1",
			input: "Bar",
			output: "Baz",
			at: "2025-01-15T01:00:00Z",
		});
		p.generation({
			person: "person2",
			trace: "trace2",
			input: "Foo",
			output: "Bar",
			at: "2025-01-14T00:00:00Z",
		});

		const { traces } = await p.traces();
		expect(traces).toHaveLength(2);
		expect(traces[0]).toMatchObject({
			id: "trace1",
			created_at: "2025-01-15T00:00:00Z",
			total_latency: 2.0,
			input_state: null,
			output_state: null,
			input_tokens: 6,
			output_tokens: 6,
			input_cost: 6,
			output_cost: 6,
			total_cost: 12,
			distinct_id: did("person1"),
			person_id: pid("person1"),
		});
		// Since these generation events don't have parent_id = trace_id, they are not root-level
		expect(traces[0]?.events).toHaveLength(0);
		expect(traces[1]).toMatchObject({
			id: "trace2",
			created_at: "2025-01-14T00:00:00Z",
			total_latency: 1,
			input_tokens: 3,
			output_tokens: 3,
			input_cost: 3,
			output_cost: 3,
			total_cost: 6,
			distinct_id: did("person2"),
		});
		expect(traces[1]?.events).toHaveLength(0);
	});

	it("test_sums_distinguish_reported_zero_from_no_report", async () => {
		const p = project();
		p.generation({
			trace: "trace_zero",
			at: "2025-01-15T00:00:00Z",
			properties: {
				$ai_input_tokens: 0,
				$ai_output_tokens: 0,
				$ai_input_cost_usd: 0,
				$ai_output_cost_usd: 0,
				$ai_total_cost_usd: 0,
			},
		});
		// A generation whose provider never reported usage carries no token or cost properties at all.
		p.event("$ai_generation", {
			at: "2025-01-15T01:00:00Z",
			properties: { $ai_trace_id: "trace_unpriced", $ai_latency: 1 },
		});
		const byId = new Map((await p.traces()).traces.map((one) => [one.id, one]));
		expect(byId.get("trace_zero")).toMatchObject({ total_cost: 0, input_cost: 0, input_tokens: 0 });
		expect(byId.get("trace_unpriced")).toMatchObject({
			total_cost: null,
			input_cost: null,
			input_tokens: null,
		});
	});

	it("test_pagination: by cursor", async () => {
		const p = project();
		for (let i = 0; i < 11; i++) {
			p.generation({
				person: i % 2 === 0 ? "person1" : "person2",
				trace: `trace_${i}`,
				at: `2025-01-15T${String(i).padStart(2, "0")}:00:00Z`,
			});
		}
		const first = await p.traces({ limit: 4 });
		expect(first.traces.map((one) => one.id)).toEqual([
			"trace_10",
			"trace_9",
			"trace_8",
			"trace_7",
		]);
		expect(first.next_cursor).not.toBeNull();
		const second = await p.traces({ limit: 4, cursor: first.next_cursor });
		expect(second.traces.map((one) => one.id)).toEqual([
			"trace_6",
			"trace_5",
			"trace_4",
			"trace_3",
		]);
		expect(second.next_cursor).not.toBeNull();
		const third = await p.traces({ limit: 4, cursor: second.next_cursor });
		expect(third.traces.map((one) => one.id)).toEqual(["trace_2", "trace_1", "trace_0"]);
		expect(third.next_cursor).toBeNull();
	});

	it("test_pagination_with_multi_event_traces: by cursor", async () => {
		const p = project();
		for (let i = 0; i < 5; i++) {
			p.generation({ trace: `trace_${i}`, at: `2025-01-15T${String(i).padStart(2, "0")}:00:00Z` });
			p.generation({
				trace: `trace_${i}`,
				at: `2025-01-15T${String(10 - i).padStart(2, "0")}:00:00Z`,
			});
		}
		const first = await p.traces({ limit: 2 });
		expect(first.traces.map((one) => one.id)).toEqual(["trace_4", "trace_3"]);
		const second = await p.traces({ limit: 2, cursor: first.next_cursor });
		expect(second.traces.map((one) => one.id)).toEqual(["trace_2", "trace_1"]);
		const third = await p.traces({ limit: 2, cursor: second.next_cursor });
		expect(third.traces.map((one) => one.id)).toEqual(["trace_0"]);
		expect(third.next_cursor).toBeNull();
	});

	it("test_maps_all_fields", async () => {
		const p = project();
		p.generation({
			trace: "trace1",
			at: "2025-01-15T23:59:00Z",
			properties: {
				$ai_latency: 10.5,
				$ai_provider: "posthog",
				$ai_model: "hog-destroyer",
				$ai_http_status: 200,
				$ai_base_url: "https://us.posthog.com",
				$ai_parent_id: "trace1",
			},
		});
		const { traces } = await p.traces();
		expect(traces).toHaveLength(1);
		expect(traces[0]?.id).toBe("trace1");
		expect(traces[0]?.total_latency).toBe(10.5);
		expect(traces[0]?.events).toHaveLength(1);
		expect(traces[0]?.events[0]?.properties).toMatchObject({
			$ai_latency: 10.5,
			$ai_provider: "posthog",
			$ai_model: "hog-destroyer",
			$ai_http_status: 200,
			$ai_base_url: "https://us.posthog.com",
			$ai_parent_id: "trace1",
		});
	});

	it("test_distinct_id_returned", async () => {
		const p = project();
		p.generation({ person: "person1", trace: "trace1", at: "2024-12-31T23:59:00Z" });
		const { traces } = await p.traces({}, "2025-01-01T00:00:00Z");
		expect(traces).toHaveLength(1);
		expect(traces[0]?.distinct_id).toBe(did("person1"));
		expect(traces[0]?.person_id).toBe(pid("person1"));
	});

	it("test_distinct_id_prefers_trace_event", async () => {
		const p = project();
		p.generation({ person: "server-internal-id", trace: "trace1", at: "2024-12-31T23:59:00Z" });
		p.traceEvent({
			person: "real-user-id",
			trace: "trace1",
			name: "my-trace",
			at: "2024-12-31T23:59:30Z",
		});
		const { traces } = await p.traces({}, "2025-01-01T00:00:00Z");
		expect(traces).toHaveLength(1);
		expect(traces[0]?.distinct_id).toBe(did("real-user-id"));
	});

	it("test_distinct_id_falls_back_without_trace_event", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-31T23:59:00Z" });
		p.generation({ trace: "trace1", at: "2024-12-31T23:59:30Z" });
		const { traces } = await p.traces({}, "2025-01-01T00:00:00Z");
		expect(traces).toHaveLength(1);
		expect(traces[0]?.distinct_id).toBe(did("person1"));
	});

	it("test_date_range", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2025-01-15T00:00:00Z" });
		p.generation({ trace: "trace2", at: "2024-12-01T00:00:00Z" });
		p.generation({ trace: "trace3", at: "2024-11-01T00:00:00Z" });
		expect(await p.ids({ window: { from: "-1m" } })).toEqual(["trace1"]);
		expect(await p.ids({ window: { from: "-2m" } })).toEqual(["trace1", "trace2"]);
		expect(await p.ids({ window: { from: "-3m", to: "-2m" } })).toEqual(["trace3"]);
	});

	it("test_single_calendar_day_range_covers_the_whole_day", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2025-01-15T14:30:00Z" });
		p.generation({ trace: "trace2", at: "2025-01-15T23:59:59.500Z" });
		expect(await p.ids({ window: { from: "2025-01-15", to: "2025-01-15" } })).toEqual([
			"trace2",
			"trace1",
		]);
	});

	it("test_capture_range", async () => {
		const p = project();
		const window = { from: "2024-12-01T00:00:00Z", to: "2024-12-01T00:10:00Z" };
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z" });
		p.generation({ trace: "trace1", at: "2024-12-01T00:10:00Z" });
		expect(await p.ids({ window })).toEqual(["trace1"]);

		// Date is after the capture range
		p.generation({ trace: "trace2", at: "2024-12-01T00:11:00Z" });
		p.generation({ trace: "trace2", at: "2024-12-01T00:12:00Z" });
		expect(await p.ids({ window })).toEqual(["trace1"]);

		// Date is before the capture range but overlaps (last event at window start)
		p.generation({ trace: "trace3", at: "2024-11-30T23:59:00Z" });
		p.generation({ trace: "trace3", at: "2024-12-01T00:00:00Z" });
		expect(new Set(await p.ids({ window }))).toEqual(new Set(["trace1", "trace3"]));
	});

	it("test_trailing_buffer_does_not_swallow_window_traces", async () => {
		const p = project();
		for (let i = 0; i < 5; i++) {
			p.generation({
				trace: `in_window_${i}`,
				at: `2024-12-01T10:${String(10 * i).padStart(2, "0")}:00Z`,
			});
		}
		// 6 traces in (date_to, date_to + 10 min], all newer than the in-window ones.
		for (let i = 0; i < 6; i++) {
			p.generation({ trace: `buffer_${i}`, at: `2024-12-01T11:0${1 + i}:00Z` });
		}
		const found = await p.ids({
			limit: 4,
			window: { from: "2024-12-01T10:00:00Z", to: "2024-12-01T11:00:00Z" },
		});
		expect(found).toHaveLength(4);
		for (const id of found) expect(id.startsWith("in_window_")).toBe(true);
	});

	it("test_overlap_semantics_trace_started_before_window", async () => {
		const p = project();
		p.generation({ trace: "trace_a", at: "2024-12-01T10:55:00Z" });
		p.generation({ trace: "trace_a", at: "2024-12-01T11:30:00Z" });
		p.generation({ trace: "trace_b", at: "2024-12-01T11:15:00Z" });
		p.generation({ trace: "trace_b", at: "2024-12-01T11:40:00Z" });
		p.generation({ trace: "trace_c", at: "2024-12-01T09:00:00Z" });
		p.generation({ trace: "trace_c", at: "2024-12-01T09:30:00Z" });
		const found = await p.ids({
			window: { from: "2024-12-01T11:00:00Z", to: "2024-12-01T12:00:00Z" },
		});
		expect(new Set(found)).toEqual(new Set(["trace_a", "trace_b"]));
	});

	it("test_event_property_filters", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z" });
		p.generation({ trace: "trace2", at: "2024-12-01T00:10:00Z", properties: { foo: "bar" } });
		expect(
			await p.ids({
				window: DEC_1,
				filters: [{ type: "event", key: "foo", value: "bar", operator: "exact" }],
			}),
		).toEqual(["trace2"]);
	});

	it("test_person_property_filters", async () => {
		const p = project();
		p.events.push(
			{
				person: "person1",
				event: "$ai_generation",
				at: "2024-12-01T00:00:00Z",
				properties: { $ai_trace_id: "trace1" },
				person_properties: { foo: "bar" },
			},
			{
				person: "person2",
				event: "$ai_generation",
				at: "2024-12-01T00:10:00Z",
				properties: { $ai_trace_id: "trace2" },
				person_properties: { foo: "baz" },
			},
		);
		expect(
			await p.ids({
				window: DEC_1,
				filters: [{ type: "person", key: "foo", value: "bar", operator: "exact" }],
			}),
		).toEqual(["trace1"]);
	});

	/** `_create_search_fixture`. */
	function searchFixture() {
		const p = project();
		p.generation({
			trace: "trace_walrus",
			input: "Where does the walrus sleep?",
			output: "On an ice floe.",
			at: "2024-12-01T00:00:00Z",
		});
		p.generation({
			trace: "trace_penguin",
			input: "Tell me about penguins.",
			output: "Penguins prefer icebergs.",
			at: "2024-12-01T00:10:00Z",
		});
		p.generation({
			trace: "trace_paris",
			input: "What is the capital of France?",
			output: "Paris.",
			at: "2024-12-01T00:20:00Z",
		});
		// Older SDKs emit $ai_output instead of $ai_output_choices.
		p.generation({
			trace: "trace_albatross",
			input: "What flies at night?",
			properties: { $ai_output: { role: "assistant", content: "The albatross flies at night." } },
			at: "2024-12-01T00:30:00Z",
		});
		return p;
	}

	it.each([
		["input_match", "walrus", ["trace_walrus"]],
		["output_choices_match", "icebergs", ["trace_penguin"]],
		["legacy_output_match", "albatross", ["trace_albatross"]],
		["case_insensitive", "WALRUS", ["trace_walrus"]],
		["multiple_traces", "ice", ["trace_walrus", "trace_penguin"]],
		["no_match", "platypus", []],
		[
			"blank_is_ignored",
			"   ",
			["trace_walrus", "trace_penguin", "trace_paris", "trace_albatross"],
		],
	])("test_search_term_filters_by_generation_content: %s", async (_name, search, expected) => {
		const p = searchFixture();
		expect(new Set(await p.ids({ window: DEC_1_HOUR, search }))).toEqual(new Set(expected));
	});

	it.each([
		["percent", "100% off", "Discount is 100% off", "Discount is 100x off today"],
		["underscore", "sold a_b units", "We sold a_b units", "We sold aXb units"],
	])(
		"test_search_term_treats_like_metacharacters_literally: %s",
		async (_name, search, matching, nonMatching) => {
			const p = project();
			p.generation({ trace: "trace_literal", input: matching, at: "2024-12-01T00:00:00Z" });
			p.generation({ trace: "trace_wildcard", input: nonMatching, at: "2024-12-01T00:10:00Z" });
			expect(await p.ids({ window: DEC_1_HOUR, search })).toEqual(["trace_literal"]);
		},
	);

	it("test_search_term_combines_with_property_filters", async () => {
		const p = project();
		// Filter and search match different events of trace_both: they must combine at trace level.
		p.generation({
			trace: "trace_both",
			input: "Contains the needle.",
			at: "2024-12-01T00:00:00Z",
		});
		p.generation({
			trace: "trace_both",
			input: "Unrelated content.",
			properties: { foo: "bar" },
			at: "2024-12-01T00:01:00Z",
		});
		p.generation({
			trace: "trace_search_only",
			input: "Contains the needle.",
			at: "2024-12-01T00:10:00Z",
		});
		p.generation({
			trace: "trace_filter_only",
			input: "Unrelated content.",
			properties: { foo: "bar" },
			at: "2024-12-01T00:20:00Z",
		});
		expect(
			await p.ids({
				window: DEC_1_HOUR,
				search: "needle",
				filters: [{ type: "event", key: "foo", value: "bar", operator: "exact" }],
			}),
		).toEqual(["trace_both"]);
	});

	it("test_search_term_respects_date_range", async () => {
		const p = project();
		p.generation({
			trace: "trace_in_range",
			input: "Contains the needle.",
			at: "2024-12-01T00:00:00Z",
		});
		p.generation({
			trace: "trace_out_of_range",
			input: "Contains the needle.",
			at: "2024-12-02T05:00:00Z",
		});
		expect(await p.ids({ window: DEC_1_HOUR, search: "needle" })).toEqual(["trace_in_range"]);
	});

	it("test_model_parameters", async () => {
		const p = project();
		p.generation({
			trace: "trace1",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_model_parameters: { temperature: 0.5 }, $ai_parent_id: "trace1" },
		});
		const { traces } = await p.traces({ window: DEC_1 });
		expect(traces).toHaveLength(1);
		expect(traces[0]?.id).toBe("trace1");
		expect(traces[0]?.events).toHaveLength(1);
		expect(traces[0]?.events[0]?.properties?.$ai_model_parameters).toEqual({ temperature: 0.5 });
	});

	// An empty string is set here, as on PostHog's old events schema (§5.2).
	it.each(["$ai_span_name", "custom_span_name"])(
		"test_property_filter_matches_an_explicit_empty_string: %s",
		async (property) => {
			const p = project();
			p.generation({
				trace: "trace_with_empty_name",
				at: "2024-12-01T00:00:00Z",
				properties: { [property]: "" },
			});
			p.generation({
				trace: "trace_with_name",
				at: "2024-12-01T00:00:00Z",
				properties: { [property]: "chat" },
			});
			p.generation({ trace: "trace_without_name", at: "2024-12-01T00:00:00Z" });
			expect(
				await p.ids({
					window: DEC_1,
					filters: [{ type: "event", key: property, value: [""], operator: "exact" }],
				}),
			).toEqual(["trace_with_empty_name"]);
		},
	);

	it("test_properties_filter_with_multiple_events_in_group", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z", properties: { foo: "bar" } });
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z", properties: { foo: "baz" } });
		const foo = (value: string) => [{ type: "event", key: "foo", value, operator: "exact" }];
		expect(await p.ids({ window: DEC_1, filters: foo("bar") })).toHaveLength(1);
		expect(await p.ids({ window: DEC_1, filters: foo("baz") })).toHaveLength(1);
		expect(await p.ids({ window: DEC_1, filters: foo("barz") })).toHaveLength(0);
	});

	it("test_trace_property_filter_for_event_group", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z" });
		p.generation({ trace: "trace1", at: "2024-12-01T00:02:00Z", properties: { foo: "bar" } });
		p.traceEvent({
			trace: "trace1",
			name: "runnable",
			input: { messages: [{ role: "user", content: "Foo" }] },
			output: {
				messages: [
					{ role: "user", content: "Foo" },
					{ role: "assistant", content: "Bar" },
				],
			},
			at: "2024-12-01T00:05:00Z",
		});
		const runnable = { type: "event", key: "$ai_span_name", value: "runnable", operator: "exact" };
		const foo = { type: "event", key: "foo", value: "bar", operator: "exact" };
		expect(await p.ids({ window: DEC_1, filters: [runnable] })).toHaveLength(1);
		expect(await p.ids({ window: DEC_1, filters: [foo] })).toHaveLength(1);
		// Shouldn't return anything because there isn't such trace
		expect(await p.ids({ window: DEC_1, filters: [runnable, foo] })).toHaveLength(0);
	});

	it("test_trace_name_fallback", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z" });
		p.traceEvent({ trace: "trace1", name: "runnable", at: "2024-12-01T00:05:00Z" });
		const first = (await p.traces({ window: DEC_1 })).traces;
		expect(first).toHaveLength(1);
		expect(first[0]?.name).toBe("runnable");

		p.generation({ trace: "trace2", at: "2024-12-01T00:00:00Z" });
		p.traceEvent({
			trace: "trace2",
			name: null,
			at: "2024-12-01T00:05:00Z",
			properties: { $ai_trace_name: "bar" },
		});
		const both = (await p.traces({ window: DEC_1 })).traces;
		expect(both).toHaveLength(2);
		expect(both.find((one) => one.id === "trace2")?.name).toBe("bar");
	});

	it("test_returns_metrics_and_feedback_events", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z" });
		p.event("$ai_metric", { at: "2024-12-01T00:01:00Z", properties: { $ai_trace_id: "trace1" } });
		p.event("$ai_feedback", { at: "2024-12-01T00:02:00Z", properties: { $ai_trace_id: "trace1" } });
		const { traces } = await p.traces({ window: DEC_1 });
		expect(traces).toHaveLength(1);
		// The generation event is not root-level (no parent_id = trace_id)
		expect(traces[0]?.events.map((one) => one.event)).toEqual(["$ai_metric", "$ai_feedback"]);
	});

	it("test_aggregates_full_trace_events_with_property_filters", async () => {
		const p = project();
		const traceId = crypto.randomUUID();
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_input_tokens: 1, hay: "needle" },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_input_tokens: 1 },
		});
		p.traceEvent({ trace: traceId, name: "runnable", at: "2024-12-01T00:03:00Z" });
		const all = (await p.traces({ window: DEC_1 })).traces;
		expect(all).toHaveLength(1);
		expect(all[0]?.input_tokens).toBe(2);
		const filtered = (
			await p.traces({
				window: DEC_1,
				filters: [{ type: "event", key: "hay", value: "needle", operator: "exact" }],
			})
		).traces;
		expect(filtered).toHaveLength(1);
		expect(filtered[0]?.input_tokens).toBe(2);
	});

	it("test_removes_duplicate_events", async () => {
		const p = project();
		const traceId = crypto.randomUUID();
		const eventId = crypto.randomUUID();
		p.generation({ trace: traceId, at: "2024-12-01T00:00:00Z", id: eventId });
		p.generation({ trace: traceId, at: "2024-12-01T00:00:00Z", id: eventId });
		p.traceEvent({ trace: traceId, name: "runnable", at: "2024-12-01T00:03:00Z" });
		const { traces } = await p.traces({ window: DEC_1 });
		expect(traces).toHaveLength(1);
		expect(traces[0]?.events).toHaveLength(0);
		// And here, as `TraceQuery`'s are, its totals count the event once (§5.34).
		expect(traces[0]?.input_tokens).toBe(3);
	});

	it("test_trace_name_from_trace_event", async () => {
		const p = project();
		p.generation({
			trace: "trace_with_trace_event",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_trace_name: "from_generation_event" },
		});
		p.traceEvent({
			trace: "trace_with_trace_event",
			name: "from_trace_event",
			at: "2024-12-01T00:01:00Z",
		});
		const { traces } = await p.traces({ window: DEC_1 });
		expect(traces).toHaveLength(1);
		expect(traces[0]?.name).toBe("from_trace_event");
	});

	it("test_trace_name_fallback_when_no_trace_events", async () => {
		const p = project();
		p.generation({
			trace: "trace_without_trace_events",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_trace_name: "fallback_trace_name" },
		});
		const { traces } = await p.traces({ window: DEC_1 });
		expect(traces).toHaveLength(1);
		expect(traces[0]?.name).toBe("fallback_trace_name");
	});

	it("test_trace_name_when_no_names_exist", async () => {
		const p = project();
		p.generation({ trace: "trace_without_names", at: "2024-12-01T00:00:00Z" });
		p.traceEvent({ trace: "trace_without_names", name: null, at: "2024-12-01T00:01:00Z" });
		const { traces } = await p.traces({ window: DEC_1 });
		expect(traces).toHaveLength(1);
		expect(traces[0]?.name).toBeNull();
	});

	it("test_trace_name_with_only_generation_events", async () => {
		const p = project();
		p.generation({ trace: "trace_only_generation", at: "2024-12-01T00:00:00Z" });
		p.generation({ trace: "trace_only_generation", at: "2024-12-01T00:01:00Z" });
		const { traces } = await p.traces({ window: DEC_1 });
		expect(traces).toHaveLength(1);
		expect(traces[0]?.name).toBeNull();
	});

	it("test_mixed_type_parent_trace_comparison", async () => {
		const p = project();
		const traceId = "12345";
		p.span({
			trace: traceId,
			spanId: "span1",
			parentId: 12345,
			name: "root_span",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_latency: 5.0, $ai_parent_id: 12345 },
		});
		p.span({
			trace: traceId,
			spanId: "span2",
			parentId: "12345",
			name: "child_span",
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_latency: 3.0, $ai_parent_id: "12345" },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:02:00Z",
			properties: { $ai_latency: 2.0, $ai_parent_id: traceId },
		});
		const { traces } = await p.traces({ window: DEC_1_HOUR });
		expect(traces).toHaveLength(1);
		expect(traces[0]?.id).toBe(traceId);
		// All three have a parent_id that equals the trace_id as text.
		expect(traces[0]?.total_latency).toBe(10.0);
		expect(traces[0]?.events).toHaveLength(3);
	});

	/** The latency cases: each trace's tree, and the total PostHog's list makes of it. */
	it("test_latency_missing_intermediate_levels", async () => {
		const p = project();
		const traceId = "trace_missing_intermediate";
		p.span({
			trace: traceId,
			name: "span_a",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_span_id: "span_a", $ai_parent_id: traceId },
		});
		p.span({
			trace: traceId,
			name: "span_b",
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_span_id: "span_b", $ai_parent_id: traceId },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:02:00Z",
			properties: { $ai_latency: 100, $ai_parent_id: "span_a" },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:03:00Z",
			properties: { $ai_latency: 150, $ai_parent_id: "span_a" },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:04:00Z",
			properties: { $ai_latency: 200, $ai_parent_id: "span_b" },
		});
		const { traces } = await p.traces({ window: DEC_1_HOUR });
		expect(traces).toHaveLength(1);
		expect(traces[0]?.total_latency).toBe(450.0);
	});

	it("test_latency_no_double_counting_when_parent_has_latency", async () => {
		const p = project();
		const traceId = "trace_double_count";
		p.span({
			trace: traceId,
			name: "span_a",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_span_id: "span_a", $ai_parent_id: traceId, $ai_latency: 250 },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_latency: 100, $ai_parent_id: "span_a" },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:02:00Z",
			properties: { $ai_latency: 150, $ai_parent_id: "span_a" },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:03:00Z",
			properties: { $ai_latency: 200, $ai_parent_id: traceId },
		});
		const { traces } = await p.traces({ window: DEC_1_HOUR });
		expect(traces[0]?.total_latency).toBe(450.0);
	});

	it("test_latency_root_trace_event_reports_wall_clock", async () => {
		const p = project();
		const traceId = "trace_root_latency";
		p.traceEvent({
			trace: traceId,
			name: "root-latency-trace",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_latency: 1.806 },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_latency: 0.917, $ai_parent_id: traceId },
		});
		const { traces } = await p.traces({ window: DEC_1_HOUR });
		expect(traces[0]?.total_latency).toBe(1.81);
	});

	it("test_latency_no_span_id_automatic_leaves", async () => {
		const p = project();
		const traceId = "trace_no_span_id";
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_latency: 100, $ai_parent_id: traceId },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_latency: 150, $ai_parent_id: traceId },
		});
		p.generation({ trace: traceId, at: "2024-12-01T00:02:00Z", properties: { $ai_latency: 200 } });
		const { traces } = await p.traces({ window: DEC_1_HOUR });
		expect(traces[0]?.total_latency).toBe(450.0);
	});

	it("test_latency_no_parent_id_root_leaves", async () => {
		const p = project();
		const traceId = "trace_no_parent_id";
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_span_id: "gen_a", $ai_latency: 100 },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_span_id: "gen_b", $ai_latency: 150 },
		});
		const { traces } = await p.traces({ window: DEC_1_HOUR });
		expect(traces[0]?.total_latency).toBe(250.0);
	});

	it("test_latency_mixed_span_id_presence", async () => {
		const p = project();
		const traceId = "trace_mixed_span_id";
		p.span({
			trace: traceId,
			name: "span_a",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_span_id: "span_a", $ai_parent_id: traceId, $ai_latency: 100 },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_latency: 50, $ai_parent_id: "span_a" },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:02:00Z",
			properties: { $ai_latency: 200, $ai_parent_id: traceId },
		});
		const { traces } = await p.traces({ window: DEC_1_HOUR });
		expect(traces[0]?.total_latency).toBe(300.0);
	});

	it("test_person_id_filter", async () => {
		const p = project();
		const person1 = "0190a0a0-0000-7000-8000-000000000001";
		const person2 = "0190a0a0-0000-7000-8000-000000000002";
		// The person, by the key its events carry, as ingest folds it from the id.
		p.generation({ person: personKeyFor(person1), trace: "trace1", at: "2025-01-15T00:00:00Z" });
		p.generation({ person: personKeyFor(person2), trace: "trace2", at: "2025-01-15T01:00:00Z" });
		expect(await p.ids()).toHaveLength(2);
		const one = (await p.traces({ person_id: person1 })).traces;
		expect(one.map((trace) => [trace.id, trace.distinct_id])).toEqual([
			["trace1", did(personKeyFor(person1))],
		]);
		const two = (await p.traces({ person_id: person2 })).traces;
		expect(two.map((trace) => [trace.id, trace.distinct_id])).toEqual([
			["trace2", did(personKeyFor(person2))],
		]);
		expect(await p.ids({ person_id: crypto.randomUUID() })).toEqual([]);
	});

	it("test_group_key_filter", async () => {
		const p = project();
		p.events.push(
			{
				person: "user1",
				event: "$ai_generation",
				at: "2025-01-15T00:00:00Z",
				properties: { $ai_trace_id: "trace_org_a" },
				groups: { organization: "org:acme" },
			},
			{
				person: "user2",
				event: "$ai_generation",
				at: "2025-01-15T01:00:00Z",
				properties: { $ai_trace_id: "trace_org_b" },
				groups: { organization: "org:widgets" },
			},
			{
				person: "user1",
				event: "$ai_generation",
				at: "2025-01-15T02:00:00Z",
				properties: { $ai_trace_id: "trace_project_1" },
				groups: { project: "project:alpha" },
			},
		);
		expect(await p.ids()).toHaveLength(3);
		expect(await p.ids({ group: { group_type_index: 0, key: "org:acme" } })).toEqual([
			"trace_org_a",
		]);
		expect(await p.ids({ group: { group_type_index: 0, key: "org:widgets" } })).toEqual([
			"trace_org_b",
		]);
		expect(await p.ids({ group: { group_type_index: 1, key: "project:alpha" } })).toEqual([
			"trace_project_1",
		]);
		expect(await p.ids({ group: { group_type_index: 0, key: "nonexistent" } })).toEqual([]);
	});

	it("test_embedding_only_trace_cost_aggregation", async () => {
		const p = project();
		p.embedding({
			trace: "embedding_only_trace",
			input: "First text to embed",
			at: "2024-12-01T00:00:00Z",
		});
		p.embedding({
			trace: "embedding_only_trace",
			input: "Second text to embed",
			at: "2024-12-01T00:01:00Z",
		});
		const { traces } = await p.traces({ window: DEC_1_HOUR });
		expect(traces).toHaveLength(1);
		// "First text to embed" = 19 chars, "Second text to embed" = 20 chars
		expect(traces[0]).toMatchObject({
			input_cost: 0.0039,
			total_cost: 0.0039,
			output_cost: null,
			output_tokens: null,
			input_tokens: 39,
		});
	});

	it("test_export_returns_more_than_default_limit: as `limit: 110`", async () => {
		const p = project();
		for (let i = 0; i < 110; i++) {
			const at = `2025-01-15T${String(i % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`;
			p.generation({ trace: `trace_${i}`, at });
		}
		expect(await p.ids({ limit: 110 })).toHaveLength(110);
	});

	it("test_request_and_web_search_cost_aggregation", async () => {
		const p = project();
		const traceId = "trace_cost_components";
		p.generation({
			trace: traceId,
			input: "first generation",
			output: "first response",
			at: "2025-01-15T00:00:00Z",
			properties: {
				$ai_input_cost_usd: 0.01,
				$ai_output_cost_usd: 0.02,
				$ai_request_cost_usd: 0.003,
				$ai_web_search_cost_usd: 0.015,
				$ai_total_cost_usd: 0.048,
			},
		});
		// Second event omits web_search_cost: partial presence sums correctly
		p.generation({
			trace: traceId,
			input: "second generation",
			output: "second response",
			at: "2025-01-15T00:01:00Z",
			properties: {
				$ai_input_cost_usd: 0.005,
				$ai_output_cost_usd: 0.01,
				$ai_request_cost_usd: 0.002,
				$ai_total_cost_usd: 0.017,
			},
		});
		const { traces } = await p.traces({
			window: { from: "2025-01-15T00:00:00Z", to: "2025-01-15T01:00:00Z" },
		});
		expect(traces).toHaveLength(1);
		expect(traces[0]).toMatchObject({
			input_cost: 0.015,
			output_cost: 0.03,
			request_cost: 0.005,
			web_search_cost: 0.015,
			total_cost: 0.065,
		});
	});
});

describe.skipIf(!hasDuckDb())("test_trace_query_runner.py", () => {
	const DATE_RANGE = { from: "2025-01-15T00:00:00Z", to: "2025-01-15T02:00:00Z" };

	it("test_field_mapping", async () => {
		const p = project();
		p.generation({ trace: "trace1", input: "Foo", output: "Bar", at: "2025-01-15T00:00:00Z" });
		p.generation({ trace: "trace1", input: "Bar", output: "Baz", at: "2025-01-15T01:00:00Z" });
		const trace = await p.trace({ trace_id: "trace1", window: DATE_RANGE });
		expect(trace).toMatchObject({
			id: "trace1",
			created_at: "2025-01-15T00:00:00Z",
			total_latency: 2.0,
			input_state: null,
			output_state: null,
			input_tokens: 6,
			output_tokens: 6,
			input_cost: 6,
			output_cost: 6,
			total_cost: 12,
			distinct_id: did("person1"),
			person_id: pid("person1"),
		});
		// Detail view returns all events
		expect(trace?.events).toHaveLength(2);
		expect(trace?.events[0]).toMatchObject({
			event: "$ai_generation",
			timestamp: "2025-01-15T00:00:00Z",
		});
		expect(trace?.events[0]?.properties).toEqual({
			$ai_input: [{ role: "user", content: "Foo" }],
			$ai_output_choices: [{ role: "assistant", content: "Bar" }],
			$ai_latency: 1,
			$ai_input_tokens: 3,
			$ai_output_tokens: 3,
			$ai_input_cost_usd: 3,
			$ai_output_cost_usd: 3,
			$ai_total_cost_usd: 6,
			$ai_trace_id: "trace1",
		});
	});

	it("test_maps_all_fields", async () => {
		const p = project();
		p.generation({
			trace: "trace1",
			at: "2025-01-15T23:59:00Z",
			properties: {
				$ai_latency: 10.5,
				$ai_provider: "posthog",
				$ai_model: "hog-destroyer",
				$ai_http_status: 200,
				$ai_base_url: "https://us.posthog.com",
			},
		});
		const trace = await p.trace({ trace_id: "trace1" });
		expect(trace?.id).toBe("trace1");
		expect(trace?.total_latency).toBe(10.5);
		expect(trace?.events[0]?.properties).toMatchObject({
			$ai_latency: 10.5,
			$ai_provider: "posthog",
			$ai_model: "hog-destroyer",
			$ai_http_status: 200,
			$ai_base_url: "https://us.posthog.com",
		});
	});

	it("test_person_properties: the distinct id, and the person's id attached", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-31T23:59:00Z" });
		const trace = await p.trace({ trace_id: "trace1" }, "2025-01-01T00:00:00Z");
		expect(trace?.distinct_id).toBe(did("person1"));
		expect(trace?.person_id).toBe(pid("person1"));
	});

	it("test_distinct_id_prefers_trace_event", async () => {
		const p = project();
		p.generation({ person: "server-internal-id", trace: "trace1", at: "2024-12-31T23:59:00Z" });
		p.traceEvent({
			person: "real-user-id",
			trace: "trace1",
			name: "my-trace",
			at: "2024-12-31T23:59:30Z",
		});
		const trace = await p.trace({ trace_id: "trace1" }, "2025-01-01T00:00:00Z");
		expect(trace?.distinct_id).toBe(did("real-user-id"));
	});

	it("test_distinct_id_falls_back_without_trace_event", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-31T23:59:00Z" });
		const trace = await p.trace({ trace_id: "trace1" }, "2025-01-01T00:00:00Z");
		expect(trace?.distinct_id).toBe(did("person1"));
	});

	it("test_date_range: a window after the trace finds nothing", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2025-01-15T00:00:00Z" });
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z" });
		const found = await p.trace({ trace_id: "trace1", window: { from: "2025-01-01" } });
		expect(found?.id).toBe("trace1");
		expect(
			await p.trace({ trace_id: "trace1", window: { from: "2025-02-01", to: "2025-03-01" } }),
		).toBeNull();
	});

	it("test_capture_range", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z" });
		p.generation({ trace: "trace1", at: "2024-12-01T00:10:00Z" });
		// Events within 10 minutes should be included
		const trace = await p.trace({ trace_id: "trace1", window: DEC_1 });
		expect(trace?.events).toHaveLength(2);
	});

	it("test_capture_range_includes_long_running_trace: by `at`", async () => {
		const p = project();
		const offsets = [0, 45, 180, 720, 3 * 24 * 60];
		for (const minutes of offsets) {
			p.generation({
				trace: "trace1",
				at: new Date(Date.parse("2024-12-01T00:00:00Z") + minutes * 60_000).toISOString(),
			});
		}
		// The frontend anchors the trace's link on its first event.
		const trace = await p.trace({ trace_id: "trace1", at: "2024-12-01T00:00:00Z" });
		expect(trace?.events).toHaveLength(offsets.length);
	});

	it("test_overlap_semantics_trace_started_before_window", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-01T10:55:00Z" });
		p.generation({ trace: "trace1", at: "2024-12-01T11:30:00Z" });
		const trace = await p.trace({
			trace_id: "trace1",
			window: { from: "2024-12-01T11:00:00Z", to: "2024-12-01T12:00:00Z" },
		});
		expect(trace?.id).toBe("trace1");
	});

	it("test_event_property_filters", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z", properties: { foo: "bar" } });
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z", properties: { foo: "baz" } });
		const foo = (value: string) => [{ type: "event", key: "foo", value, operator: "exact" }];
		expect(
			await p.trace({ trace_id: "trace1", window: DEC_1, filters: foo("bar") }),
		).not.toBeNull();
		expect(
			await p.trace({ trace_id: "trace1", window: DEC_1, filters: foo("baz") }),
		).not.toBeNull();
		expect(await p.trace({ trace_id: "trace1", window: DEC_1, filters: foo("barz") })).toBeNull();
	});

	it("test_person_property_filters", async () => {
		const p = project();
		p.events.push({
			person: "person1",
			event: "$ai_generation",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_trace_id: "trace1" },
			person_properties: { bar: "baz" },
		});
		const bar = (value: string) => [{ type: "person", key: "bar", value, operator: "exact" }];
		expect(
			await p.trace({ trace_id: "trace1", window: DEC_1, filters: bar("baz") }),
		).not.toBeNull();
		expect(await p.trace({ trace_id: "trace1", window: DEC_1, filters: bar("foo") })).toBeNull();
	});

	it("test_model_parameters", async () => {
		const p = project();
		p.generation({
			trace: "trace1",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_model_parameters: { temperature: 0.5 } },
		});
		const trace = await p.trace({ trace_id: "trace1", window: DEC_1 });
		expect(trace?.events[0]?.properties?.$ai_model_parameters).toEqual({ temperature: 0.5 });
	});

	it("test_full_trace", async () => {
		const p = project();
		const input = { messages: [{ role: "user", content: "Foo" }] };
		const output = {
			messages: [
				{ role: "user", content: "Foo" },
				{ role: "assistant", content: "Bar" },
			],
		};
		p.span({ trace: "trace1", name: "runnable", input, output, at: "2024-12-01T00:09:00Z" });
		p.generation({ trace: "trace1", at: "2024-12-01T00:09:30Z" });
		p.generation({ trace: "trace1", at: "2024-12-01T00:10:00Z" });
		p.traceEvent({ trace: "trace1", name: "runnable", input, output, at: "2024-12-01T00:11:00Z" });
		const trace = await p.trace({
			trace_id: "trace1",
			window: { from: "2024-12-01T00:00:00Z", to: "2024-12-01T00:20:00Z" },
		});
		expect(trace?.id).toBe("trace1");
		expect(trace?.name).toBe("runnable");
		expect(trace?.input_state).toEqual(input);
		expect(trace?.output_state).toEqual(output);
		// Should return all events except $ai_trace
		expect(trace?.events).toHaveLength(3);
		expect(trace?.events[0]?.event).toBe("$ai_span");
		expect(trace?.events[0]?.properties?.$ai_trace_id).toBe("trace1");
	});

	it("test_embedding_events_in_trace", async () => {
		const p = project();
		const traceId = "trace_with_embeddings";
		p.traceEvent({
			trace: traceId,
			name: "embedding_test",
			input: { text: "Document to embed" },
			output: { embeddings: "generated" },
			at: "2024-12-01T00:00:00Z",
		});
		p.generation({
			trace: traceId,
			input: "Generate text",
			output: "Generated output",
			at: "2024-12-01T00:01:00Z",
		});
		p.embedding({ trace: traceId, input: "First document to embed", at: "2024-12-01T00:02:00Z" });
		p.embedding({ trace: traceId, input: "Second document to embed", at: "2024-12-01T00:03:00Z" });
		const trace = await p.trace({ trace_id: traceId, window: DEC_1_HOUR });
		expect(trace?.id).toBe(traceId);
		expect(trace?.name).toBe("embedding_test");
		expect(trace?.events).toHaveLength(3);
		const kinds = trace?.events.map((one) => one.event) ?? [];
		expect(kinds).toContain("$ai_generation");
		expect(kinds.filter((kind) => kind === "$ai_embedding")).toHaveLength(2);
		for (const one of trace?.events.filter((event) => event.event === "$ai_embedding") ?? []) {
			expect(one.properties?.$ai_trace_id).toBe(traceId);
			expect(one.properties).toHaveProperty("$ai_input_tokens");
			expect(one.properties).toHaveProperty("$ai_total_cost_usd");
		}
	});

	it("test_removes_duplicate_events", async () => {
		const p = project();
		const traceId = crypto.randomUUID();
		const eventId = crypto.randomUUID();
		p.generation({ trace: traceId, at: "2024-12-01T00:00:00Z", id: eventId });
		p.generation({ trace: traceId, at: "2024-12-01T00:00:00Z", id: eventId });
		p.traceEvent({ trace: traceId, name: "runnable", at: "2024-12-01T00:03:00Z" });
		const trace = await p.trace({ trace_id: traceId, window: DEC_1 });
		expect(trace?.events).toHaveLength(1);
	});

	it("test_deduplicates_ai_events_rows_for_the_same_generation", async () => {
		const p = project();
		const traceId = crypto.randomUUID();
		const generationId = crypto.randomUUID();
		const properties = {
			$ai_trace_id: traceId,
			$ai_parent_id: traceId,
			$ai_latency: 3.9,
			$ai_input_tokens: 582,
			$ai_output_tokens: 353,
			$ai_input_cost_usd: 0.4,
			$ai_output_cost_usd: 0.6,
			$ai_total_cost_usd: 1.0,
			$ai_input: [{ role: "user", content: "Foo" }],
		};
		p.event("$ai_trace", {
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_trace_id: traceId, $ai_trace_name: "runnable" },
		});
		// At-least-once delivery lands one logical generation twice.
		p.event("$ai_generation", { at: "2024-12-01T00:00:00Z", id: generationId, properties });
		p.event("$ai_generation", { at: "2024-12-01T00:00:00Z", id: generationId, properties });
		const trace = await p.trace({ trace_id: traceId, window: DEC_1 });
		expect(trace?.events).toHaveLength(1);
		expect(trace).toMatchObject({
			input_tokens: 582,
			output_tokens: 353,
			total_cost: 1.0,
			total_latency: 3.9,
		});
		expect(trace?.events[0]?.properties?.$ai_input).toEqual([{ role: "user", content: "Foo" }]);
	});

	it("test_sums_distinguish_reported_zero_from_no_report", async () => {
		const p = project();
		const zero = crypto.randomUUID();
		const unpriced = crypto.randomUUID();
		p.generation({
			trace: zero,
			at: "2024-12-01T00:00:00Z",
			properties: {
				$ai_input_tokens: 0,
				$ai_output_tokens: 0,
				$ai_input_cost_usd: 0,
				$ai_output_cost_usd: 0,
				$ai_total_cost_usd: 0,
			},
		});
		p.event("$ai_generation", {
			at: "2024-12-01T00:00:00Z",
			properties: {
				$ai_trace_id: unpriced,
				$ai_latency: 1,
				$ai_input: [{ role: "user", content: "Foo" }],
				$ai_output_choices: [{ role: "assistant", content: "Bar" }],
			},
		});
		expect(await p.trace({ trace_id: zero, window: DEC_1 })).toMatchObject({
			total_cost: 0,
			input_cost: 0,
			input_tokens: 0,
		});
		expect(await p.trace({ trace_id: unpriced, window: DEC_1 })).toMatchObject({
			total_cost: null,
			input_cost: null,
			input_tokens: null,
		});
	});

	it("test_trace_name_from_trace_event", async () => {
		const p = project();
		p.generation({
			trace: "t",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_trace_name: "from_generation_event" },
		});
		p.traceEvent({ trace: "t", name: "from_trace_event", at: "2024-12-01T00:01:00Z" });
		expect((await p.trace({ trace_id: "t", window: DEC_1 }))?.name).toBe("from_trace_event");
	});

	it("test_trace_name_fallback_when_no_trace_events", async () => {
		const p = project();
		p.generation({
			trace: "t",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_trace_name: "fallback_trace_name" },
		});
		expect((await p.trace({ trace_id: "t", window: DEC_1 }))?.name).toBe("fallback_trace_name");
	});

	it("test_trace_name_when_no_names_exist", async () => {
		const p = project();
		p.generation({ trace: "t", at: "2024-12-01T00:00:00Z" });
		p.traceEvent({ trace: "t", name: null, at: "2024-12-01T00:01:00Z" });
		expect((await p.trace({ trace_id: "t", window: DEC_1 }))?.name).toBeNull();
	});

	it("test_trace_name_with_only_generation_events", async () => {
		const p = project();
		p.generation({ trace: "t", at: "2024-12-01T00:00:00Z" });
		p.generation({ trace: "t", at: "2024-12-01T00:01:00Z" });
		expect((await p.trace({ trace_id: "t", window: DEC_1 }))?.name).toBeNull();
	});

	it("test_trace_name_fallback", async () => {
		const p = project();
		p.generation({ trace: "trace1", at: "2024-12-01T00:00:00Z" });
		p.traceEvent({ trace: "trace1", name: "runnable", at: "2024-12-01T00:05:00Z" });
		expect((await p.trace({ trace_id: "trace1", window: DEC_1 }))?.name).toBe("runnable");
		p.generation({ trace: "trace2", at: "2024-12-01T00:00:00Z" });
		p.traceEvent({
			trace: "trace2",
			name: null,
			at: "2024-12-01T00:05:00Z",
			properties: { $ai_trace_name: "bar" },
		});
		expect((await p.trace({ trace_id: "trace2", window: DEC_1 }))?.name).toBe("bar");
	});

	it("test_mixed_type_parent_trace_comparison", async () => {
		const p = project();
		const traceId = "12345";
		p.span({
			trace: traceId,
			spanId: "span1",
			parentId: 12345,
			name: "root_span",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_latency: 5.0, $ai_parent_id: 12345 },
		});
		p.span({
			trace: traceId,
			spanId: "span2",
			parentId: "12345",
			name: "child_span",
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_latency: 3.0, $ai_parent_id: "12345" },
		});
		p.generation({
			trace: traceId,
			at: "2024-12-01T00:02:00Z",
			properties: { $ai_latency: 2.0, $ai_parent_id: traceId },
		});
		const trace = await p.trace({ trace_id: traceId, window: DEC_1_HOUR });
		expect(trace?.id).toBe(traceId);
		expect(trace?.total_latency).toBe(10.0);
		expect(trace?.events).toHaveLength(3);
	});

	it("test_returns_metrics_and_feedback_events", async () => {
		const p = project();
		const traceId = "trace_with_metrics";
		p.generation({ trace: traceId, at: "2024-12-01T00:00:00Z" });
		p.event("$ai_metric", { at: "2024-12-01T00:01:00Z", properties: { $ai_trace_id: traceId } });
		p.event("$ai_feedback", { at: "2024-12-01T00:02:00Z", properties: { $ai_trace_id: traceId } });
		const trace = await p.trace({ trace_id: traceId, window: DEC_1 });
		expect(trace?.events.map((one) => one.event)).toEqual([
			"$ai_generation",
			"$ai_metric",
			"$ai_feedback",
		]);
	});

	it("test_latency_missing_intermediate_levels", async () => {
		const p = project();
		const t = "trace_missing_intermediate";
		p.span({
			trace: t,
			name: "span_a",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_span_id: "span_a", $ai_parent_id: t },
		});
		p.span({
			trace: t,
			name: "span_b",
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_span_id: "span_b", $ai_parent_id: t },
		});
		p.generation({
			trace: t,
			at: "2024-12-01T00:02:00Z",
			properties: { $ai_latency: 100, $ai_parent_id: "span_a" },
		});
		p.generation({
			trace: t,
			at: "2024-12-01T00:03:00Z",
			properties: { $ai_latency: 150, $ai_parent_id: "span_a" },
		});
		p.generation({
			trace: t,
			at: "2024-12-01T00:04:00Z",
			properties: { $ai_latency: 200, $ai_parent_id: "span_b" },
		});
		expect((await p.trace({ trace_id: t, window: DEC_1_HOUR }))?.total_latency).toBe(450.0);
	});

	it("test_latency_no_double_counting_when_parent_has_latency", async () => {
		const p = project();
		const t = "trace_double_count";
		p.span({
			trace: t,
			name: "span_a",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_span_id: "span_a", $ai_parent_id: t, $ai_latency: 250 },
		});
		p.generation({
			trace: t,
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_latency: 100, $ai_parent_id: "span_a" },
		});
		p.generation({
			trace: t,
			at: "2024-12-01T00:02:00Z",
			properties: { $ai_latency: 150, $ai_parent_id: "span_a" },
		});
		p.generation({
			trace: t,
			at: "2024-12-01T00:03:00Z",
			properties: { $ai_latency: 200, $ai_parent_id: t },
		});
		expect((await p.trace({ trace_id: t, window: DEC_1_HOUR }))?.total_latency).toBe(450.0);
	});

	it("test_latency_root_trace_event_reports_wall_clock", async () => {
		const p = project();
		const t = "trace_root_latency";
		p.traceEvent({
			trace: t,
			name: "root-latency-trace",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_latency: 1.806 },
		});
		p.generation({
			trace: t,
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_latency: 0.917, $ai_parent_id: t },
		});
		expect((await p.trace({ trace_id: t, window: DEC_1_HOUR }))?.total_latency).toBe(1.81);
	});

	it("test_latency_no_span_id_automatic_leaves", async () => {
		const p = project();
		const t = "trace_no_span_id";
		p.generation({
			trace: t,
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_latency: 100, $ai_parent_id: t },
		});
		p.generation({
			trace: t,
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_latency: 150, $ai_parent_id: t },
		});
		p.generation({ trace: t, at: "2024-12-01T00:02:00Z", properties: { $ai_latency: 200 } });
		expect((await p.trace({ trace_id: t, window: DEC_1_HOUR }))?.total_latency).toBe(450.0);
	});

	it("test_latency_no_parent_id_root_leaves", async () => {
		const p = project();
		const t = "trace_no_parent_id";
		p.generation({
			trace: t,
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_span_id: "gen_a", $ai_latency: 100 },
		});
		p.generation({
			trace: t,
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_span_id: "gen_b", $ai_latency: 150 },
		});
		expect((await p.trace({ trace_id: t, window: DEC_1_HOUR }))?.total_latency).toBe(250.0);
	});

	it("test_embedding_only_trace_cost_aggregation", async () => {
		const p = project();
		p.embedding({
			trace: "embedding_only_trace",
			input: "First text to embed",
			at: "2024-12-01T00:00:00Z",
		});
		p.embedding({
			trace: "embedding_only_trace",
			input: "Second text to embed",
			at: "2024-12-01T00:01:00Z",
		});
		expect(await p.trace({ trace_id: "embedding_only_trace", window: DEC_1_HOUR })).toMatchObject({
			input_cost: 0.0039,
			total_cost: 0.0039,
			output_cost: null,
			output_tokens: null,
			input_tokens: 39,
		});
	});

	it("test_latency_mixed_span_id_presence", async () => {
		const p = project();
		const t = "trace_mixed_span_id";
		p.span({
			trace: t,
			name: "span_a",
			at: "2024-12-01T00:00:00Z",
			properties: { $ai_span_id: "span_a", $ai_parent_id: t, $ai_latency: 100 },
		});
		p.generation({
			trace: t,
			at: "2024-12-01T00:01:00Z",
			properties: { $ai_latency: 50, $ai_parent_id: "span_a" },
		});
		p.generation({
			trace: t,
			at: "2024-12-01T00:02:00Z",
			properties: { $ai_latency: 200, $ai_parent_id: t },
		});
		expect((await p.trace({ trace_id: t, window: DEC_1_HOUR }))?.total_latency).toBe(300.0);
	});
});

describe.skipIf(!hasDuckDb())("test_session_query_runner.py, as `ai_traces`", () => {
	const session = (id: string) => ({ ai_session_id: id, events: "all" });

	it("test_reads_complete_trace_when_only_root_has_session_id", async () => {
		const p = project();
		p.event("$ai_trace", {
			at: "2025-01-15T00:00:00Z",
			properties: {
				$ai_session_id: "session-ai-events",
				$ai_trace_id: "trace-ai-events",
				$ai_span_id: "turn-root",
				$ai_span_name: "ai.eve.turn",
				$ai_framework: "eve",
				$ai_latency: 3,
			},
		});
		p.event("$ai_generation", {
			at: "2025-01-15T00:01:00Z",
			properties: {
				$ai_trace_id: "trace-ai-events",
				$ai_span_id: "generation-child",
				$ai_parent_id: "turn-root",
				$ai_latency: 1,
				$ai_input: [{ role: "user", content: "hello" }],
				$ai_output_choices: [{ role: "assistant", content: "hi" }],
				$ai_input_tokens: 5,
				$ai_output_tokens: 2,
				$ai_total_cost_usd: 0.01,
			},
		});
		p.event("$ai_span", {
			at: "2025-01-15T00:02:00Z",
			properties: {
				$ai_trace_id: "trace-ai-events",
				$ai_span_id: "tool-child",
				$ai_parent_id: "generation-child",
				$ai_span_name: "search",
				$ai_latency: 0.5,
			},
		});
		const { traces } = await p.traces(session("session-ai-events"));
		expect(traces).toHaveLength(1);
		const [trace] = traces;
		expect(trace?.id).toBe("trace-ai-events");
		expect(trace?.ai_session_id).toBe("session-ai-events");
		expect(trace?.events.map((one) => one.event)).toEqual(["$ai_generation", "$ai_span"]);
		expect(trace?.events[0]?.properties?.$ai_input).toEqual([{ role: "user", content: "hello" }]);
		expect(trace?.events[1]?.properties?.$ai_span_name).toBe("search");
		expect(trace).toMatchObject({ input_tokens: 5, output_tokens: 2, total_latency: 3 });
		expect(trace?.total_cost).toBeCloseTo(0.01);
	});

	it("test_sums_distinguish_reported_zero_from_no_report", async () => {
		const p = project();
		p.event("$ai_generation", {
			at: "2025-01-15T00:00:00Z",
			properties: {
				$ai_session_id: "session-zero",
				$ai_trace_id: "trace_zero",
				$ai_latency: 1,
				$ai_input_tokens: 0,
				$ai_output_tokens: 0,
				$ai_input_cost_usd: 0,
				$ai_output_cost_usd: 0,
				$ai_total_cost_usd: 0,
			},
		});
		p.event("$ai_generation", {
			at: "2025-01-15T00:01:00Z",
			properties: {
				$ai_session_id: "session-zero",
				$ai_trace_id: "trace_unpriced",
				$ai_latency: 1,
			},
		});
		const byId = new Map(
			(await p.traces(session("session-zero"))).traces.map((one) => [one.id, one]),
		);
		expect(byId.get("trace_zero")).toMatchObject({ total_cost: 0, input_cost: 0, input_tokens: 0 });
		expect(byId.get("trace_unpriced")).toMatchObject({
			total_cost: null,
			input_cost: null,
			input_tokens: null,
		});
	});

	it("test_root_trace_latency_is_not_summed_with_its_children", async () => {
		const p = project();
		p.event("$ai_trace", {
			at: "2025-01-15T00:00:00Z",
			properties: {
				$ai_session_id: "session-root-latency",
				$ai_trace_id: "trace-root-latency",
				$ai_latency: 1.806,
			},
		});
		p.event("$ai_generation", {
			at: "2025-01-15T00:01:00Z",
			properties: {
				$ai_trace_id: "trace-root-latency",
				$ai_parent_id: "trace-root-latency",
				$ai_latency: 0.917,
			},
		});
		const { traces } = await p.traces(session("session-root-latency"));
		expect(traces).toHaveLength(1);
		expect(traces[0]?.total_latency).toBe(1.81);
	});

	it("test_paginates_session_traces: by cursor", async () => {
		const p = project();
		p.event("$ai_generation", {
			at: "2025-01-15T00:00:00Z",
			properties: {
				$ai_session_id: "session-paginated",
				$ai_trace_id: "trace-older",
				$ai_latency: 1,
			},
		});
		p.event("$ai_generation", {
			at: "2025-01-15T00:01:00Z",
			properties: {
				$ai_session_id: "session-paginated",
				$ai_trace_id: "trace-newer",
				$ai_latency: 1,
			},
		});
		const first = await p.traces({ ...session("session-paginated"), limit: 1 });
		expect(first.traces.map((one) => one.id)).toEqual(["trace-newer"]);
		expect(first.next_cursor).not.toBeNull();
		const second = await p.traces({
			...session("session-paginated"),
			limit: 1,
			cursor: first.next_cursor,
		});
		expect(second.traces.map((one) => one.id)).toEqual(["trace-older"]);
		expect(second.next_cursor).toBeNull();
	});
});

/** A page of `ai_sessions`, PostHog's `get_sessions_query` ordered by `last_seen` descending. */
type SessionRow = {
	ai_session_id: string;
	distinct_id: string | null;
	traces: number;
	spans: number;
	generations: number;
	embeddings: number;
	errors: number;
	tools: string[];
	total_cost: number | null;
	total_latency: number;
	first_seen: string;
	last_seen: string;
};

describe.skipIf(!hasDuckDb())("test_sessions_aggregation.py, as `ai_sessions`", () => {
	interface Made2 {
		trace: string;
		session?: string;
		person?: string;
		latency?: number;
		cost?: number;
		isError?: boolean;
		toolsCalled?: string | null;
		at: string;
	}
	function sessionsProject() {
		const p = project();
		const add = (event: string, made: Made2) =>
			p.events.push({
				person: made.person ?? "test-user",
				event,
				at: made.at,
				properties: {
					$ai_trace_id: made.trace,
					...(made.session === undefined ? {} : { $ai_session_id: made.session }),
					...(made.latency === undefined ? {} : { $ai_latency: made.latency }),
					...(made.cost === undefined ? {} : { $ai_total_cost_usd: made.cost }),
					...(made.isError ? { $ai_is_error: "true" } : {}),
					...(made.toolsCalled === undefined || made.toolsCalled === null
						? {}
						: { $ai_tools_called: made.toolsCalled }),
					...(event === "$ai_span" ? { $ai_span_id: crypto.randomUUID() } : {}),
				},
			});
		const sessions = async () =>
			((await p.answered({ kind: "ai_sessions" })) as { sessions: SessionRow[] }).sessions;
		return {
			events: p.events,
			trace: (made: Made2) => add("$ai_trace", made),
			generation: (made: Made2) => add("$ai_generation", made),
			span: (made: Made2) => add("$ai_span", made),
			embedding: (made: Made2) => add("$ai_embedding", made),
			sessions,
		};
	}
	const find = (rows: SessionRow[], id: string) => rows.find((row) => row.ai_session_id === id);

	it("test_session_aggregates_all_event_types", async () => {
		const s = sessionsProject();
		s.trace({ trace: "trace-1", session: "session-1", latency: 5.0, at: "2025-01-15T00:00:00Z" });
		s.generation({ trace: "trace-1", cost: 0.4, latency: 3.0, at: "2025-01-15T00:01:00Z" });
		s.span({ trace: "trace-1", latency: 1.0, at: "2025-01-15T00:02:00Z" });
		s.trace({ trace: "trace-2", session: "session-1", latency: 3.0, at: "2025-01-15T01:00:00Z" });
		s.generation({ trace: "trace-2", cost: 0.3, latency: 2.0, at: "2025-01-15T01:01:00Z" });
		s.embedding({ trace: "trace-2", cost: 0.1, latency: 0.5, at: "2025-01-15T01:02:00Z" });
		const rows = await s.sessions();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			ai_session_id: "session-1",
			traces: 2,
			spans: 1,
			generations: 2,
			embeddings: 1,
			errors: 0,
			total_cost: 0.8,
			total_latency: 8.0,
		});
	});

	it("counts an event stored twice once: this API's own", async () => {
		const s = sessionsProject();
		s.trace({ trace: "trace-1", session: "session-1", latency: 5.0, at: "2025-01-15T00:00:00Z" });
		const twice = {
			trace: "trace-1",
			cost: 0.4,
			latency: 3.0,
			isError: true,
			at: "2025-01-15T00:01:00Z",
		};
		s.generation(twice);
		s.generation(twice);
		for (const copy of s.events.slice(-2)) copy.id = "twice";
		const rows = await s.sessions();
		expect(rows[0]).toMatchObject({ generations: 1, errors: 1, total_cost: 0.4 });
	});

	it("test_session_aggregates_multiple_sessions", async () => {
		const s = sessionsProject();
		s.trace({ trace: "trace-1", session: "session-1", latency: 2.0, at: "2025-01-15T00:00:00Z" });
		s.generation({ trace: "trace-1", cost: 0.5, at: "2025-01-15T00:01:00Z" });
		s.trace({ trace: "trace-2", session: "session-2", latency: 4.0, at: "2025-01-15T01:00:00Z" });
		s.generation({ trace: "trace-2", cost: 0.2, at: "2025-01-15T01:01:00Z" });
		s.generation({ trace: "trace-2", cost: 0.3, at: "2025-01-15T01:02:00Z" });
		const rows = await s.sessions();
		expect(rows).toHaveLength(2);
		expect(find(rows, "session-1")).toMatchObject({ traces: 1, generations: 1, total_cost: 0.5 });
		expect(find(rows, "session-2")).toMatchObject({ traces: 1, generations: 2, total_cost: 0.5 });
	});

	it("test_traces_without_session_excluded", async () => {
		const s = sessionsProject();
		s.trace({
			trace: "trace-with-session",
			session: "session-1",
			latency: 2.0,
			at: "2025-01-15T00:00:00Z",
		});
		s.generation({ trace: "trace-with-session", cost: 0.5, at: "2025-01-15T00:01:00Z" });
		s.trace({ trace: "trace-no-session", latency: 1.0, at: "2025-01-15T01:00:00Z" });
		s.generation({ trace: "trace-no-session", cost: 0.9, at: "2025-01-15T01:01:00Z" });
		const rows = await s.sessions();
		expect(rows.map((row) => [row.ai_session_id, row.total_cost])).toEqual([["session-1", 0.5]]);
	});

	it("test_session_counts_errors", async () => {
		const s = sessionsProject();
		s.trace({ trace: "trace-1", session: "session-1", isError: true, at: "2025-01-15T00:00:00Z" });
		s.generation({ trace: "trace-1", cost: 0.1, isError: true, at: "2025-01-15T00:01:00Z" });
		s.generation({ trace: "trace-1", cost: 0.2, at: "2025-01-15T00:02:00Z" });
		const rows = await s.sessions();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ errors: 2, generations: 2, total_cost: 0.3 });
	});

	it("test_latency_falls_back_to_children_when_trace_has_no_latency", async () => {
		const s = sessionsProject();
		s.trace({ trace: "trace-1", session: "session-1", at: "2025-01-15T00:00:00Z" });
		s.generation({ trace: "trace-1", latency: 2.5, at: "2025-01-15T00:01:00Z" });
		s.span({ trace: "trace-1", latency: 1.5, at: "2025-01-15T00:02:00Z" });
		const rows = await s.sessions();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.total_latency).toBe(4.0);
	});

	it("test_generation_only_traces_included_in_session", async () => {
		const s = sessionsProject();
		s.generation({
			trace: "gen-only-trace",
			session: "session-gen",
			cost: 0.5,
			latency: 2.0,
			at: "2025-01-15T00:00:00Z",
		});
		s.generation({
			trace: "gen-only-trace",
			session: "session-gen",
			cost: 0.3,
			latency: 1.0,
			at: "2025-01-15T00:01:00Z",
		});
		const rows = await s.sessions();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			ai_session_id: "session-gen",
			traces: 1,
			generations: 2,
			total_cost: 0.8,
			total_latency: 3.0,
		});
	});

	it("test_session_surfaces_first_trace_distinct_id", async () => {
		const s = sessionsProject();
		s.generation({
			trace: "trace-early",
			session: "session-1",
			person: "early-user",
			cost: 0.1,
			at: "2025-01-15T00:00:00Z",
		});
		s.generation({
			trace: "trace-late",
			session: "session-1",
			person: "late-user",
			cost: 0.1,
			at: "2025-01-15T05:00:00Z",
		});
		const rows = await s.sessions();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.distinct_id).toBe(did("early-user"));
	});

	it.each<[string, Array<string | null>, string[]]>([
		[
			"dedupes within and across generations",
			["search,search,read_taxonomy", "execute_sql,search", null],
			["execute_sql", "read_taxonomy", "search"],
		],
		["no tools returns empty list", [null], []],
	])("test_session_tools_aggregation: %s", async (_name, toolsPerGeneration, expected) => {
		const s = sessionsProject();
		toolsPerGeneration.forEach((toolsCalled, index) =>
			s.generation({
				trace: `trace-${index}`,
				session: "session-1",
				toolsCalled,
				at: `2025-01-15T${String(index).padStart(2, "0")}:00:00Z`,
			}),
		);
		const rows = await s.sessions();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.tools).toEqual(expected);
	});

	it("test_mixed_traces_with_and_without_trace_event", async () => {
		const s = sessionsProject();
		s.trace({
			trace: "trace-with-parent",
			session: "session-mix",
			latency: 5.0,
			at: "2025-01-15T00:00:00Z",
		});
		s.generation({ trace: "trace-with-parent", cost: 0.4, at: "2025-01-15T00:01:00Z" });
		s.generation({
			trace: "trace-orphan",
			session: "session-mix",
			cost: 0.2,
			latency: 1.5,
			at: "2025-01-15T01:00:00Z",
		});
		const rows = await s.sessions();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			ai_session_id: "session-mix",
			traces: 2,
			generations: 2,
			total_cost: 0.6,
			total_latency: 6.5,
		});
	});
});

describe.skipIf(!hasDuckDb())("PostHog's trace redesign, as `ai_trace`", () => {
	const T0 = "2026-09-01T10:00:00Z";
	const now = "2026-09-08T00:00:00Z";

	it("test_facade_api.py: test_missing_trace_raises_not_found, as `{trace: null}`", async () => {
		const p = project();
		p.generation({ trace: "trace-1", at: T0 });
		expect(await p.trace({ trace_id: "missing" }, now)).toBeNull();
	});

	it("test_facade_api.py: test_root_node_is_the_trace_and_nodes_keep_event_uuids", async () => {
		const p = project();
		p.events.push(
			{
				person: "user-1",
				event: "$ai_span",
				at: T0,
				id: "span-uuid",
				properties: { $ai_trace_id: "trace-1", $ai_span_id: "span", $ai_parent_id: "trace-1" },
			},
			{
				person: "user-1",
				event: "$ai_generation",
				at: T0,
				id: "gen-uuid",
				properties: { $ai_trace_id: "trace-1", $ai_parent_id: "span" },
			},
		);
		const trace = await p.trace({ trace_id: "trace-1" }, now);
		// The trace's own fields are the answer's; its tree is its roots (§5.34).
		expect(trace?.name).toBeNull();
		expect(
			trace?.tree.map((node) => [node.uuid, node.children.map((child) => child.uuid)]),
		).toEqual([["span-uuid", ["gen-uuid"]]]);
		expect(trace?.timeline.map((row) => row.uuid)).toEqual(["span-uuid", "gen-uuid"]);
	});

	it.each([
		["malformed timestamp hint", "yesterday"],
		["timestamp hint at the end of time", "9999-12-31T23:59:59Z"],
		["timestamp hint at the start of time", "0001-01-01T00:00:00Z"],
	])("test_trace_views.py: test_rejects_a_malformed_request: %s", async (_name, at) => {
		const p = project();
		p.generation({ trace: "trace-1", at: T0 });
		const answer = await p.ask({ kind: "ai_trace", trace_id: "trace-1", at }, now);
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("at");
	});

	it.each([
		["plain id", "trace-1"],
		["id with a dot", "run.42"],
		["id with a slash", "a/b"],
	])("test_trace_views.py: test_returns_the_trace: %s", async (_name, traceId) => {
		const p = project();
		p.events.push({
			person: "user-1",
			event: "$ai_generation",
			at: T0,
			id: "00000000-0000-0000-0000-000000000001",
			properties: { $ai_trace_id: traceId, $ai_parent_id: traceId, $ai_input_tokens: 3 },
		});
		const trace = await p.trace({ trace_id: traceId }, now);
		expect(trace?.id).toBe(traceId);
		expect(trace?.tree[0]?.uuid).toBe("00000000-0000-0000-0000-000000000001");
		expect(trace?.input_tokens).toBe(3);
		expect(trace?.thread).toBe("00000000-0000-0000-0000-000000000001");
	});

	it("test_trace_queries.py: test_reads_every_event_once_and_only_this_trace", async () => {
		const p = project();
		const uuids = Array.from(
			{ length: 150 },
			(_, index) => `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
		);
		const span = (uuid: string, properties: Json, trace = "trace-1"): Made => ({
			person: "user-1",
			event: "$ai_span",
			at: T0,
			id: uuid,
			properties: { $ai_trace_id: trace, ...properties },
		});
		const failed = span(uuids[0] as string, { $ai_latency: 1.0, $ai_error: { message: "boom" } });
		p.events.push(
			failed,
			...uuids.slice(1).map((uuid) => span(uuid, { $ai_latency: 1.0 })),
			failed,
			span("00000000-0000-0000-0001-000000000000", {}, "other"),
		);
		const trace = await p.trace({ trace_id: "trace-1" }, now);
		expect(trace?.events.map((one) => one.uuid).sort()).toEqual(uuids);
		expect(trace?.error_count).toBe(1);
		const failing = trace?.timeline.filter((row) => (row as { has_error?: boolean }).has_error);
		expect(failing?.map((row) => row.uuid)).toEqual([uuids[0]]);
	});

	it("test_trace_queries.py: test_ingested_error_and_token_values_read_like_the_legacy_view", async () => {
		const p = project();
		const one = "00000000-0000-0000-0000-000000000001";
		const two = "00000000-0000-0000-0000-000000000002";
		p.events.push(
			{
				person: "user-1",
				event: "$ai_span",
				at: T0,
				id: one,
				properties: { $ai_trace_id: "trace-1", $ai_error: "", $ai_input_tokens: { total: 7 } },
			},
			{
				person: "user-1",
				event: "$ai_span",
				at: T0,
				id: two,
				properties: {
					$ai_trace_id: "trace-1",
					$ai_error: { message: "boom" },
					$ai_input_tokens: 3,
				},
			},
		);
		const trace = await p.trace({ trace_id: "trace-1" }, now);
		// Each event's own call: a leaf's stats.
		const nodes = (trace?.tree ?? []).map((node) => [
			node.uuid,
			node.has_error,
			node.stats.input_tokens,
		]);
		expect(nodes.sort()).toEqual([
			[one, false, 7],
			[two, true, 3],
		]);
	});

	it("test_trace_queries.py: test_hint_bounds_the_fallback_window", async () => {
		const p = project();
		p.events.push({
			person: "user-1",
			event: "$ai_span",
			at: T0,
			properties: { $ai_trace_id: "trace-1" },
		});
		const late = new Date(Date.parse(T0) + 11 * 60_000).toISOString();
		expect(await p.trace({ trace_id: "trace-1", at: late }, now)).toBeNull();
	});

	it("test_trace_queries.py: test_person_comes_from_the_trace_event_distinct_id", async () => {
		const p = project();
		p.events.push(
			{ person: "user-2", event: "$ai_span", at: T0, properties: { $ai_trace_id: "trace-1" } },
			{
				person: "user-1",
				event: "$ai_trace",
				at: new Date(Date.parse(T0) + 1000).toISOString(),
				properties: { $ai_trace_id: "trace-1" },
			},
		);
		const trace = await p.trace({ trace_id: "trace-1" }, now);
		expect([trace?.distinct_id, trace?.person_id]).toEqual([did("user-1"), pid("user-1")]);
	});
});

// ---------------------------------------------------------------------------
// This API's own: what PostHog's tests do not hold.

describe.skipIf(!hasDuckDb())("ai_traces, this API's own", () => {
	it('leaves the conversation out with `detail: "summary"`, and lists every event or none', async () => {
		const p = project();
		p.traceEvent({
			trace: "t",
			name: "chat",
			input: { q: 1 },
			output: { a: 2 },
			at: "2025-01-15T00:00:00Z",
		});
		p.generation({
			trace: "t",
			at: "2025-01-15T00:01:00Z",
			input: "Hello",
			properties: { $ai_parent_id: "t", $ai_model: "gpt-4o" },
		});
		const full = (await p.traces()).traces[0];
		expect(full?.events[0]?.properties).toHaveProperty("$ai_input");
		expect(full?.input_state).toEqual({ q: 1 });
		expect(full?.preview).toEqual({ input: '{"q":1}', output: '{"a":2}' });
		const summary = (await p.traces({ detail: "summary" })).traces[0];
		expect(summary?.events[0]?.properties).not.toHaveProperty("$ai_input");
		expect(summary?.events[0]?.properties).not.toHaveProperty("$ai_output_choices");
		expect(summary?.events[0]?.properties?.$ai_model).toBe("gpt-4o");
		expect([summary?.input_state, summary?.output_state, summary?.preview]).toEqual([
			null,
			null,
			null,
		]);
		expect((await p.traces({ events: "all" })).traces[0]?.events.map((one) => one.event)).toEqual([
			"$ai_generation",
		]);
		expect((await p.traces({ events: "none" })).traces[0]?.events).toEqual([]);
	});

	it("previews the latest generation where no trace event has states", async () => {
		const p = project();
		p.generation({ trace: "t", input: "first", output: "one", at: "2025-01-15T00:00:00Z" });
		p.generation({ trace: "t", input: "second", output: "two", at: "2025-01-15T00:01:00Z" });
		expect((await p.traces()).traces[0]?.preview).toEqual({
			input: '[{"role":"user","content":"second"}]',
			output: '[{"role":"assistant","content":"two"}]',
		});
	});

	it("sorts its tools, takes the first session id, and counts errors by the redesign's rule", async () => {
		const p = project();
		p.generation({
			trace: "t",
			at: "2025-01-15T00:00:00Z",
			properties: { $ai_tools_called: "search,lookup", $ai_error: "" },
		});
		p.generation({
			trace: "t",
			at: "2025-01-15T00:01:00Z",
			properties: { $ai_tools_called: "answer", $ai_session_id: "s-1", $ai_error: false },
		});
		p.event("$ai_span", {
			at: "2025-01-15T00:02:00Z",
			properties: { $ai_trace_id: "t", $ai_session_id: "s-2", $ai_is_error: true },
		});
		const [trace] = (await p.traces()).traces;
		expect(trace?.tools).toEqual(["answer", "lookup", "search"]);
		expect(trace?.ai_session_id).toBe("s-1");
		expect(trace?.error_count).toBe(1);
	});

	it("reads 10 minutes before the window, and lists no trace that ends before it", async () => {
		const p = project();
		p.generation({ trace: "before", at: "2024-12-01T10:52:00Z" });
		p.generation({ trace: "before", at: "2024-12-01T10:58:00Z" });
		p.generation({ trace: "across", at: "2024-12-01T10:55:00Z" });
		p.generation({ trace: "across", at: "2024-12-01T11:05:00Z" });
		expect(
			await p.ids({ window: { from: "2024-12-01T11:00:00Z", to: "2024-12-01T12:00:00Z" } }),
		).toEqual(["across"]);
	});

	it("lists a session's traces only, and answers no trace whose events are all before the window", async () => {
		const p = project();
		p.generation({
			trace: "in",
			at: "2025-01-15T00:00:00Z",
			properties: { $ai_session_id: "s-1" },
		});
		p.generation({
			trace: "out",
			at: "2025-01-15T00:01:00Z",
			properties: { $ai_session_id: "s-2" },
		});
		expect(await p.ids({ ai_session_id: "s-1" })).toEqual(["in"]);
		// Read from 10 minutes before the window, and answered when an event falls inside it.
		const window = { from: "2025-01-15T00:05:00Z", to: "2025-01-15T01:00:00Z" };
		expect(await p.trace({ trace_id: "in", window })).toBeNull();
		expect(
			await p.trace({ trace_id: "in", window: { ...window, from: "2025-01-15T00:00:00Z" } }),
		).not.toBeNull();
	});

	it("refuses a cursor made for another question, and PostHog's fields it does not take", async () => {
		const p = project();
		p.generation({ trace: "a", at: "2025-01-15T00:00:00Z" });
		p.generation({ trace: "b", at: "2025-01-15T01:00:00Z" });
		const { next_cursor } = await p.traces({ limit: 1 });
		const other = await p.ask({ kind: "ai_traces", limit: 1, search: "x", cursor: next_cursor });
		expect([other.status, other.body.attr]).toEqual([400, "cursor"]);
		for (const field of ["includeSentiment", "randomOrder", "filterSupportTraces"]) {
			const refused = await p.ask({ kind: "ai_traces", [field]: true });
			expect([refused.status, refused.body.attr]).toEqual([400, field]);
		}
	});

	it("prices both reads on a dry run, and refuses them over their budget together", async () => {
		const p = project();
		p.generation({ trace: "t", at: "2025-01-15T00:00:00Z" });
		// Every table one file, as API.md §3.9's tests have it.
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
		const tableFiles = async () => files;
		const dry = await p.ask({ kind: "ai_traces", dry_run: true }, NOW, undefined, { tableFiles });
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		expect(dry.body.results).toBeNull();
		const meta = dry.body.meta as { estimate: { bytes: number }; sql: string };
		expect(meta.sql.split(";\n")).toHaveLength(2);
		// Both read `properties` whole: the estimate is two reads of it at least.
		expect(meta.estimate.bytes).toBeGreaterThan(2 * 30_000_000);
		const over = await p.ask({ kind: "ai_traces", max_bytes: 40_000_000 }, NOW, undefined, {
			tableFiles,
		});
		expect(over.status).toBe(422);
		expect(over.body).toMatchObject({ code: "over_budget", attr: "max_bytes" });
	});

	it("needs `llm_analytics:read`", async () => {
		const tokens = new MemoryTokenStore();
		const call = async (path: string, token: string, body?: Json) => {
			const response = await handleApi(
				new Request(`https://example.com${path}`, {
					method: "POST",
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
				ENV,
				{ tokens, now: () => Date.parse(NOW), engine: { run: async () => ({ rows: [] }) } },
			);
			return { status: response?.status, body: (await response?.json()) as Json };
		};
		const issued = async (scopes: string[]) =>
			(await call("/v0/tokens", ADMIN, { label: "t", scopes })).body.token as string;
		const reader = await issued(["query:read", "event:read"]);
		for (const kind of ["ai_traces", "ai_sessions", "ai_users"]) {
			const refused = await call("/v0/query", reader, { kind });
			expect(refused.status).toBe(403);
			expect((refused.body.extra as Json).scope).toBe("llm_analytics:read");
		}
		const allowed = await issued(["llm_analytics:read"]);
		expect((await call("/v0/query", allowed, { kind: "ai_traces" })).status).toBe(200);
		expect((await call("/v0/query", allowed, { kind: "ai_trace", trace_id: "t" })).status).toBe(
			200,
		);
	});
});

describe("ai_traces' page, past what one answer holds", () => {
	it("ends at a trace's end, with its cursor from there, and answers a trace alone that passes it without its later events' properties", async () => {
		// 12 MB of properties an event: two traces fit, a third would pass 32 MB.
		const big = JSON.stringify({ $ai_input: "x".repeat(12 * 1024 * 1024) });
		expect(3 * big.length).toBeGreaterThan(ANSWER_BUDGET_BYTES);
		const row = (trace: string, uuid: string, at: string) => ({
			uuid,
			event: "$ai_generation",
			timestamp: at,
			distinct_id: "d",
			person_id: "p",
			trace_id: trace,
			parent_id: trace,
			properties: big,
		});
		const page = [
			{ trace_id: "c", first_at: "2025-01-15 03:00:00", last_at: "2025-01-15 03:00:00" },
			{ trace_id: "b", first_at: "2025-01-15 02:00:00", last_at: "2025-01-15 02:00:00" },
			{ trace_id: "a", first_at: "2025-01-15 01:00:00", last_at: "2025-01-15 01:00:00" },
		];
		const engine: QueryEngine = {
			run: async (plan: QueryPlan) =>
				plan.sql.includes("first_at")
					? { rows: page }
					: {
							rows: [
								row("c", "u1", "2025-01-15 03:00:00"),
								row("b", "u2", "2025-01-15 02:00:00"),
								row("a", "u3", "2025-01-15 01:00:00"),
							],
						},
		};
		const ask = async (question: Json) => {
			const response = await handleApi(
				new Request("https://example.com/v0/query", {
					method: "POST",
					headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
					body: JSON.stringify(question),
				}),
				ENV,
				{ tokens: new MemoryTokenStore(), now: () => Date.parse(NOW), engine },
			);
			return (await response?.json()) as {
				results: { traces: TraceJson[]; next_cursor: string | null };
			};
		};
		const answer = await ask({ kind: "ai_traces" });
		expect(answer.results.traces.map((trace) => trace.id)).toEqual(["c", "b"]);
		expect(answer.results.next_cursor).not.toBeNull();
	});
});

describe.skipIf(!hasDuckDb())("ai_users, this API's own: PostHog's users view has no tests", () => {
	type UserRow = {
		distinct_id: string;
		person_id: string | null;
		traces: number;
		generations: number;
		errors: number;
		total_cost: number | null;
		first_seen: string;
		last_seen: string;
	};
	function usersProject() {
		const p = project();
		const generation = (person: string, at: string, properties: Json) =>
			p.events.push({ person, event: "$ai_generation", at, properties });
		generation("ann", "2025-01-15T00:00:00Z", { $ai_trace_id: "t1", $ai_total_cost_usd: 0.25 });
		generation("ann", "2025-01-15T01:00:00Z", {
			$ai_trace_id: "t1",
			$ai_total_cost_usd: 0.25,
			$ai_is_error: true,
		});
		generation("ann", "2025-01-15T02:00:00Z", { $ai_trace_id: "t2", $ai_error: "" });
		generation("ann", "2025-01-15T02:30:00Z", { $ai_trace_id: "" });
		// Stored twice, as Pipelines may: counted once.
		for (let copy = 0; copy < 2; copy++) {
			p.events.push({
				person: "bob",
				event: "$ai_generation",
				at: "2025-01-15T03:00:00Z",
				id: "twice",
				properties: { $ai_trace_id: "t3", $ai_error: { message: "boom" } },
			});
		}
		generation("cat", "2025-01-15T00:30:00Z", { $ai_trace_id: "t4", $ai_total_cost_usd: 0.00004 });
		// Not a generation: not counted.
		p.events.push({
			person: "dan",
			event: "$ai_span",
			at: "2025-01-15T04:00:00Z",
			properties: { $ai_trace_id: "t5" },
		});
		const users = async (question: Json = {}) =>
			(await p.answered({ kind: "ai_users", ...question })) as {
				users: UserRow[];
				next_cursor: string | null;
			};
		return { users };
	}

	it("counts each distinct id's traces, generations, errors and cost, newest last seen first", async () => {
		const { users } = usersProject();
		expect((await users()).users).toEqual([
			{
				distinct_id: did("bob"),
				person_id: pid("bob"),
				traces: 1,
				generations: 1,
				errors: 1,
				total_cost: null,
				first_seen: "2025-01-15T03:00:00Z",
				last_seen: "2025-01-15T03:00:00Z",
			},
			{
				distinct_id: did("ann"),
				person_id: pid("ann"),
				traces: 2,
				generations: 4,
				errors: 1,
				total_cost: 0.5,
				first_seen: "2025-01-15T00:00:00Z",
				last_seen: "2025-01-15T02:30:00Z",
			},
			{
				distinct_id: did("cat"),
				person_id: pid("cat"),
				traces: 1,
				generations: 1,
				errors: 0,
				total_cost: 0,
				first_seen: "2025-01-15T00:30:00Z",
				last_seen: "2025-01-15T00:30:00Z",
			},
		]);
	});

	it("sorts by any column, ties by distinct id, an unknown cost below every other", async () => {
		const { users } = usersProject();
		const order = async (order_by: string, order: string) =>
			(await users({ order_by, order })).users.map((user) => user.distinct_id);
		// Ties go the order's way, as every list's do.
		expect(await order("generations", "desc")).toEqual([did("ann"), did("cat"), did("bob")]);
		expect(await order("traces", "asc")).toEqual([did("bob"), did("cat"), did("ann")]);
		expect(await order("total_cost", "desc")).toEqual([did("ann"), did("cat"), did("bob")]);
		expect(await order("first_seen", "asc")).toEqual([did("ann"), did("cat"), did("bob")]);
	});

	it("pages by cursor, an unknown cost on the page after every known one", async () => {
		const { users } = usersProject();
		const costly = await users({ limit: 2, order_by: "total_cost" });
		expect(costly.users.map((user) => user.distinct_id)).toEqual([did("ann"), did("cat")]);
		const rest = await users({ limit: 2, order_by: "total_cost", cursor: costly.next_cursor });
		expect(rest.users.map((user) => user.distinct_id)).toEqual([did("bob")]);
		const first = await users({ limit: 2, order_by: "errors" });
		expect(first.users.map((user) => user.distinct_id)).toEqual([did("bob"), did("ann")]);
		const second = await users({ limit: 2, order_by: "errors", cursor: first.next_cursor });
		expect(second.users.map((user) => user.distinct_id)).toEqual([did("cat")]);
		expect(second.next_cursor).toBeNull();
	});
});
