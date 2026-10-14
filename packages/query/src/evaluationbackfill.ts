/**
 * An AI evaluation's backfill as SQL (API.md §5.43): the units of a window
 * the evaluation would have run on, newest first a page at a time, and how
 * many there are, as PostHog finds them (products/ai_observability/backend/
 * backfill_candidates.py and evaluation_conditions.py at 019dfc5109). One
 * shape serves the estimate a user approves and the pages the backfill walks,
 * so the number approved and the units judged come from the same predicate.
 *
 * - **A unit** is a generation, by its uuid; a trace, by its
 *   `$ai_trace_id`; or a session, by its `$ai_session_id`: the
 *   `$ai_generation` events carrying one in the window, of at most 256 bytes,
 *   each unit placed at its first matching generation.
 * - **Its condition sets** are ORed, each its filters (a question's, read
 *   from the set's PostHog property filters by the API) and its rollout: the
 *   md5 bucket ingest samples by (`@plovent/evaluations`' `dispatch.ts`),
 *   rebuilt in SQL, so a backfill over a window ingest already covered picks
 *   the units ingest picked.
 * - **A unit already judged** is left out, unless the backfill reruns them:
 *   one with an `$ai_evaluation` of this evaluation about it, in the window
 *   or past it by as long as the live path can take to stamp one (its settle
 *   horizon, and a day), but not one skipped for a reason a later run may
 *   not hit (an unparsable or cut-off answer).
 * - **A page** is read below its cursor only as far as a unit's events can
 *   reach, a day or the settle horizon, so each page reads the same width
 *   rather than back to the start of the window; a short page drops the
 *   cursor to that floor (`backfillCandidatePage`).
 *
 * Every property is in `properties` here, so PostHog's split of a condition
 * on a heavy property (`$ai_input` and the like) onto its `ai_events` table,
 * a second query over the traces the first found, has no counterpart: the
 * one query applies every filter.
 *
 * The bucket is the md5's first eight hex digits as an integer, modulo
 * 10,000. Basin SQL documents `md5`, which DuckDB and DataFusion answer
 * alike, as lower case hex (the service's own answer is unconfirmed: a
 * follow-up); it documents no function that reads hex as a
 * number, so each digit is found in `'0123456789abcdef'` and weighted by its
 * place's power of 16 modulo 10,000, which keeps every sum inside a 32-bit
 * integer and leaves the remainder the same.
 */

import { AiSource } from "./aitraces.ts";
import { type Built, built, unique } from "./common.ts";
import { literal, MAX_LIMIT, timestamp } from "./dialect.ts";
import type { FilterNode } from "./filters.ts";
import { readTime } from "./instant.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

/** The event a backfill's units are found among. */
const GENERATION = "$ai_generation";
/** The event a run emits, which says a unit was judged. */
const VERDICT = "$ai_evaluation";

/**
 * The most bytes a unit's id, or an id beside it, may have
 * (`MAX_CANDIDATE_ID_BYTES`): the SDK sends what it likes, and a unit too
 * wide to queue is left out of the walk in SQL, where the cursor sees it, not
 * after, where it would stall the walk on it.
 */
export const BACKFILL_MAX_ID_BYTES = 256;

/** How long past its settle horizon a live verdict may land (`VERDICT_LAG_MARGIN`): a day. */
export const BACKFILL_VERDICT_LAG_MS = 86_400_000;

/** How far below its cursor a page reads, at the least (`MIN_SCAN_LOOKBACK`): a day. */
export const BACKFILL_MIN_LOOKBACK_MS = 86_400_000;

/** The rollout's buckets: 0.01% each, as the slider's. */
const SAMPLING_BUCKETS = 10_000;

/** Skips a later run may not hit, so a unit skipped for one is still owed a verdict. */
const TRANSIENT_SKIPS = ["unparsable_response", "output_limit_exceeded"];

/** What a unit is. */
export type BackfillTarget = "generation" | "trace" | "session";

/** What a verdict's `$ai_target_type` says its unit is (`_TARGET_TYPES`). */
const TARGET_TYPES: Readonly<Record<BackfillTarget, string>> = {
	generation: "generation_uuid",
	trace: "trace_id",
	session: "session_id",
};

/** One condition set: its filters as a question's, none matching every generation; and its share. */
export interface BackfillConditionSet {
	filter?: FilterNode | undefined;
	/** 0 to 100. */
	rollout_percentage: number;
}

