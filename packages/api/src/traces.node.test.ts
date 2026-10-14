/**
 * Traces (API.md §5.38), held to PostHog's tracing tests at `0567622`
 * (`products/tracing/backend/tests/`), through the API over DuckDB, each
 * test's spans written beside another project's, the same spans colliding
 * on every id and name, which no answer may count:
 *
 * - `test_count_query_runner.py`, as `spans_count`;
 * - `test_keyset_pagination.py`, `test_root_spans_filter.py`,
 *   `test_span_attribute_filter.py` and `test_exclude_attributes.py`, as
 *   `traces`;
 * - `test_flat_span_query.py`, as `spans`;
 * - `test_trace_pagination.py` and `test_self_time.py`, as `trace`;
 * - `test_sparkline.py` and `test_duration_histogram.py`, as
 *   `spans_sparkline` and `spans_duration_histogram`;
 * - `test_attribute_value_search.py`, as `GET /v0/traces/attributes`;
 * - `test_date_window.py`, as a window's shorthand;
 * - `test_trace_ai_events.py`, as `trace`'s `include_ai`, a count where
 *   PostHog lists the events.
 *
 * **Translated**: PostHog's base64 ids are hex here, its `dateRange` a
 * `window`, its `filterGroup` `filters`; its offset pages are cursors, as R2
 * SQL refuses `OFFSET`. **Not ported**: SQL snapshots and projections, the
 * session time zone (every window here is UTC), usage telemetry, and the
 * runners not built (aggregation, tree, impact, breakdown, heatmap, symbol
 * stats, error counts, views, retention rules).
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG, type QueryEngine } from "@plovent/query";
import type { Made } from "@plovent/query/made";
import { micros, spanHex, spanRowOf, traceHex, tracesEngine } from "@plovent/query/traces-fixture";
import { NO_SPAN_ID, type SpanRow } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { ANSWER_BUDGET_BYTES } from "./aitraces.ts";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";
import { tracingInstant } from "./traces.ts";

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

interface SpanJson {
	uuid: string;
	trace_id: string;
	span_id: string;
	parent_span_id: string;
	name: string;
	kind: number;
	service_name: string;
	status_code: number;
	timestamp: string;
	duration_nano: number;
	is_root_span: boolean;
	matched_filter?: boolean;
	attributes: Record<string, string>;
	resource_attributes: Record<string, string>;
	distinct_id: string | null;
	session_id: string | null;
	self_time_nano?: number;
}

interface TraceListedJson {
	trace_id: string;
	ai_trace_id: string;
	trace_start: string;
	trace_duration: number;
	spans: SpanJson[];
}

interface NodeJson {
	uuid: string;
	span_id: string;
	name: string;
	self_time_nano: number;
	children: NodeJson[];
}

/** PostHog's tests' window, `DATE_FROM` to `DATE_TO`. */
const WINDOW = { from: "2026-06-02T07:00:00Z", to: "2026-06-02T09:00:00Z" };
const NOW = "2026-06-02T09:30:00Z";
const BASE = micros("2026-06-02 08:00:00");
const MS = 1000;
const SECOND = 1_000_000;

/** Every table one file, as API.md §3.9's tests have it: what a dry run prices. */
const tableFiles: ApiOptions["tableFiles"] = async () => ({
	snapshot_id: "1",
	files: [
		{
			content: 0 as const,
			file_size: 50_000_000,
			record_count: 1_000_000,
			ingest: { min: Date.parse("2026-05-01T00:00:00Z"), max: Date.parse("2026-07-01T00:00:00Z") },
			columns: {
				project_id: 1_000_000,
				__ingest_ts: 1_000_000,
				timestamp: 2_000_000,
				trace_id: 3_000_000,
				attributes: 30_000_000,
				properties: 20_000_000,
				event: 1_000_000,
				event_id: 4_000_000,
			},
		},
	],
});

/**
 * A project over these spans, and these events where a test asks of AI
 * events, asked at `now`; or over an engine of a test's own, and with the
 * tables' files where it prices a question.
 */
function project(
	rows: SpanRow[],
	events: Made[] = [],
	more: { engine?: QueryEngine; tableFiles?: ApiOptions["tableFiles"] } = {},
) {
	let engine: QueryEngine;
	if (more.engine) engine = more.engine;
	else {
		const made = tracesEngine(rows, events);
		cleanups.push(made.done);
		engine = made.engine;
	}
	const request = async (request: Request, now: string) => {
		const response = await handleApi(request, ENV, {
			tokens: new MemoryTokenStore(),
			flags: new MemoryFlagStore(),
			now: () => Date.parse(now),
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			...(more.tableFiles ? { tableFiles: more.tableFiles } : {}),
		});
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	const ask = (question: Json, now = NOW) =>
		request(
			new Request("https://example.com/v0/query", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify(question),
			}),
			now,
		);
	const get = (path: string, params: Record<string, string>, now = NOW) => {
		const url = new URL(`https://example.com${path}`);
		for (const [name, value] of Object.entries(params)) url.searchParams.append(name, value);
		return request(new Request(url, { headers: { authorization: `Bearer ${ADMIN}` } }), now);
	};
	/** An answer's results, which must be a 200. */
	const results = async <T>(question: Json, now?: string): Promise<T> => {
		const answer = await ask(question, now);
		expect(answer.status, JSON.stringify(answer.body).slice(0, 600)).toBe(200);
		return answer.body.results as T;
	};
	const traces = (question: Json, now?: string) =>
		results<{ traces: TraceListedJson[]; next_cursor: string | null }>(
			{ kind: "traces", window: WINDOW, ...question },
			now,
		);
	const spans = (question: Json, now?: string) =>
		results<{ spans: SpanJson[]; next_cursor: string | null }>(
			{ kind: "spans", window: WINDOW, ...question },
			now,
		);
	const count = (question: Json, now?: string) =>
		results<{ count: number; trace_count: number }>(
			{ kind: "spans_count", window: WINDOW, ...question },
			now,
		);
	return { ask, get, results, traces, spans, count };
}

/** A trace's index, from its id, as PostHog's tests recover it. */
const indexOf = (traceId: string) => Number.parseInt(traceId, 16);

const span = (
	fields: Partial<SpanRow> & {
		trace: number;
		id: number;
		parent?: number;
		at: number;
		duration?: number;
	},
) => {
	const { trace, id, parent, at, duration, ...rest } = fields;
	return spanRowOf({
		trace_id: traceHex(trace),
		span_id: spanHex(id),
		parent_span_id: parent === undefined ? NO_SPAN_ID : spanHex(parent),
		timestamp: at,
		end_time: at + (duration ?? 0),
		kind: 2,
		...rest,
	});
};

// ---------------------------------------------------------------------------
// test_count_query_runner.py

