/**
 * The traces intake: PostHog's `trace_record.rs` tests at `0567622`, ported to
 * spans decoded from OTLP/JSON, and both decoders held to the official
 * protobuf library's decode of real exports (`fixtures.ts`).
 */

import { describe, expect, it } from "vitest";
import { WireDecodeError } from "../types.ts";
import {
	bodyOf,
	genaiProtoGzip,
	pythonProto,
	type RecordedExport,
	vercelJson,
} from "./fixtures.ts";
import { BadSignalInput } from "./signal.ts";
import { readExportTracesRequest } from "./traces-json.ts";
import { decodeExportTracesRequest } from "./traces-protobuf.ts";
import { decodeTraces, spanRows } from "./traces.ts";

const NOW = Date.parse("2026-10-04T12:00:00Z");
const NOW_NANOS = BigInt(NOW) * 1_000_000n;
const HOUR_NANOS = 3_600_000_000_000n;

const hex = (byte: number, length: number) => byte.toString(16).padStart(2, "0").repeat(length);
const text = (value: string) => ({ stringValue: value });

/** PostHog's `make_span`, as OTLP/JSON. */
function makeSpan(more: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		traceId: hex(1, 16),
		spanId: hex(2, 8),
		parentSpanId: hex(3, 8),
		traceState: "vendor=foo",
		name: "test.operation",
		kind: 2,
		flags: 1,
		startTimeUnixNano: String(NOW_NANOS - 1_000_000_000n),
		endTimeUnixNano: String(NOW_NANOS),
		attributes: [{ key: "http.method", value: text("GET") }],
		status: { message: "", code: 1 },
		...more,
	};
}

const exportOf = (spans: unknown[], resource: unknown[] = [], scope?: unknown) => ({
	resourceSpans: [
		{
			resource: { attributes: resource },
			scopeSpans: [{ ...(scope === undefined ? {} : { scope }), spans }],
		},
	],
});

async function rowsOf(spans: unknown[], resource: unknown[] = [], project = "test") {
	return spanRows(readExportTracesRequest(exportOf(spans, resource)), project, NOW);
}

async function rowOf(span: unknown, resource: unknown[] = []) {
	const { rows, overridden } = await rowsOf([span], resource);
	return { row: rows[0] as NonNullable<(typeof rows)[0]>, overridden };
}

describe("spans to rows: trace_record.rs", () => {
	it("test_basic_span_conversion", async () => {
		const { row, overridden } = await rowOf(makeSpan());
		expect(overridden).toBe(0);
		expect(row.uuid).toMatch(/^[0-9a-f-]{36}$/);
		expect(row.trace_id).toBe("01".repeat(16));
		expect(row.span_id).toBe("02".repeat(8));
		expect(row.parent_span_id).toBe("03".repeat(8));
		expect(row.trace_state).toBe("vendor=foo");
		expect(row.name).toBe("test.operation");
		expect(row.kind).toBe(2);
		expect(row.trace_flags).toBe(1);
		expect(row.status_code).toBe(1);
		// A string's contents, as plovent's logs keep them; PostHog's Kafka row has `"GET"`.
		expect(row.attributes["http.method"]).toBe("GET");
		expect(row.timestamp).toBe(NOW * 1000 - 1_000_000);
		expect(row.end_time).toBe(NOW * 1000);
		expect(row.duration_nanos).toBe(1_000_000_000);
	});

	it("test_empty_span_produces_valid_row", async () => {
		const { row, overridden } = await rowOf({});
		// A zero start is arrival, which is in range: no override.
		expect(overridden).toBe(0);
		expect(row.uuid).toMatch(/^[0-9a-f-]{36}$/);
		expect(row.name).toBe("");
		expect(row.kind).toBe(0);
		expect(row.status_code).toBe(0);
		expect(row.events).toEqual([]);
		expect(row.links).toEqual([]);
		expect(row.trace_id).toBe("0".repeat(32));
		expect(row.parent_span_id).toBe("0".repeat(16));
		expect(row.timestamp).toBe(NOW * 1000);
		expect(row.end_time).toBe(NOW * 1000);
		expect(row.duration_nanos).toBe(0);
	});

	it("test_timestamp_override_far_past", async () => {
		const far = NOW_NANOS - 48n * HOUR_NANOS;
		const { row, overridden } = await rowOf({
			startTimeUnixNano: String(far),
			endTimeUnixNano: String(far + 1_000_000n),
		});
		expect(overridden).toBe(1);
		expect(row.attributes.$originalTimestamp).toBe("2026-10-02T12:00:00+00:00");
		expect(row.timestamp).toBe(NOW * 1000);
		// The end is kept as sent, as PostHog keeps it; the duration is the span's own.
		expect(row.end_time).toBe(Number((far + 1_000_000n) / 1000n));
		expect(row.duration_nanos).toBe(1_000_000);
	});

	it("test_timestamp_within_range_not_overridden", async () => {
		const recent = NOW_NANOS - HOUR_NANOS;
		const { row, overridden } = await rowOf({
			startTimeUnixNano: String(recent),
			endTimeUnixNano: String(recent + 1_000_000n),
		});
		expect(overridden).toBe(0);
		expect(row.attributes.$originalTimestamp).toBeUndefined();
	});

	it("test_events_serialized_as_array_of_json_strings: one JSON array here", async () => {
		const { row } = await rowOf(
			makeSpan({
				events: [
					{
						timeUnixNano: String(NOW_NANOS - 500_000n),
						name: "db.query",
						attributes: [{ key: "db.statement", value: text("SELECT 1") }],
					},
					{ timeUnixNano: String(NOW_NANOS - 100_000n), name: "exception" },
				],
			}),
		);
		expect(row.events).toEqual([
			{
				time_unix_nano: String(NOW_NANOS - 500_000n),
				name: "db.query",
				attributes: { "db.statement": "SELECT 1" },
				dropped_attributes_count: 0,
			},
			{
				time_unix_nano: String(NOW_NANOS - 100_000n),
				name: "exception",
				attributes: {},
				dropped_attributes_count: 0,
			},
		]);
	});

	it("test_links_serialized_as_array_of_json_strings: one JSON array here", async () => {
		const { row } = await rowOf(
			makeSpan({ links: [{ traceId: hex(9, 16), spanId: hex(8, 8), traceState: "linked=true" }] }),
		);
		expect(row.links).toEqual([
			{
				trace_id: "09".repeat(16),
				span_id: "08".repeat(8),
				trace_state: "linked=true",
				attributes: {},
				dropped_attributes_count: 0,
				flags: 0,
			},
		]);
	});

	it("test_status_code_extraction", async () => {
		const { row } = await rowOf(makeSpan({ status: { message: "internal error", code: 2 } }));
		expect(row.status_code).toBe(2);
		expect(row.status_message).toBe("internal error");
	});

	it("test_parent_span_id_encoding", async () => {
		const { row } = await rowOf(makeSpan({ parentSpanId: "abcdef0123456789" }));
		expect(row.parent_span_id).toBe("ABCDEF0123456789");
	});

	it("test_resource_service_name_extracted", async () => {
		const { row } = await rowOf(makeSpan(), [
			{ key: "service.name", value: text("checkout-api") },
			{ key: "host.name", value: text("localhost") },
		]);
		expect(row.service_name).toBe("checkout-api");
		expect(row.resource_attributes).toEqual({
			"service.name": "checkout-api",
			"host.name": "localhost",
		});
		expect(row.resource_fingerprint).toMatch(/^\d+$/);
	});

	it("test_new_populates_bytes_uncompressed", async () => {
		const { row } = await rowOf(makeSpan());
		// The uuid, the ids as base64, the trace state and the name, and `http.method` and `"GET"`.
		expect(row.bytes_uncompressed).toBe(36 + 24 + 12 + 12 + 10 + 14 + 11 + 5);
	});
});

