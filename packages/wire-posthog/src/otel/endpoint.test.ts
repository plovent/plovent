/**
 * The endpoint up to the pipeline: what a request becomes, and which requests
 * are refused. Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * rust/capture/tests/integration_otel_endpoint.rs, where PostHog's tests read
 * what capture published. Here the published events have also been through
 * PostHog's ingestion conversion, so where a test reads a raw OTel attribute,
 * the assertion names the property it becomes. PostHog's tests of quota, the
 * sink and the size ceiling run through the router, in packages/edge; its
 * tests of restrictions, gateway provenance, byte budgets, overflow and
 * warnings have no counterpart here.
 */

import { describe, expect, it } from "vitest";
import { WireDecodeError } from "../types.ts";
import { MAX_SPANS_PER_REQUEST, readOtlpExport, spanEventId } from "./endpoint.ts";
import {
	bodyOf,
	genaiProtoGzip,
	pythonProto,
	type RecordedExport,
	vercelJson,
} from "./fixtures.ts";
import type { ExportTraceServiceRequest, Span } from "./model.ts";
import {
	bytesOf,
	encodeExportTraceServiceRequest,
	int,
	kv,
	makeSpan,
	requestOf,
	str,
} from "./test-encoder.ts";

const TOKEN = "phc_VXRzc3poSG9GZm1JenRianJ6TTJFZGh4OWY2QXzx9f3";
const NONE = new Uint8Array(0);

function post(body: BodyInit, headers: Record<string, string>): Request {
	return new Request("https://ingest.example.test/i/v0/ai/otel", { method: "POST", body, headers });
}

function sendRequest(request: ExportTraceServiceRequest, headers: Record<string, string> = {}) {
	return readOtlpExport(
		post(encodeExportTraceServiceRequest(request), {
			"content-type": "application/x-protobuf",
			authorization: `Bearer ${TOKEN}`,
			...headers,
		}),
	);
}

function sendRecorded(recorded: RecordedExport) {
	return readOtlpExport(
		post(bodyOf(recorded), {
			"content-type": recorded.contentType,
			...(recorded.contentEncoding ? { "content-encoding": recorded.contentEncoding } : {}),
			authorization: `Bearer ${TOKEN}`,
		}),
	);
}

async function status(promise: Promise<unknown>): Promise<number> {
	try {
		await promise;
		return 200;
	} catch (error) {
		if (error instanceof WireDecodeError) return error.status;
		throw error;
	}
}

function makeIrrelevantHttpSpan(traceId: Uint8Array, spanId: Uint8Array): Span {
	return makeSpan(traceId, spanId, NONE, 1_704_067_200_000_000_000n, [
		kv("http.request.method", str("POST")),
		kv("url.full", str("https://example.com/api")),
	]);
}

function makeSingleSpanRequest(): ExportTraceServiceRequest {
	return requestOf(
		[
			makeSpan(
				Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
				Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
				NONE,
				1_704_067_200_000_000_000n,
				[kv("gen_ai.operation.name", str("chat"))],
			),
		],
		[kv("posthog.distinct_id", str("user-1"))],
	);
}

