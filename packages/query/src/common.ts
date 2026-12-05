/**
 * What every question's SQL is built from: which events a window reads, the
 * person each event now belongs to, and people as they are now.
 *
 * Three things are true of every query over events:
 *
 * - **The window is on `__ingest_ts`.** It is the only partition key Pipelines
 *   writes, so a query without it reads the whole table rather than the
 *   window. `timestamp` — when the event happened — is what the results are
 *   grouped by; the two differ by ingestion lag, so the window on
 *   `__ingest_ts` is widened by the lag to keep late arrivals, and before it
 *   by as far ahead as an event may be dated, to keep early ones.
 * - **Persons are resolved through `person_overrides`.** An anonymous visitor's
 *   events carry the id derived from their device; when they identify, an
 *   override says whose those events now are. Without it one person counts as
 *   two, and a funnel breaks at the step it exists to measure.
 * - **Duplicates are harmless where persons are counted.** A batch retried
 *   after a partial failure can store an event twice; both copies carry the
 *   same person, so a count of persons is unchanged. The daily job keeps
 *   each event once in every settled day (`scripts/dedupe_events.py`), so
 *   only today's copies are left to count. A count or sum of events chooses
 *   (`dedupe`, `ONCE`): alerts, experiments and revenue read each event
 *   once, and pay for `event_id`.
 *
 * - **An event stands for `sample_interval` of them** (`weight`): 1, unless
 *   its project samples its visitors past its budget (API.md §3.10), keeping
 *   one in `n` of them whole, each of their events weighted `n`. So a count
 *   of events is a sum of weights; a count of people, or of sessions, a sum
 *   of each one's least weight; a sum of a value, of the value times its
 *   weight; an average, the weighted one. What copies of a person would
 *   share is counted once: groups, names, pages and other values counted
 *   distinct. Held to `weights.fixture.ts`: every question answers over a
 *   weighted project what it would over its people copied.
 *
 * And one thing is true of every read of every table: **it keeps to one
 * project's rows** (`projectWhere`). A deployment's projects share the
 * tables, so a read that forgot would answer one project with another's.
 */

import { NO_PERSON_KEY } from "@plovent/schema";
import { ARRIVAL_SKEW_MS, catalogOf, DATED_AHEAD_MS, RAW_LAG_MS } from "./catalog.ts";
import type { ChannelRule } from "./channels.ts";
import type { RevenueReads } from "./person-revenue.ts";
import { DIALECTS, type Dialect, literal, type PeriodUnit, timestamp } from "./dialect.ts";
import type { BuildOptions, Catalog, LateArrivals, Scan, TimeWindow, WeekStart } from "./types.ts";
import { Zone } from "./zone.ts";

const DAY_MS = 86_400_000;

export interface Built {
	/** The project whose rows every read keeps to: `BuildOptions.project`. */
	project: string;
	catalog: Catalog;
	dialect: Dialect;
	lag: number;
	/** Where windows' events arrived after their lag: `BuildOptions.late`. */
	late?: LateArrivals;
	/** The project's own channel types: `BuildOptions.channel_rules`. */
	channelRules?: readonly ChannelRule[];
	/** What a person's and a group's revenue now are read with: `BuildOptions.revenue`. */
	revenue?: RevenueReads;
}

export function built(given: BuildOptions): Built {
	return {
		project: projectOf(given),
		catalog: catalogOf(given),
		dialect: DIALECTS[given.dialect ?? "r2sql"],
		lag: given.lag_ms ?? RAW_LAG_MS,
		...(given.late ? { late: given.late } : {}),
		...(given.channel_rules?.length ? { channelRules: given.channel_rules } : {}),
		...(given.revenue ? { revenue: given.revenue } : {}),
	};
}

/**
 * How many events an event stands for, as SQL: its `sample_interval`, 1 for
 * none, every event of a project that does not sample. Of the column of
 * `alias` where given. A rollup row's is its person's, its `events` weighted
 * already.
 */
export function weight(alias?: string): string {
	return `coalesce(${alias ? `${alias}.` : ""}sample_interval, 1)`;
}

/**
 * A row as many times as `weight` says, as an item of a select list: each
 * copy one more row, numbered from 0, so what is read of the rows is of the
 * events or people they stand for. Experiments copy a group's rows, as its
 * people's copies would have sent them; web analytics' time on page copies
 * its times and takes each engine's own percentile of them, approximate in
 * R2 SQL as its unweighted times' always were, where every other percentile
 * is exact (`quantiles.ts`). `unnest` in the select list, which Basin SQL's
 * engine takes as DuckDB does; as a table it refuses it. The rows read are
 * as many as there were before sampling.
 */
export function copiesOf(weight: string): string {
	return `unnest(range(0, ${weight}))`;
}

/**
 * The project a plan reads the rows of. Required of every question's
 * options, and checked here too, as a caller the type checker cannot see may
 * still leave it out.
 */