/** What a backfill's reads are of. */
export interface BackfillQuery {
	evaluation_id: string;
	target: BackfillTarget;
	/** How long the live path takes to stamp a unit's verdict after its first event, ms: 0 for a generation. */
	settle_horizon_ms: number;
	/** ORed: none at all matches every generation. */
	sets: readonly BackfillConditionSet[];
	/** `[start, end)`, epoch ms, by when the unit's first matching generation happened. */
	window: { start: number; end: number };
}

/** A page's read: below the cursor, if there is one, at most `limit` units. */
export interface BackfillPageQuery extends BackfillQuery {
	rerun_existing: boolean;
	/** The last unit the walk examined, epoch ms; null before the first page. */
	cursor_timestamp: number | null;
	cursor_unit_id: string;
	limit: number;
}

/**
 * Python's `int(round(x))`: half to even, on the float as it is. What a
 * rollout's threshold is rounded by.
 */
function roundHalfEven(value: number): number {
	const floor = Math.floor(value);
	const fraction = value - floor;
	if (fraction > 0.5) return floor + 1;
	if (fraction < 0.5) return floor;
	return floor % 2 === 0 ? floor : floor + 1;
}

/**
 * The bucket under which a unit is in a set's sample, PostHog's
 * `_sampling_predicate`: `int(round(rollout × 100))`; null at 100 or more,
 * where every unit is.
 */
export function rolloutThreshold(rolloutPercentage: number): number | null {
	if (rolloutPercentage >= 100) return null;
	return roundHalfEven(rolloutPercentage * 100);
}

/** Each hex digit's place, first to eighth, as a power of 16 modulo 10,000. */
const PLACES = Array.from({ length: 8 }, (_, i) => 16 ** (7 - i) % SAMPLING_BUCKETS);

/**
 * The bucket of the unit whose md5, as lower case hex, is `hash`: its first
 * eight digits as an integer, modulo 10,000, as ingest's
 * `checkRolloutPercentage` reads it (`_rollout_bucket`).
 */
export function rolloutBucketSql(hash: string): string {
	const digits = PLACES.map(
		(place, i) => `(strpos('0123456789abcdef', substr(${hash}, ${i + 1}, 1)) - 1) * ${place}`,
	);
	return `((${digits.join(" + ")}) % ${SAMPLING_BUCKETS})`;
}

/**
 * Where a page's read starts (`_scan_start`): the window's start, or below
 * the cursor by as far as a unit's events can reach — its settle horizon, a
 * day at the least — whichever is later.
 */
export function backfillScanStart(
	windowStart: number,
	cursorTimestamp: number | null,
	settleHorizonMs: number,
): number {
	if (cursorTimestamp === null) return windowStart;
	return Math.max(
		windowStart,
		cursorTimestamp - Math.max(settleHorizonMs, BACKFILL_MIN_LOOKBACK_MS),
	);
}

/** A text's length in bytes, as ClickHouse's `length` counts a string. */
function byteLength(dialect: "r2sql" | "duckdb", text: string): string {
	return dialect === "duckdb" ? `strlen(${text})` : `octet_length(${text})`;
}

/** A unit's id as the events table carries it (`_unit_key`): only a generation's is a column. */
function unitKeySql(target: BackfillTarget, source: AiSource): string {
	if (target === "trace") return source.text("$ai_trace_id");
	if (target === "session") return source.text("$ai_session_id");
	return "e.event_id";
}

/**
 * A verdict's unit is this target's (`_target_type_filter`): one of a
 * generation may predate `$ai_target_type`, and with none it is one.
 */
function targetTypeSql(target: BackfillTarget): string {
	const matches = `target_type = ${literal(TARGET_TYPES[target])}`;
	return target === "generation" ? `(${matches} OR target_type IS NULL)` : matches;
}

/** The predicate of a generation the sets match: OR across sets, AND within (`build_condition_filter`). */
function setsSql(sets: readonly BackfillConditionSet[]): string {
	if (sets.length === 0) return "TRUE";
	const each = sets.map((set, i) => {
		const parts: string[] = [];
		if (set.filter) parts.push(`coalesce(set_${i}, FALSE)`);
		const threshold = rolloutThreshold(set.rollout_percentage);
		if (threshold !== null) parts.push(`${rolloutBucketSql("unit_hash")} < ${threshold}`);
		if (parts.length === 0) return "TRUE";
		return parts.length === 1 ? (parts[0] as string) : `(${parts.join(" AND ")})`;
	});
	return each.length === 1 ? (each[0] as string) : `(${each.join(" OR ")})`;
}

