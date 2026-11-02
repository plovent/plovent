/**
 * `event_counts_15m`: how many of each event happened in each UTC quarter
 * hour, by the hour they arrived in (`COUNTS_SCHEMA` says why it exists).
 * Each event counted as many as it stands for, its visitor sampled (`weight`
 * in `common.ts`): what is written, checked and read alike.
 *
 * Three queries. The first two are reconciliation's, which writes the table
 * and checks it (`packages/rollup/src/counts.ts`): the events table's counts
 * for a range of arrival hours, and this table's, every project's at once,
 * by project. The third is the reader a question counting events takes in
 * place of the events table, which keeps to its project's.
 */

import { catalogOf, DATED_AHEAD_MS, quantizeWindow, RAW_LAG_MS } from "./catalog.ts";
import { lateOf, lateScans, lateSql, projectOf, projectWhere, weight } from "./common.ts";
import { DIALECTS, literal, MAX_LIMIT, timestamp } from "./dialect.ts";
import type { BuildOptions, QueryPlan, Scan, TableOptions, TimeWindow } from "./types.ts";

const HOUR_MS = 3_600_000;
const QUARTER_MS = 15 * 60_000;

/** Slack on the pruning bound around an hour of arrivals: two hosts' clocks. */
const SKEW_MS = 5 * 60_000;

/**
 * The events table's counts, one row per hour of arrival, quarter hour of
 * happening and event name: what this table should hold for those hours.
 * Cut on `ingested_at`, the clock `slice` is on; `__ingest_ts` only prunes.
 */
export function countEvents(arrivals: TimeWindow, given: TableOptions = {}): QueryPlan {
	const catalog = catalogOf(given);
	const dialect = DIALECTS[given.dialect ?? "r2sql"];
	const sql = `SELECT
    project_id,
    date_trunc('hour', ingested_at) AS arrived,
    ${dialect.quarterHour("timestamp")} AS bucket,
    event,
    sum(${weight()}) AS events
FROM ${catalog.events}
WHERE __ingest_ts >= ${timestamp(new Date(arrivals.from.getTime() - SKEW_MS))}
  AND __ingest_ts < ${timestamp(new Date(arrivals.to.getTime() + SKEW_MS))}
  AND ingested_at >= ${timestamp(arrivals.from)}
  AND ingested_at < ${timestamp(arrivals.to)}
GROUP BY 1, 2, 3, 4
LIMIT ${MAX_LIMIT}`;
	return {
		sql,
		reads: ["project_id", "ingested_at", "timestamp", "event", "sample_interval", "__ingest_ts"],
		tables: [],
		source: "raw",
		scans: [
			{
				table: "events",
				columns: [
					"project_id",
					"ingested_at",
					"timestamp",
					"event",
					"sample_interval",
					"__ingest_ts",
				],
				ingest: {
					from: new Date(arrivals.from.getTime() - SKEW_MS),
					to: new Date(arrivals.to.getTime() + SKEW_MS),
				},
			},
		],
	};
}

/** This table's counts for the same cells: what it holds for those hours. */
export function countRows(arrivals: TimeWindow, given: TableOptions = {}): QueryPlan {
	const catalog = catalogOf(given);
	const sql = `SELECT
    project_id,
    slice AS arrived,
    bucket,
    event,
    CAST(sum(events) AS BIGINT) AS events
FROM ${catalog.counts}
WHERE slice >= ${timestamp(arrivals.from)}
  AND slice < ${timestamp(arrivals.to)}
GROUP BY 1, 2, 3, 4
LIMIT ${MAX_LIMIT}`;
	return {
		sql,
		reads: ["project_id", "slice", "bucket", "event", "events"],
		tables: [],
		source: "rollup",
		scans: [{ table: "counts", columns: ["project_id", "slice", "bucket", "event", "events"] }],
	};
}

