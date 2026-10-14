/**
 * An OTLP logs export, `ExportLogsServiceRequest` (opentelemetry-proto
 * v1.11.1: collector/logs/v1, logs/v1, common/v1, resource/v1), with the
 * fields PostHog's capture-logs reads. The protobuf and JSON readers both
 * make it.
 *
 * Unlike the trace model, a key-value pair tells a value not sent from an
 * empty one, as prost and serde do and capture-logs writes them apart.
 */

/** An `AnyValue` with its oneof set; one with none set is `null`. */
export type LogValue =
	| { kind: "string"; value: string }
	| { kind: "bool"; value: boolean }
	| { kind: "int"; value: bigint }
	| { kind: "double"; value: number }
	| { kind: "bytes"; value: Uint8Array }
	| { kind: "array"; values: Array<LogValue | null> }
	| { kind: "kvlist"; values: LogKeyValue[] };

/** A `KeyValue`: `value` undefined where none was sent, null for an empty `AnyValue`. */
export interface LogKeyValue {
	key: string;
	value?: LogValue | null;
}

export interface InstrumentationScope {
	name: string;
	version: string;
}

export interface LogRecord {
	/** Unsigned 64-bit nanoseconds; 0 when unset. */
	timeUnixNano: bigint;
	observedTimeUnixNano: bigint;
	severityNumber: number;
	severityText: string;
	/** Undefined where none was sent, null for an empty one. */
	body?: LogValue | null;
	attributes: LogKeyValue[];
	/** A fixed32: the W3C trace flags and 24 reserved bits. */
	flags: number;
	traceId: Uint8Array;
	spanId: Uint8Array;
	eventName: string;
}

export interface ScopeLogs {
	scope: InstrumentationScope | null;
	logRecords: LogRecord[];
}

export interface ResourceLogs {
	/** The resource's attributes, or null where no resource was sent. */
	resource: { attributes: LogKeyValue[] } | null;
	scopeLogs: ScopeLogs[];
}

export interface ExportLogsServiceRequest {
	resourceLogs: ResourceLogs[];
}

export function emptyLogRecord(): LogRecord {
	return {
		timeUnixNano: 0n,
		observedTimeUnixNano: 0n,
		severityNumber: 0,
		severityText: "",
		attributes: [],
		flags: 0,
		traceId: new Uint8Array(0),
		spanId: new Uint8Array(0),
		eventName: "",
	};
}

export function countLogRecords(request: ExportLogsServiceRequest): number {
	let count = 0;
	for (const rl of request.resourceLogs)
		for (const sl of rl.scopeLogs) count += sl.logRecords.length;
	return count;
}
