/**
 * The hand-written protobuf reader, checked against the official protobuf
 * library's decode of real exports, and on what prost refuses.
 */

import { describe, expect, it } from "vitest";
import { anyValueToJson, attributesToMap } from "./attributes.ts";
import { bodyOf, genaiProtoGzip, pythonProto, type RecordedExport } from "./fixtures.ts";
import { readExportTraceServiceRequest } from "./json.ts";
import { type AnyValue, countSpans, type ExportTraceServiceRequest } from "./model.ts";
import { decodeExportTraceServiceRequest, ProtobufError } from "./protobuf.ts";
import {
	bytesOf,
	dbl,
	encodeExportTraceServiceRequest,
	int,
	kv,
	makeSpan,
	requestOf,
	str,
} from "./test-encoder.ts";

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Response(bytes).body?.pipeThrough(new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function decodeRecorded(recorded: RecordedExport): Promise<ExportTraceServiceRequest> {
	const body = bodyOf(recorded);
	return decodeExportTraceServiceRequest(
		recorded.contentEncoding === "gzip" ? await gunzip(body) : body,
	);
}

function refuses(bytes: number[] | Uint8Array): string {
	try {
		decodeExportTraceServiceRequest(Uint8Array.from(bytes));
	} catch (error) {
		if (error instanceof ProtobufError) return error.message;
		throw error;
	}
	throw new Error("decoded");
}

/** One span whose one attribute is `value`, encoded. */
function withAttribute(value: Parameters<typeof kv>[1]): Uint8Array {
	return encodeExportTraceServiceRequest(
		requestOf([makeSpan(bytesOf(16, 1), bytesOf(8, 1), new Uint8Array(0), 0n, [kv("k", value)])]),
	);
}

function firstSpan(request: ExportTraceServiceRequest) {
	const span = request.resourceSpans[0]?.scopeSpans[0]?.spans[0];
	if (!span) throw new Error("no span");
	return span;
}

describe("real exports decode as the official library decodes them", () => {
	it.each([
		["@opentelemetry/exporter-trace-otlp-proto, gzip", genaiProtoGzip, 4],
		["posthog-python's exporter", pythonProto, 3],
	])("%s", async (_label, recorded, spans) => {
		const decoded = await decodeRecorded(recorded);
		expect(countSpans(decoded)).toBe(spans);
		expect(decoded).toEqual(readExportTraceServiceRequest(recorded.expected));
	});

	it("keeps an exception event, a status and a parent", async () => {
		const decoded = await decodeRecorded(genaiProtoGzip);
		const spans = decoded.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
		const failed = spans.find((span) => span.status?.code === 2);
		expect(failed?.status?.message).toBe("rate limited");
		expect(failed?.events.map((event) => event.name)).toEqual(["exception"]);
		expect(attributesToMap(failed?.events[0]?.attributes ?? [])).toMatchObject({
			"exception.type": "RateLimitError",
			"exception.message": "Too many requests",
		});
		expect(failed?.parentSpanId).toHaveLength(8);
	});
});

describe("what the reader refuses, as prost does", () => {
	it("a truncated varint", () => {
		expect(refuses([0x0a, 0xff])).toBe("buffer underflow");
	});

	it("a length past the end", () => {
		expect(refuses([0x0a, 0x05, 0x00])).toBe("buffer underflow");
	});

	it("a known field on the wrong wire type", () => {
		expect(refuses([0x08, 0x01])).toBe("invalid wire type: 0 (expected 2)");
	});

	it("field number zero", () => {
		expect(refuses([0x00])).toBe("invalid tag value: 0");
	});

	it("wire types 6 and 7", () => {
		expect(refuses([0x0e])).toBe("invalid wire type value: 6");
		expect(refuses([0x0f])).toBe("invalid wire type value: 7");
	});

	it("an end-group with no start", () => {
		expect(refuses([0x4c])).toBe("unexpected end group tag");
	});

	it("a group closed by another field's end-group", () => {
		// Field 9 opens, field 10 closes.
		expect(refuses([0x4b, 0x54])).toBe("unexpected end group tag");
	});

	it("a string that is not UTF-8", () => {
		const bytes = withAttribute(str("x"));
		// The attribute key "k" is the only 0x6b in the encoding.
		const index = bytes.indexOf(0x6b);
		const corrupt = Uint8Array.from(bytes);
		corrupt[index] = 0xff;
		expect(refuses(corrupt)).toBe("invalid string value: data is not UTF-8 encoded");
	});

	it("nesting past prost's recursion limit, but not nesting within it", () => {
		const nest = (depth: number) => {
			let value = str("leaf");
			for (let i = 0; i < depth; i++) value = { kind: "array", values: [value] };
			return withAttribute(value);
		};
		expect(() => decodeExportTraceServiceRequest(nest(40))).not.toThrow();
		expect(refuses(nest(60))).toBe("recursion limit reached");
	});
});

describe("what the reader accepts", () => {
	it("skips unknown fields of every wire type, groups included", () => {
		const unknown = [
			// field 5 varint, field 6 fixed64, field 7 bytes, field 8 fixed32
			0x28, 0x96, 0x01, 0x31, 1, 2, 3, 4, 5, 6, 7, 8, 0x3a, 0x02, 0xaa, 0xbb, 0x45, 1, 2, 3, 4,
			// field 9 group, holding a field 1 varint and a nested field 2 group
			0x4b, 0x08, 0x01, 0x13, 0x14, 0x4c,
		];
		expect(decodeExportTraceServiceRequest(Uint8Array.from(unknown))).toEqual({
			resourceSpans: [],
		});
	});

	// A length-delimited field, for building messages by hand. Lengths stay under 128.
	const field = (number: number, ...body: number[]) => [number * 8 + 2, body.length, ...body];
	const text = (value: string) => [...new TextEncoder().encode(value)];
	const keyValue = (...value: number[][]) => [
		...field(1, ...text("k")),
		...value.flatMap((v) => field(2, ...v)),
	];
	const inSpan = (...attribute: number[]) =>
		Uint8Array.from(field(1, ...field(2, ...field(2, ...field(9, ...attribute)))));

	it("merges a resource sent twice, as protobuf merges messages", () => {
		const resource = (key: string) => field(1, ...field(1, ...field(1, ...text(key))));
		const decoded = decodeExportTraceServiceRequest(
			Uint8Array.from(field(1, ...resource("a"), ...resource("b"))),
		);
		expect(decoded.resourceSpans[0]?.resource?.attributes.map((a) => a.key)).toEqual(["a", "b"]);
	});

	it("takes the last variant of an AnyValue sent twice", () => {
		const stringThenInt = keyValue(field(1, ...text("first")), [0x18, 7]);
		const decoded = decodeExportTraceServiceRequest(inSpan(...stringThenInt));
		expect(firstSpan(decoded).attributes[0]?.value).toEqual({ kind: "int", value: 7n });
	});

	it("accumulates an array value sent twice", () => {
		const array = (item: string) => field(5, ...field(1, ...field(1, ...text(item))));
		const decoded = decodeExportTraceServiceRequest(
			inSpan(...keyValue([...array("a"), ...array("b")])),
		);
		const value = firstSpan(decoded).attributes[0]?.value;
		expect(value ? anyValueToJson(value) : undefined).toEqual(["a", "b"]);
	});

	it.each([
		["a negative int64", int(-5), -5],
		["an int64 past 32 bits", int(2 ** 40), 2 ** 40],
		["a double", dbl(1.25), 1.25],
		["NaN, which JSON cannot hold", dbl(Number.NaN), null],
		["bytes, as hex", { kind: "bytes", value: Uint8Array.from([0xab, 0xcd]) } as AnyValue, "abcd"],
		[
			"a kvlist",
			{ kind: "kvlist", values: [kv("x", int(1)), kv("gone", null)] } as AnyValue,
			{ x: 1 },
		],
		[
			"an array, dropping entries with no value",
			{ kind: "array", values: [str("a"), null] } as AnyValue,
			["a"],
		],
	] as [string, AnyValue, unknown][])("converts %s", (_label, value, json) => {
		const decoded = decodeExportTraceServiceRequest(withAttribute(value));
		const attribute = firstSpan(decoded).attributes[0]?.value;
		expect(attribute ? anyValueToJson(attribute) : undefined).toEqual(json);
	});

	it("reads start and end times as unsigned 64-bit nanoseconds", () => {
		const span = makeSpan(
			bytesOf(16, 1),
			bytesOf(8, 1),
			new Uint8Array(0),
			0xffff_ffff_ffff_ffffn,
			[],
			{
				endTimeUnixNano: 1_704_067_201_500_000_000n,
			},
		);
		const decoded = firstSpan(
			decodeExportTraceServiceRequest(encodeExportTraceServiceRequest(requestOf([span]))),
		);
		expect(decoded.startTimeUnixNano).toBe(0xffff_ffff_ffff_ffffn);
		expect(decoded.endTimeUnixNano).toBe(1_704_067_201_500_000_000n);
	});
});
