/**
 * What the lab's table holds of a run, asked through the deployment's own
 * `POST /v0/sql`: per arm and scenario (a cell), the rows and distinct
 * events stored, each visitor's order, and how long an event took to land.
 *
 * A row is the run's, and its cell's and visitor's, by the properties the
 * load generator gives every event (`packages/lab/src/events.ts`):
 * `lab_run`, `lab_arm`, `lab_scenario` and `lab_visitor`. Not by its
 * distinct id, which cookieless mode replaces with a hash. Every question
 * reads one window and groups by arm and scenario, so a run costs a few
 * scans, not a few per cell.
 *
 * The table has no columns of their own for these (`GET /v0/schema`), so
 * they are read as paths of `properties`, the way the API's SQL reads any
 * path: kept under Basin SQL's 2 KB cap on a JSON document (`jsonCall` in
 * packages/sql), so a scenario's large exceptions do not fail the question.
 * Measured on run lab-20261029222401: a run's breakdown by event, every
 * scenario's, in 11–14 s.
 */

import { readFileSync } from "node:fs";

/** One arm in one scenario. */
export interface CellKey {
	arm: string;
	scenario: string;
}

/** How a cell is named in an answer: `<arm>/<scenario>`. */
export const cellName = (cell: CellKey): string => `${cell.arm}/${cell.scenario}`;

/** How `lab_sent_at` is written: epoch milliseconds or ISO text. */
export type SentAt = "epoch" | "iso";

/** How `lab_sent_at` may be written, in the order a run tries them: the generator writes ISO text. */
export const SENT_AT_TRIES: readonly SentAt[] = ["iso", "epoch"];

/** An answer's columns and rows, as `/v0/sql` gives them. */
export interface SqlAnswer {
	columns: string[];
	rows: unknown[][];
}

const NAME = /^[A-Za-z0-9_.:-]+$/;

/** A name as a SQL string literal: run names are plain, and anything else is refused. */
function literal(value: string): string {
	if (!NAME.test(value)) throw new Error(`lab names are letters, digits and _.:- only: ${value}`);
	return `'${value}'`;
}

/**
 * The run's rows, each with its arm, scenario and visitor, and `columns`
 * besides. The window holds other runs and real traffic too.
 */
function tagged(run: string, columns: string): string {
	return `SELECT properties.lab_arm AS arm, properties.lab_scenario AS scenario,
            properties.lab_visitor AS visitor, ${columns}
        FROM events WHERE properties.lab_run = ${literal(run)}`;
}

/** Rows and distinct events stored, each cell's. */
export function storedQuery(run: string): string {
	return `SELECT arm, scenario, count(*) AS rows, count(DISTINCT uuid) AS events
FROM (${tagged(run, "uuid")}) tagged
GROUP BY arm, scenario`;
}

/**
 * Each visitor's events out of order, each cell's: an event stored before
 * one its client sent earlier (`lab_seq`), by arrival (`created_at`, when
 * ingest took it, so where an arm processed it) and by its own timestamp.
 * A copy counts once, at its first arrival.
 */
export function orderQuery(run: string): string {
	return `WITH once AS (
    SELECT arm, scenario, visitor, uuid, min(created_at) AS arrived, min(timestamp) AS at, min(seq) AS seq
    FROM (${tagged(run, "uuid, created_at, timestamp, CAST(properties.lab_seq AS BIGINT) AS seq")}) tagged
    WHERE seq IS NOT NULL
    GROUP BY arm, scenario, visitor, uuid
), paired AS (
    SELECT arm, scenario, seq,
        lag(seq) OVER (PARTITION BY visitor ORDER BY arrived, seq) AS before_arrival,
        lag(seq) OVER (PARTITION BY visitor ORDER BY at, seq) AS before_time
    FROM once
)
SELECT arm, scenario, count(*) AS checked,
    sum(CASE WHEN before_arrival > seq THEN 1 ELSE 0 END) AS by_arrival,
    sum(CASE WHEN before_time > seq THEN 1 ELSE 0 END) AS by_timestamp
FROM paired
GROUP BY arm, scenario`;
}

/** A timestamp column in epoch milliseconds. */
const epochMs = (column: string) => `CAST(date_part('epoch', ${column}) * 1000 AS BIGINT)`;

/** `lab_sent_at` in epoch milliseconds. */
function sentMs(sentAt: SentAt): string {
	return sentAt === "epoch"
		? "CAST(properties.lab_sent_at AS BIGINT)"
		: epochMs("CAST(properties.lab_sent_at AS TIMESTAMP)");
}

/**
 * How long each event took from its client's making it to `column` (the
 * table's arrival column), each cell's: its quantiles where Basin SQL
 * computes them, else its mean and maximum (`exact`).
 */
