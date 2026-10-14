/**
 * OTLP/JSON: protobuf's JSON mapping as the OTLP spec amends it — lowerCamelCase
 * keys, trace and span ids in hex, enums as integers, 64-bit integers as
 * strings or numbers, `bytesValue` in base64.
 *
 * PostHog reads it through opentelemetry-proto's serde types, after
 * `patch_otel_json` (rust/capture/src/otel/ingestion.rs) turns an empty
 * `{"value": {}}` into no value and drops null scalars from an `AnyValue`.
 * Those rules are applied here as the value is read. Missing fields take their
 * defaults, unknown keys are ignored, and a field of the wrong type is an
 * error. Where serde would insist on one form of a number, either form is
 * taken here.
 */

import type {
	AnyValue,
	ExportTraceServiceRequest,
	KeyValue,
	Resource,
	ResourceSpans,
	ScopeSpans,
	Span,
	Status,
	TimedEvent,
} from "./model.ts";
import { emptySpan } from "./model.ts";

export class OtlpJsonError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OtlpJsonError";
	}
}

/** serde_json's recursion limit. */
const RECURSION_LIMIT = 128;

/** Reads a parsed OTLP/JSON body. Throws `OtlpJsonError`. */
export function readExportTraceServiceRequest(json: unknown): ExportTraceServiceRequest {
	const root = object(json, "ExportTraceServiceRequest");
	return { resourceSpans: list(root.resourceSpans, "resourceSpans").map(readResourceSpans) };
}

function readResourceSpans(value: unknown): ResourceSpans {
	const rs = object(value, "ResourceSpans");
	return {
		resource: rs.resource === undefined || rs.resource === null ? null : readResource(rs.resource),
		scopeSpans: list(rs.scopeSpans, "scopeSpans").map(readScopeSpans),
	};
}

function readResource(value: unknown): Resource {
	const resource = object(value, "Resource");
	return { attributes: readAttributes(resource.attributes, 0) };
}

function readScopeSpans(value: unknown): ScopeSpans {
	const ss = object(value, "ScopeSpans");
	return { spans: list(ss.spans, "spans").map(readSpan) };
}

function readSpan(value: unknown): Span {
	const raw = object(value, "Span");
	const span = emptySpan();
	span.traceId = hexBytes(raw.traceId, "traceId");
	span.spanId = hexBytes(raw.spanId, "spanId");
	span.parentSpanId = hexBytes(raw.parentSpanId, "parentSpanId");
	span.name = str(raw.name, "name");
	span.startTimeUnixNano = uint64(raw.startTimeUnixNano, "startTimeUnixNano");
	span.endTimeUnixNano = uint64(raw.endTimeUnixNano, "endTimeUnixNano");
	span.attributes = readAttributes(raw.attributes, 0);
	span.events = list(raw.events, "events").map(readSpanEvent);
	span.status = raw.status === undefined || raw.status === null ? null : readStatus(raw.status);
	return span;
}

function readSpanEvent(value: unknown): TimedEvent {
	const raw = object(value, "Event");
	return { name: str(raw.name, "name"), attributes: readAttributes(raw.attributes, 0) };
}

function readStatus(value: unknown): Status {
	const raw = object(value, "Status");
	return { code: enumValue(raw.code, "code"), message: str(raw.message, "message") };
}

function readAttributes(value: unknown, depth: number): KeyValue[] {
	return list(value, "attributes").map((item) => readKeyValue(item, depth));
}

function readKeyValue(value: unknown, depth: number): KeyValue {
	const raw = object(value, "KeyValue");
	return { key: str(raw.key, "key"), value: readAnyValue(raw.value, depth + 1) };
}

/** An `AnyValue`, or null for no value: absent, `null`, `{}`, or only null scalars. */
function readAnyValue(value: unknown, depth: number): AnyValue | null {
	if (depth > RECURSION_LIMIT) throw new OtlpJsonError("recursion limit exceeded");
	if (value === undefined || value === null) return null;
	const raw = object(value, "AnyValue");
	if (raw.stringValue !== undefined && raw.stringValue !== null) {
		return { kind: "string", value: str(raw.stringValue, "stringValue") };
	}
	if (raw.boolValue !== undefined && raw.boolValue !== null) {
		if (typeof raw.boolValue !== "boolean") throw typeError("boolValue", "a boolean");
		return { kind: "bool", value: raw.boolValue };
	}
	if (raw.intValue !== undefined && raw.intValue !== null) {
		return { kind: "int", value: int64(raw.intValue, "intValue") };
	}
	if (raw.doubleValue !== undefined && raw.doubleValue !== null) {
		return { kind: "double", value: double(raw.doubleValue, "doubleValue") };
	}
	if (raw.arrayValue !== undefined && raw.arrayValue !== null) {
		const array = object(raw.arrayValue, "ArrayValue");
		return {
			kind: "array",
			values: list(array.values, "values").map((item) => readAnyValue(item, depth + 1)),
		};
	}
	if (raw.kvlistValue !== undefined && raw.kvlistValue !== null) {
		const kvlist = object(raw.kvlistValue, "KeyValueList");
		return { kind: "kvlist", values: readAttributes(kvlist.values, depth + 1) };
	}
	if (raw.bytesValue !== undefined && raw.bytesValue !== null) {
		return { kind: "bytes", value: base64Bytes(raw.bytesValue, "bytesValue") };
	}
	return null;
}

function object(value: unknown, what: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw typeError(what, "an object");
	}
	return value as Record<string, unknown>;
}

function list(value: unknown, what: string): unknown[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw typeError(what, "an array");
	return value;
}

function str(value: unknown, what: string): string {
	if (value === undefined || value === null) return "";
	if (typeof value !== "string") throw typeError(what, "a string");
	return value;
}

function enumValue(value: unknown, what: string): number {
	if (value === undefined || value === null) return 0;
	if (typeof value !== "number" || !Number.isInteger(value)) throw typeError(what, "an integer");
	return value;
}

function uint64(value: unknown, what: string): bigint {
	if (value === undefined || value === null) return 0n;
	const parsed = integer(value, what);
	if (parsed < 0n || parsed > 0xffff_ffff_ffff_ffffn) throw typeError(what, "a u64");
	return parsed;
}

function int64(value: unknown, what: string): bigint {
	const parsed = integer(value, what);
	if (parsed < -(2n ** 63n) || parsed >= 2n ** 63n) throw typeError(what, "an i64");
	return parsed;
}

function integer(value: unknown, what: string): bigint {
	if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
	if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
	throw typeError(what, "an integer");
}

function double(value: unknown, what: string): number {
	if (typeof value === "number") return value;
	// Protobuf's JSON mapping spells the non-finite values, and a string number is allowed.
	if (value === "NaN") return Number.NaN;
	if (value === "Infinity") return Number.POSITIVE_INFINITY;
	if (value === "-Infinity") return Number.NEGATIVE_INFINITY;
	if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
		return Number(value);
	}
	throw typeError(what, "a number");
}

function hexBytes(value: unknown, what: string): Uint8Array {
	const hex = str(value, what);
	if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw typeError(what, "a hex string");
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

function base64Bytes(value: unknown, what: string): Uint8Array {
	const text = str(value, what);
	// Both alphabets, padded or not, as protobuf's JSON parsers accept.
	const normalized = text.replaceAll("-", "+").replaceAll("_", "/");
	if (
		!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) ||
		normalized.replace(/=+$/, "").length % 4 === 1
	) {
		throw typeError(what, "base64");
	}
	const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
	return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function typeError(what: string, expected: string): OtlpJsonError {
	return new OtlpJsonError(`invalid ${what}: expected ${expected}`);
}
