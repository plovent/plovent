/**
 * Logs as the tests read them: PostHog's own fixture,
 * `products/logs/backend/test/test_logs.jsonnd` at `6e7cc9f` (1,011 rows,
 * gzipped byte for byte in `fixtures/logs/`), as intake would have written
 * its rows; or rows made by hand. Each table is written for DuckDB, and for
 * DataFusion, the engine Basin SQL runs on.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { type LogRow, logAttributeRows, microsIso, NO_SPAN_ID, NO_TRACE_ID } from "@plovent/schema";
import { DuckDbEngine } from "./duckdb.ts";
import type { FusionTable } from "./engines.fixture.ts";

/** The fixture's rows as PostHog's test suite inserts them. */
interface PostHogLogRow {
	uuid: string;
	trace_id: string;
	span_id: string;
	trace_flags: number;
	timestamp: string;
	observed_timestamp: string;
	body: string;
	severity_text: string;
	severity_number: number;
	service_name: string;
	resource_attributes: Record<string, string>;
	instrumentation_scope: string;
	event_name: string;
	attributes_map_str: Record<string, string>;
}

/** `2025-12-16 09:01:22.139425`, UTC, as epoch microseconds. */
export function micros(text: string): number {
	const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z?$/.exec(text);
	if (!match) throw new Error(`not a time: ${text}`);
	return Date.parse(`${match[1]}T${match[2]}Z`) * 1000 + Number((match[3] ?? "").padEnd(6, "0"));
}

/** Base64 of an id's bytes, as PostHog keeps it, to the upper-case hex kept here. */
function hexOf(base64: string, empty: string): string {
	const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
	if (bytes.length === 0) return empty;
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
		.join("")
		.toUpperCase();
}

/** As `resourceFingerprint` makes it at intake, synchronously. */
export function fingerprintOf(attributes: Record<string, string>): string {
	const pairs = Object.keys(attributes)
		.sort()
		.map((key) => [key, attributes[key]]);
	const digest = createHash("sha256").update(JSON.stringify(pairs)).digest();
	return new DataView(digest.buffer, digest.byteOffset, digest.byteLength)
		.getBigUint64(0)
		.toString();
}

/** A row as intake makes it, from what a test says of it. */
export function logRowOf(fields: Partial<LogRow> & { timestamp: number }): LogRow {
	const resource = fields.resource_attributes ?? {};
	return {
		project_id: "test",
		uuid:
			fields.uuid ??
			`0192d0a8-0000-7000-8000-${String(fields.timestamp).slice(-12).padStart(12, "0")}`,
		trace_id: NO_TRACE_ID,
		span_id: NO_SPAN_ID,
		trace_flags: 0,
		observed_timestamp: fields.timestamp,
		body: "",
		severity_text: "info",
		severity_number: 9,
		service_name: resource["service.name"] ?? "",
		resource_fingerprint: fingerprintOf(resource),
		instrumentation_scope: "",
		event_name: "",
		attributes: {},
		bytes_uncompressed: 0,
		...fields,
		resource_attributes: resource,
	};
}

/** PostHog's fixture, as rows: its attribute keys without their `__str`, its ids as hex. */
export function postHogLogs(): LogRow[] {
	const path = new URL("./fixtures/logs/test_logs.jsonnd.gz", import.meta.url).pathname;
	const text = new TextDecoder().decode(gunzipSync(readFileSync(path)));
	return text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => {
			const row = JSON.parse(line) as PostHogLogRow;
			const attributes: Record<string, string> = Object.create(null);
			for (const [key, value] of Object.entries(row.attributes_map_str)) {
				attributes[key.endsWith("__str") ? key.slice(0, -5) : key] = value;
			}
			return logRowOf({
				uuid: row.uuid,
				trace_id: hexOf(row.trace_id, NO_TRACE_ID),
				span_id: hexOf(row.span_id, NO_SPAN_ID),
				trace_flags: row.trace_flags,
				timestamp: micros(row.timestamp),
				observed_timestamp: micros(row.observed_timestamp),
				body: row.body,
				severity_text: row.severity_text,
				severity_number: row.severity_number,
				service_name: row.service_name,
				resource_attributes: row.resource_attributes,
				instrumentation_scope: row.instrumentation_scope,
				event_name: row.event_name,
				attributes,
			});
		});
}

const space = (micros: number) => microsIso(micros).replace("T", " ").replace("Z", "");

/** Each row as the tables hold it, arriving a second after it was observed. */
function records(rows: readonly LogRow[]) {
	return rows.map((row) => ({
		...row,
		timestamp: space(row.timestamp),
		observed_timestamp: space(row.observed_timestamp),
		resource_attributes: JSON.stringify(row.resource_attributes),
		attributes: JSON.stringify(row.attributes),
		__ingest_ts: space(row.observed_timestamp + 1_000_000),
	}));
}