export function landedQuery(run: string, column: string, sentAt: SentAt, exact = false): string {
	if (!/^[a-z_]+$/.test(column)) throw new Error(`not a column: ${column}`);
	const spread = exact
		? "avg(ms) AS mean, max(ms) AS max"
		: "approx_percentile_cont(ms, 0.5) AS p50, approx_percentile_cont(ms, 0.95) AS p95, max(ms) AS max";
	return `SELECT arm, scenario, count(*) AS n, ${spread}
FROM (
    SELECT arm, scenario, uuid, min(landed) - min(sent) AS ms
    FROM (${tagged(run, `uuid, ${epochMs(column)} AS landed, ${sentMs(sentAt)} AS sent`)}) tagged
    WHERE sent IS NOT NULL
    GROUP BY arm, scenario, uuid
) each
GROUP BY arm, scenario`;
}

/** The arrival gaps copies are counted in, in milliseconds from their event's first arrival. */
export const GAPS = [
	{ name: "under 1 m", from: 0, to: 60_000 },
	{ name: "1–5 m", from: 60_000, to: 300_000 },
	{ name: "5–15 m", from: 300_000, to: 900_000 },
	{ name: "over 15 m", from: 900_000, to: null },
] as const;

/**
 * Copies stored, each cell's, by how long after its event's first arrival
 * the last copy arrived (`created_at`): a late retry's copies sort by its
 * delay. An event stored three times counts two copies, both in its last
 * copy's gap.
 */
export function gapQuery(run: string): string {
	const buckets = GAPS.map(
		(gap, i) =>
			`sum(CASE WHEN gap_ms >= ${gap.from}${gap.to === null ? "" : ` AND gap_ms < ${gap.to}`} THEN copies ELSE 0 END) AS gap_${i}`,
	).join(",\n    ");
	return `SELECT arm, scenario,
    ${buckets}
FROM (
    SELECT arm, scenario, uuid, count(*) - 1 AS copies, max(arrived) - min(arrived) AS gap_ms
    FROM (${tagged(run, `uuid, ${epochMs("created_at")} AS arrived`)}) tagged
    GROUP BY arm, scenario, uuid
    HAVING count(*) > 1
) copied
GROUP BY arm, scenario`;
}

/** An answer's rows as records by column name, numbers read as numbers. */
export function toRecords(answer: SqlAnswer): Record<string, unknown>[] {
	return answer.rows.map((row) =>
		Object.fromEntries(answer.columns.map((column, i) => [column, asValue(row[i])])),
	);
}

function asValue(value: unknown): unknown {
	if (typeof value === "string" && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(value)) return Number(value);
	return value;
}

/** An answer's records by cell name, `<arm>/<scenario>`. */
export function byCell(answer: SqlAnswer): Map<string, Record<string, unknown>> {
	const out = new Map<string, Record<string, unknown>>();
	for (const record of toRecords(answer)) {
		const { arm, scenario } = record;
		if (typeof arm === "string" && typeof scenario === "string") {
			out.set(cellName({ arm, scenario }), record);
		}
	}
	return out;
}

/** A number from a record, or null. */
export function numberOf(record: Record<string, unknown> | undefined, key: string): number | null {
	const value = record?.[key];
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Where `/v0/sql` is, and what it takes. */
export interface SqlTarget {
	/** The deployment's public URL. */
	url: string;
	/** A token with `sql:read` on the project. */
	token: string;
	project: string;
	window: { from: string; to: string };
}

/** A token from a file, never printed. */
export function tokenFrom(file: string): string {
	return readFileSync(file, "utf8").trim();
}

/** One question to `/v0/sql`. Throws with the API's own words where it refuses. */
export async function ask(target: SqlTarget, query: string): Promise<SqlAnswer> {
	const response = await fetch(`${target.url.replace(/\/$/, "")}/v0/sql`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${target.token}`,
			"content-type": "application/json",
			"x-plovent-project": target.project,
		},
		body: JSON.stringify({ query, window: target.window, limit: 10_000 }),
	});
	const body = (await response.json()) as {
		results?: SqlAnswer | null;
		code?: string;
		detail?: string;
	};
	if (!response.ok || !body.results) {
		throw new Error(
			`/v0/sql ${response.status} ${body.code ?? ""}: ${body.detail ?? "no results"}`,
		);
	}
	return body.results;
}

/** The events table's columns, from `GET /v0/schema`. */
export async function eventColumns(target: SqlTarget): Promise<string[]> {
	const response = await fetch(`${target.url.replace(/\/$/, "")}/v0/schema`, {
		headers: { authorization: `Bearer ${target.token}`, "x-plovent-project": target.project },
	});
	const body = (await response.json()) as {
		tables?: { name: string; columns: { name: string }[] }[];
	};
	return body.tables?.find((table) => table.name === "events")?.columns.map((c) => c.name) ?? [];
}

/** The column that says when a row arrived: the sink's own where the schema has one, else ingest's. */
export function arrivalColumn(columns: readonly string[]): string {
	for (const candidate of ["__ingest_ts", "ingested_at", "created_at"]) {
		if (columns.includes(candidate)) return candidate;
	}
	return "created_at";
}