describe("integration_otel_endpoint", () => {
	it("test_single_span_produces_one_event", async () => {
		const out = await sendRequest(makeSingleSpanRequest());

		expect(out.token).toBe(TOKEN);
		expect(out.events).toHaveLength(1);
		const [event] = out.events;
		expect(event?.event).toBe("$ai_generation");
		expect(event?.distinct_id).toBe("user-1");
		expect(event?.properties).toMatchObject({
			$ai_trace_id: "0102030405060708090a0b0c0d0e0f10",
			$ai_span_id: "0102030405060708",
			$ai_ingestion_source: "otel",
		});
		expect(event?.timestamp).toBe("2024-01-01T00:00:00.000Z");
	});

	it("test_multiple_spans_produce_multiple_events", async () => {
		const op = (name: string) => [kv("gen_ai.operation.name", str(name))];
		const out = await sendRequest(
			requestOf(
				[
					makeSpan(bytesOf(16, 1), bytesOf(8, 1), NONE, 0n, op("chat")),
					makeSpan(bytesOf(16, 1), bytesOf(8, 2), bytesOf(8, 1), 0n, op("embeddings")),
					makeSpan(bytesOf(16, 1), bytesOf(8, 3), NONE, 0n, op("unknown_op")),
				],
				[kv("posthog.distinct_id", str("user-2"))],
			),
		);

		// The parentless $ai_span becomes the trace, as PostHog's ingestion promotes it.
		expect(out.events.map((e) => e.event)).toEqual([
			"$ai_generation",
			"$ai_embedding",
			"$ai_trace",
		]);
		expect(out.events[1]?.properties?.$ai_parent_id).toBe("0101010101010101");
	});

	it("test_span_attributes_and_resource_attributes_passthrough", async () => {
		const out = await sendRequest(
			requestOf(
				[
					makeSpan(bytesOf(16, 0xab), bytesOf(8, 0xcd), NONE, 0n, [
						kv("gen_ai.request.model", str("gpt-4")),
						kv("gen_ai.usage.input_tokens", int(100)),
						kv("custom.attr", str("custom-val")),
					]),
				],
				[kv("posthog.distinct_id", str("user-3")), kv("service.name", str("my-service"))],
			),
		);

		expect(out.events).toHaveLength(1);
		expect(out.events[0]?.properties).toMatchObject({
			$ai_model: "gpt-4",
			$ai_input_tokens: 100,
			"custom.attr": "custom-val",
			"service.name": "my-service",
			$ai_ingestion_source: "otel",
		});
	});

	it("test_multiple_resource_spans", async () => {
		const resource = (service: string, model: string, id: number) => ({
			resource: {
				attributes: [kv("posthog.distinct_id", str("user-4")), kv("service.name", str(service))],
			},
			scopeSpans: [
				{
					spans: [
						makeSpan(bytesOf(16, id), bytesOf(8, id), NONE, 0n, [
							kv("gen_ai.request.model", str(model)),
						]),
					],
				},
			],
		});
		const out = await sendRequest({
			resourceSpans: [
				resource("svc-a", "gpt-4o-mini", 1),
				resource("svc-b", "claude-3-5-sonnet", 2),
			],
		});

		expect(out.events.map((e) => e.properties?.["service.name"])).toEqual(["svc-a", "svc-b"]);
	});

	it("test_irrelevant_http_spans_are_ignored", async () => {
		const out = await sendRequest(
			requestOf(
				[makeIrrelevantHttpSpan(bytesOf(16, 9), bytesOf(8, 8))],
				[kv("posthog.distinct_id", str("user-http"))],
			),
		);
		expect(out.events).toEqual([]);
		expect(out.spans).toBe(1);
	});

	it("test_mixed_requests_only_emit_relevant_ai_spans", async () => {
		const out = await sendRequest(
			requestOf(
				[
					makeIrrelevantHttpSpan(bytesOf(16, 3), bytesOf(8, 1)),
					makeSpan(bytesOf(16, 3), bytesOf(8, 2), NONE, 1_704_067_200_000_000_000n, [
						kv("gen_ai.operation.name", str("chat")),
					]),
				],
				[kv("posthog.distinct_id", str("user-mixed"))],
			),
		);
		expect(out.events.map((e) => e.event)).toEqual(["$ai_generation"]);
	});

	// PostHog's test of the same name also checks the warning it raises; the export's answer is ported.
	it("all_spans_filtered_warns_and_still_returns_200", async () => {
		const out = await sendRequest(
			requestOf(
				[
					makeIrrelevantHttpSpan(bytesOf(16, 9), bytesOf(8, 8)),
					makeIrrelevantHttpSpan(bytesOf(16, 9), bytesOf(8, 7)),
				],
				[
					kv("telemetry.sdk.name", str("opentelemetry-js")),
					kv("telemetry.sdk.version", str("2.0.0")),
				],
			),
		);
		expect(out.events).toEqual([]);
	});

	it("mixed_batch_ingests_ai_spans_without_warning", async () => {
		const out = await sendRequest(
			requestOf([
				makeIrrelevantHttpSpan(bytesOf(16, 3), bytesOf(8, 1)),
				makeSpan(bytesOf(16, 3), bytesOf(8, 2), NONE, 1_704_067_200_000_000_000n, [
					kv("gen_ai.operation.name", str("chat")),
				]),
			]),
		);
		expect(out.events).toHaveLength(1);
	});

	it("too_many_ai_spans_warns_with_the_ai_stage", async () => {
		const spans = Array.from({ length: MAX_SPANS_PER_REQUEST + 1 }, (_, i) =>
			makeSpan(bytesOf(16, 4), bytesOf(8, i), NONE, 1_704_067_200_000_000_000n, [
				kv("gen_ai.operation.name", str("chat")),
			]),
		);
		expect(await status(sendRequest(requestOf(spans)))).toBe(400);
	});

	it("unparseable_body_warns_with_unknown_attribution", async () => {
		const request = post(Uint8Array.from([0xff, 0xff, 0xff, 0xff]), {
			"content-type": "application/x-protobuf",
			authorization: `Bearer ${TOKEN}`,
		});
		expect(await status(readOtlpExport(request))).toBe(400);
	});

	it("test_empty_body_returns_400", async () => {
		const request = post(new Uint8Array(0), {
			"content-type": "application/x-protobuf",
			authorization: `Bearer ${TOKEN}`,
		});
		expect(await status(readOtlpExport(request))).toBe(400);
	});

	it("test_missing_auth_returns_401", async () => {
		const body = encodeExportTraceServiceRequest(
			requestOf([makeSpan(bytesOf(16, 0), bytesOf(8, 0), NONE, 0n, [])]),
		);
		expect(
			await status(readOtlpExport(post(body, { "content-type": "application/x-protobuf" }))),
		).toBe(401);
	});

	// Not in PostHog's tests: its handler takes only "Bearer ", as cased.
	it.each(["Basic cGhjX3g6", "bearer phc_x", `Token ${TOKEN}`])(
		"refuses an Authorization that is not Bearer: %s",
		async (authorization) => {
			const request = requestOf([makeSpan(bytesOf(16, 0), bytesOf(8, 0), NONE, 0n, [])]);
			expect(await status(sendRequest(request, { authorization }))).toBe(401);
		},
	);

	it("test_invalid_token_returns_401", async () => {
		const request = requestOf([makeSpan(bytesOf(16, 0), bytesOf(8, 0), NONE, 0n, [])]);
		expect(
			await status(
				sendRequest(request, { authorization: "Bearer phx_personal_api_key_not_allowed" }),
			),
		).toBe(401);
	});

	it("test_unsupported_content_encoding_returns_400", async () => {
		const request = requestOf([makeSpan(bytesOf(16, 0), bytesOf(8, 0), NONE, 0n, [])]);
		expect(await status(sendRequest(request, { "content-encoding": "deflate" }))).toBe(400);
	});

	it("test_too_many_spans_returns_400", async () => {
		const spans = Array.from({ length: 101 }, (_, i) =>
			makeSpan(bytesOf(16, 0), bytesOf(8, i), NONE, 0n, [kv("gen_ai.operation.name", str("chat"))]),
		);
		expect(
			await status(sendRequest(requestOf(spans, [kv("posthog.distinct_id", str("user-limit"))]))),
		).toBe(400);
	});

	it("test_too_many_raw_spans_returns_400", async () => {
		// 1001 non-AI spans exceeds the 1000 raw span cap.
		const spans = Array.from({ length: 1001 }, (_, i) =>
			makeSpan(bytesOf(16, 0), Uint8Array.from([i >> 8, i & 0xff, 0, 0, 0, 0, 0, 0]), NONE, 0n, [
				kv("http.request.method", str("GET")),
			]),
		);
		expect(
			await status(
				sendRequest(requestOf(spans, [kv("posthog.distinct_id", str("user-raw-limit"))])),
			),
		).toBe(400);
	});
});