describe.skipIf(!hasDuckDb())("test_count_query_runner.py", () => {
	const rows: SpanRow[] = [];
	for (let t = 0; t < 3; t++) {
		const at = BASE + t * SECOND;
		rows.push(
			span({ trace: t + 1, id: t * 10 + 1, at, name: "process_query_model", service_name: "web" }),
		);
		rows.push(
			span({
				trace: t + 1,
				id: t * 10 + 2,
				parent: t * 10 + 1,
				at,
				name: "child.a",
				service_name: "web",
			}),
		);
		rows.push(
			span({
				trace: t + 1,
				id: t * 10 + 3,
				parent: t * 10 + 1,
				at,
				name: "child.b",
				service_name: "web",
			}),
		);
	}
	const p = project(rows);
	const filtered = (key: string, value: unknown) =>
		p.count({ filters: [{ key, type: "span", operator: "exact", value }] });

	it("test_count, test_count_includes_distinct_trace_count: the other project's spans are none", async () => {
		expect(await p.count({})).toEqual({ count: 9, trace_count: 3 });
		expect(await p.count({ service_names: ["does-not-exist"] })).toEqual({
			count: 0,
			trace_count: 0,
		});
	});

	it("test_count_via_api_with_name_filter", async () => {
		expect((await filtered("name", "process_query_model")).count).toBe(3);
	});

	it("test_count_api_child_only_filter_matches_spans_but_no_trace_roots", async () => {
		expect(await filtered("is_root_span", false)).toEqual({ count: 6, trace_count: 0 });
	});

	it("test_count_span_field_filters_restrict", async () => {
		const cases: Array<[string, unknown, number]> = [
			["is_root_span", true, 3],
			["is_root_span", false, 6],
			["is_root_span", "true", 3],
			["is_root_span", "false", 6],
			["is_root_span", 1, 3],
			["is_root_span", 0, 6],
			["status_code", 2, 0],
			["status_code", "2", 0],
			["status_code", 0, 9],
			["kind", "3", 0],
			["kind", 2, 9],
		];
		for (const [key, value, expected] of cases) {
			expect((await filtered(key, value)).count, `${key} ${JSON.stringify(value)}`).toBe(expected);
		}
	});

	it("translate_span_filter's labels: `OK` is unset and ok, `Server` is 2; an unknown one is refused", async () => {
		expect((await filtered("status_code", "OK")).count).toBe(9);
		expect((await filtered("status_code", "Error")).count).toBe(0);
		expect((await filtered("kind", "Server")).count).toBe(9);
		expect((await filtered("kind", ["Client", "Producer"])).count).toBe(0);
		const unknown = await p.ask({
			kind: "spans_count",
			window: WINDOW,
			filters: [{ key: "kind", type: "span", value: "Serverish" }],
		});
		expect(unknown.status).toBe(400);
		expect(unknown.body.attr).toBe("filters[0].value");
	});

	it("test_count_over_byte_cap, as this API's: `max_bytes` over the deployment's is refused", async () => {
		const over = await p.ask({ kind: "spans_count", window: WINDOW, max_bytes: 1e18 });
		expect(over.status).toBe(400);
		expect(over.body.attr).toBe("max_bytes");
	});

	it("a span's values: `GET /v0/traces/values?attribute_type=span&key=name`, the most spans first", async () => {
		const names = await p.get("/v0/traces/values", {
			key: "name",
			attribute_type: "span",
			from: WINDOW.from,
			to: WINDOW.to,
		});
		expect(names.status).toBe(200);
		expect(names.body.results).toEqual([
			{ id: "child.a", name: "child.a", count: 3 },
			{ id: "child.b", name: "child.b", count: 3 },
			{ id: "process_query_model", name: "process_query_model", count: 3 },
		]);
		const other = await p.get("/v0/traces/values", { key: "kind", attribute_type: "span" });
		expect(other.status).toBe(400);
		expect((await p.get("/v0/traces/values", {})).body).toMatchObject({
			detail: "key is required",
			attr: "key",
		});
	});

	it("has_spans: for the project with spans, and not for one whose only spans are another's", async () => {
		expect((await p.get("/v0/traces/has_spans", {})).body).toEqual({ has_spans: true });
		const elsewhere = project([{ ...rows[0], project_id: "elsewhere" } as SpanRow]);
		expect((await elsewhere.get("/v0/traces/has_spans", {})).body).toEqual({ has_spans: false });
	});
});

// ---------------------------------------------------------------------------
// test_keyset_pagination.py

describe.skipIf(!hasDuckDb())("test_keyset_pagination.py", () => {
	it("TestTraceSpansKeysetPaginationTimezone: 150 traces, newest first, 100 and then the 50 before the cursor", async () => {
		const rows = Array.from({ length: 150 }, (_, i) =>
			span({ trace: i, id: i, at: BASE + i * SECOND, name: "GET /api", service_name: "web" }),
		);
		const p = project(rows);
		const first = await p.traces({ limit: 100, prefetch_spans: 20 });
		expect(first.traces).toHaveLength(100);
		expect(indexOf(first.traces[0]?.trace_id as string)).toBe(149);
		// The 100th newest is i=50, PostHog's `CURSOR_INDEX`.
		expect(indexOf(first.traces[99]?.trace_id as string)).toBe(50);
		expect(first.next_cursor).not.toBeNull();
		const second = await p.traces({ limit: 100, prefetch_spans: 20, cursor: first.next_cursor });
		expect(second.traces.map((trace) => indexOf(trace.trace_id))).toEqual(
			Array.from({ length: 50 }, (_, i) => 49 - i),
		);
		expect(second.next_cursor).toBeNull();
	});

	describe("TestTraceSpansDurationOrdering: 20 traces of (i+1) seconds", () => {
		const rows = Array.from({ length: 20 }, (_, i) =>
			span({
				trace: i,
				id: i,
				at: BASE,
				duration: (i + 1) * SECOND,
				name: "GET /api",
				service_name: "web",
			}),
		);
		const p = project(rows);
		const ordered = async (order: string, limit = 20, cursor?: string | null) => {
			const page = await p.traces({
				order_by: "duration",
				order,
				limit,
				prefetch_spans: 20,
				...(cursor ? { cursor } : {}),
			});
			return {
				indices: page.traces.map((trace) => indexOf(trace.trace_id)),
				next: page.next_cursor,
			};
		};

		it("test_orders_by_duration", async () => {
			expect((await ordered("desc")).indices).toEqual(Array.from({ length: 20 }, (_, i) => 19 - i));
			expect((await ordered("asc")).indices).toEqual(Array.from({ length: 20 }, (_, i) => i));
		});

		it("test_offset_paginates_the_duration_sort, test_offset_pagination_covers_every_trace_exactly_once: by cursor", async () => {
			const seen: number[] = [];
			let cursor: string | null = null;
			let pages = 0;
			do {
				const page = await ordered("desc", 7, cursor);
				expect(page.indices.length).toBeGreaterThan(0);
				seen.push(...page.indices);
				cursor = page.next;
				pages++;
				expect(pages).toBeLessThan(20);
			} while (cursor);
			expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => 19 - i));
			expect(pages).toBe(3);
			// A duration's keyset gives the first page a cursor, where PostHog's offset gives none.
			expect((await ordered("desc", 5)).indices).toEqual([19, 18, 17, 16, 15]);
		});
	});

	it("TestTraceSpansDurationRootScope: ranks by the root's duration, not the longest child's", async () => {
		const roots = [10, 5, 8];
		const children = [1, 50, 2];
		const rows = roots.flatMap((root, i) => [
			span({
				trace: i,
				id: 1000 + i * 2,
				at: BASE,
				duration: root * SECOND,
				name: "GET /api",
				service_name: "web",
			}),
			span({
				trace: i,
				id: 1001 + i * 2,
				parent: 1000 + i * 2,
				at: BASE,
				duration: (children[i] as number) * SECOND,
				name: "db query",
				service_name: "web",
			}),
		]);
		const p = project(rows);
		const ranked = async (order: string) =>
			(await p.traces({ order_by: "duration", order, prefetch_spans: 20 })).traces.map((trace) =>
				indexOf(trace.trace_id),
			);
		expect(await ranked("desc")).toEqual([0, 2, 1]);
		expect(await ranked("asc")).toEqual([1, 2, 0]);
	});
});

