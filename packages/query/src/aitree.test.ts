/**
 * PostHog's trace redesign's rules, held to its tests (API.md §5.34): ported
 * from PostHog (MIT, (c) PostHog Inc.), commit
 * 938cae8f0d403267592e654158ea34577669c714, case by case, each named as
 * PostHog names it, from products/ai_observability/backend/tests/logic/
 * traces/: `test_tree.py`, `test_trace.py`, `test_event.py`,
 * `test_person.py`, `test_timeline.py`, and `test_trace_queries.py`'s
 * `test_is_truthy_json`. Rows are its `rows.py`'s `make_row`, times in
 * epoch milliseconds.
 *
 * Not ported: `test_person_label` (4 cases). PostHog's trace answers a
 * person's label, read from the persons table; this API answers the
 * person's id, whose properties are `GET /v0/persons/{id}`.
 */

import { describe, expect, it } from "vitest";
import {
	AiTrace,
	type AiRow,
	buildTree,
	isTruthyJson,
	latencyMs,
	pickUserVisibleGeneration,
	rolledUp,
	Rollups,
	timelineOf,
	TraceEvent,
	traceDistinctId,
	type TreeNode,
	type Usage,
} from "./aitree.ts";

const T0 = Date.UTC(2026, 8, 1, 10, 0, 0);
const SECOND = 1000;

/** `rows.py`'s `make_row`, with what the list adds left empty. */
function makeRow(overrides: Partial<AiRow> = {}): AiRow {
	return {
		uuid: "event-1",
		event: "$ai_span",
		timestamp: T0,
		distinct_id: "user-1",
		person_id: null,
		session_id: null,
		parent_id: "trace-1",
		span_id: null,
		generation_id: null,
		span_name: null,
		trace_name: null,
		model: null,
		provider: null,
		input_tokens: null,
		output_tokens: null,
		cache_read_input_tokens: null,
		cache_creation_input_tokens: null,
		input_cost_usd: null,
		output_cost_usd: null,
		request_cost_usd: null,
		web_search_cost_usd: null,
		total_cost_usd: null,
		latency: null,
		is_error: false,
		error_is_truthy: false,
		ingestion_source: null,
		tools_called: null,
		...overrides,
	};
}

const usage = (given: Partial<Usage>): Usage => ({
	cost_usd: null,
	latency_s: null,
	input_tokens: null,
	output_tokens: null,
	cache_read_tokens: null,
	cache_write_tokens: null,
	...given,
});

const events = (...rows: Array<Partial<AiRow>>) =>
	rows.map((row) => new TraceEvent(makeRow(row), "trace-1"));

type Shape = Array<[string, Shape]>;
const shape = (nodes: readonly TreeNode[]): Shape =>
	nodes.map((node) => [node.event.id, shape(node.children)]);
const ids = (nodes: readonly TreeNode[]): string[] =>
	nodes.flatMap((node) => [node.event.id, ...ids(node.children)]);