/**
 * The CTEs both reads begin with: `ai_events`, one scan of the window's
 * generations from `scanStart` (to the cursor, where there is one) and,
 * where judged units are asked about, of the evaluation's verdicts from the
 * window's start to past its end by the settle horizon and a day;
 * `generations`, each generation that carries its unit and that a set
 * matches; and `judged`, each unit a verdict counts as judged.
 */
function backfillCtes(
	read: BackfillQuery,
	b: Built,
	options: { scanStart: number; cursor: number | null; judged: boolean },
): { sql: string; scans: Scan[] } {
	const nodes = read.sets.map((set) => set.filter);
	const source = new AiSource(b, nodes);
	const text = (key: string) => source.text(key);
	source.columns.add("event_id").add("distinct_id").add("session_id");
	const key = unitKeySql(read.target, source);
	const sampled = read.sets.some((set) => rolloutThreshold(set.rollout_percentage) !== null);
	const select = [
		"e.event AS event",
		"e.timestamp AS timestamp",
		"e.event_id AS uuid",
		"e.distinct_id AS distinct_id",
		// `$session_id` is a column of its own, which ingest moves it into.
		"e.session_id AS web_session_id",
		`${text("$ai_trace_id")} AS trace_id`,
		`${key} AS unit_id`,
		...(sampled ? [`md5(${key}) AS unit_hash`] : []),
		...read.sets.flatMap((set, i) =>
			set.filter ? [`(${source.filter(set.filter)}) AS set_${i}`] : [],
		),
		...(options.judged
			? [
					`${text("$ai_evaluation_id")} AS evaluation_id`,
					`${text("$ai_target_id")} AS target_id`,
					`${text("$ai_target_type")} AS target_type`,
					`${text("$ai_evaluation_skip_reason")} AS skip_reason`,
				]
			: []),
	];
	const generations = [
		`e.event = ${literal(GENERATION)}`,
		`e.timestamp >= ${timestamp(new Date(options.scanStart))}`,
		`e.timestamp < ${timestamp(new Date(read.window.end))}`,
		// A unit whose first generation is after the cursor is left out by the page's HAVING, and
		// every other keeps its first generation once later rows go: this bound changes no answer,
		// it only stops the read at what the walk has passed.
		...(options.cursor === null ? [] : [`e.timestamp <= ${timestamp(new Date(options.cursor))}`]),
	];
	// A live verdict is stamped once its unit settles, which can trail the unit by the whole settle
	// horizon (a week, for a session): read that far past the window, and a day for its own landing.
	const verdictEnd = read.window.end + read.settle_horizon_ms + BACKFILL_VERDICT_LAG_MS;
	const verdicts = [
		`e.event = ${literal(VERDICT)}`,
		`e.timestamp >= ${timestamp(new Date(read.window.start))}`,
		`e.timestamp < ${timestamp(new Date(verdictEnd))}`,
		`${text("$ai_evaluation_id")} = ${literal(read.evaluation_id)}`,
	];
	const happened: TimeWindow & { inclusive?: boolean } = options.judged
		? { from: new Date(Math.min(options.scanStart, read.window.start)), to: new Date(verdictEnd) }
		: options.cursor === null
			? { from: new Date(options.scanStart), to: new Date(read.window.end) }
			: {
					from: new Date(options.scanStart),
					to: new Date(Math.min(options.cursor, read.window.end - 1)),
					inclusive: true,
				};
	const arrivals = {
		from: happened.from,
		to: happened.inclusive ? new Date(happened.to.getTime() + 1) : happened.to,
	};
	const names = options.judged ? [GENERATION, VERDICT] : [GENERATION];
	const where = options.judged
		? [`((${generations.join(" AND ")}) OR (${verdicts.join(" AND ")}))`]
		: generations;
	const ctes = source.sql(select, { arrivals, happened }, names, where, false);
	const sql = `${ctes},
generations AS (
    SELECT unit_id, timestamp, uuid, distinct_id, web_session_id, trace_id
    FROM ai_events
    WHERE event = ${literal(GENERATION)}
      AND unit_id IS NOT NULL
      AND unit_id <> ''
      AND ${byteLength(b.dialect.name, "unit_id")} <= ${BACKFILL_MAX_ID_BYTES}
      AND ${setsSql(read.sets)}
)${
		options.judged
			? `,
judged AS (
    SELECT DISTINCT target_id AS unit_id
    FROM ai_events
    WHERE event = ${literal(VERDICT)}
      AND target_id IS NOT NULL
      AND ${targetTypeSql(read.target)}
      AND (skip_reason IS NULL OR skip_reason NOT IN (${TRANSIENT_SKIPS.map(literal).join(", ")}))
)`
			: ""
	}`;
	const scanned = {
		arrivals,
		happened: { from: happened.from, to: arrivals.to },
	};
	return { sql, scans: source.scans(scanned, names, nodes) };
}