// ---------------------------------------------------------------------------
// test_root_spans_filter.py

describe.skipIf(!hasDuckDb())("test_root_spans_filter.py", () => {
	const rows = [
		span({ trace: 1, id: 1, at: BASE, name: "GET /api", service_name: "web" }),
		span({
			trace: 1,
			id: 2,
			parent: 1,
			at: BASE + 10 * MS,
			name: "redis_cluster.discovery",
			service_name: "web",
		}),
		span({
			trace: 1,
			id: 3,
			parent: 1,
			at: BASE + 20 * MS,
			name: "clickhouse.query",
			service_name: "web",
		}),
		span({ trace: 2, id: 4, at: BASE, name: "POST /webhook", service_name: "worker" }),
		span({
			trace: 2,
			id: 5,
			parent: 4,
			at: BASE + 10 * MS,
			name: "redis_cluster.discovery",
			service_name: "web",
		}),
	];
	const p = project(rows);
	const names = async (rootSpans?: boolean) =>
		new Set(
			(
				await p.traces({
					prefetch_spans: 20,
					service_names: ["web"],
					...(rootSpans === undefined ? {} : { root_spans: rootSpans }),
				})
			).traces.flatMap((trace) => trace.spans.map((one) => one.name)),
		);

	it("true_prefetches_children_excludes_nonroot_traces, and the API's default", async () => {
		for (const rootSpans of [true, undefined]) {
			const found = await names(rootSpans);
			expect(found.has("GET /api")).toBe(true);
			expect(found.has("redis_cluster.discovery")).toBe(true);
			expect(found.has("POST /webhook")).toBe(false);
		}
	});

	it("false_includes_child_matched_traces: the root first, then what matched", async () => {
		const found = await names(false);
		expect([...found]).toEqual(
			expect.arrayContaining(["GET /api", "redis_cluster.discovery", "POST /webhook"]),
		);
		const webhook = (
			await p.traces({ prefetch_spans: 20, service_names: ["web"], root_spans: false })
		).traces.find((trace) => trace.trace_id === traceHex(2));
		expect(webhook?.spans.map((one) => [one.name, one.is_root_span, one.matched_filter])).toEqual([
			["POST /webhook", true, false],
			["redis_cluster.discovery", false, true],
		]);
	});
});

// ---------------------------------------------------------------------------
// test_flat_span_query.py

describe.skipIf(!hasDuckDb())("test_flat_span_query.py", () => {
	const filepath = "feature-flags/src/flags/flag_matching.rs";
	const rows = [1, 2, 3].flatMap((i) => [
		span({
			trace: i,
			id: i * 10 + 1,
			at: BASE + i * 10 * SECOND,
			duration: 2 * MS,
			name: "GET /api",
			service_name: "web",
		}),
		span({
			trace: i,
			id: i * 10 + 2,
			parent: i * 10 + 1,
			at: BASE + i * 10 * SECOND,
			duration: (5 + i) * MS,
			name: "match_flags",
			service_name: "flags",
			attributes: { "code.filepath": filepath },
		}),
	]);
	const p = project(rows);
	const code = { key: "code.filepath", type: "span_attribute", operator: "exact", value: filepath };

	it("test_flat_respects_filters", async () => {
		for (const asked of [{ filters: [code] }, { service_names: ["flags"] }]) {
			const found = (await p.spans({ limit: 100, ...asked })).spans;
			expect(found).toHaveLength(3);
			expect(new Set(found.map((one) => one.name))).toEqual(new Set(["match_flags"]));
			expect(found.every((one) => !one.is_root_span && one.service_name === "flags")).toBe(true);
		}
	});

	it("test_default_traces_view_hides_child_only_match", async () => {
		expect((await p.traces({ filters: [code], limit: 100 })).traces).toEqual([]);
	});

	it("test_flat_without_attribute_filter_returns_all_spans", async () => {
		const found = (await p.spans({ limit: 100 })).spans.map((one) => one.name);
		expect(found).toHaveLength(6);
		expect(found.filter((name) => name === "GET /api")).toHaveLength(3);
		expect(found.filter((name) => name === "match_flags")).toHaveLength(3);
	});

	it("test_flat_pagination_walks_every_span_once: by time and by duration, each by cursor", async () => {
		for (const orderBy of ["timestamp", "duration"]) {
			const seen: string[] = [];
			let cursor: string | null = null;
			for (let i = 0; i < 10; i++) {
				const page = await p.spans({ order_by: orderBy, limit: 2, ...(cursor ? { cursor } : {}) });
				expect(page.spans.length).toBeLessThanOrEqual(2);
				seen.push(...page.spans.map((one) => one.uuid));
				cursor = page.next_cursor;
				if (!cursor) break;
			}
			expect(seen, orderBy).toHaveLength(6);
			expect(new Set(seen).size, orderBy).toBe(6);
		}
	});

	it("`GET /v0/traces/services`: the services that sent spans, by name", async () => {
		const all = await p.get("/v0/traces/services", { from: WINDOW.from, to: WINDOW.to });
		expect(all.status).toBe(200);
		expect(all.body.results).toEqual([{ name: "flags" }, { name: "web" }]);
		const searched = await p.get("/v0/traces/services", { from: WINDOW.from, search: "FL" });
		expect(searched.body.results).toEqual([{ name: "flags" }]);
	});
});

// ---------------------------------------------------------------------------
// test_span_attribute_filter.py

