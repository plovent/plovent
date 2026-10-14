/**
 * OTLP/JSON logs, read as PostHog's capture-logs reads them
 * (`parse_otel_message`): the shared rules are `otlp-json.ts`'s, one JSON
 * value or JSON Lines whose resource logs are appended in order.
 *
 * **One departure**: `timeUnixNano` and `observedTimeUnixNano` are taken as
 * numbers too, as the OTLP specification requires of a receiver. PostHog's
 * serde takes only strings, and refuses the request.
 */

import type { ExportLogsServiceRequest, LogRecord, ResourceLogs, ScopeLogs } from "./logs-model.ts";
import { emptyLogRecord } from "./logs-model.ts";
import {
	defaulted,
	hexBytes,
	int32,
	list,
	object,
	OtlpJsonError,
	optional,
	parseOtlpJson,
	readAnyValueField,
	readAttributes,
	readResource,
	readScope,
	str,
	u64,
	uint32,
} from "./otlp-json.ts";

/** A body as JSON: one value, else JSON Lines. Throws `OtlpJsonError` where neither reads. */
export function parseLogsJson(body: Uint8Array): ExportLogsServiceRequest {
	return parseOtlpJson(
		body,
		readExportLogsServiceRequest,
		() => ({ resourceLogs: [] }),
		(into, line) => into.resourceLogs.push(...line.resourceLogs),
	);
}

/** A parsed request. Throws `OtlpJsonError`. */
export function readExportLogsServiceRequest(json: unknown): ExportLogsServiceRequest {
	const root = object(json, "ExportLogsServiceRequest");
	// The collector's request has no `serde(default)`: its one field is required.
	if (!("resourceLogs" in root)) throw new OtlpJsonError("missing field `resourceLogs`");
	return { resourceLogs: list(root.resourceLogs, "resourceLogs").map(readResourceLogs) };
}

function readResourceLogs(value: unknown): ResourceLogs {
	const raw = object(value, "ResourceLogs");
	if (raw.schemaUrl !== undefined) str(raw.schemaUrl, "schemaUrl");
	return {
		resource: optional(raw.resource) ? null : { attributes: readResource(raw.resource) },
		scopeLogs: list(defaulted(raw.scopeLogs, []), "scopeLogs").map(readScopeLogs),
	};
}

function readScopeLogs(value: unknown): ScopeLogs {
	const raw = object(value, "ScopeLogs");
	if (raw.schemaUrl !== undefined) str(raw.schemaUrl, "schemaUrl");
	return {
		scope: optional(raw.scope) ? null : readScope(raw.scope),
		logRecords: list(defaulted(raw.logRecords, []), "logRecords").map(readLogRecord),
	};
}

function readLogRecord(value: unknown): LogRecord {
	const raw = object(value, "LogRecord");
	const record = emptyLogRecord();
	if (raw.timeUnixNano !== undefined) record.timeUnixNano = u64(raw.timeUnixNano, "timeUnixNano");
	if (raw.observedTimeUnixNano !== undefined) {
		record.observedTimeUnixNano = u64(raw.observedTimeUnixNano, "observedTimeUnixNano");
	}
	if (raw.severityNumber !== undefined) {
		record.severityNumber = int32(raw.severityNumber, "severityNumber");
	}
	record.severityText = str(defaulted(raw.severityText, ""), "severityText");
	// The patch: `"body": {}` is no body.
	const body = raw.body === undefined ? null : readAnyValueField(raw.body, 0);
	if (body !== null) record.body = body;
	record.attributes = readAttributes(defaulted(raw.attributes, []), 0);
	if (raw.droppedAttributesCount !== undefined) {
		uint32(raw.droppedAttributesCount, "droppedAttributesCount");
	}
	if (raw.flags !== undefined) record.flags = uint32(raw.flags, "flags");
	if (raw.traceId !== undefined) record.traceId = hexBytes(raw.traceId, "traceId");
	if (raw.spanId !== undefined) record.spanId = hexBytes(raw.spanId, "spanId");
	record.eventName = str(defaulted(raw.eventName, ""), "eventName");
	return record;
}