/**
 * Events per quarter hour, of the events `names` names or of every one, as a
 * CTE of `(bucket, events)`: a quarter may have several rows, which add up.
 * This table's rows for the window's arrivals, and — with `rollup_until`, or
 * where the window ends inside an hour — raw events for arrivals since,
 * grouped the same way, in one query. The same arrivals a raw query reads:
 * the window, widened by the lag.
 *
 * The window must start on a quarter hour, the grain; it may end anywhere,
 * since what the table holds of the last hour is split off by arrival, and
 * an event arrives after it happens. One dated ahead of its arrival can be in
 * the quarter the window ends inside, from before the split, and after the
 * end: so the table answers the quarters before that one, and raw events
 * what of it arrived before the split, as far ahead as ingest keeps a time.
 *
 * Late arrivals (`BuildOptions.late`) are raw events too, from the split or
 * the end of the table's arrivals on, so none is counted twice.
 */
export function countedRows(
	window: TimeWindow,
	given: BuildOptions,
	names?: readonly string[],
	name = "counted",
): { cte: string; scans: Scan[]; window: TimeWindow } {
	const project = projectWhere(projectOf(given));
	const catalog = catalogOf(given);
	const dialect = DIALECTS[given.dialect ?? "r2sql"];
	const lag = given.lag_ms ?? RAW_LAG_MS;
	const asked = quantizeWindow(window, given);
	const from = asked.from.getTime();
	const end = asked.to.getTime();
	if (from % QUARTER_MS !== 0) throw new Error("counts are read from a quarter hour");
	const arrivedFrom = from - lag - DATED_AHEAD_MS;
	const arrivedTo = end + lag;
	const until = given.rollup_until?.getTime();
	// A window ending inside a quarter hour ends inside its row: the table
	// answers only arrivals before the last hour at or before the end, which
	// happened before it, and raw events the rest. Ending on one, `bucket`
	// alone keeps every row inside the window, late arrivals and all.
	const cap = end % QUARTER_MS === 0 ? undefined : Math.floor(end / HOUR_MS) * HOUR_MS;
	const limit = cap === undefined ? until : until === undefined ? cap : Math.min(until, cap);
	const split =
		limit === undefined || limit >= arrivedTo
			? null
			: Math.max(limit, Math.floor(arrivedFrom / HOUR_MS) * HOUR_MS);
	const only = names?.length ? `\n      AND event IN (${names.map(literal).join(", ")})` : "";
	const at = (ms: number) => timestamp(new Date(ms));
	const ranges = lateOf(asked, lag, given.late);
	// The quarter the window ends inside, if it does. A split falls on an hour
	// at or before it, so what the table holds of it from before the split
	// was dated ahead of its arrival.
	const last = Math.floor(end / QUARTER_MS) * QUARTER_MS;

	// The events' names only where the predicate reads them: the answer sums
	// a quarter's counts, whatever their event, and R2 SQL reads no column
	// the answer leaves unused.
	const counted = `    SELECT bucket, events
    FROM ${catalog.counts}
    WHERE ${project}
      AND slice >= ${at(arrivedFrom)}
      AND slice < ${at(split ?? arrivedTo)}
      AND bucket >= ${at(from)}
      AND bucket < ${at(last)}${only}`;
	const countedScan: Scan = {
		table: "counts",
		columns: ["project_id", "bucket", "events", "slice", ...(only ? ["event"] : [])],
		bounds: {
			slice: { from: new Date(arrivedFrom), to: new Date(split ?? arrivedTo) },
			bucket: { from: new Date(from), to: new Date(last) },
		},
		...(names?.length ? { names } : {}),
	};
	// Without a split the window ends on a quarter, and the table answers all of it.
	if (split === null && ranges.length === 0)
		return { cte: `${name} AS (\n${counted}\n)`, scans: [countedScan], window: asked };

	const start = split ?? arrivedTo;
	const within =
		split === null
			? []
			: [`__ingest_ts >= ${at(split - SKEW_MS)}`, `__ingest_ts < ${at(arrivedTo)}`];
	const bucketed = (
		where: string[],
	) => `    SELECT ${dialect.quarterHour("timestamp")} AS bucket, sum(${weight()}) AS events
    FROM ${catalog.events}
    WHERE ${[project, ...where].join("\n      AND ")}${only}
    GROUP BY 1`;
	// After the split, on `ingested_at`'s clock: within the lag, and late. On
	// `__ingest_ts` the arrivals, and the split a conjunct of its own, so no
	// predicate names both arrival columns (`lateSql`).
	const arrived =
		ranges.length === 0
			? [...within, `ingested_at >= ${at(start)}`]
			: [
					`(${[...(within.length ? [`(${within.join(" AND ")})`] : []), ...ranges.map((range) => lateSql(range))].join("\n        OR ")})`,
					`ingested_at >= ${at(start)}`,
				];
	const events = bucketed([...arrived, `timestamp >= ${at(from)}`, `timestamp < ${at(end)}`]);
	// The last quarter's events that arrived before the split, dated ahead of
	// their arrival: a read of its own, each predicate on one column, and
	// disjoint from the rest by `ingested_at`.
	const aheadSql =
		split !== null && last < end
			? bucketed([
					`__ingest_ts >= ${at(last - DATED_AHEAD_MS - SKEW_MS)}`,
					`__ingest_ts < ${at(split + SKEW_MS)}`,
					`ingested_at < ${at(split)}`,
					`timestamp >= ${at(last)}`,
					`timestamp < ${at(end)}`,
				])
			: null;
	const late = lateScans(ranges);
	const columns = [
		"project_id",
		"timestamp",
		"ingested_at",
		"sample_interval",
		"__ingest_ts",
		...(only ? ["event"] : []),
	];
	const named = names?.length ? { names } : {};
	return {
		cte: `${name} AS (\n${counted}\n    UNION ALL\n${events}${aheadSql ? `\n    UNION ALL\n${aheadSql}` : ""}\n)`,
		scans: [
			countedScan,
			split === null
				? {
						table: "events",
						columns,
						ingest: late[0] as TimeWindow,
						late: late.slice(1),
						...named,
					}
				: {
						table: "events",
						columns,
						ingest: { from: new Date(split - SKEW_MS), to: new Date(arrivedTo) },
						...(late.length ? { late } : {}),
						...named,
					},
			// The last quarter's ahead of their time: files that arrived in the
			// day before the split, and hold anything dated in it.
			...(aheadSql
				? [
						{
							table: "events" as const,
							columns,
							ingest: {
								from: new Date(last - DATED_AHEAD_MS - SKEW_MS),
								to: new Date((split as number) + SKEW_MS),
							},
							happened: { from: new Date(last), to: new Date(end) },
							...named,
						},
					]
				: []),
		],
		window: asked,
	};
}

/**
 * The hours a person's events arrived in, by their keys: what an erasure asks
 * while the events table still holds them, so the count table can count
 * those hours again once it does not. Every arrival, so no pruning: the scan
 * reads the two narrowest columns of the whole table. Every project's, as
 * the count table's hours are counted again for all of them; a person's key
 * is their id's, which no other project's person has.
 */
export function arrivalHours(personKeys: readonly string[], given: TableOptions = {}): QueryPlan {
	for (const key of personKeys) {
		if (!/^[0-9a-f]{16}$/.test(key)) throw new Error("a person key is 16 hex characters");
	}
	const catalog = catalogOf(given);
	const sql = `SELECT DISTINCT date_trunc('hour', ingested_at) AS hour
FROM ${catalog.events}
WHERE person_key IN (${personKeys.map(literal).join(", ")})
LIMIT ${MAX_LIMIT}`;
	return {
		sql,
		reads: ["person_key", "ingested_at"],
		tables: [],
		source: "raw",
		scans: [{ table: "events", columns: ["person_key", "ingested_at"] }],
	};
}