describe("test_tree.py", () => {
	it("test_nests_by_parent_and_orders_siblings_by_operation_start", () => {
		const tree = buildTree(
			events(
				{ uuid: "late", span_id: "late", timestamp: T0 + 5 * SECOND },
				{ uuid: "early", span_id: "early", timestamp: T0 + 5 * SECOND, latency: 4.0 },
				{ uuid: "child", parent_id: "early", timestamp: T0 + 3 * SECOND },
			),
			"trace-1",
		);
		expect(shape(tree)).toEqual([
			["early", [["child", []]]],
			["late", []],
		]);
	});

	it("test_promotes_orphans_to_roots_including_children_of_the_trace_event_span", () => {
		const tree = buildTree(
			events(
				{ uuid: "trace-event", event: "$ai_trace", span_id: "root-span", parent_id: null },
				{ uuid: "orphan", span_id: "span-1", parent_id: "root-span" },
				{ uuid: "grandchild", parent_id: "span-1", timestamp: T0 + SECOND },
			),
			"trace-1",
		);
		expect(shape(tree)).toEqual([["orphan", [["grandchild", []]]]]);
	});

	it("test_excludes_feedback_metric_and_trace_events", () => {
		const tree = buildTree(
			events(
				{ uuid: "span" },
				{ uuid: "feedback", event: "$ai_feedback" },
				{ uuid: "metric", event: "$ai_metric" },
				{ uuid: "trace-event", event: "$ai_trace", parent_id: null },
			),
			"trace-1",
		);
		expect(shape(tree)).toEqual([["span", []]]);
	});

	it("test_keeps_parent_cycle_members_without_duplicating_any_event", () => {
		const tree = buildTree(
			events(
				{ uuid: "a", span_id: "a", parent_id: "b" },
				{ uuid: "b", span_id: "b", parent_id: "a" },
				{ uuid: "c", span_id: "c" },
			),
			"trace-1",
		);
		expect(tree[0]?.event.id).toBe("c");
		expect(ids(tree).sort()).toEqual(["a", "b", "c"]);
	});

	it("test_a_self_parented_event_is_a_root", () => {
		const tree = buildTree(events({ uuid: "loop", span_id: "loop", parent_id: "loop" }), "trace-1");
		expect(shape(tree)).toEqual([["loop", []]]);
	});

	it.each([
		["a pair", 2],
		["thousands", 2_000],
	])("test_events_sharing_a_span_id_each_appear_and_share_children_once: %s", (_name, count) => {
		const sharing = Array.from({ length: count }, (_, i) => ({
			uuid: `dup-${i}`,
			span_id: "s",
			timestamp: T0 + i * SECOND,
		}));
		const children = Array.from({ length: count }, (_, i) => ({
			uuid: `child-${i}`,
			parent_id: "s",
			timestamp: T0 + i * SECOND,
		}));
		const tree = buildTree(events(...sharing, ...children), "trace-1");
		expect(tree.map((node) => node.event.id)).toEqual(sharing.map((row) => row.uuid));
		expect(tree[0]?.children.map((child) => child.event.id)).toEqual(
			children.map((row) => row.uuid),
		);
		expect(tree.slice(1).every((node) => node.children.length === 0)).toBe(true);
	});

	it("test_a_non_finite_latency_does_not_break_ordering", () => {
		const tree = buildTree(
			events(
				{ uuid: "nan", latency: Number.NaN },
				{ uuid: "slow", latency: 2.0, timestamp: T0 + 2 * SECOND },
			),
			"trace-1",
		);
		expect(ids(tree)).toEqual(["slow", "nan"]);
	});

	/** A span and its generations, as `span_with` builds them: the span's node. */
	function spanWith(children: Array<Partial<AiRow>>, span: Partial<AiRow> = {}) {
		const rows: Array<Partial<AiRow>> = [
			{ uuid: "span", span_id: "span", ...span },
			...children.map((child) => ({ event: "$ai_generation", parent_id: "span", ...child })),
		];
		const tree = buildTree(events(...rows), "trace-1");
		return { node: tree[0] as TreeNode, rollups: new Rollups(tree) };
	}

	it("test_span_cost_stays_unknown_when_no_child_reports_one", () => {
		const { node, rollups } = spanWith([{ uuid: "g" }]);
		expect(rollups.display(node).cost_usd).toBeNull();
	});

	it("test_span_cost_sums_only_the_children_that_report_one", () => {
		const { node, rollups } = spanWith([
			{ uuid: "priced", total_cost_usd: 0.25 },
			{ uuid: "unpriced" },
		]);
		expect(rollups.display(node).cost_usd).toBe(0.25);
	});

	it("test_span_keeps_its_own_latency_instead_of_summing_children", () => {
		const { node, rollups } = spanWith([{ uuid: "g", latency: 0.917 }], { latency: 1.806 });
		expect(rollups.display(node).latency_s).toBe(1.806);
	});

	it("test_span_tokens_roll_up_and_a_zero_sum_reads_as_unknown", () => {
		const priced = spanWith([
			{ uuid: "a", input_tokens: 3 },
			{ uuid: "b", input_tokens: 4 },
		]);
		const silent = spanWith([{ uuid: "c" }]);
		expect(priced.rollups.display(priced.node).input_tokens).toBe(7);
		expect(silent.rollups.display(silent.node).input_tokens).toBeNull();
	});

	it("test_nested_spans_roll_up_through_the_middle_level", () => {
		const tree = buildTree(
			events(
				{ uuid: "outer", span_id: "outer" },
				{ uuid: "inner", span_id: "inner", parent_id: "outer" },
				{
					uuid: "g",
					event: "$ai_generation",
					parent_id: "inner",
					total_cost_usd: 0.1,
					latency: 2.0,
				},
			),
			"trace-1",
		);
		const root = tree[0] as TreeNode;
		const rollups = new Rollups(tree);
		expect(rollups.display(root).cost_usd).toBe(0.1);
		expect(rollups.display(root).latency_s).toBe(2.0);
	});

	it("test_a_generation_with_children_shows_its_own_call", () => {
		const tree = buildTree(
			events(
				{ uuid: "gen", event: "$ai_generation", generation_id: "gen", latency: 1.0 },
				{ uuid: "tool", parent_id: "gen", latency: 3.0 },
			),
			"trace-1",
		);
		expect(new Rollups(tree).display(tree[0] as TreeNode)).toEqual(usage({ latency_s: 1.0 }));
	});
});

