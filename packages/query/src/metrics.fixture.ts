/**
 * Metrics as the tests write them: PostHog's seeder
 * (`products/metrics/backend/tests/_seeder.py` at `6e7cc9f`), a series' points
 * with its labels, as intake would have made the rows and their rollup.
 * Each table is written for DuckDB, and for DataFusion, the engine Basin SQL
 * runs on.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MetricRow, metricAttributeRows, microsIso } from "@plovent/schema";
import { DuckDbEngine } from "./duckdb.ts";
import type { FusionTable } from "./engines.fixture.ts";

/** A stable 64-bit fingerprint of what names a series, in decimal: any such works, as PostHog's seeder says. */
function fingerprint(parts: unknown[]): string {
	const digest = createHash("sha256").update(JSON.stringify(parts)).digest();
	return new DataView(digest.buffer, digest.byteOffset, digest.byteLength)
		.getBigUint64(0)
		.toString();
}

/** What `seed_metric` takes: one series' points, as epoch microseconds and values. */
export interface Seed {
	metric_name: string;
	points: ReadonlyArray<readonly [number, number | null]>;
	labels?: Record<string, string>;
	resource_labels?: Record<string, string>;
	metric_type?: string;
	service_name?: string;
	aggregation_temporality?: string;
	is_monotonic?: boolean;
	histogram_bounds?: number[];
	histogram_counts?: number[];
	unit?: string;
	trace_id?: string;
	span_id?: string;
	count?: number;
	project_id?: string;
}

let made = 0;

/**
 * `seed_metric`: a row per point, all of one series, its fingerprint over
 * the metric, type, service and labels, `$originalTimestamp` aside, as
 * intake takes it.
 */
export function seedMetric(seed: Seed): MetricRow[] {
	const attributes = { ...seed.labels };
	const resource = { ...seed.resource_labels };
	const type = seed.metric_type ?? "gauge";
	const service = seed.service_name ?? "test-service";
	const identity = Object.entries(attributes)
		.filter(([key]) => key !== "$originalTimestamp")
		.sort();
	const series = fingerprint([
		seed.metric_name,
		type,
		service,
		Object.entries(resource).sort(),
		identity,
	]);
	return seed.points.map(([timestamp, value]) => {
		made++;
		return {
			project_id: seed.project_id ?? "test",
			uuid: `0192d0a8-0000-7000-8000-${String(made).padStart(12, "0")}`,
			trace_id: seed.trace_id ?? "",
			span_id: seed.span_id ?? "",
			trace_flags: 0,
			timestamp,
			observed_timestamp: timestamp,
			service_name: service,
			metric_name: seed.metric_name,
			metric_type: type,
			value,
			count: seed.count ?? 1,
			histogram_bounds: seed.histogram_bounds ?? [],
			histogram_counts: (seed.histogram_counts ?? []).map(String),
			unit: seed.unit ?? "",
			aggregation_temporality: seed.aggregation_temporality ?? "cumulative",
			is_monotonic: seed.is_monotonic ?? false,
			resource_attributes: resource,
			instrumentation_scope: "",
			attributes,
			series_fingerprint: series,
		};
	});
}

const space = (micros: number) => microsIso(micros).replace("T", " ").replace("Z", "");

/** Each row as the tables hold it, arriving a second after it was observed. */
function records(rows: readonly MetricRow[]) {
	return rows.map((row) => ({
		...row,
		timestamp: space(row.timestamp),
		observed_timestamp: space(row.observed_timestamp),
		histogram_bounds: JSON.stringify(row.histogram_bounds),
		histogram_counts: `[${row.histogram_counts.join(",")}]`,
		resource_attributes: JSON.stringify(row.resource_attributes),
		attributes: JSON.stringify(row.attributes),
		__ingest_ts: space(row.observed_timestamp + 1_000_000),
	}));
}

function attributeRecords(rows: readonly MetricRow[]) {
	// A row arrives a second after the latest point it counts was observed.
	return metricAttributeRows(rows).map((row) => ({
		...row,
		time_bucket: space(row.time_bucket * 1000),
		last_seen: space(row.last_seen),
		__ingest_ts: space(row.last_seen + 1_000_000),
	}));
}

/**
 * The rows as the tables hold them: the test project's, and another
 * project's points beside them, in the same series but for their ids and
 * values, which no read of the test project's may count.
 */
