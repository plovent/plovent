/**
 * Spans as the tests read them: rows made by hand, as PostHog's tracing tests
 * insert theirs (`products/tracing/backend/tests/` at `0567622`), each as
 * intake would have written it, its attributes counted into `log_attributes`
 * beside it. And beside them another project's, the same spans, colliding on
 * every id and name, which no read of the test project's may count. Each
 * table is written for DuckDB, and for DataFusion, the engine Basin SQL runs
 * on.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	microsIso,
	NO_SPAN_ID,
	NO_TRACE_ID,
	type SpanRow,
	spanAttributeRows,
} from "@plovent/schema";
import { DuckDbEngine } from "./duckdb.ts";
import type { FusionTable } from "./engines.fixture.ts";
import { fingerprintOf, micros } from "./logs.fixture.ts";
import { type Made, madeFixture } from "./made.fixture.ts";
import { OTHER_PROJECT, writeFixture } from "./questions.fixture.ts";

export { micros };

/** A trace id from a number, as PostHog's tests make one: its 16 bytes, here as upper-case hex. */
export const traceHex = (n: number) => n.toString(16).toUpperCase().padStart(32, "0");

/** A span id from a number: its 8 bytes. */
export const spanHex = (n: number) => n.toString(16).toUpperCase().padStart(16, "0");

/**
 * A span as intake makes it, from what a test says of it: its start, and its
 * end where it has one; its service as its resource's `service.name`; its id
 * made of its trace and span, as intake's is, so the same span sent twice
 * has one.
 */
export function spanRowOf(
	fields: Partial<SpanRow> & { timestamp: number; service_name?: string },
): SpanRow {
	const resource: Record<string, string> = {
		...(fields.service_name === undefined ? {} : { "service.name": fields.service_name }),
		...fields.resource_attributes,
	};
	const traceId = fields.trace_id ?? NO_TRACE_ID;
	const spanId = fields.span_id ?? NO_SPAN_ID;
	const end = fields.end_time ?? fields.timestamp;
	return {
		project_id: "test",
		uuid: fields.uuid ?? `${traceId.toLowerCase()}-${spanId.toLowerCase()}`,
		trace_id: traceId,
		span_id: spanId,
		parent_span_id: NO_SPAN_ID,
		trace_state: "",
		name: "",
		kind: 2,
		trace_flags: 1,
		end_time: end,
		duration_nanos: Math.max(0, end - fields.timestamp) * 1000,
		observed_timestamp: fields.timestamp,
		service_name: resource["service.name"] ?? "",
		resource_fingerprint: fingerprintOf(resource),
		instrumentation_scope: "",
		attributes: {},
		dropped_attributes_count: 0,
		events: [],
		dropped_events_count: 0,
		links: [],
		dropped_links_count: 0,
		status_code: 0,
		status_message: "",
		distinct_id: "",
		session_id: "",
		bytes_uncompressed: 0,
		...fields,
		resource_attributes: resource,
	};
}

const at = (text: string) => micros(text);
const ms = (n: number) => n * 1000;

/**
 * The tests' sample: four traces of PostHog's tests' shapes, on 2026-06-02,
 * and roots spread over the hour after 08:00 for the series. One span is
 * stored twice, as an exporter resends one; the first trace's root names a
 * person and a session.
 */