/** `test_trace.py`'s `trace`: rows `e0`, `e1`, … of trace-1. */
const trace = (...rows: Array<Partial<AiRow>>) =>
	new AiTrace(
		"trace-1",
		rows.map((row, index) => makeRow({ uuid: `e${index}`, ...row })),
	);

describe("test_trace.py", () => {
	it.each<[string, Array<Partial<AiRow>>, number]>([
		[
			"the root trace event reports the wall clock",
			[
				{ event: "$ai_trace", latency: 9.0 },
				{ event: "$ai_generation", latency: 2.0 },
			],
			9.0,
		],
		[
			"only generations report latency, so they are summed",
			[
				{ event: "$ai_generation", latency: 1.25 },
				{ event: "$ai_generation", latency: 2.5, parent_id: "span" },
				{ event: "$ai_span", span_id: "span" },
			],
			3.75,
		],
		[
			"otherwise the direct children of the trace are summed",
			[
				{ event: "$ai_span", span_id: "a", latency: 4.0 },
				{ event: "$ai_generation", parent_id: "a", latency: 3.0 },
				{ event: "$ai_span", latency: 1.0 },
			],
			5.0,
		],
	])("test_total_latency: %s", (_name, rows, expected) => {
		expect(trace(...rows).totals.latency_s).toBe(expected);
	});

	it("test_totals_count_generations_and_embeddings_only_and_keep_unknown_cost_unknown", () => {
		const { totals } = trace(
			{ event: "$ai_generation", input_tokens: 3, cache_read_input_tokens: 2 },
			{ event: "$ai_embedding", input_tokens: 4 },
			{ event: "$ai_span", input_tokens: 100, total_cost_usd: 5.0 },
		);
		expect([
			totals.input_tokens,
			totals.output_tokens,
			totals.cost_usd,
			totals.cache_read_tokens,
		]).toEqual([7, null, null, 2]);
	});

	it("test_name_prefers_the_earliest_named_trace_event_over_other_events", () => {
		const named = trace(
			{ event: "$ai_span", span_name: "early span", timestamp: T0 },
			{ event: "$ai_trace", trace_name: "answer", timestamp: T0 + SECOND, parent_id: null },
		);
		expect(named.name).toBe("answer");
		expect(trace({ event: "$ai_span", span_name: "only span" }).name).toBe("only span");
		expect(trace({ event: "$ai_span" }).name).toBeNull();
		expect(trace({ event: "$ai_span" }).title).toBe("Trace");
	});

	it("test_errors_count_every_event_that_failed", () => {
		const failed = trace({ is_error: true }, { error_is_truthy: true }, {});
		expect([failed.errorCount, failed.hasError]).toEqual([2, true]);
	});

	it("test_thread_node_ids_hold_the_user_visible_generation", () => {
		expect(
			trace(
				{ uuid: "g1", event: "$ai_generation", timestamp: T0 },
				{ uuid: "g2", event: "$ai_generation", timestamp: T0 + SECOND },
			).thread,
		).toBe("g2");
	});
});