function shared(rows: readonly MetricRow[]) {
	const others = rows.map((row) => ({
		...row,
		project_id: "other",
		uuid: `other-${row.uuid}`,
		value: row.value === null ? null : row.value * 2 + 1,
	}));
	return {
		metrics: [...records(rows), ...records(others)],
		attributes: [...attributeRecords(rows), ...attributeRecords(others)],
	};
}

const METRIC_COLUMNS = `{project_id: 'VARCHAR', uuid: 'VARCHAR', trace_id: 'VARCHAR', span_id: 'VARCHAR',
	trace_flags: 'BIGINT', timestamp: 'VARCHAR', observed_timestamp: 'VARCHAR', service_name: 'VARCHAR',
	metric_name: 'VARCHAR', metric_type: 'VARCHAR', value: 'DOUBLE', count: 'BIGINT',
	histogram_bounds: 'VARCHAR', histogram_counts: 'VARCHAR', unit: 'VARCHAR',
	aggregation_temporality: 'VARCHAR', is_monotonic: 'BOOLEAN', resource_attributes: 'VARCHAR',
	instrumentation_scope: 'VARCHAR', attributes: 'VARCHAR', series_fingerprint: 'VARCHAR',
	__ingest_ts: 'VARCHAR'}`;

const ATTRIBUTE_COLUMNS = `{project_id: 'VARCHAR', time_bucket: 'VARCHAR', metric_name: 'VARCHAR',
	metric_type: 'VARCHAR', unit: 'VARCHAR', service_name: 'VARCHAR', attribute_type: 'VARCHAR',
	attribute_key: 'VARCHAR', attribute_value: 'VARCHAR', attribute_count: 'BIGINT',
	last_seen: 'VARCHAR', __ingest_ts: 'VARCHAR'}`;

/** A DuckDB engine over the rows and their rollup, and its cleanup. */
export function metricsEngine(rows: readonly MetricRow[]): {
	engine: DuckDbEngine;
	done: () => void;
} {
	const dir = mkdtempSync(join(tmpdir(), "metrics-"));
	const tabled = shared(rows);
	writeFileSync(
		join(dir, "metrics.jsonl"),
		tabled.metrics.map((row) => JSON.stringify(row)).join("\n"),
	);
	writeFileSync(
		join(dir, "attributes.jsonl"),
		tabled.attributes.map((row) => JSON.stringify(row)).join("\n"),
	);
	const tables = {
		metrics: join(dir, "metrics.parquet"),
		metric_attributes: join(dir, "attributes.parquet"),
	};
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT * REPLACE (CAST(timestamp AS TIMESTAMP) AS timestamp,
		                         CAST(observed_timestamp AS TIMESTAMP) AS observed_timestamp,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "metrics.jsonl")}', format = 'newline_delimited', columns = ${METRIC_COLUMNS}))
		 TO '${tables.metrics}' (FORMAT PARQUET);
		 COPY (SELECT * REPLACE (CAST(time_bucket AS TIMESTAMP) AS time_bucket,
		                         CAST(last_seen AS TIMESTAMP) AS last_seen,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "attributes.jsonl")}', format = 'newline_delimited', columns = ${ATTRIBUTE_COLUMNS}))
		 TO '${tables.metric_attributes}' (FORMAT PARQUET);`,
	]);
	const engine = new DuckDbEngine({ tables });
	return { engine, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The same tables as DataFusion takes them. */
export function metricsFusionTables(rows: readonly MetricRow[]): Record<string, FusionTable> {
	return {
		metrics: {
			columns: {
				project_id: "string",
				uuid: "string",
				trace_id: "string",
				span_id: "string",
				trace_flags: "int",
				timestamp: "timestamp",
				observed_timestamp: "timestamp",
				service_name: "string",
				metric_name: "string",
				metric_type: "string",
				value: "double",
				count: "int",
				histogram_bounds: "string",
				histogram_counts: "string",
				unit: "string",
				aggregation_temporality: "string",
				is_monotonic: "bool",
				resource_attributes: "string",
				instrumentation_scope: "string",
				attributes: "string",
				series_fingerprint: "string",
				__ingest_ts: "timestamp",
			},
			rows: shared(rows).metrics,
		},
		metric_attributes: {
			columns: {
				project_id: "string",
				time_bucket: "timestamp",
				metric_name: "string",
				metric_type: "string",
				unit: "string",
				service_name: "string",
				attribute_type: "string",
				attribute_key: "string",
				attribute_value: "string",
				attribute_count: "int",
				last_seen: "timestamp",
				__ingest_ts: "timestamp",
			},
			rows: shared(rows).attributes,
		},
	};
}