describe.skipIf(!hasDuckDb())("test_span_attribute_filter.py", () => {
	const withCode = "posthog-feature-flags";
	const withoutCode = "other-service";
	const filepath = "feature-flags/src/flags/flag_matching.rs";
	const rows = [
		span({
			trace: 1,
			id: 1,
			at: BASE,
			duration: 5 * MS,
			name: "root.with_code",
			service_name: withCode,
			attributes: {
				"code.filepath": filepath,
				"code.namespace": "flags",
				"code.lineno": "42",
				"cache.hit": "true",
			},
			resource_attributes: { "service.version": "1.2.3" },
		}),
		span({
			trace: 2,
			id: 2,
			at: BASE,
			duration: 5 * MS,
			name: "root.without_code",
			service_name: withoutCode,
			attributes: { "http.method": "GET", "http.status": "500ok", "req.tag": "v2" },
			resource_attributes: { "service.version": "1.2.3" },
		}),
	];
	const p = project(rows);
	const services = async (filter: Json, rootSpans = false) =>
		(await p.traces({ root_spans: rootSpans, filters: [filter] })).traces
			.flatMap((trace) => trace.spans.map((one) => one.service_name))
			.sort();
	const attribute = (key: string, operator: string, value?: unknown) => ({
		key,
		type: "span_attribute",
		operator,
		...(value === undefined ? {} : { value }),
	});

	it("test_query_span_attribute_filters", async () => {
		const cases: Array<[string, Json, string[]]> = [
			["exact", attribute("code.filepath", "exact", filepath), [withCode]],
			["icontains", attribute("code.filepath", "icontains", "flag_matching.rs"), [withCode]],
			["is_not", attribute("code.filepath", "is_not", "nope.rs"), [withoutCode, withCode].sort()],
			["is_set", attribute("code.filepath", "is_set"), [withCode]],
			["is_not_set", attribute("code.filepath", "is_not_set"), [withoutCode]],
			["namespace_icontains", attribute("code.namespace", "icontains", "flag"), [withCode]],
			["namespace_is_set", attribute("code.namespace", "is_set"), [withCode]],
			["lineno_exact", attribute("code.lineno", "exact", "42"), [withCode]],
			[
				"numeric_value_icontains_on_string_attr",
				attribute("http.status", "icontains", "50"),
				[withoutCode],
			],
			[
				"numeric_value_exact_on_string_attr",
				attribute("http.status", "exact", "500ok"),
				[withoutCode],
			],
			["digit_icontains_on_alnum_attr", attribute("req.tag", "icontains", "2"), [withoutCode]],
			["bool_value_exact", attribute("cache.hit", "exact", true), [withCode]],
			["lineno_gt_matches", attribute("code.lineno", "gt", "40"), [withCode]],
			["lineno_gt_excludes", attribute("code.lineno", "gt", "50"), []],
			["lineno_between_matches", attribute("code.lineno", "between", ["40", "50"]), [withCode]],
			["lineno_between_excludes", attribute("code.lineno", "between", ["50", "60"]), []],
			[
				"lineno_not_between_matches",
				attribute("code.lineno", "not_between", ["0", "41"]),
				[withoutCode, withCode].sort(),
			],
		];
		for (const [name, filter, expected] of cases) {
			expect(await services(filter), name).toEqual(expected);
		}
	});

	it("test_span_attribute_filter_composes_with_root_spans_flag", async () => {
		const filter = attribute("code.filepath", "is_set");
		expect(await services(filter, true)).toEqual([withCode]);
		expect(await services(filter, false)).toEqual([withCode]);
	});

	it("test_count_span_attribute_filters", async () => {
		for (const filter of [
			attribute("code.filepath", "is_set"),
			attribute("code.filepath", "is_not_set"),
			attribute("code.filepath", "icontains", "flag_matching.rs"),
		]) {
			expect((await p.count({ filters: [filter] })).count, JSON.stringify(filter)).toBe(1);
		}
	});

	it("a resource attribute filter reads each span's resource", async () => {
		const resource = { key: "service.version", type: "span_resource_attribute", operator: "exact" };
		expect(await services({ ...resource, value: "1.2.3" })).toEqual([withoutCode, withCode].sort());
		expect(await services({ ...resource, value: "9" })).toEqual([]);
	});

	it("test_invalid_operator_returns_400_not_500", async () => {
		const refused = await p.ask({
			kind: "traces",
			window: WINDOW,
			root_spans: false,
			filters: [attribute("code.filepath", "not_a_real_operator", "x")],
		});
		expect(refused.status).toBe(400);
	});
});

// ---------------------------------------------------------------------------
// test_exclude_attributes.py

describe.skipIf(!hasDuckDb())("test_exclude_attributes.py", () => {
	const p = project([
		span({
			trace: 1,
			id: 1,
			at: BASE,
			duration: 5 * MS,
			name: "GET /api",
			service_name: "web",
			attributes: { "http.method": "POST" },
			resource_attributes: { "service.version": "1.2.3", "host.name": "web-1" },
		}),
	]);

	it("included_by_default, omitted_when_excluded; and the trace's duration still lands", async () => {
		const included = (await p.traces({})).traces[0] as TraceListedJson;
		expect(included.spans[0]?.attributes).toEqual({ "http.method": "POST" });
		expect(included.spans[0]?.resource_attributes).toMatchObject({
			"service.version": "1.2.3",
			"host.name": "web-1",
		});
		expect(included.trace_duration).toBe(5_000_000);
		const excluded = (await p.traces({ exclude_attributes: true })).traces[0] as TraceListedJson;
		expect([excluded.spans[0]?.attributes, excluded.spans[0]?.resource_attributes]).toEqual([
			{},
			{},
		]);
		expect(excluded.trace_duration).toBe(5_000_000);
		const flat = (await p.spans({ exclude_attributes: true })).spans[0];
		expect([flat?.attributes, flat?.resource_attributes]).toEqual([{}, {}]);
	});
});

// ---------------------------------------------------------------------------
// test_trace_pagination.py and test_self_time.py

describe.skipIf(!hasDuckDb())(
	"test_trace_pagination.py: a trace past PostHog's page of 2,000, whole",
	() => {
		const count = 2003;
		const rows = Array.from({ length: count }, (_, i) => {
			const n = i + 1;
			return span({
				trace: 1,
				id: 100 + n,
				...(n === 1 ? {} : { parent: 101 }),
				at: BASE + n * MS,
				duration: MS,
				name: `op-${n}`,
				service_name: "web",
			});
		});
		const p = project(rows);

		it("test_first_page_is_the_earliest_spans_by_start_time, test_pages_do_not_overlap: dated and undated", async () => {
			for (const window of [WINDOW, undefined]) {
				const answer = await p.ask({
					kind: "trace",
					trace_id: traceHex(1).toLowerCase(),
					...(window ? { window } : {}),
				});
				expect(answer.status).toBe(200);
				const trace = (answer.body.results as { trace: { spans: SpanJson[]; span_count: number } })
					.trace;
				expect(trace.span_count).toBe(count);
				expect(trace.spans.map((one) => one.name)).toEqual(
					Array.from({ length: count }, (_, i) => `op-${i + 1}`),
				);
				expect(new Set(trace.spans.map((one) => one.span_id)).size).toBe(count);
				expect((answer.body.meta as Json).truncated).toBeUndefined();
			}
		});

		it("test_undated_lookup_finds_the_trace: by hex, base64 or its UUID form; a bad id is refused", async () => {
			const bytes = Uint8Array.from({ length: 16 }, (_, i) => (i === 15 ? 1 : 0));
			const base64 = btoa(String.fromCharCode(...bytes));
			for (const id of [traceHex(1), base64, "00000000-0000-0000-0000-000000000001"]) {
				const answer = await p.ask({ kind: "trace", trace_id: id, exclude_attributes: true });
				expect(answer.status, id).toBe(200);
				expect((answer.body.results as { trace: { trace_id: string } }).trace.trace_id).toBe(
					traceHex(1),
				);
			}
			const refused = await p.ask({ kind: "trace", trace_id: "zz92f3577b34da6a3ce929d0e0e4736" });
			expect(refused.status).toBe(400);
			expect(refused.body.attr).toBe("trace_id");
		});
	},
);