const event = (overrides: Partial<AiRow>) => new TraceEvent(makeRow(overrides), "trace-1");

describe("test_event.py", () => {
	it.each<[string, Partial<AiRow>, string]>([
		["generation id wins", { generation_id: "g", span_id: "s", uuid: "u" }, "g"],
		["span id next", { span_id: "s", uuid: "u" }, "s"],
		["uuid last", { uuid: "u" }, "u"],
	])("test_node_key: %s", (_name, overrides, expected) => {
		expect(event(overrides).nodeKey).toBe(expected);
	});

	it("test_parent_key_falls_back_to_the_trace", () => {
		expect(event({ parent_id: null }).parentKey).toBe("trace-1");
	});

	it.each<[string, Partial<AiRow>, boolean]>([
		["flag", { is_error: true }, true],
		["truthy error property without flag", { error_is_truthy: true }, true],
		["clean", {}, false],
	])("test_has_error: %s", (_name, overrides, expected) => {
		expect(event(overrides).hasError).toBe(expected);
	});

	it.each<[string, Partial<AiRow>, string]>([
		["span name wins", { event: "$ai_generation", span_name: "plan", model: "gpt" }, "plan"],
		[
			"model and provider",
			{ event: "$ai_generation", model: "gpt", provider: "openai" },
			"gpt (openai)",
		],
		["generation fallback", { event: "$ai_generation" }, "Generation"],
		["embedding fallback", { event: "$ai_embedding", provider: "openai" }, "Embedding (openai)"],
		["span fallback", { event: "$ai_span" }, "Span"],
	])("test_title: %s", (_name, overrides, expected) => {
		expect(event(overrides).title).toBe(expected);
	});

	it.each<[string, string | null, number]>([
		["sdk events are captured when they end", null, T0 - 2 * SECOND],
		["otel spans keep their start", "otel", T0],
	])("test_started_at: %s", (_name, source, expected) => {
		expect(
			event({ timestamp: T0, latency: 2.0, ingestion_source: source }).startedAtUs / 1000,
		).toBe(expected);
	});

	it("test_a_huge_latency_keeps_the_raw_timestamp_and_still_builds_a_tree", () => {
		const huge = event({ timestamp: T0, latency: 1e14 });
		expect(huge.startedAtUs / 1000).toBe(T0);
		expect(buildTree([huge], "trace-1")).toHaveLength(1);
	});

	it("test_rolled_up_keeps_own_values_and_leaves_unknown_cost_unknown", () => {
		const parts = [
			usage({ latency_s: 1.0, input_tokens: 2 }),
			usage({ cost_usd: null, latency_s: null, input_tokens: null }),
		];
		expect(rolledUp(usage({ latency_s: 5.0 }), parts)).toEqual(
			usage({ cost_usd: null, latency_s: 5.0, input_tokens: 2, output_tokens: 0 }),
		);
	});

	it("test_latency_ms_treats_zero_and_overflow_as_unknown", () => {
		expect(latencyMs({ latency_s: 0.0 })).toBeNull();
		expect(latencyMs({ latency_s: 1e306 })).toBeNull();
		expect(latencyMs({ latency_s: 1.5 })).toBe(1500.0);
	});
});