describe("event ids", () => {
	it("are the same for the same span, so an exporter's retry deduplicates", async () => {
		const [first, second] = await Promise.all([
			sendRequest(makeSingleSpanRequest()),
			sendRequest(makeSingleSpanRequest()),
		]);
		expect(first.events[0]?.uuid).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		expect(first.events[0]?.uuid).toBe(second.events[0]?.uuid);
	});

	it("differ by span, by trace and by project", async () => {
		const trace = "0102030405060708090a0b0c0d0e0f10";
		const ids = await Promise.all([
			spanEventId(TOKEN, trace, "0102030405060708"),
			spanEventId(TOKEN, trace, "0102030405060709"),
			spanEventId(TOKEN, "0102030405060708090a0b0c0d0e0f11", "0102030405060708"),
			spanEventId("phc_other", trace, "0102030405060708"),
		]);
		expect(new Set(ids).size).toBe(4);
	});

	it("are left to the pipeline for a span without valid ids", async () => {
		expect(await spanEventId(TOKEN, "", "0102030405060708")).toBeNull();
		expect(
			await spanEventId(TOKEN, "00000000000000000000000000000000", "0102030405060708"),
		).toBeNull();
		expect(
			await spanEventId(TOKEN, "0102030405060708090a0b0c0d0e0f10", "0000000000000000"),
		).toBeNull();

		const out = await sendRequest(
			requestOf([
				makeSpan(bytesOf(16, 0), bytesOf(8, 0), NONE, 0n, [
					kv("gen_ai.request.model", str("gpt-4")),
				]),
			]),
		);
		expect(out.events[0]).not.toHaveProperty("uuid");
	});
});