function attributeRecords(rows: readonly LogRow[]) {
	// A row arrives a second after the latest record it counts was observed.
	const arrival = new Map<string, number>();
	for (const row of rows) {
		const bucket = Math.floor(row.timestamp / 600_000_000) * 600_000_000;
		arrival.set(String(bucket), Math.max(arrival.get(String(bucket)) ?? 0, row.observed_timestamp));
	}
	return logAttributeRows(rows).map((row) => ({
		...row,
		time_bucket: space(row.time_bucket * 1000),
		__ingest_ts: space(
			(arrival.get(String(row.time_bucket * 1000)) ?? row.time_bucket * 1000) + 1_000_000,
		),
	}));
}

/**
 * The rows as the tables hold them: the test project's, and another
 * project's records beside them, the same but for their ids, which no read
 * of the test project's may count.
 */
function shared(rows: readonly LogRow[]) {
	const others = rows.map((row) => ({ ...row, project_id: "other", uuid: `other-${row.uuid}` }));
	return {
		logs: [...records(rows), ...records(others)],
		attributes: [...attributeRecords(rows), ...attributeRecords(others)],
	};
}

const LOG_COLUMNS = `{project_id: 'VARCHAR', uuid: 'VARCHAR', trace_id: 'VARCHAR', span_id: 'VARCHAR',
	trace_flags: 'BIGINT', timestamp: 'VARCHAR', observed_timestamp: 'VARCHAR', body: 'VARCHAR',
	severity_text: 'VARCHAR', severity_number: 'INTEGER', service_name: 'VARCHAR',
	resource_attributes: 'VARCHAR', resource_fingerprint: 'VARCHAR', instrumentation_scope: 'VARCHAR',
	event_name: 'VARCHAR', attributes: 'VARCHAR', bytes_uncompressed: 'BIGINT', __ingest_ts: 'VARCHAR'}`;

const ATTRIBUTE_COLUMNS = `{project_id: 'VARCHAR', time_bucket: 'VARCHAR', service_name: 'VARCHAR',
	resource_fingerprint: 'VARCHAR', severity_text: 'VARCHAR', attribute_type: 'VARCHAR',
	attribute_key: 'VARCHAR', attribute_value: 'VARCHAR', attribute_count: 'BIGINT', __ingest_ts: 'VARCHAR'}`;

/** A DuckDB engine over the rows and their attributes counted, and its cleanup. */
export function logsEngine(rows: readonly LogRow[]): { engine: DuckDbEngine; done: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "logs-"));
	const engine = new DuckDbEngine({ tables: writeLogTables(rows, dir) });
	return { engine, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The rows and their attributes counted, as Parquet in `dir`: the `logs` and `log_attributes` tables. */
export function writeLogTables(
	rows: readonly LogRow[],
	dir: string,
): { logs: string; log_attributes: string } {
	const tabled = shared(rows);
	writeFileSync(join(dir, "logs.jsonl"), tabled.logs.map((row) => JSON.stringify(row)).join("\n"));
	writeFileSync(
		join(dir, "attributes.jsonl"),
		tabled.attributes.map((row) => JSON.stringify(row)).join("\n"),
	);
	const tables = {
		logs: join(dir, "logs.parquet"),
		log_attributes: join(dir, "attributes.parquet"),
	};
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT * REPLACE (CAST(timestamp AS TIMESTAMP) AS timestamp,
		                         CAST(observed_timestamp AS TIMESTAMP) AS observed_timestamp,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "logs.jsonl")}', format = 'newline_delimited', columns = ${LOG_COLUMNS}))
		 TO '${tables.logs}' (FORMAT PARQUET);
		 COPY (SELECT * REPLACE (CAST(time_bucket AS TIMESTAMP) AS time_bucket,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "attributes.jsonl")}', format = 'newline_delimited', columns = ${ATTRIBUTE_COLUMNS}))
		 TO '${tables.log_attributes}' (FORMAT PARQUET);`,
	]);
	return tables;
}

/** The same tables as DataFusion takes them. */
export function logsFusionTables(rows: readonly LogRow[]): Record<string, FusionTable> {
	return {
		logs: {
			columns: {
				project_id: "string",
				uuid: "string",
				trace_id: "string",
				span_id: "string",
				trace_flags: "int",
				timestamp: "timestamp",
				observed_timestamp: "timestamp",
				body: "string",
				severity_text: "string",
				severity_number: "int",
				service_name: "string",
				resource_attributes: "string",
				resource_fingerprint: "string",
				instrumentation_scope: "string",
				event_name: "string",
				attributes: "string",
				bytes_uncompressed: "int",
				__ingest_ts: "timestamp",
			},
			rows: shared(rows).logs,
		},
		log_attributes: {
			columns: {
				project_id: "string",
				time_bucket: "timestamp",
				service_name: "string",
				resource_fingerprint: "string",
				severity_text: "string",
				attribute_type: "string",
				attribute_key: "string",
				attribute_value: "string",
				attribute_count: "int",
				__ingest_ts: "timestamp",
			},
			rows: shared(rows).attributes,
		},
	};
}
