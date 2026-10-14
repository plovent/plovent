/**
 * `/i/v1/logs`: PostHog's OpenTelemetry logs intake, where posthog-js's
 * `captureLog` and console capture, posthog-node and any OTLP/HTTP log
 * exporter send. Each log record becomes a row of the `logs` table (API.md
 * §5.23).
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2: `export_logs_http` in
 * rust/capture-logs/src/service.rs, `KafkaLogRow::new` (`log_record.rs`),
 * and the decoding the logs table's Kafka view does of attribute values
 * (`posthog/clickhouse/logs/logs34.py`). The token and the body are read as
 * for every signal (`signal.ts`); the body is decoded as protobuf, else as
 * one JSON value, else as JSON Lines.
 *
 * Its record-to-row rules are `logRow`'s.
 */

import { type LogRow, NO_SPAN_ID, NO_TRACE_ID } from "@plovent/schema";
import { WireDecodeError } from "../types.ts";
import { serdeJson, serdeString, serdeText } from "./jsontext.ts";
import { parseLogsJson } from "./logs-json.ts";
import type {
	ExportLogsServiceRequest,
	InstrumentationScope,
	LogKeyValue,
	LogRecord,
} from "./logs-model.ts";
import { decodeExportLogsServiceRequest } from "./logs-protobuf.ts";
import { OtlpJsonError } from "./otlp-json.ts";
import { ProtobufError } from "./protobuf.ts";
import {
	overrideTime,
	rfc3339Nanos,
	signalBody,
	signalToken,
	storedAttributes,
	upperHex,
	uuidV7,
} from "./signal.ts";

/** The intake, with and without its trailing slash: PostHog's route, and OTLP's default. */
export const LOGS_PATHS: ReadonlySet<string> = new Set([
	"/i/v1/logs",
	"/i/v1/logs/",
	"/v1/logs",
	"/v1/logs/",
]);

/** What an export's body says, and who sent it. */
export interface OtlpLogs {
	token: string;
	request: ExportLogsServiceRequest;
	/** The body's size once decompressed. */
	bytes: number;
}

/** protobuf, else one JSON value, else JSON Lines; a 400 where none reads. */
export function decodeLogs(body: Uint8Array): ExportLogsServiceRequest {
	let protobuf: string;
	try {
		return decodeExportLogsServiceRequest(body);
	} catch (error) {
		if (!(error instanceof ProtobufError)) throw error;
		protobuf = error.message;
	}
	try {
		return parseLogsJson(body);
	} catch (error) {
		if (!(error instanceof OtlpJsonError)) throw error;
		throw new WireDecodeError(
			`Failed to decode JSON: ${error.message} or Protobuf: ${protobuf}`,
			400,
		);
	}
}

/** Reads, authenticates and decodes an export. Refusals are `WireDecodeError`s. */
export async function readOtlpLogs(request: Request): Promise<OtlpLogs> {
	const token = signalToken(request);
	const body = await signalBody(request);
	return { token, request: decodeLogs(body), bytes: body.length };
}

// ---------------------------------------------------------------------------
// Records to rows.

function severityFor(lowered: string): string | null {
	switch (lowered) {
		case "critical":
		case "fatal":
		case "crit":
		case "alert":
		case "emerg":
			return "fatal";
		case "error":
		case "err":
		case "eror":
			return "error";
		case "warn":
		case "warning":
			return "warn";
		case "info":
		case "information":
		case "informational":
			return "info";
		case "debug":
		case "dbug":
			return "debug";
		case "trace":
			return "trace";
		default:
			return null;
	}
}

/** capture-logs' `normalize_severity_text`: a known word folded, anything else `info`. */
export function normalizeSeverityText(text: string): string {
	return severityFor(text.toLowerCase()) ?? "info";
}

const SEVERITY_NUMBERS: Readonly<Record<string, number>> = {
	trace: 1,
	debug: 5,
	info: 9,
	warn: 13,
	error: 17,
	fatal: 21,
};

export function severityTextToNumber(text: string): number {
	return SEVERITY_NUMBERS[text] ?? 0;
}

/** OTLP's ranges, 1-4 trace to 21-24 fatal; anything else `unknown`. */
export function severityNumberToText(number: number): string {
	if (number >= 1 && number <= 24) {
		return (["trace", "debug", "info", "warn", "error", "fatal"] as const)[
			Math.floor((number - 1) / 4)
		] as string;
	}
	return "unknown";
}

/** The keys a JSON body names its level under, in the order they are looked for. */
const SEVERITY_KEYS = ["level", "severity", "log.level", "config.log_level"] as const;

/** capture-logs' `try_extract_severity`: a JSON object body's level, where it names a known one. */
export function extractSeverity(body: string): string | null {
	if (!body.trimStart().startsWith("{")) return null;
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	for (const key of SEVERITY_KEYS) {
		const found = Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
		if (typeof found !== "string") continue;
		const text = severityFor(found.trim().toLowerCase());
		if (text !== null) return text;
	}
	return null;
}

const utf8 = new TextEncoder();

/** Bytes in a text, as Rust's `len` counts a string. */
const byteLength = (text: string) => utf8.encode(text).length;

/**
 * capture-logs' sum over a hash map of attributes: each key's bytes and its
 * value's serde text's, a repeated key counted once, at its last value.
 */
export function attributeBytes(values: readonly LogKeyValue[]): number {
	const last = new Map<string, LogKeyValue["value"]>();
	for (const kv of values) last.set(kv.key, kv.value);
	let total = 0;
	for (const [key, value] of last) total += byteLength(key) + byteLength(serdeText(value));
	return total;
}