describe("who the events belong to", () => {
	it("an identified span is not marked personless", async () => {
		const out = await sendRequest(makeSingleSpanRequest());
		expect(out.personless.size).toBe(0);
	});

	it("spans nothing identifies share one stand-in id, processed without a person", async () => {
		const op = [kv("gen_ai.operation.name", str("chat"))];
		const out = await sendRequest(
			requestOf([
				makeSpan(bytesOf(16, 1), bytesOf(8, 1), NONE, 0n, op),
				makeSpan(bytesOf(16, 1), bytesOf(8, 2), NONE, 0n, op),
			]),
		);
		const ids = new Set(out.events.map((e) => e.distinct_id));
		expect(ids.size).toBe(1);
		expect(out.personless).toEqual(ids);
	});

	it("a span without a start time is timestamped on arrival", async () => {
		const out = await sendRequest(
			requestOf([
				makeSpan(bytesOf(16, 1), bytesOf(8, 1), NONE, 0n, [
					kv("gen_ai.request.model", str("gpt-4")),
				]),
			]),
		);
		expect(out.events[0]).not.toHaveProperty("timestamp");
	});
});

describe("real exports", () => {
	it("@posthog/ai's exporter, around the Vercel AI SDK", async () => {
		const out = await sendRecorded(vercelJson);
		expect(out.spans).toBe(2);
		const byName = Object.fromEntries(out.events.map((e) => [e.event, e]));

		expect(byName.$ai_trace?.distinct_id).toBe("user-42");
		expect(byName.$ai_trace?.properties).toMatchObject({
			$ai_span_name: "capital-lookup",
			$ai_input_state: { role: "user", content: "What is the capital of France?" },
			$ai_output_state: { role: "assistant", content: "Paris is the capital of France." },
			$ai_session_id: "session-7",
			plan: "pro",
			$ai_lib: "opentelemetry/vercel-ai",
		});

		const generation = byName.$ai_generation;
		expect(generation?.distinct_id).toBe("user-42");
		expect(generation?.properties).toMatchObject({
			$ai_model: "gpt-4o-mini-2024-07-18",
			$ai_provider: "openai.chat",
			$ai_input_tokens: 21,
			$ai_output_tokens: 8,
			$ai_output_choices: [{ role: "assistant", content: "Paris is the capital of France." }],
			$ai_stop_reason: "stop",
			$ai_parent_id: byName.$ai_trace?.properties?.$ai_span_id,
		});
		// Every ai.* attribute is consumed or stripped.
		expect(
			Object.keys(generation?.properties ?? {}).filter((key) => key.startsWith("ai.")),
		).toEqual([]);
		expect(out.personless.size).toBe(0);
	});

	it("the OTLP protobuf exporter, gzipped, around gen_ai spans", async () => {
		const out = await sendRecorded(genaiProtoGzip);
		// Four spans, one of them HTTP.
		expect(out.spans).toBe(4);
		expect(out.events.map((e) => e.event).sort()).toEqual([
			"$ai_generation",
			"$ai_generation",
			"$ai_trace",
		]);

		const failed = out.events.find((e) => e.properties?.$ai_is_error === true);
		expect(failed?.properties).toMatchObject({
			$ai_error: "RateLimitError: Too many requests",
			$ai_http_status: 429,
		});
		const chat = out.events.find((e) => e.properties?.$ai_model === "gpt-4o-2024-08-06");
		expect(chat?.properties).toMatchObject({
			$ai_input: [
				{ role: "system", content: "Be brief." },
				{ role: "user", parts: [{ type: "text", content: "Where is my order?" }] },
			],
			$ai_base_url: "api.openai.com",
			$ai_input_tokens: 42,
		});
		expect(out.events.every((e) => e.distinct_id === "user-99")).toBe(true);
	});

	it("posthog-python's exporter, around OpenLLMetry and pydantic-ai spans", async () => {
		const out = await sendRecorded(pythonProto);
		const libs = out.events.map((e) => [e.event, e.properties?.$ai_lib]);
		expect(libs).toEqual([
			["$ai_generation", "opentelemetry/traceloop"],
			["$ai_span", "opentelemetry/pydantic-ai"],
			["$ai_trace", "opentelemetry/pydantic-ai"],
		]);
		expect(out.events[0]?.properties).toMatchObject({
			$ai_input: [
				{ role: "system", content: "You are terse." },
				{ role: "user", content: "Say hi" },
			],
			$ai_input_tokens: 12,
			plan: "team",
		});
		expect(out.events[1]?.properties).toMatchObject({
			$ai_span_name: "refund",
			$ai_input_state: { order: 7 },
			$ai_output_state: { ok: true },
		});
		// The resource's user.id names the user, and is not kept as a property.
		expect(out.events.every((e) => e.distinct_id === "py-user-1")).toBe(true);
		expect(out.events.every((e) => !Object.hasOwn(e.properties ?? {}, "user.id"))).toBe(true);
	});
});