describe("spans to rows: plovent's own", () => {
	it("joins a span to its person and session, as posthog-js names them", async () => {
		const { row } = await rowOf(
			makeSpan({
				attributes: [
					{ key: "posthogDistinctId", value: text("user-42") },
					{ key: "sessionId", value: text("0192-session") },
				],
			}),
		);
		expect(row.distinct_id).toBe("user-42");
		expect(row.session_id).toBe("0192-session");
	});

	it("reads the join keys from the resource where the span names none", async () => {
		const { row } = await rowOf(makeSpan(), [{ key: "user.id", value: text("user-7") }]);
		expect(row.distinct_id).toBe("user-7");
		expect(row.session_id).toBe("");
	});

	it("keeps one id for a span sent twice, within a project", async () => {
		const span = makeSpan();
		const [first, again, elsewhere] = await Promise.all([
			rowOf(span),
			rowOf(span),
			rowsOf([span], [], "other"),
		]);
		expect(first.row.uuid).toBe(again.row.uuid);
		expect(elsewhere.rows[0]?.uuid).not.toBe(first.row.uuid);
	});

	it("refuses an end past i64 nanoseconds, as PostHog does", async () => {
		await expect(
			rowOf(makeSpan({ endTimeUnixNano: "9223372036854775808" })),
		).rejects.toBeInstanceOf(BadSignalInput);
	});
});

/** A body as sent, inflated where gzipped. */
async function inflated(recorded: RecordedExport): Promise<Uint8Array> {
	const body = bodyOf(recorded);
	if (recorded.contentEncoding !== "gzip") return body;
	const stream = new Response(body).body?.pipeThrough(new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe("decodeTraces", () => {
	it("reads real protobuf exports as the official library does", async () => {
		for (const recorded of [genaiProtoGzip, pythonProto]) {
			const body = await inflated(recorded);
			expect(decodeExportTracesRequest(body), recorded.source).toEqual(
				readExportTracesRequest(recorded.expected),
			);
			expect(decodeTraces(body)).toEqual(decodeExportTracesRequest(body));
		}
	});

	it("reads a real JSON export", async () => {
		const request = decodeTraces(await inflated(vercelJson));
		const { rows } = await spanRows(request, "test", NOW);
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) {
			expect(row.trace_id).toMatch(/^[0-9A-F]{32}$/);
			expect(row.span_id).toMatch(/^[0-9A-F]{16}$/);
		}
	});

	it("appends JSON Lines' spans in order", async () => {
		const line = (name: string) => JSON.stringify(exportOf([makeSpan({ name })]));
		const body = new TextEncoder().encode(`${line("first")}\n\n${line("second")}\n`);
		const { rows } = await spanRows(decodeTraces(body), "test", NOW);
		expect(rows.map((row) => row.name)).toEqual(["first", "second"]);
	});

	it("refuses a body neither protobuf nor JSON reads", () => {
		const bad = new TextEncoder().encode("{not json");
		expect(() => decodeTraces(bad)).toThrow(WireDecodeError);
		try {
			decodeTraces(bad);
		} catch (error) {
			expect((error as WireDecodeError).status).toBe(400);
		}
	});
});