function planOf(sql: string, scans: Scan[]): QueryPlan {
	return {
		sql,
		reads: unique(scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(scans.map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/**
 * One page of units (`fetch_backfill_candidates`): below the cursor, newest
 * first by their first matching generation, then by id, `limit` at most, a
 * row each — `unit_id`, `unit_timestamp`, and the first generation's
 * `distinct_id`, `session_id` (`$session_id`) and `trace_id` that are set, as
 * ClickHouse's `argMin` passes nulls over. `backfillCandidatePage` makes the
 * page of them.
 */
export function backfillCandidatesQuery(read: BackfillPageQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const scanStart = backfillScanStart(
		read.window.start,
		read.cursor_timestamp,
		read.settle_horizon_ms,
	);
	const judged = !read.rerun_existing;
	const { sql: ctes, scans } = backfillCtes(read, b, {
		scanStart,
		cursor: read.cursor_timestamp,
		judged,
	});
	const firstSet = (column: string) =>
		b.dialect.first(column, `CASE WHEN ${column} IS NULL THEN 1 ELSE 0 END, timestamp, uuid`);
	const where = [
		...(judged ? ["j.unit_id IS NULL"] : []),
		...(read.cursor_timestamp === null
			? []
			: [
					`(u.unit_timestamp < ${timestamp(new Date(read.cursor_timestamp))} OR (u.unit_timestamp = ${timestamp(new Date(read.cursor_timestamp))} AND u.unit_id < ${literal(read.cursor_unit_id)}))`,
				]),
	];
	const limit = Math.min(Math.max(1, Math.trunc(read.limit)), MAX_LIMIT);
	const sql = `${ctes},
units AS (
    SELECT unit_id,
        min(timestamp) AS unit_timestamp,
        ${b.dialect.first("distinct_id", "timestamp, uuid")} AS distinct_id,
        ${firstSet("web_session_id")} AS session_id,
        ${firstSet("trace_id")} AS trace_id
    FROM generations
    GROUP BY unit_id
)
SELECT u.unit_id, u.unit_timestamp, u.distinct_id, u.session_id, u.trace_id
FROM units u${judged ? "\nLEFT JOIN judged j ON j.unit_id = u.unit_id" : ""}${
		where.length > 0 ? `\nWHERE ${where.join("\n  AND ")}` : ""
	}
ORDER BY u.unit_timestamp DESC, u.unit_id DESC
LIMIT ${limit}`;
	return planOf(sql, scans);
}

/**
 * The window's units counted (`count_backfill_candidates`), in one pass:
 * `total`, every unit the sets match, and `judged`, those of them with a
 * verdict, whose difference is what a backfill that does not rerun them
 * would run. `backfillScopeOf` reads the row.
 */
export function backfillCountQuery(read: BackfillQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { sql: ctes, scans } = backfillCtes(read, b, {
		scanStart: read.window.start,
		cursor: null,
		judged: true,
	});
	const sql = `${ctes},
units AS (
    SELECT unit_id FROM generations GROUP BY unit_id
)
SELECT count(*) AS total, count(j.unit_id) AS judged
FROM units u
LEFT JOIN judged j ON j.unit_id = u.unit_id`;
	return planOf(sql, scans);
}

/**
 * A page's generations as the SDK sent them, by uuid, from the first page
 * unit's time to the last's, both included: what a generation target's run
 * judges, read for the page alone rather than carried through the page's
 * grouping. An event stored twice is two rows.
 */
export function backfillGenerationsQuery(
	read: { uuids: readonly string[]; from: number; to: number },
	given: BuildOptions,
): QueryPlan {
	if (read.uuids.length === 0) throw new Error("a backfill's generations are read by uuid");
	const b = built(given);
	const source = new AiSource(b, []);
	source.columns.add("event_id").add("distinct_id");
	const happened = { from: new Date(read.from), to: new Date(read.to), inclusive: true };
	const arrivals = { from: happened.from, to: new Date(read.to + 1) };
	const ctes = source.sql(
		[
			"e.event_id AS uuid",
			"e.event AS event",
			"e.timestamp AS timestamp",
			"e.distinct_id AS distinct_id",
			`${source.properties()} AS properties`,
		],
		{ arrivals, happened },
		[GENERATION],
		[`e.event_id IN (${read.uuids.map(literal).join(", ")})`],
		false,
	);
	const sql = `${ctes}
SELECT uuid, event, timestamp, distinct_id, properties
FROM ai_events
ORDER BY uuid, timestamp
LIMIT ${Math.min(read.uuids.length * 2, MAX_LIMIT)}`;
	return planOf(
		sql,
		source.scans(
			{ arrivals, happened: { from: happened.from, to: arrivals.to } },
			[GENERATION],
			[],
		),
	);
}

/** One unit of a page, as the walk dispatches it (`BackfillCandidate`). */
export interface BackfillCandidate {
	unit_id: string;
	/** Its first matching generation's time, epoch ms. */
	unit_timestamp: number;
	distinct_id: string;
	/** The first generation's `$session_id`, where it had one small enough to carry. */
	session_id: string | null;
	/** The first generation's `$ai_trace_id`, where it had one small enough to carry. */
	trace_id: string | null;
}

/** A page of units and where the walk goes next (`CandidatePage`). */
export interface BackfillCandidatePage {
	candidates: BackfillCandidate[];
	/** Epoch ms; null where the walk has nothing left to place it. */
	next_cursor_timestamp: number | null;
	next_cursor_unit_id: string;
	/** Whether the window is spent. */
	exhausted: boolean;
}

/**
 * An id a unit carries beside its own (`_bounded_id`), dropped when too big
 * to carry: one only narrows a read, the other tags a verdict, so losing an
 * absurd one beats failing the page.
 */
function boundedId(value: unknown): string | null {
	if (value === null || value === undefined || value === "") return null;
	const text = String(value);
	return new TextEncoder().encode(text).byteLength <= BACKFILL_MAX_ID_BYTES ? text : null;
}

/**
 * A page from `backfillCandidatesQuery`'s rows and where the walk goes next
 * (`fetch_backfill_candidates`): a full page goes on below its last unit; a
 * short one has spent its slice, not the window, and drops to the slice's
 * floor, until that floor is the window's start.
 */
export function backfillCandidatePage(
	rows: ReadonlyArray<Record<string, unknown>>,
	read: { limit: number; scan_start: number; window_start: number },
): BackfillCandidatePage {
	const candidates: BackfillCandidate[] = rows.map((row) => {
		const at = readTime(row.unit_timestamp);
		if (at === null)
			throw new Error(`a unit's time could not be read: ${String(row.unit_timestamp)}`);
		return {
			unit_id: String(row.unit_id),
			unit_timestamp: at,
			distinct_id:
				row.distinct_id === null || row.distinct_id === undefined ? "" : String(row.distinct_id),
			session_id: boundedId(row.session_id),
			trace_id: boundedId(row.trace_id),
		};
	});
	// The cursor follows what the page examined, so the next page starts below it.
	const examined = candidates.at(-1) ?? null;
	if (rows.length === Math.trunc(read.limit) && examined) {
		return {
			candidates,
			next_cursor_timestamp: examined.unit_timestamp,
			next_cursor_unit_id: examined.unit_id,
			exhausted: false,
		};
	}
	if (read.scan_start > read.window_start) {
		return {
			candidates,
			next_cursor_timestamp: read.scan_start,
			next_cursor_unit_id: "",
			exhausted: false,
		};
	}
	return {
		candidates,
		next_cursor_timestamp: examined ? examined.unit_timestamp : null,
		next_cursor_unit_id: examined ? examined.unit_id : "",
		exhausted: true,
	};
}

/**
 * What a window holds, as the count's row says it (`_scope_from_counts`):
 * `to_evaluate`, what a backfill would run, every unit where it reruns them
 * and the unjudged otherwise; and `already_judged`, either way, so an
 * estimate of nothing tells a window run already from an empty one.
 */
export function backfillScopeOf(
	row: Record<string, unknown> | undefined,
	rerunExisting: boolean,
): { to_evaluate: number; already_judged: number } {
	const total = row ? Number(row.total ?? 0) : 0;
	const judged = row ? Number(row.judged ?? 0) : 0;
	return { to_evaluate: rerunExisting ? total : total - judged, already_judged: judged };
}