describe.skipIf(!hasDuckDb())("test_self_time.py", () => {
	const traces: Record<number, Array<[number, number | null, number, number]>> = {
		// Overlapping children: their union is 150 ms, so the root's self time is 850 ms.
		1: [
			[1, null, 0, 1000],
			[2, 1, 0, 100],
			[3, 1, 50, 100],
		],
		// Parallel children: covered once, 900 ms.
		2: [
			[1, null, 0, 1000],
			[2, 1, 0, 100],
			[3, 1, 0, 100],
		],
	};
	const rows = Object.entries(traces).flatMap(([trace, spans]) =>
		spans.map(([n, parent, offset, duration]) =>
			span({
				trace: Number(trace),
				id: Number(trace) * 100 + n,
				...(parent === null ? {} : { parent: Number(trace) * 100 + parent }),
				at: BASE + offset * MS,
				duration: duration * MS,
				name: `op-${n}`,
				service_name: "web",
			}),
		),
	);
	const p = project(rows);
	const spans = async (trace: number) => {
		const answer = await p.results<{ trace: { spans: SpanJson[] } }>({
			kind: "trace",
			trace_id: traceHex(trace),
			window: WINDOW,
		});
		return Object.fromEntries(answer.trace.spans.map((one) => [one.name, one]));
	};

	it("test_overlapping_children_cover_their_union_not_their_sum", async () => {
		expect((await spans(1))["op-1"]?.self_time_nano).toBe(850 * 1_000_000);
	});

	it("test_parallel_children_are_not_double_counted", async () => {
		expect((await spans(2))["op-1"]?.self_time_nano).toBe(900 * 1_000_000);
	});

	it("test_leaf_self_time_is_its_own_duration", async () => {
		const found = await spans(1);
		expect(found["op-2"]?.self_time_nano).toBe(100 * 1_000_000);
		expect(found["op-3"]?.self_time_nano).toBe(100 * 1_000_000);
	});
});

// ---------------------------------------------------------------------------
// test_sparkline.py