export function projectOf(given: Pick<BuildOptions, "project">): string {
	if (typeof given.project !== "string" || given.project === "") {
		throw new Error("a question reads one project's rows: give it `BuildOptions.project`");
	}
	return given.project;
}

/**
 * The predicate that keeps a table's rows to one project's, on the table
 * whose alias is `alias` (with its dot, or none). Every read of every table
 * has it: a deployment's projects share the tables, as the SQL compiler's
 * virtual tables keep to theirs. On a column with one value a file, as a
 * deployment of one project writes it, it costs a few bytes a file.
 */
export function projectWhere(project: string, alias = ""): string {
	return `${alias}project_id = ${literal(project)}`;
}

/** What reading a project's events of a window needs: whose they are, their lag, and their late arrivals. */
export type WindowRead = Pick<Built, "project" | "lag" | "late">;

/** The tables a side read needs, and whose rows it keeps to. */
export type Tables = Pick<Built, "project" | "catalog" | "dialect">;

/**
 * The arrivals a window's events can have: the window, widened by the lag
 * after it, and before it by the lag and as far ahead as an event may be
 * dated of its arrival (`DATED_AHEAD_MS`).
 */
export function arrivalsOf(window: TimeWindow, lag: number): TimeWindow {
	return {
		from: new Date(window.from.getTime() - lag - DATED_AHEAD_MS),
		to: new Date(window.to.getTime() + lag),
	};
}

/**
 * Where a window's events arrived after its lag, as the late index found
 * them (`BuildOptions.late`): none without one.
 */
export function lateOf(
	window: TimeWindow,
	lag: number,
	late: LateArrivals | undefined,
): readonly TimeWindow[] {
	return late ? late(window, window.to.getTime() + lag) : [];
}

/**
 * A range of late arrivals as a predicate on `__ingest_ts`: the index keeps
 * the hours on `ingested_at`'s clock, which `__ingest_ts` trails by up to the
 * skew, so the range is widened by it after. A superset, as every late range
 * is: the window's own bounds keep what counts.
 *
 * On `__ingest_ts` alone, not `ingested_at` too: one predicate naming both
 * reads every column stored between them, `event_id` among them — measured on
 * 2026-10-01, a file's 930 KB for its 43 KB of the two (API.md §3.9). A reader
 * that must count only what arrived after a split says so in a conjunct of
 * its own.
 */
export function lateSql(range: TimeWindow, alias = ""): string {
	const at = (ms: number) => timestamp(new Date(ms));
	return `(${alias}__ingest_ts >= ${at(range.from.getTime() - ARRIVAL_SKEW_MS)} AND ${alias}__ingest_ts < ${at(range.to.getTime() + ARRIVAL_SKEW_MS)})`;
}

/** What late ranges prune to, for the estimate: `Scan.late`. */
export function lateScans(ranges: readonly TimeWindow[]): TimeWindow[] {
	return ranges.map((range) => ({
		from: new Date(range.from.getTime() - ARRIVAL_SKEW_MS),
		to: new Date(range.to.getTime() + ARRIVAL_SKEW_MS),
	}));
}

/**
 * A window's arrivals as predicates: within its lag, on `__ingest_ts` to
 * prune the partitions, or in one of its late ranges. With none, the same
 * two as ever.
 */
export function arrivalWhere(
	window: TimeWindow,
	lag: number,
	alias = "e.",
	late?: LateArrivals,
): string[] {
	const arrivals = arrivalsOf(window, lag);
	const within = [
		`${alias}__ingest_ts >= ${timestamp(arrivals.from)}`,
		`${alias}__ingest_ts < ${timestamp(arrivals.to)}`,
	];
	const ranges = lateOf(window, lag, late);
	if (ranges.length === 0) return within;
	const more = ranges.map((range) => `\n        OR ${lateSql(range, alias)}`).join("");
	return [`((${within.join(" AND ")})${more})`];
}

/**
 * What a read of a window's events scans, for the estimate: the files whose
 * events arrived when the window's can have, and happened in it, since R2 SQL
 * skips a file by either (API.md §3.9). Most files that arrived in the day
 * before a window hold nothing dated in it, and are skipped. And its late
 * ranges', where the index found any.
 */
export function windowScanOf(
	window: TimeWindow,
	lag: number,
	late?: LateArrivals,
): Pick<Scan, "ingest" | "happened" | "late"> {
	const ranges = lateOf(window, lag, late);
	return {
		ingest: arrivalsOf(window, lag),
		happened: window,
		...(ranges.length ? { late: lateScans(ranges) } : {}),
	};
}

/**
 * A project's events of a window's arrivals, as predicates: the project's
 * (`projectWhere`), then the arrivals (`arrivalWhere`). What a read that
 * bounds `timestamp` its own way reads its events with.
 */
