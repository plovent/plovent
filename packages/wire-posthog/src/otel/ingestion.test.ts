/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: the tests of
 * rust/capture/src/otel/ingestion.rs. PostHog's `patch_otel_json` is a pass
 * over the JSON before serde reads it; here its rules are part of reading, so
 * its tests check what the reader makes of the same inputs.
 */

import { describe, expect, it } from "vitest";
import { WireDecodeError } from "../types.ts";
import { attributesToMap } from "./attributes.ts";
import { parseOtlpRequest } from "./ingestion.ts";
import { bytesOf, encodeExportTraceServiceRequest, makeSpan, requestOf } from "./test-encoder.ts";

const LIMIT = 4 * 1024 * 1024;

function headers(values: Record<string, string>): Headers {
	return new Headers(values);
}

function makeProtobufRequest() {
	return requestOf([makeSpan(bytesOf(16, 1), bytesOf(8, 2), new Uint8Array(0), 0n, [])]);
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Response(bytes).body?.pipeThrough(new CompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function parseJson(json: string) {
	const body = new TextEncoder().encode(json);
	return (await parseOtlpRequest(body, headers({ "content-type": "application/json" }), LIMIT))
		.request;
}

async function refusal(promise: Promise<unknown>): Promise<WireDecodeError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof WireDecodeError) return error;
		throw error;
	}
	throw new Error("did not refuse");
}

describe("parse_request", () => {
	it("test_parse_protobuf", async () => {
		const body = encodeExportTraceServiceRequest(makeProtobufRequest());
		const { request } = await parseOtlpRequest(
			body,
			headers({ "content-type": "application/x-protobuf" }),
			LIMIT,
		);
		expect(request.resourceSpans).toHaveLength(1);
		expect(request.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.traceId).toEqual(bytesOf(16, 1));
	});

	it("test_parse_json", async () => {
		const request = await parseJson(
			'{"resourceSpans":[{"scopeSpans":[{"spans":[{"traceId":"","spanId":""}]}]}]}',
		);
		expect(request.resourceSpans).toHaveLength(1);
	});

	it("test_parse_gzip_protobuf", async () => {
		const body = await gzip(encodeExportTraceServiceRequest(makeProtobufRequest()));
		const { request } = await parseOtlpRequest(
			body,
			headers({ "content-type": "application/x-protobuf", "content-encoding": "gzip" }),
			LIMIT,
		);
		expect(request.resourceSpans).toHaveLength(1);
	});

	it("test_parse_malformed_protobuf", async () => {
		const error = await refusal(
			parseOtlpRequest(
				new Uint8Array([0xff, 0xff, 0xff]),
				headers({ "content-type": "application/x-protobuf" }),
				LIMIT,
			),
		);
		expect(error.status).toBe(400);
	});

	it("test_parse_malformed_json", async () => {
		const error = await refusal(parseJson("not json"));
		expect(error.status).toBe(400);
	});

	it("test_parse_unsupported_content_type", async () => {
		const error = await refusal(
			parseOtlpRequest(
				new TextEncoder().encode("data"),
				headers({ "content-type": "text/plain" }),
				LIMIT,
			),
		);
		expect(error.status).toBe(400);
	});

	it("test_unsupported_content_encoding", async () => {
		const error = await refusal(
			parseOtlpRequest(
				new TextEncoder().encode("data"),
				headers({ "content-type": "application/x-protobuf", "content-encoding": "deflate" }),
				LIMIT,
			),
		);
		expect(error.status).toBe(400);
	});

	// Not in PostHog's tests: serde's hex decoding refuses both.
	it.each(["abc", "zz"])("refuses a trace id that is not hex bytes: %s", async (traceId) => {
		const error = await refusal(
			parseJson(`{"resourceSpans":[{"scopeSpans":[{"spans":[{"traceId":"${traceId}"}]}]}]}`),
		);
		expect(error.status).toBe(400);
	});

	it("test_parse_json_with_null_double_attr", async () => {
		const request = await parseJson(`{"resourceSpans":[{"scopeSpans":[{"spans":[{
			"traceId":"","spanId":"",
			"attributes":[{"key":"cost","value":{"doubleValue":null}}]
		}]}]}]}`);
		expect(request.resourceSpans).toHaveLength(1);
		expect(request.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes).toEqual([
			{ key: "cost", value: null },
		]);
	});

	// Not in PostHog's tests, but its behaviour: a corrupt body is a 400, and one
	// that inflates past the limit a 413.
	it("refuses corrupt gzip with 400, and gzip that inflates past the limit with 413", async () => {
		const protobuf = { "content-type": "application/x-protobuf", "content-encoding": "gzip" };
		expect(
			(
				await refusal(
					parseOtlpRequest(new Uint8Array([0x1f, 0x8b, 1, 2, 3]), headers(protobuf), LIMIT),
				)
			).status,
		).toBe(400);
		const big = await gzip(new Uint8Array(4096));
		expect((await refusal(parseOtlpRequest(big, headers(protobuf), 1024))).status).toBe(413);
	});
});

describe("patch_otel_json, as the reader applies it", () => {
	async function attributesOf(attributes: unknown) {
		const request = await parseJson(
			JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ attributes }] }] }] }),
		);
		return request.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes ?? [];
	}

	it("test_patch_otel_json_empty_value", async () => {
		expect(await attributesOf([{ key: "empty", value: {} }])).toEqual([
			{ key: "empty", value: null },
		]);
	});

	it("test_patch_otel_json_nested", async () => {
		const attributes = await attributesOf([
			{ key: "test", value: {} },
			{ key: "other", value: { stringValue: "hello" } },
		]);
		expect(attributes[0]?.value).toBeNull();
		expect(attributes[1]?.value).toEqual({ kind: "string", value: "hello" });
	});

	it("test_patch_otel_json_deeply_nested", async () => {
		const attributes = await attributesOf([
			{ key: "empty", value: {} },
			{ key: "string", value: { stringValue: "test" } },
		]);
		expect(attributes[0]?.value).toBeNull();
		expect(attributesToMap(attributes)).toEqual({ string: "test" });
	});

	it.each(["doubleValue", "intValue", "stringValue", "boolValue", "bytesValue"])(
		"test_patch_otel_json_null_scalar_attrs: %s null is no value",
		async (field) => {
			expect(await attributesOf([{ key: "k", value: { [field]: null } }])).toEqual([
				{ key: "k", value: null },
			]);
		},
	);

	it("test_patch_otel_json_null_scalar_attrs: a non-null scalar is kept", async () => {
		expect(await attributesOf([{ key: "model", value: { stringValue: "gpt-4" } }])).toEqual([
			{ key: "model", value: { kind: "string", value: "gpt-4" } },
		]);
	});
});