/**
 * A resource's fingerprint: the first 8 bytes of a SHA-256 of its
 * attributes, sorted, as an unsigned decimal. PostHog's is ClickHouse's
 * `cityHash64` of the same map; it identifies a resource and is no more.
 */
export async function resourceFingerprint(attributes: Record<string, string>): Promise<string> {
	const pairs = Object.keys(attributes)
		.sort()
		.map((key) => [key, attributes[key]]);
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify(pairs)),
	);
	return new DataView(digest).getBigUint64(0).toString();
}

/**
 * One record as capture-logs makes its row (`KafkaLogRow::new`), and its
 * attributes as PostHog's table keeps them:
 *
 * - **body**: a string's text; any other value's JSON; nothing, empty.
 * - **severity**: the text folded to a known word, else `info`; a JSON
 *   object body's `level`, `severity`, `log.level` or `config.log_level`
 *   overrides both; then a severity number above 0 names the text, and the
 *   number is the body's where it named one, else the record's. Otherwise
 *   the number is the text's.
 * - **service_name**: the resource's `service.name`, a string's text or
 *   any other value's JSON; **instrumentation_scope** `name@version`.
 * - **ids**: kept where 16 and 8 bytes long, else zeros.
 * - **timestamp**: the record's, or arrival where unset; a time more than a
 *   day from arrival is arrival, the record's own kept in the attribute
 *   `$originalTimestamp`. `observedTimeUnixNano` is not read.
 *
 * Where PostHog's table keeps `$originalTimestamp` empty (its view reads the
 * RFC 3339 text as JSON, and finds none), it is kept here as sent.
 */
export function logRow(
	record: LogRecord,
	resource: Record<string, string>,
	serviceName: string,
	fingerprint: string,
	scope: InstrumentationScope | null,
	project: string,
	now: number,
	/** The resource's attributes' bytes, as `attributeBytes` counts them. */
	resourceBytes = 0,
): { row: LogRow; overridden: boolean } {
	const body =
		record.body === undefined || record.body === null
			? ""
			: record.body.kind === "string"
				? record.body.value
				: serdeJson(record.body);

	let severityText = normalizeSeverityText(record.severityText);
	let severityNumber = record.severityNumber;
	const named = extractSeverity(body);
	if (named !== null) {
		severityText = named;
		severityNumber = severityTextToNumber(named);
	}
	if (record.severityNumber > 0) severityText = severityNumberToText(record.severityNumber);
	else severityNumber = severityTextToNumber(severityText);

	const attributes = storedAttributes(record.attributes);
	let attributesBytes = attributeBytes(record.attributes);

	const { nanos, sent, overridden } = overrideTime(record.timeUnixNano, now);
	if (overridden) {
		const original = rfc3339Nanos(sent);
		// Counted as capture-logs counts it: inserted as text, over any sent under the key.
		const given = record.attributes.findLast((kv) => kv.key === "$originalTimestamp");
		if (given) attributesBytes -= byteLength(given.key) + byteLength(serdeText(given.value));
		attributesBytes += byteLength("$originalTimestamp") + byteLength(original);
		attributes.$originalTimestamp = original;
	}
	const instrumentationScope = scope ? `${scope.name}@${scope.version}` : "";
	// capture-logs' `compute_kafka_log_row_bytes`: the scope and event name only when long.
	const bytes =
		byteLength(body) +
		(byteLength(instrumentationScope) > 50 ? byteLength(instrumentationScope) : 0) +
		(byteLength(record.eventName) > 50 ? byteLength(record.eventName) : 0) +
		resourceBytes +
		attributesBytes;

	return {
		row: {
			project_id: project,
			uuid: uuidV7(now),
			trace_id: record.traceId.length === 16 ? upperHex(record.traceId) : NO_TRACE_ID,
			span_id: record.spanId.length === 8 ? upperHex(record.spanId) : NO_SPAN_ID,
			trace_flags: record.flags,
			timestamp: Number(nanos / 1000n),
			observed_timestamp: now * 1000,
			body,
			severity_text: severityText,
			severity_number: severityNumber,
			service_name: serviceName,
			resource_attributes: resource,
			resource_fingerprint: fingerprint,
			instrumentation_scope: instrumentationScope,
			event_name: record.eventName,
			attributes,
			bytes_uncompressed: bytes,
		},
		overridden,
	};
}

/** Every record of an export as a row, and how many had their time overridden. */
export async function logRows(
	request: ExportLogsServiceRequest,
	project: string,
	now: number,
): Promise<{ rows: LogRow[]; overridden: number }> {
	const rows: LogRow[] = [];
	let overridden = 0;
	for (const resourceLogs of request.resourceLogs) {
		const attributes = resourceLogs.resource?.attributes ?? [];
		const resource = storedAttributes(attributes);
		const named = attributes.findLast((kv) => kv.key === "service.name");
		const serviceName = named ? serdeString(named.value) : "";
		const fingerprint = await resourceFingerprint(resource);
		const resourceBytes = attributeBytes(attributes);
		for (const scopeLogs of resourceLogs.scopeLogs) {
			for (const record of scopeLogs.logRecords) {
				const made = logRow(
					record,
					resource,
					serviceName,
					fingerprint,
					scopeLogs.scope,
					project,
					now,
					resourceBytes,
				);
				rows.push(made.row);
				if (made.overridden) overridden++;
			}
		}
	}
	return { rows, overridden };
}