export function projectArrivalWhere(window: TimeWindow, read: WindowRead, alias = "e."): string[] {
	return [projectWhere(read.project, alias), ...arrivalWhere(window, read.lag, alias, read.late)];
}

/**
 * The window, as the predicates that read it: the project's events of its
 * arrivals (`projectArrivalWhere`), and `timestamp` for what happened in it.
 */
export function windowSql(window: TimeWindow, read: WindowRead, alias = "e."): string {
	return [
		...projectArrivalWhere(window, read, alias),
		`${alias}timestamp >= ${timestamp(window.from)}`,
		`${alias}timestamp < ${timestamp(window.to)}`,
	].join("\n      AND ");
}

/**
 * The person each event now belongs to: one row per anonymous key that
 * identified, with the person of its latest override. One scan, taking the
 * latest version with an ordered aggregate: the self-join this replaced — the
 * table joined to its own latest versions — read the table 19 times over for
 * the same answer, measured 2026-09-25 (405,488 bytes and 160 requests to
 * this one's 236,608 and 81, the same 5,258 overrides, and the same people
 * counted through them).
 *
 * Only the overrides from `since` on, where the question bounds them
 * (`overridesSince`).
 */
export function overridesCte(t: Tables, since: Date | null = null): string {
	return `overrides AS (
    SELECT from_person_key, ${t.dialect.first("person_key", "version DESC")} AS person_key
    FROM ${t.catalog.person_overrides}${overridesWhere(t.project, since)}
    GROUP BY from_person_key
)`;
}

/** The tables whose rows carry a person as ingest stamped it, which `overrides` corrects. */
const STAMPED: ReadonlySet<Scan["table"]> = new Set(["events", "rollup", "firsts"]);

/**
 * The first override a question's rows can need: the start of the day before
 * the first arrival it reads of rows carrying a person. Null where it reads
 * such rows with no bound on their arrival — all of history, as a first-time
 * question does — and every override may be needed.
 *
 * Ingest stamps each event with the person its distinct id resolves to as it
 * arrives, every merge before then applied, and a rollup or first-seen row
 * keeps its events' person. An override is written when a merge moves a
 * distinct id, so the rows that need it are those stamped before then. So an
 * override older than a row's arrival never applies to it, but for what the
 * person cache still answered the old way: up to five minutes in each of its
 * two levels (`CACHE_TTL_SECONDS` in `@plovent/person`), and an
 * override lands in its table after the merge, never before. The day's
 * margin covers that, the five minutes `__ingest_ts` may trail the clock an
 * event resolved on (`ARRIVAL_SKEW_MS`), and the time a request takes; and it
 * keeps the bound on the table's daily partitions, so whole days of files are
 * skipped.
 *
 * Not for v1's forced-personless distinct ids, which ingest never looks up and
 * stamps with the person they would get (PostHog's
 * `force_disable_person_processing`): an override older than the bound no
 * longer moves those. PostHog's weekly squash, which rewrites events and
 * deletes the overrides it applied, leaves the ones that arrive after it the
 * same way.
 */
export function overridesSince(scans: readonly Scan[]): Date | null {
	let first = Number.POSITIVE_INFINITY;
	for (const scan of scans) {
		if (!STAMPED.has(scan.table)) continue;
		if (!scan.ingest) return null;
		first = Math.min(first, scan.ingest.from.getTime());
	}
	if (!Number.isFinite(first)) return null;
	return new Date(Math.floor(first / DAY_MS) * DAY_MS - DAY_MS);
}

/** `overridesSince` for a question that reads one window of events, and nothing else carrying a person. */
export function overridesSinceWindow(window: TimeWindow, lag: number): Date | null {
	return overridesSince([{ table: "events", columns: [], ingest: arrivalsOf(window, lag) }]);
}

/** The predicates on `person_overrides` that keep the project's, and of those the overrides from `since`. */
export function overridesWhere(project: string, since: Date | null, indent = "    "): string {
	return `\n${indent}WHERE ${projectWhere(project)}${since ? `\n${indent}  AND __ingest_ts >= ${timestamp(since)}` : ""}`;
}

/** Overrides from `since`, for the estimate: as late a bound as any date; and the project's, as every read is. */
export function overridesScan(columns: string[], since: Date | null): Scan {
	return {
		table: "person_overrides",
		columns: unique([...columns, "project_id"]),
		...(since ? { ingest: { from: since, to: new Date(END_OF_TIME) } } : {}),
	};
}

/** The latest a `Date` can be. */
const END_OF_TIME = 8.64e15;

/**
 * People as they are now: each one's latest version, merged-away and erased
 * ones left out. Joined on `key`, the folded id every events row carries. One
 * scan, as `overridesCte`.
 */