describe.skipIf(!hasDuckDb())("test_sparkline.py", () => {
	const seeded: Array<[string, string, number]> = [
		["2026-06-02 08:00:00", "web", 0],
		["2026-06-02 08:00:01", "web", 0],
		["2026-06-02 08:00:02", "web", 0],
		["2026-06-02 08:00:03", "web", 0],
		["2026-06-02 08:30:00", "web", 2],
		["2026-06-02 08:30:01", "web", 2],
		["2026-06-02 08:00:00", "api", 0],
	];
	const rows = [
		...seeded.map(([at, service, status], i) =>
			span({
				trace: i,
				id: 1000 + i,
				at: micros(at),
				name: "GET /api",
				service_name: service,
				status_code: status,
			}),
		),
		// One trace on its own service: a root and two children.
		...[0, 1, 2].map((i) =>
			span({
				trace: 900,
				id: 9000 + i,
				...(i === 0 ? {} : { parent: 9000 }),
				at: micros("2026-06-02 08:15:00"),
				name: "op",
				service_name: "childsvc",
			}),
		),
		// A malformed trace with two roots.
		...[0, 1].map((i) =>
			span({
				trace: 901,
				id: 9100 + i,
				at: micros("2026-06-02 08:20:00"),
				name: "op",
				service_name: "multirootsvc",
			}),
		),
	];
	const p = project(rows);
	const sparkline = (question: Json) =>
		p.results<Array<{ time: string; service: string; count: number }>>({
			kind: "spans_sparkline",
			window: WINDOW,
			...question,
		});
	const total = (found: Array<{ count: number }>) => found.reduce((sum, row) => sum + row.count, 0);

	it("test_returns_zero_filled_time_series_of_span_counts", async () => {
		const found = await sparkline({ service_names: ["web", "api"] });
		expect(Object.keys(found[0] as object).sort()).toEqual(["count", "service", "time"]);
		expect(total(found)).toBe(7);
		expect(new Set(found.map((row) => row.time)).size).toBeGreaterThan(1);
		expect(found.some((row) => row.count === 0 && row.service === "")).toBe(true);
		// Two-minute buckets over the two hours: PostHog's interval for about 50.
		expect(found[0]?.time).toBe("2026-06-02T07:00:00Z");
		expect(new Set(found.map((row) => row.time)).size).toBe(60);
	});

	it("test_status_codes_filter_is_otel_status_not_http: and HTTP's codes are refused, where PostHog matches none", async () => {
		const errors = await sparkline({ status_codes: [2] });
		expect(total(errors)).toBe(2);
		expect(errors.filter((row) => row.count > 0).every((row) => row.service === "web")).toBe(true);
		const http = await p.ask({ kind: "spans_sparkline", window: WINDOW, status_codes: [500, 503] });
		expect(http.status).toBe(400);
	});

	it("test_service_filter_flows_through", async () => {
		expect(total(await sparkline({ service_names: ["web"] }))).toBe(6);
	});

	it("test_root_spans_counts_only_root_spans", async () => {
		expect(total(await sparkline({ service_names: ["childsvc"] }))).toBe(3);
		expect(total(await sparkline({ service_names: ["childsvc"], root_spans: true }))).toBe(1);
	});

	it("test_root_spans_counts_distinct_traces_not_root_rows", async () => {
		expect(total(await sparkline({ service_names: ["multirootsvc"] }))).toBe(2);
		expect(total(await sparkline({ service_names: ["multirootsvc"], root_spans: true }))).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// test_duration_histogram.py

describe.skipIf(!hasDuckDb())("test_duration_histogram.py", () => {
	const traces: Array<[number, number | null, string]> = [
		[1500, 5 * SECOND, "web"],
		[3000, null, "web"],
		[3500, null, "web"],
		[700_000, null, "api"],
	];
	const rows = traces.flatMap(([root, child, service], i) => [
		span({
			trace: i,
			id: 1000 + i * 2,
			at: BASE,
			duration: root,
			name: "GET /api",
			service_name: service,
		}),
		...(child === null
			? []
			: [
					span({
						trace: i,
						id: 1001 + i * 2,
						parent: 1000 + i * 2,
						at: BASE,
						duration: child,
						name: "db query",
						service_name: service,
					}),
				]),
	]);
	const p = project(rows);
	const histogram = async (question: Json) =>
		Object.fromEntries(
			(
				await p.results<Array<{ bucket_ns: number; service: string; count: number }>>({
					kind: "spans_duration_histogram",
					window: WINDOW,
					...question,
				})
			).map((row) => [`${row.bucket_ns} ${row.service}`, row.count]),
		);
	const ms = 1_000_000;

	it("test_buckets_root_durations_on_the_1_2_5_series", async () => {
		expect(await histogram({})).toEqual({
			[`${1 * ms} web`]: 1,
			[`${2 * ms} web`]: 2,
			[`${500 * ms} api`]: 1,
		});
	});

	it("test_service_filter_flows_through", async () => {
		expect(await histogram({ service_names: ["web"] })).toEqual({
			[`${1 * ms} web`]: 1,
			[`${2 * ms} web`]: 2,
		});
	});

	it("test_root_spans_false_counts_child_spans_for_operation_scope", async () => {
		expect(
			await histogram({
				root_spans: false,
				filters: [{ type: "span", key: "name", operator: "exact", value: ["db query"] }],
			}),
		).toEqual({ [`${5000 * ms} web`]: 1 });
	});

	it("a duration filter: `duration` in milliseconds, `duration_nano` in nanoseconds", async () => {
		const slow = (key: string, value: number) =>
			p.count({ filters: [{ type: "span", key, operator: "gt", value }] });
		expect((await slow("duration", 600)).count).toBe(2);
		expect((await slow("duration_nano", 600 * ms)).count).toBe(2);
		expect((await slow("duration", 3.2)).count).toBe(3);
	});
});

// ---------------------------------------------------------------------------
// test_attribute_value_search.py

describe.skipIf(!hasDuckDb())("test_attribute_value_search.py", () => {
	const value = "abc123def456trace";
	let n = 0;
	const many = (times: number, fields: Partial<SpanRow>) =>
		Array.from({ length: times }, () => {
			n++;
			return span({ trace: n, id: n, at: BASE, name: "op", service_name: "svc", ...fields });
		});
	const rows = [
		...many(10, { attributes: { "http.target": value } }),
		...many(3, { attributes: { "custom.trace_ref": value } }),
		...many(50, { attributes: { "http.method": "GET" } }),
		...many(5, { attributes: { "user.trace_id": "unrelated-value" } }),
		...many(2, { resource_attributes: { "k8s.pod.name": value } }),
		...many(20, { resource_attributes: { "service.version": "1.2.3" } }),
		...many(4, { attributes: { "promo.code": "50%off" } }),
		...many(4, { attributes: { "promo.alt": "50ABCoff" } }),
	];
	const p = project(rows);
	const attributes = async (params: Record<string, string>) => {
		const answer = await p.get("/v0/traces/attributes", {
			from: WINDOW.from,
			to: WINDOW.to,
			...params,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return answer.body.results as Array<{
			name: string;
			property_filter_type: string;
			matched_on: string;
			matched_value?: string;
		}>;
	};

	it("off_by_default, short_search: no value matches", async () => {
		const asked: Array<Record<string, string>> = [
			{ attribute_type: "span_attribute", search: value },
			{ attribute_type: "span_attribute", search: "abc", search_values: "true" },
		];
		for (const params of asked) {
			expect((await attributes(params)).every((one) => one.matched_on !== "value")).toBe(true);
		}
	});

	it("test_search_values_finds_match_on_value", async () => {
		const found = await attributes({
			attribute_type: "span_attribute",
			search: value,
			search_values: "true",
		});
		const names = new Set(found.map((one) => one.name));
		expect(names.has("http.target")).toBe(true);
		expect(names.has("custom.trace_ref")).toBe(true);
		for (const one of found) {
			expect(["key", "value"]).toContain(one.matched_on);
			if (one.matched_on === "value") expect(one.matched_value?.toLowerCase()).toContain(value);
		}
		expect(found.some((one) => one.matched_on === "value")).toBe(true);
		expect(found.every((one) => one.property_filter_type === "span_attribute")).toBe(true);
	});

	it("test_search_values_respects_attribute_type", async () => {
		const found = await attributes({
			attribute_type: "span_resource_attribute",
			search: value,
			search_values: "true",
		});
		const names = new Set(found.map((one) => one.name));
		expect(names.has("k8s.pod.name")).toBe(true);
		expect(names.has("http.target")).toBe(false);
		expect(found[0]?.property_filter_type).toBe("span_resource_attribute");
	});

	it("test_search_values_ranks_key_matches_first", async () => {
		const kinds = (
			await attributes({ attribute_type: "span_attribute", search: "trace", search_values: "true" })
		).map((one) => one.matched_on);
		const first = kinds.indexOf("value");
		expect(first).toBeGreaterThan(0);
		expect(kinds.slice(first)).not.toContain("key");
	});

	it("test_value_search_escapes_ilike_wildcards", async () => {
		const names = new Set(
			(
				await attributes({
					attribute_type: "span_attribute",
					search: "50%off",
					search_values: "true",
				})
			).map((one) => one.name),
		);
		expect(names.has("promo.code")).toBe(true);
		expect(names.has("promo.alt")).toBe(false);
	});

	it("test_key_search_is_case_insensitive, test_key_search_case_insensitive_with_value_search", async () => {
		const keys = await attributes({ attribute_type: "span_attribute", search: "HTTP" });
		expect(new Set(keys.map((one) => one.name))).toEqual(new Set(["http.target", "http.method"]));
		expect(keys.every((one) => one.matched_on === "key")).toBe(true);
		// The most spans first: 50, then 10.
		expect(keys.map((one) => one.name)).toEqual(["http.method", "http.target"]);
		const both = await attributes({
			attribute_type: "span_attribute",
			search: "TRACE",
			search_values: "true",
		});
		expect(both.find((one) => one.name === "user.trace_id")?.matched_on).toBe("key");
	});

	it("values: a key's, the most spans first; `attribute_type` is refused where PostHog falls back", async () => {
		const values = await p.get("/v0/traces/values", {
			key: "service.version",
			attribute_type: "span_resource_attribute",
			from: WINDOW.from,
			to: WINDOW.to,
		});
		expect(values.body.results).toEqual([{ id: "1.2.3", name: "1.2.3", count: 20 }]);
		const refused = await p.get("/v0/traces/attributes", { attribute_type: "log" });
		expect(refused.status).toBe(400);
		expect(refused.body.attr).toBe("attribute_type");
	});
});

// ---------------------------------------------------------------------------
// test_date_window.py

describe("test_date_window.py", () => {
	it("test_friendly_shorthand_is_normalized: `m` is minutes", () => {
		const cases: Array<[string, string]> = [
			["-30m", "-30M"],
			["30m", "-30M"],
			["-90s", "-90s"],
			["-6h", "-6h"],
			["-7d", "-7d"],
			["-2w", "-2w"],
			["-30M", "-30M"],
			["-6H", "-6h"],
			[" -30m ", "-30M"],
		];
		for (const [value, expected] of cases) expect(tracingInstant(value), value).toBe(expected);
	});

	it("test_supported_formats_pass_through_unchanged", () => {
		for (const value of [
			"2026-06-26T14:55:00Z",
			"2026-06-26",
			"-1dStart",
			"wStart",
			"-3q",
			"-1y",
			"-1mStart",
		]) {
			expect(tracingInstant(value)).toBe(value);
		}
	});
});

describe.skipIf(!hasDuckDb())("test_date_window.py, through a question", () => {
	const p = project([span({ trace: 1, id: 1, at: BASE, name: "GET /api", service_name: "web" })]);

	it("`-30m` is the 30 minutes before now, not 30 months", async () => {
		const count = async (from: string, now: string) =>
			(await p.count({ window: { from } }, now)).count;
		expect(await count("-30m", "2026-06-02T08:20:00Z")).toBe(1);
		expect(await count("-30m", "2026-06-02T08:40:00Z")).toBe(0);
		expect(await count("-1mStart", "2026-06-02T08:40:00Z")).toBe(1);
	});

	it("test_unparseable_values_raise", async () => {
		for (const from of ["soon", "-30 minutes", "last week", "-30x"]) {
			const refused = await p.ask({ kind: "spans_count", window: { from } });
			expect(refused.status, from).toBe(400);
			expect(refused.body.attr).toBe("window.from");
		}
	});
});

// ---------------------------------------------------------------------------
// One trace: its tree, its timeline, its links, and its AI events.

describe.skipIf(!hasDuckDb())("a trace's tree, its timeline and its links", () => {
	const at = (ms: number) => BASE + ms * MS;
	const resent = {
		...span({
			trace: 7,
			id: 2,
			parent: 1,
			at: at(10),
			duration: 40 * MS,
			name: "child a",
			service_name: "web",
		}),
		observed_timestamp: at(60_000),
	};
	const rows = [
		span({
			trace: 7,
			id: 1,
			at: at(0),
			duration: 100 * MS,
			name: "root",
			service_name: "web",
			distinct_id: "user-1",
			session_id: "0197a1b2-0000-7000-8000-000000000001",
		}),
		span({
			trace: 7,
			id: 2,
			parent: 1,
			at: at(10),
			duration: 40 * MS,
			name: "child a",
			service_name: "web",
		}),
		resent,
		span({
			trace: 7,
			id: 3,
			parent: 2,
			at: at(20),
			duration: 10 * MS,
			name: "grandchild",
			service_name: "db",
			status_code: 2,
			status_message: "timeout",
		}),
		span({
			trace: 7,
			id: 4,
			parent: 1,
			at: at(60),
			duration: 30 * MS,
			name: "child b",
			service_name: "cache",
		}),
		// Its parent was not sent: a root of its own.
		span({
			trace: 7,
			id: 5,
			parent: 0xdead,
			at: at(5),
			duration: 1 * MS,
			name: "orphan",
			service_name: "web",
		}),
	];
	const p = project(rows);

	it("is the spans by parent, a resent span once and an orphan a root; the timeline in tree order", async () => {
		const answer = await p.ask({ kind: "trace", trace_id: traceHex(7), window: WINDOW });
		expect(answer.status).toBe(200);
		const trace = (answer.body.results as { trace: Json }).trace as {
			spans: SpanJson[];
			tree: NodeJson[];
			timeline: Array<{ name: string; depth: number; start_ms: number; duration_ms: number }>;
			total_ms: number;
		} & Json;
		expect(trace).toMatchObject({
			trace_id: traceHex(7),
			ai_trace_id: traceHex(7).toLowerCase(),
			ai_events: null,
			span_count: 5,
			error_count: 1,
			services: ["cache", "db", "web"],
			distinct_id: "user-1",
			session_id: "0197a1b2-0000-7000-8000-000000000001",
			trace_start: "2026-06-02T08:00:00Z",
			trace_end: "2026-06-02T08:00:00.100000Z",
			trace_duration: 100_000_000,
			total_ms: 100,
		});
		const shape = (node: NodeJson): unknown => [node.name, node.children.map(shape)];
		expect(trace.tree.map(shape)).toEqual([
			[
				"root",
				[
					["child a", [["grandchild", []]]],
					["child b", []],
				],
			],
			["orphan", []],
		]);
		expect(
			trace.timeline.map((row) => [row.name, row.depth, row.start_ms, row.duration_ms]),
		).toEqual([
			["root", 0, 0, 100],
			["child a", 1, 10, 40],
			["grandchild", 2, 20, 10],
			["child b", 1, 60, 30],
			["orphan", 0, 5, 1],
		]);
		const self = Object.fromEntries(trace.spans.map((one) => [one.name, one.self_time_nano]));
		expect(self).toEqual({
			root: 30_000_000,
			"child a": 30_000_000,
			grandchild: 10_000_000,
			"child b": 30_000_000,
			orphan: 1_000_000,
		});
		// Its spans join a log's or a metric point's by their ids, as written: upper-case hex.
		const root = trace.spans.find((one) => one.name === "root") as SpanJson;
		expect(root).toMatchObject({
			trace_id: traceHex(7),
			span_id: spanHex(1),
			parent_span_id: NO_SPAN_ID,
			is_root_span: true,
			distinct_id: "user-1",
		});
		expect(trace.spans.find((one) => one.name === "child b")?.session_id).toBeNull();
	});

	it("`spans` lists a span stored twice once, and the other project's spans not at all", async () => {
		const listed = (await p.spans({ trace_id: traceHex(7).toLowerCase(), limit: 100 })).spans;
		expect(listed.map((one) => one.name).sort()).toEqual([
			"child a",
			"child b",
			"grandchild",
			"orphan",
			"root",
		]);
		expect(listed.every((one) => !one.uuid.startsWith("other-"))).toBe(true);
	});

	it("nests 256 deep at most: the deeper spans listed under their ancestor there", async () => {
		const chain = Array.from({ length: 300 }, (_, i) =>
			span({
				trace: 8,
				id: i + 1,
				...(i === 0 ? {} : { parent: i }),
				at: at(i),
				duration: (300 - i) * MS,
				name: `level-${i}`,
				service_name: "web",
			}),
		);
		const deep = project(chain);
		const trace = (
			await deep.results<{ trace: { tree: NodeJson[]; timeline: Array<{ depth: number }> } }>({
				kind: "trace",
				trace_id: traceHex(8),
			})
		).trace;
		let node = trace.tree[0] as NodeJson;
		for (let depth = 0; depth < 255; depth++) node = node.children[0] as NodeJson;
		expect(node.name).toBe("level-255");
		expect(node.children.map((child) => child.name)).toEqual(
			Array.from({ length: 44 }, (_, i) => `level-${256 + i}`),
		);
		expect(node.children.every((child) => child.children.length === 0)).toBe(true);
		expect(trace.timeline.map((row) => row.depth)).toEqual(
			Array.from({ length: 300 }, (_, i) => i),
		);
	});

	it("a trace not there is null", async () => {
		expect(await p.results({ kind: "trace", trace_id: traceHex(99), window: WINDOW })).toEqual({
			trace: null,
		});
	});
});

describe.skipIf(!hasDuckDb())("test_trace_ai_events.py, as `include_ai`", () => {
	// OpenTelemetry ingestion's form, lower-case hex, and the gateway's, a UUID.
	const traceA = "4bf92f3577b34da6a3ce929d0e0e4736";
	const traceB = "8a3c60f7d188f8fa79d48a391a778fa6";
	const traceAUuid = "4bf92f35-77b3-4da6-a3ce-929d0e0e4736";
	const rows = [
		spanRowOf({
			trace_id: traceA.toUpperCase(),
			span_id: spanHex(1),
			timestamp: BASE,
			end_time: BASE + 10 * SECOND,
			name: "agent run",
			service_name: "agent",
		}),
	];
	const ai = (event: string, trace: string, at: string, id?: string): Made => ({
		person: "user-1",
		event,
		at,
		properties: { $ai_trace_id: trace },
		...(id ? { id } : {}),
	});
	const events = [
		ai("$ai_generation", traceA, "2026-06-02 08:00:05"),
		ai("$ai_span", traceA, "2026-06-02 08:00:01"),
		ai("$ai_generation", traceB, "2026-06-02 08:00:00"),
		ai("$ai_feedback", traceA, "2026-06-02 08:00:00"),
		ai("$ai_generation", traceAUuid, "2026-06-02 08:00:02"),
		// Stored twice: one event.
		ai("$ai_embedding", traceA, "2026-06-02 08:00:03", "dup"),
		ai("$ai_embedding", traceA, "2026-06-02 08:00:03", "dup"),
	];
	const p = project(rows, events, { tableFiles });

	it("test_lists_the_traces_ai_events, test_finds_the_gateway_uuid_form_of_the_trace_id, test_collapses_duplicate_rows_of_one_event: counted", async () => {
		for (const window of [WINDOW, undefined]) {
			const trace = (
				await p.results<{ trace: { ai_trace_id: string; ai_events: number | null } }>({
					kind: "trace",
					trace_id: traceA.toUpperCase(),
					include_ai: true,
					...(window ? { window } : {}),
				})
			).trace;
			expect(trace).toMatchObject({ ai_trace_id: traceA, ai_events: 4 });
		}
		const without = (
			await p.results<{ trace: { ai_events: number | null } }>({ kind: "trace", trace_id: traceA })
		).trace;
		expect(without.ai_events).toBeNull();
	});

	it("test_rejects_a_non_hex_trace_id", async () => {
		const refused = await p.ask({
			kind: "trace",
			trace_id: "zz92f3577b34da6a3ce929d0e0e4736",
			include_ai: true,
		});
		expect(refused.status).toBe(400);
	});

	it("a dry run reads nothing, and says both reads' SQL", async () => {
		const dry = await p.ask({
			kind: "trace",
			trace_id: traceA,
			include_ai: true,
			window: WINDOW,
			dry_run: true,
		});
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		expect(dry.body.results).toBeNull();
		const meta = dry.body.meta as { sql: string; estimate: { bytes: number } };
		expect(meta.sql.split(";\n")).toHaveLength(2);
		// The spans' attributes and the events' properties, each read whole.
		expect(meta.estimate.bytes).toBeGreaterThan(30_000_000 + 20_000_000);
	});
});

// ---------------------------------------------------------------------------
// The budget, and the scope.

describe("`trace`, past what one answer holds", () => {
	it("answers its later spans without their maps, and says so", async () => {
		const big = JSON.stringify({ "db.statement": "x".repeat(12 * 1024 * 1024) });
		expect(3 * big.length).toBeGreaterThan(ANSWER_BUDGET_BYTES);
		const rows = [1, 2, 3].map((n) => ({
			uuid: `u${n}`,
			trace_id: traceHex(1),
			span_id: spanHex(n),
			parent_span_id: n === 1 ? NO_SPAN_ID : spanHex(1),
			name: `op-${n}`,
			kind: 2,
			service_name: "web",
			status_code: 0,
			status_message: "",
			timestamp: `2026-06-02 08:00:0${n}`,
			end_time: `2026-06-02 08:00:0${n}`,
			duration_nanos: 0,
			attributes: big,
			resource_attributes: "{}",
			distinct_id: "",
			session_id: "",
			trace_state: "",
			instrumentation_scope: "",
			events: "[]",
			links: "[]",
		}));
		const p = project([], [], { engine: { run: async () => ({ rows }) } });
		const answer = await p.ask({ kind: "trace", trace_id: traceHex(1) });
		expect(answer.status).toBe(200);
		const spans = (answer.body.results as { trace: { spans: SpanJson[] } }).trace.spans;
		expect(spans.map((one) => Object.keys(one.attributes).length)).toEqual([1, 1, 0]);
		expect((answer.body.meta as Json).truncated).toBe(true);
	});
});

describe("`tracing:read`", () => {
	it("is what the questions and the GETs need, PostHog's scope for its tracing routes", async () => {
		const tokens = new MemoryTokenStore();
		const call = async (method: string, path: string, token: string, body?: Json) => {
			const response = await handleApi(
				new Request(`https://example.com${path}`, {
					method,
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					...(body ? { body: JSON.stringify(body) } : {}),
				}),
				ENV,
				{ tokens, now: () => Date.parse(NOW), engine: { run: async () => ({ rows: [] }) } },
			);
			return { status: response?.status, body: (await response?.json()) as Json };
		};
		const issued = async (scopes: string[]) =>
			(await call("POST", "/v0/tokens", ADMIN, { label: "t", scopes })).body.token as string;
		const reader = await issued(["query:read", "event:read", "logs:read", "llm_analytics:read"]);
		const questions = [
			{ kind: "traces" },
			{ kind: "spans" },
			{ kind: "trace", trace_id: traceHex(1) },
			{ kind: "spans_count" },
			{ kind: "spans_sparkline" },
			{ kind: "spans_duration_histogram" },
		];
		const gets = [
			"/v0/traces/attributes",
			"/v0/traces/values?key=name&attribute_type=span",
			"/v0/traces/services",
			"/v0/traces/has_spans",
		];
		for (const question of questions) {
			const refused = await call("POST", "/v0/query", reader, question);
			expect(refused.status, question.kind).toBe(403);
			expect((refused.body.extra as Json).scope).toBe("tracing:read");
		}
		for (const path of gets) expect((await call("GET", path, reader)).status, path).toBe(403);
		const allowed = await issued(["tracing:read"]);
		for (const question of questions) {
			expect((await call("POST", "/v0/query", allowed, question)).status, question.kind).toBe(200);
		}
		for (const path of gets) expect((await call("GET", path, allowed)).status, path).toBe(200);
	});

	it("a saved question counts: the lists and one trace are refused as one", async () => {
		const { askSaved } = await import("./api.ts");
		for (const kind of ["traces", "spans", "trace"]) {
			await expect(
				askSaved(
					ENV,
					{ engine: { run: async () => ({ rows: [] }) } },
					{
						kind,
						...(kind === "trace" ? { trace_id: traceHex(1) } : {}),
					},
				),
			).rejects.toMatchObject({ status: 400 });
		}
	});
});

describe.skipIf(!hasDuckDb())("a page of traces, dry", () => {
	const p = project(
		[span({ trace: 1, id: 1, at: BASE, name: "GET /api", service_name: "web" })],
		[],
		{
			tableFiles,
		},
	);
	it("reads nothing, and prices and says both reads", async () => {
		const dry = await p.ask({ kind: "traces", window: WINDOW, dry_run: true });
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		expect(dry.body.results).toBeNull();
		const meta = dry.body.meta as { sql: string; estimate: { bytes: number } };
		expect(meta.sql.split(";\n")).toHaveLength(2);
		// The page's read, and its spans' with their attributes, over the whole window.
		expect(meta.estimate.bytes).toBeGreaterThan(30_000_000);
		const over = await p.ask({ kind: "traces", window: WINDOW, max_bytes: 10_000_000 });
		expect([over.status, over.body.code]).toEqual([422, "over_budget"]);
		const limits = await p.ask({ kind: "traces", window: WINDOW, limit: 1000, prefetch_spans: 11 });
		expect(limits.status).toBe(400);
		expect(limits.body.attr).toBe("prefetch_spans");
	});
});