describe("test_person.py", () => {
	it.each<[string, Array<Partial<AiRow>>, string | null]>([
		[
			"the trace event wins over earlier events",
			[
				{ distinct_id: "span-user" },
				{ event: "$ai_trace", distinct_id: "trace-user", timestamp: T0 + SECOND },
			],
			"trace-user",
		],
		[
			"otherwise the earliest event",
			[{ distinct_id: "late", timestamp: T0 + SECOND }, { distinct_id: "early" }],
			"early",
		],
		[
			"empty distinct ids are skipped",
			[
				{ event: "$ai_trace", distinct_id: "" },
				{ distinct_id: "span-user", timestamp: T0 + SECOND },
			],
			"span-user",
		],
		["no distinct id", [{ distinct_id: "" }], null],
	])("test_trace_distinct_id: %s", (_name, rows, expected) => {
		expect(traceDistinctId(rows.map((row) => makeRow(row)))).toBe(expected);
	});
});

describe("test_timeline.py", () => {
	const rowsOf = (roots: readonly TreeNode[]) =>
		timelineOf(roots).rows.map((row) => [row.event.id, row.depth, row.start_ms, row.duration_ms]);

	it("test_sdk_events_start_at_their_end_minus_latency_and_nest_in_tree_order", () => {
		const tree = buildTree(
			events(
				{ uuid: "agent", span_id: "agent", timestamp: T0 + 2800, latency: 2.5 },
				{
					uuid: "gen",
					event: "$ai_generation",
					parent_id: "agent",
					timestamp: T0 + 1500,
					latency: 1.0,
				},
			),
			"trace-1",
		);
		expect(rowsOf(tree)).toEqual([
			["agent", 0, 0.0, 2500.0],
			["gen", 1, 200.0, 1000.0],
		]);
		expect(timelineOf(tree).total_ms).toBe(2500.0);
	});

	it("test_mixes_otel_start_timestamps_with_sdk_end_timestamps", () => {
		const tree = buildTree(
			events(
				{ uuid: "otel", timestamp: T0, latency: 1.0, ingestion_source: "otel" },
				{ uuid: "sdk", timestamp: T0 + 3 * SECOND, latency: 1.0 },
			),
			"trace-1",
		);
		expect(rowsOf(tree)).toEqual([
			["otel", 0, 0.0, 1000.0],
			["sdk", 0, 2000.0, 1000.0],
		]);
	});

	it("test_latency_less_events_are_instant_markers", () => {
		const tree = buildTree(events({ uuid: "marker" }), "trace-1");
		expect(rowsOf(tree)).toEqual([["marker", 0, 0.0, null]]);
		expect(timelineOf(tree).total_ms).toBe(0.0);
	});

	it("test_empty_tree_has_an_empty_timeline", () => {
		expect(timelineOf([])).toEqual({ rows: [], total_ms: 0 });
	});

	it("test_thread_picks_the_latest_generation_and_ignores_newer_non_generations", () => {
		const picked = pickUserVisibleGeneration(
			events(
				{ uuid: "g2", event: "$ai_generation", timestamp: T0 + 2 * SECOND },
				{ uuid: "g3", event: "$ai_generation", timestamp: T0 + 3 * SECOND },
				{ uuid: "g1", event: "$ai_generation", timestamp: T0 + SECOND },
				{ uuid: "span", timestamp: T0 + 9 * SECOND },
			),
		);
		expect(picked?.id).toBe("g3");
	});

	it("test_thread_is_empty_without_generations", () => {
		expect(pickUserVisibleGeneration(events({ uuid: "span" }))).toBeNull();
	});
});

describe("test_trace_queries.py", () => {
	it.each<[string, string, boolean]>([
		["missing", "", false],
		["null", "null", false],
		["empty string", '""', false],
		["false", "false", false],
		["zero", "0", false],
		["empty array", "[]", false],
		["empty object", "{}", false],
		["text", '"boom"', true],
		["text that reads null", '"null"', true],
		["true", "true", true],
		["non-zero number", "-1.5", true],
		["array", '["boom"]', true],
		["object", '{"message": "boom"}', true],
	])("test_is_truthy_json: %s", (_name, raw, expected) => {
		expect(isTruthyJson(raw)).toBe(expected);
	});
});