export function personsNowCte(t: Tables): string {
	const latest = (column: string) => `${t.dialect.first(column, "version DESC")} AS ${column}`;
	return `persons_now AS (
    SELECT key, properties FROM (
        SELECT ${latest("key")}, ${latest("properties")}, ${latest("is_deleted")}
        FROM ${t.catalog.persons}
        WHERE ${projectWhere(t.project)}
        GROUP BY id
    ) p
    WHERE is_deleted = false
)`;
}

/**
 * Each event of a read's rows `e` once: the first stored of an event stored
 * twice, as the daily job keeps it. After the read's `WHERE`; the read
 * reads `event_id` for it, the table's largest column.
 */
export const ONCE =
	"QUALIFY row_number() OVER (PARTITION BY e.event_id ORDER BY e.__ingest_ts) = 1";

/**
 * The person a row of `alias` belongs to, through `overrides`; null for an
 * event of no one (`NO_PERSON_KEY`: one a strict country kept on its own,
 * before consent), which a count of people leaves out, a join on a person
 * never matches, and a question that follows people drops (`IS NOT NULL`).
 */
export const personOf = (alias: string): string =>
	`nullif(coalesce(ov.person_key, ${alias}.person_key), '${NO_PERSON_KEY}')`;

/** The person an events row belongs to, through `overrides`: `personOf` the row `e`. */
export const PERSON = personOf("e");

/** That a row of `alias` is someone's: not an event of no one (`personOf`). */
export const someone = (alias: string): string => `${alias}.person_key <> '${NO_PERSON_KEY}'`;

/** The joins that give `PERSON`, and `p.properties` when people are read as they are now. */
export function personJoins(catalog: Catalog, current: boolean): string {
	const joins = [`LEFT JOIN overrides ov ON e.person_key = ov.from_person_key`];
	if (current) joins.push(`LEFT JOIN persons_now p ON p.key = ${PERSON}`);
	return joins.map((join) => `\n    ${join}`).join("");
}

/**
 * The side tables a question reads whole, as scans for the estimate: one for
 * every time `overrides` and `persons_now` are evaluated. R2 SQL evaluates a
 * CTE once for every reference to it, as it does a CTE that refers to one:
 * counted once, a breakdown's estimate came out 12% under what it read,
 * measured 2026-09-25.
 */
export function sideScans(overrides: number, persons: number, since: Date | null = null): Scan[] {
	const scans: Scan[] = [];
	for (let i = 0; i < overrides; i++) {
		scans.push(overridesScan(["from_person_key", "person_key", "version"], since));
	}
	for (let i = 0; i < persons; i++) {
		scans.push({
			table: "persons",
			columns: ["project_id", "id", "key", "properties", "is_deleted", "version"],
		});
	}
	return scans;
}

export function inList(values: readonly string[]): string {
	return values.map(literal).join(", ");
}

/**
 * Whether `x` is among a subquery's keys, or outside them; `column` is the
 * keys' one column. Basin SQL refuses `NOT IN (SELECT …)` wherever a key may
 * be NULL, which an aggregate's always may ("not supported when the join
 * column may contain NULLs", 2026-09-30), and `(x IN (…)) IS NOT TRUE`, which
 * it ran then, by the same words now (found 2026-12-05). Outside is the
 * `NOT EXISTS` its refusal asks for, with the same answer: a NULL `x` is
 * outside, and a NULL key holds no one. The keys stand as a derived table, so
 * their own aliases never meet the row's.
 */
export function among(x: string, keys: string, column: string, outside = false): string {
	if (!outside) return `${x} IN (${keys})`;
	return `NOT EXISTS (SELECT 1 FROM (${keys}) among_keys WHERE among_keys.${column} = ${x})`;
}

/** Columns in the order they were first named, once each. */
export function unique(columns: Iterable<string>): string[] {
	return [...new Set(columns)];
}

const PERIOD_SECONDS = { hour: 3600, day: 86_400, week: 604_800 } as const;

/**
 * The period a time falls in, cut in `zone`, as its index from the one that
 * starts at `base`: whole periods of epoch seconds, rounded, so a day of 23
 * or 25 hours is still one; and months as months. What a trend, stickiness
 * and lifecycle all number their periods by.
 */
export function periodIndexSql(
	dialect: Dialect,
	unit: PeriodUnit,
	column: string,
	zone: string,
	base: number,
	weekStart: WeekStart,
): string {
	if (unit === "month") {
		const local = dialect.local(column, zone);
		const w = Zone.of(zone).wall(base);
		return `CAST(date_part('year', ${local}) * 12 + date_part('month', ${local}) AS BIGINT) - ${w.year * 12 + w.month}`;
	}
	const start = dialect.periodStart(unit, column, zone, weekStart);
	return `CAST(round((date_part('epoch', ${start}) - ${base / 1000}) / ${PERIOD_SECONDS[unit]}) AS BIGINT)`;
}