export function sampleSpans(): SpanRow[] {
	const base = at("2026-06-02 08:00:00");
	const rows: SpanRow[] = [
		// Trace 1: a request on `web`, its query failing.
		spanRowOf({
			trace_id: traceHex(1),
			span_id: spanHex(11),
			name: "GET /api",
			service_name: "web",
			timestamp: base,
			end_time: base + ms(120),
			attributes: { "http.method": "GET", "http.status_code": "200", "code.lineno": "42" },
			resource_attributes: { "k8s.pod.name": "web-7f9c" },
			distinct_id: "user-1",
			session_id: "0197a1b2-0000-7000-8000-000000000001",
		}),
		spanRowOf({
			trace_id: traceHex(1),
			span_id: spanHex(12),
			parent_span_id: spanHex(11),
			name: "db query",
			service_name: "web",
			kind: 3,
			timestamp: base + ms(10),
			end_time: base + ms(90),
			status_code: 2,
			status_message: "timeout",
			attributes: { "db.statement": "SELECT 1", "code.filepath": "src/db.rs" },
			resource_attributes: { "k8s.pod.name": "web-7f9c" },
			events: [
				{
					time_unix_nano: "1780387200050000000",
					name: "exception",
					attributes: { "exception.message": "timeout" },
					dropped_attributes_count: 0,
				},
			],
		}),
		spanRowOf({
			trace_id: traceHex(1),
			span_id: spanHex(13),
			parent_span_id: spanHex(11),
			name: "redis",
			service_name: "cache",
			kind: 3,
			timestamp: base + ms(50),
			end_time: base + ms(55),
		}),
		// Trace 2: a webhook on `worker`, a child on `web`.
		spanRowOf({
			trace_id: traceHex(2),
			span_id: spanHex(21),
			name: "POST /webhook",
			service_name: "worker",
			timestamp: base + ms(1000),
			end_time: base + ms(1000) + 1500,
			attributes: { "http.method": "POST", "http.status_code": "500ok" },
		}),
		spanRowOf({
			trace_id: traceHex(2),
			span_id: spanHex(22),
			parent_span_id: spanHex(21),
			name: "redis_cluster.discovery",
			service_name: "web",
			timestamp: base + ms(1000) + 100,
			end_time: base + ms(1000) + 3600,
			links: [
				{
					trace_id: traceHex(1),
					span_id: spanHex(11),
					trace_state: "",
					attributes: {},
					dropped_attributes_count: 0,
					flags: 1,
				},
			],
		}),
		// Trace 3: a health check, stored twice.
		spanRowOf({
			trace_id: traceHex(3),
			span_id: spanHex(31),
			name: "GET /health",
			service_name: "api",
			timestamp: base + ms(2000),
			end_time: base + ms(2700),
			status_code: 1,
		}),
		{
			...spanRowOf({
				trace_id: traceHex(3),
				span_id: spanHex(31),
				name: "GET /health",
				service_name: "api",
				timestamp: base + ms(2000),
				end_time: base + ms(2700),
				status_code: 1,
			}),
			observed_timestamp: base + ms(60_000),
		},
		// Trace 4: flag matching, five seconds, its source file named.
		spanRowOf({
			trace_id: traceHex(4),
			span_id: spanHex(41),
			name: "match_flags",
			service_name: "flags",
			timestamp: base + ms(3000),
			end_time: base + ms(8000),
			attributes: { "code.filepath": "feature-flags/src/flags/flag_matching.rs" },
		}),
	];
	// Roots over the hour: one every five minutes, on `web` and `api` in turn.
	for (let i = 0; i < 12; i++) {
		rows.push(
			spanRowOf({
				trace_id: traceHex(100 + i),
				span_id: spanHex(1000 + i),
				name: i % 2 === 0 ? "GET /api" : "GET /health",
				service_name: i % 2 === 0 ? "web" : "api",
				timestamp: base + ms(i * 300_000 + 4000),
				end_time: base + ms(i * 300_000 + 4000 + 2 ** i),
				status_code: i % 5 === 0 ? 2 : 0,
			}),
		);
	}
	return rows;
}

const space = (us: number) => microsIso(us).replace("T", " ").replace("Z", "");

/** Each row as the table holds it, arriving a second after it was observed. */
function records(rows: readonly SpanRow[]) {
	return rows.map((row) => ({
		...row,
		timestamp: space(row.timestamp),
		end_time: space(row.end_time),
		observed_timestamp: space(row.observed_timestamp),
		resource_attributes: JSON.stringify(row.resource_attributes),
		attributes: JSON.stringify(row.attributes),
		events: JSON.stringify(row.events),
		links: JSON.stringify(row.links),
		__ingest_ts: space(row.observed_timestamp + 1_000_000),
	}));
}

/** The attributes counted, as intake counts them, a row arriving a second after its latest span. */
function attributeRecords(rows: readonly SpanRow[]) {
	const arrival = new Map<number, number>();
	for (const row of rows) {
		const bucket = Math.floor(row.timestamp / 600_000_000) * 600_000_000;
		arrival.set(bucket, Math.max(arrival.get(bucket) ?? 0, row.observed_timestamp));
	}
	return spanAttributeRows(rows).map((row) => ({
		...row,
		time_bucket: space(row.time_bucket * 1000),
		__ingest_ts: space((arrival.get(row.time_bucket * 1000) ?? row.time_bucket * 1000) + 1_000_000),
	}));
}

/** The test project's rows, and the other project's beside them: the same spans, colliding. */
function shared(rows: readonly SpanRow[]) {
	const others = rows.map((row) => ({
		...row,
		project_id: OTHER_PROJECT,
		uuid: `${OTHER_PROJECT}-${row.uuid}`,
	}));
	return {
		spans: [...records(rows), ...records(others)],
		attributes: [...attributeRecords(rows), ...attributeRecords(others)],
	};
}

const SPAN_COLUMNS = `{project_id: 'VARCHAR', uuid: 'VARCHAR', trace_id: 'VARCHAR', span_id: 'VARCHAR',
	parent_span_id: 'VARCHAR', trace_state: 'VARCHAR', name: 'VARCHAR', kind: 'INTEGER', trace_flags: 'BIGINT',
	timestamp: 'VARCHAR', end_time: 'VARCHAR', duration_nanos: 'BIGINT', observed_timestamp: 'VARCHAR',
	service_name: 'VARCHAR', resource_attributes: 'VARCHAR', resource_fingerprint: 'VARCHAR',
	instrumentation_scope: 'VARCHAR', attributes: 'VARCHAR', dropped_attributes_count: 'INTEGER',
	events: 'VARCHAR', dropped_events_count: 'INTEGER', links: 'VARCHAR', dropped_links_count: 'INTEGER',
	status_code: 'INTEGER', status_message: 'VARCHAR', distinct_id: 'VARCHAR', session_id: 'VARCHAR',
	bytes_uncompressed: 'BIGINT', __ingest_ts: 'VARCHAR'}`;

const ATTRIBUTE_COLUMNS = `{project_id: 'VARCHAR', time_bucket: 'VARCHAR', service_name: 'VARCHAR',
	resource_fingerprint: 'VARCHAR', severity_text: 'VARCHAR', attribute_type: 'VARCHAR',
	attribute_key: 'VARCHAR', attribute_value: 'VARCHAR', attribute_count: 'BIGINT', __ingest_ts: 'VARCHAR'}`;

/** The spans and their attributes counted, as Parquet in `dir`: each table's file, by its local name. */
function spansTables(rows: readonly SpanRow[], dir: string): Record<string, string> {
	const tabled = shared(rows);
	writeFileSync(
		join(dir, "spans.jsonl"),
		tabled.spans.map((row) => JSON.stringify(row)).join("\n"),
	);
	writeFileSync(
		join(dir, "span_attributes.jsonl"),
		tabled.attributes.map((row) => JSON.stringify(row)).join("\n"),
	);
	const tables = {
		spans: join(dir, "spans.parquet"),
		log_attributes: join(dir, "span_attributes.parquet"),
	};
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT * REPLACE (CAST(timestamp AS TIMESTAMP) AS timestamp,
		                         CAST(end_time AS TIMESTAMP) AS end_time,
		                         CAST(observed_timestamp AS TIMESTAMP) AS observed_timestamp,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "spans.jsonl")}', format = 'newline_delimited', columns = ${SPAN_COLUMNS}))
		 TO '${tables.spans}' (FORMAT PARQUET);
		 COPY (SELECT * REPLACE (CAST(time_bucket AS TIMESTAMP) AS time_bucket,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "span_attributes.jsonl")}', format = 'newline_delimited', columns = ${ATTRIBUTE_COLUMNS}))
		 TO '${tables.log_attributes}' (FORMAT PARQUET);`,
	]);
	return tables;
}

/**
 * A DuckDB engine over the spans and their attributes counted, and its
 * cleanup; and over `events`, as `madeEngine` writes them, where a test asks
 * of the AI events on its traces.
 */
export function tracesEngine(
	rows: readonly SpanRow[],
	events: readonly Made[] = [],
): { engine: DuckDbEngine; done: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "traces-"));
	const tables = {
		...(events.length > 0 ? writeFixture(madeFixture([...events]), dir) : {}),
		...spansTables(rows, dir),
	};
	const engine = new DuckDbEngine({ tables });
	return { engine, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The same tables as DataFusion takes them. */
export function tracesFusionTables(rows: readonly SpanRow[]): Record<string, FusionTable> {
	const tabled = shared(rows);
	return {
		spans: {
			columns: {
				project_id: "string",
				uuid: "string",
				trace_id: "string",
				span_id: "string",
				parent_span_id: "string",
				trace_state: "string",
				name: "string",
				kind: "int",
				trace_flags: "int",
				timestamp: "timestamp",
				end_time: "timestamp",
				duration_nanos: "int",
				observed_timestamp: "timestamp",
				service_name: "string",
				resource_attributes: "string",
				resource_fingerprint: "string",
				instrumentation_scope: "string",
				attributes: "string",
				dropped_attributes_count: "int",
				events: "string",
				dropped_events_count: "int",
				links: "string",
				dropped_links_count: "int",
				status_code: "int",
				status_message: "string",
				distinct_id: "string",
				session_id: "string",
				bytes_uncompressed: "int",
				__ingest_ts: "timestamp",
			},
			rows: tabled.spans,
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
			rows: tabled.attributes,
		},
	};
}
