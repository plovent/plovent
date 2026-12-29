/**
 * Retention, on PostHog's definitions: API.md §5.5, read from PostHog's
 * `products/product_analytics/backend/hogql_queries/retention/` at `6e7cc9f`.
 *
 * `retention_recurring`, PostHog's default: a person joins the cohort of every
 * period in which they did the target event, and is retained at interval *k*
 * when they did the returning event *k* periods after it. Interval 0 is the
 * cohort itself; returning within the cohort's own period adds nothing.
 * Periods are cut in the question's zone, weeks starting on its week start.
 *
 * The first-time types put each person in one cohort at most, their first's:
 * `retention_first_ever_occurrence` the period of their first target event
 * ever, when that event matches the target's filters; `retention_first_time`
 * the period of their first target event that matches them. Both count only
 * events that pass the question's filters, as PostHog's WHERE does, so with
 * those every event there is is read; without, the first-seen table answers
 * (`firsts.ts`). Returning is counted as in `retention_recurring`.
 *
 * One pass over events. Each person's target periods and returning periods
 * are gathered into two lists, and every target period paired with every
 * returning one after it, and with itself for interval 0. A self-join would
 * read the events twice.
 *
 * On top, PostHog's `RetentionFilter` (`retention_base_query_fixed.py`,
 * `retention_base_query_rolling.py`, held to `test_retention_query_runner.py`):
 *
 * - **A minimum of occurrences**: a period is a return only where the
 *   returning event happened that many times in it.
 * - **Brackets**: the periods after a cohort's grouped, a return counted in
 *   the bracket its period falls in.
 * - **Cumulative**: retained at an interval when retained at it or any later.
 * - **A breakdown**: each value its own retention, as PostHog's per-value
 *   cohorts: a person's cohorts and returns are those of their events with
 *   the value; the first ever's value is its first event's, and every return
 *   counts. Values ranked by the sum of their cohorts' sizes, the rest added
 *   up into "other". Or cohorts: each person's retention in each they are in.
 * - **A property's sum or average** in place of a count: each return's
 *   value, and in the cohort's own period its target events', or with
 *   another returning event, the returns after the first target event.
 * - **Rolling windows**, PostHog's `24_hour_windows`: each person in one
 *   cohort, of their first target event, and returns counted in the
 *   windows of a period's length after it.
 *
 * The rollup answers when no filter asks for what only events hold, in UTC,
 * by the day or longer: a person's periods are the days they had the event.
 *
 * In a weighted project (`common.ts`'s `weight`), each person's cohorts and
 * returns are theirs alone, worked out as ever, as a sampled person is kept
 * whole; a cell then counts each of its people as many as they stand for,
 * their least weight, and sums each value as often. A group, which copies
 * of a person would share, counts once.
 */

import { quantizeWindow, startsOnDay } from "./catalog.ts";
import {
	type BreakdownPart,
	breakdownProperties,
	partColumns,
	partValueSql,
} from "./breakdowns.ts";
import { membersSql } from "./cohorts.ts";
import {
	built,
	overridesCte,
	overridesSince,
	PERSON,
	personJoins,
	personOf,
	personsNowCte,
	sideScans,
	someone,
	unique,
	weight,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { isUtc, literal, type PeriodUnit, timestamp } from "./dialect.ts";
import {
	actionsApart,
	allOf,
	CohortJoins,
	filterColumns,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	namedScan,
	type Property,
	propertyColumns,
	propertyNumber,
	type RowContext,
} from "./filters.ts";
import { firstRows } from "./firsts.ts";
import { type RolledColumn, rolledRows } from "./rollup.ts";
import type { CohortLine } from "./trends.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow, WeekStart } from "./types.ts";
import { groupAliases, groupJoins, groupKeySql, groupScans, groupTypesOf } from "./groups.ts";
import { Zone } from "./zone.ts";
import { type ActorRows, MATCHED_SELECT } from "./actors.ts";

export interface RetentionEntity {
	/** An event name, or null for any event. */
	event: string | null;
	filters?: FilterNode;
}

/** PostHog's retention breakdown: one property's value, or cohorts. */
export interface RetentionBreakdown {
	/** What it breaks down by: a property, or an expression (`breakdowns.ts`); none with `cohorts`. */
	part?: BreakdownPart;
	/** Each person's retention in each listed cohort they are in now, `all` everyone's. */
	cohorts?: CohortLine[];
	/** The values kept, by the sum of their cohorts' sizes: the rest are "other". */
	limit: number;
}

/** PostHog's `aggregationType`: a property's sum, or its average per person retained. */
export interface RetentionAggregate {
	math: "sum" | "avg";
	property: Property;
}

export interface RetentionQuery {
	/** Whole periods: its start is the first cohort's, its end the last's. */
	window: TimeWindow;
	interval: PeriodUnit;
	zone: string;
	week_start: WeekStart;
	/** Intervals per cohort, the cohort's own included. */
	total_intervals: number;
	target: RetentionEntity;
	returning: RetentionEntity;
	filters?: FilterNode;
	person_properties?: "at_event" | "current";
	/** Which periods a person's cohorts are: `retention_recurring` unless said. */
	type?: RetentionType;
	/**
	 * A group type, by name, whose groups are retained in place of persons:
	 * PostHog's `aggregation_group_type_index`. Events in no group of it are
	 * left out.
	 */
	aggregation?: string;
	/** PostHog's `cumulative`: retained at an interval when at it or any later one. */
	cumulative?: boolean;
	/** PostHog's `minimumOccurrences`: the returning events a period needs to be a return. */
	minimum_occurrences?: number;
	/**
	 * PostHog's `retentionCustomBrackets`: the periods after a cohort's, this
	 * many to a bracket; each bracket a column after the cohort's own.
	 */
	brackets?: readonly number[];
	/** A property's sum or average in place of a count. */
	aggregate?: RetentionAggregate;
	/** `calendar` unless said; `rolling`, PostHog's `24_hour_windows`. */
	windows?: "calendar" | "rolling";
	breakdown?: RetentionBreakdown;
}

export type RetentionType =
	| "retention_recurring"
	| "retention_first_time"
	| "retention_first_ever_occurrence";

const DAY_MS = 86_400_000;

/** A rollup row's weight: its person's least, which every row of theirs carries (`rolledRows`). */
const ROLLED_WEIGHT = weight("r");

const UNIT_SECONDS: Record<Exclude<PeriodUnit, "month">, number> = {
	hour: 3600,
	day: 86_400,
	week: 604_800,
};

/** A rolling window's unit and length, as PostHog's: a day is 24 hours, a month 30 days. */
const ROLLING: Record<PeriodUnit, { unit: "hour" | "day"; count: number }> = {
	hour: { unit: "hour", count: 1 },
	day: { unit: "hour", count: 24 },
	week: { unit: "day", count: 7 },
	month: { unit: "day", count: 30 },
};

/** The periods a retention question's cohorts start on. */
export function retentionPeriods(
	query: Pick<RetentionQuery, "window" | "interval" | "zone" | "week_start">,
): number[] {
	return Zone.of(query.zone).periods(
		{ from: query.window.from.getTime(), to: query.window.to.getTime() },
		query.interval,
		query.week_start,
	);
}

/** A cohort's columns: its intervals, or the cohort's own and its brackets. */
export function retentionColumns(
	query: Pick<RetentionQuery, "total_intervals" | "brackets">,
): number {
	return query.brackets?.length ? query.brackets.length + 1 : query.total_intervals;
}

/** Each bracket's first and last period after the cohort's: `[1, 4]`, `[5, 14]`. */
export function bracketSpans(brackets: readonly number[]): Array<[number, number]> {
	let sum = 0;
	return brackets.map((size) => {
		const from = sum + 1;
		sum += Math.trunc(size);
		return [from, sum];
	});
}

export function retentionQuery(input: RetentionQuery, given: BuildOptions): QueryPlan {
	const parts = retentionParts(input, given, false);
	const { query, ctes, all, rollup, firsts, rolledWindow } = parts;
	const counted = countSql(query, parts.cells);
	const sql = `WITH ${[...ctes, ...counted.ctes].join(",\n")}
${counted.select}`;
	const main = all.filter((scan) => scan.table === (rollup ? "rollup" : "events"));
	const derived = [
		...(rolledWindow ? [{ table: "rollup" as const, window: rolledWindow }] : []),
		...(firsts?.derived ? [firsts.derived] : []),
	];
	return {
		sql,
		reads: unique(main.flatMap((scan) => scan.columns)),
		tables: unique(all.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: rollup || firsts?.derived ? "rollup" : "raw",
		scans: all,
		...(derived.length ? { derived } : {}),
	};
}

/**
 * The cells' counts, `cell_counts` as `(v, s, k, n, x)`: the people, or groups,
 * in each, and with an aggregate the sum of its values. Broken down, each
 * value ranked by the sum of its cohorts' sizes, as PostHog ranks them, the
 * null value among them; the top `limit` kept and the rest added up, cell by
 * cell, into "other", as PostHog's are.
 */
function countSql(query: RetentionQuery, cells: string): { ctes: string[]; select: string } {
	const broken = Boolean(query.breakdown);
	const by = `${broken ? "v, " : ""}s, k`;
	// Each person once a cell, with their weight; then the cell's people, as
	// many as each stands for, and its values as often.
	const people = `cell_people AS (
    SELECT ${by}, person, min(w) AS w${query.aggregate ? ", sum(x) AS x" : ""}
    FROM ${cells}
    GROUP BY ${by}, person
)`;
	const counted = `cell_counts AS (
    SELECT ${by}, sum(w) AS n${query.aggregate ? ", sum(x * w) AS x" : ""}
    FROM cell_people
    GROUP BY ${by}
)`;
	if (!query.breakdown) {
		return {
			ctes: [people, counted],
			select: `SELECT s AS cohort, k, n AS persons${query.aggregate ? ", x" : ""} FROM cell_counts`,
		};
	}
	// A cohort's size is its interval 0, or with `cumulative` every row of it.
	const size = query.cumulative ? "n" : "CASE WHEN k = 0 THEN n ELSE 0 END";
	const limit = Math.max(0, Math.trunc(query.breakdown.limit));
	const kept = `CASE WHEN rank <= ${limit} THEN v END`;
	return {
		ctes: [
			people,
			counted,
			`value_totals AS (SELECT *, sum(${size}) OVER (PARTITION BY v) AS total FROM cell_counts)`,
			`value_ranks AS (SELECT *, dense_rank() OVER (ORDER BY total DESC, coalesce(v, '')) AS rank FROM value_totals)`,
		],
		select: `SELECT ${kept} AS bucket, CASE WHEN rank <= ${limit} THEN 0 ELSE 1 END AS other, min(rank) AS rank, s AS cohort, k, sum(n) AS persons${query.aggregate ? ", sum(x) AS x" : ""}
FROM value_ranks
GROUP BY 1, 2, 4, 5`,
	};
}

/**
 * Which of retention's numbers: a cohort, by its period's index in
 * `retentionPeriods`, an interval or bracket, and a breakdown's line.
 */
export interface RetentionCell {
	matched?: boolean;
	cohort: number;
	/** 0 the cohort itself; k, those of it who came back k periods later, or in bracket k. */
	interval: number;
	/** The line, with a breakdown: 0 a value, 1 the events without one, 2 "other". */
	kind?: 0 | 1 | 2;
	/** The value, for kind 0. */
	bucket?: string;
}

/**
 * Who a retention number counts, as PostHog's retention `to_actors_query`
 * lists a cohort's: the people of the cohort who came back at the interval,
 * or all of them at 0, each with their events that count there — returning
 * events in the interval's periods, or the cohort's own: its target events,
 * or a first time's first. With `cumulative`, those who came back at it or
 * later, which PostHog's list does not follow.
 */
export function retentionActorRows(
	input: RetentionQuery,
	cell: RetentionCell,
	given: BuildOptions,
): ActorRows {
	const parts = retentionParts(input, { ...given, source: "raw" }, true, cell.matched);
	const { query, ctes, all, recurring, key } = parts;
	const c = Math.trunc(cell.cohort);
	const k = Math.trunc(cell.interval);
	const extra: string[] = [];
	const where = [`s = ${c}`, query.cumulative ? `k >= ${k}` : `k = ${k}`];
	// Keep the actual qualifying periods, even when cumulative counts
	// collapse them to kmax. A later return may be the only one that counts.
	let source = "cells";
	if (query.breakdown && cell.kind !== undefined) {
		if (cell.kind === 2) {
			// "Other": the values past the limit, ranked as the answer ranks them.
			const limit = Math.max(0, Math.trunc(query.breakdown.limit));
			extra.push(
				...countSql(query, parts.cells).ctes,
				`vr AS (SELECT DISTINCT v, rank FROM value_ranks)`,
				`others AS (SELECT x.* FROM ${source} x JOIN vr ON vr.v IS NOT DISTINCT FROM x.v WHERE vr.rank > ${limit})`,
			);
			source = "others";
		} else where.push(cell.kind === 1 ? "v IS NULL" : `v = ${literal(cell.bucket ?? "")}`);
	}
	const fields = cell.matched ? ", msid, meid, mwid" : "";
	const returns = !parts.timed && k > 0;
	extra.push(
		`chosen AS (SELECT DISTINCT ${key}${returns ? ", r AS idx" : ""} FROM ${source} WHERE ${where.join(" AND ")})`,
	);
	// Join calendar returns on the actual qualifying period. This excludes
	// returns below the minimum in another period of the same bracket.
	let events: string;
	let on = key;
	if (parts.timed) {
		events = `SELECT ${key}, ts${fields} FROM cells WHERE s = ${c} AND k ${query.cumulative && k > 0 ? ">=" : "="} ${k}`;
	} else if (returns) {
		on = `${parts.rowKey}, idx`;
		events = `SELECT ${on}, ts${fields} FROM ${parts.rows} WHERE r = 1`;
	} else if (recurring) {
		on = parts.rowKey;
		events = `SELECT ${on}, ts${fields} FROM ${parts.rows} WHERE t = 1 AND idx = ${c}`;
	} else {
		events = `SELECT ${key}, first_ts AS ts${fields} FROM ${parts.anchors}`;
	}
	extra.push(`counted_events AS (${events})`);
	const joined = on
		.split(", ")
		.map((column) => `(ev.${column} IS NOT DISTINCT FROM ch.${column})`)
		.join(" AND ");
	return {
		ctes: [...ctes, ...extra],
		...(cell.matched ? { matched: "events" as const, distinctTimes: true } : {}),
		sql: `SELECT DISTINCT ch.person AS actor, ev.ts${fields} FROM chosen ch LEFT JOIN counted_events ev ON ${joined}`,
		// The rows read again, for the events listed.
		scans: [...all, ...all.filter((scan) => scan.table === "events")],
		...(query.aggregation ? { group: query.aggregation } : {}),
	};
}

/**
 * A retention's CTEs, to `cells`, `(person, v, s, k)`: each person's, or
 * partition's, cohort `s` and the interval or bracket `k` they are retained
 * at, with an aggregate each value `x`; and `kmax`, each one's furthest, for
 * `cumulative`. With `ts`, each row's time kept.
 */
function retentionParts(input: RetentionQuery, given: BuildOptions, ts: boolean, matched = false) {
	// Rounded down to the roll interval, so the same question is the same SQL.
	const query: RetentionQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b = built(given);
	const { catalog, dialect, lag } = b;
	const base = query.window.from.getTime();
	const zone = Zone.of(query.zone);
	const index = (column: string, zoneName: string) => {
		if (query.interval === "month") {
			const local = dialect.local(column, zoneName);
			const w = zone.wall(base);
			return `CAST(date_part('year', ${local}) * 12 + date_part('month', ${local}) AS BIGINT) - ${w.year * 12 + w.month}`;
		}
		const start = dialect.periodStart(query.interval, column, zoneName, query.week_start);
		return `CAST(round((date_part('epoch', ${start}) - ${base / 1000}) / ${UNIT_SECONDS[query.interval]}) AS BIGINT)`;
	};

	const match = matched ? MATCHED_SELECT : [];
	const fields = match.map(({ as }) => `, ${as}`).join("");
	// Where the cell retains just the first instant, carry one event's
	// fields together, breaking timestamp ties deterministically.
	const firstMatch = (time: string) =>
		match.map(({ as }) => `, ${dialect.first(as, `${time}, meid, msid, mwid`)} AS ${as}`).join("");
	const type = query.type ?? "retention_recurring";
	const recurring = type === "retention_recurring";
	const firstEver = type === "retention_first_ever_occurrence";
	const rolling = query.windows === "rolling";
	const aggregate = query.aggregate;
	const part = query.breakdown?.part;
	const lines = query.breakdown?.cohorts;
	// Partitioned by each event's value: a property's, but for the first ever,
	// whose value is its first event's; or the cohorts its person is in.
	const perEvent = Boolean(part) && !firstEver;
	const partitioned = perEvent || Boolean(lines);
	const valued = Boolean(part || lines);
	// PostHog's aggregate ignores a minimum of occurrences.
	const minimum = aggregate ? 1 : Math.max(1, Math.trunc(query.minimum_occurrences ?? 1));
	// The target's rows are read where cohorts come from them, or a rolling
	// breakdown's values do.
	const readsTarget = recurring || (rolling && valued);
	const entities = readsTarget ? [query.target, query.returning] : [query.returning];
	const withTime = ts || Boolean(aggregate) || rolling;
	// In another zone the rollup is read from the UTC day the window's first
	// local day starts in, so it need not start on one.
	const rollup =
		!withTime &&
		given.source !== "raw" &&
		// Its rows are a person's: a group's are not kept.
		!query.aggregation &&
		given.derived?.rollup !== false &&
		query.interval !== "hour" &&
		!query.filters &&
		!valued &&
		minimum === 1 &&
		entities.every((entity) => !entity.filters) &&
		(given.source === "rollup" ||
			!isUtc(query.zone) ||
			startsOnDay(quantizeWindow(query.window, given)));

	const properties = [
		...filterProperties(query.filters),
		...filterProperties(query.target.filters),
		...filterProperties(query.returning.filters),
		...breakdownProperties(part ? [part] : []),
		...(aggregate ? [aggregate.property] : []),
	];
	const current =
		query.person_properties === "current" &&
		properties.some((property) => property.type === "person");
	const grouped = groupTypesOf(properties);
	// Cohorts are tested by `IN` where filters are a WHERE's, as the first rows'
	// are; the rows' own stand in a select list too, so there they are joined.
	const inWhere: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		tables: b,
		groups: groupAliases(grouped),
	};
	const joins = new CohortJoins(PERSON, b);
	const row: RowContext = { ...inWhere, joins };
	// Who is retained: the person, or the event's group of the type asked;
	// and how many they stand for, a group once.
	const actor = query.aggregation ? groupKeySql(query.aggregation, "e.", dialect) : PERSON;
	const actorWeight = query.aggregation ? "1" : weight("e");

	const ctes = [overridesCte(b)];
	let scans: Scan[];
	let rolledWindow: TimeWindow | undefined;
	if (rollup) {
		const names = entities.map((entity) => entity.event);
		const only = names.includes(null) ? undefined : unique(names as string[]);
		const is = (entity: RetentionEntity) =>
			entity.event === null
				? "1"
				: `CASE WHEN r.event = ${literal(entity.event)} THEN 1 ELSE 0 END`;
		// `event` only where an entity tells its rows apart by it: R2 SQL reads
		// no column the answer leaves unused, and the estimate charges each one.
		const event: RolledColumn[] = names.some((name) => name !== null) ? ["event"] : [];
		if (isUtc(query.zone)) {
			const rolled = rolledRows(
				query.window,
				["day", "person_key", ...event, "sample_interval"],
				given,
				only,
			);
			ctes.push(rolled.cte);
			ctes.push(`rows AS (
    SELECT ${personOf("r")} AS person, ${index("r.day", "UTC")} AS idx,
        ${is(query.target)} AS t, ${is(query.returning)} AS r, ${ROLLED_WEIGHT} AS w
    FROM rolled r
    LEFT JOIN overrides ov ON r.person_key = ov.from_person_key
    WHERE ${someone("r")}
)`);
			scans = rolled.scans;
			rolledWindow = rolled.window;
		} else {
			// A person's periods are those of each row's first and last events:
			// a UTC day touches at most two local periods (`trends.ts`'s
			// `zonedRollupBranch` says why).
			const from = new Date(Math.floor(query.window.from.getTime() / DAY_MS) * DAY_MS);
			const rolled = rolledRows(
				{ from, to: query.window.to },
				["day", "person_key", ...event, "first_ts", "last_ts", "sample_interval"],
				given,
				only,
			);
			ctes.push(rolled.cte);
			ctes.push(`rows AS (
    SELECT person, ${index("ts", query.zone)} AS idx, t, r, w
    FROM (
        SELECT ${personOf("r")} AS person, ${ROLLED_WEIGHT} AS w,
            unnest(${dialect.array("r.first_ts", "r.last_ts")}) AS ts,
            ${is(query.target)} AS t, ${is(query.returning)} AS r
        FROM rolled r
        LEFT JOIN overrides ov ON r.person_key = ov.from_person_key
        WHERE ${someone("r")}
    ) x
    WHERE ts >= ${timestamp(query.window.from)} AND ts < ${timestamp(query.window.to)}
)`);
			scans = rolled.scans;
			rolledWindow = rolled.window;
		}
	} else {
		const columns = new Set(["project_id", "person_key", "timestamp", "__ingest_ts"]);
		const condition = (entity: RetentionEntity) => {
			const parts: string[] = [];
			if (entity.event !== null) {
				parts.push(`e.event = ${literal(entity.event)}`);
				columns.add("event");
			}
			if (entity.filters) {
				parts.push(filterSql(entity.filters, row));
				for (const column of filterColumns(entity.filters, row)) columns.add(column);
			}
			return parts.length ? parts.join(" AND ") : "TRUE";
		};
		const target = readsTarget ? condition(query.target) : "FALSE";
		const returning = condition(query.returning);
		const where = [
			windowSql(query.window, b, "e."),
			readsTarget ? `((${target}) OR (${returning}))` : `(${returning})`,
			// An actor that is none is left out: an event of no group, or of no one (`personOf`).
			`${actor} IS NOT NULL`,
		];
		if (query.aggregation) columns.add("groups");
		if (query.filters) {
			where.push(filterSql(query.filters, row));
			for (const column of filterColumns(query.filters, row)) columns.add(column);
		}
		const select = [
			`${actor} AS person`,
			`${index("e.timestamp", query.zone)} AS idx`,
			`${actorWeight} AS w`,
		];
		if (!query.aggregation) columns.add("sample_interval");
		if (withTime) select.push("e.timestamp AS ts");
		for (const { column, as } of match) {
			select.push(`e.${column} AS ${as}`);
			columns.add(column);
		}
		if (perEvent && part) {
			select.push(`${partValueSql(part, inWhere)} AS v`);
			for (const column of partColumns(part, inWhere)) columns.add(column);
		}
		if (aggregate) {
			select.push(`coalesce(${propertyNumber(aggregate.property, inWhere)}, 0) AS x`);
			for (const column of propertyColumns(aggregate.property, inWhere)) columns.add(column);
		}
		select.push(`CASE WHEN ${target} THEN 1 ELSE 0 END AS t`);
		select.push(`CASE WHEN ${returning} THEN 1 ELSE 0 END AS r`);
		ctes.push(`rows AS (
    SELECT ${select.join(", ")}
    FROM ${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, inWhere.groups ?? new Map(), "e.")}
    WHERE ${where.join("\n      AND ")}
)`);
		// The events its condition names, where every entity it reads names some.
		const named = entities.map((entity) => namedScan(entity.event, entity.filters).names ?? null);
		scans = [
			{
				table: "events",
				columns: unique(columns),
				...windowScanOf(query.window, lag, b.late),
				...(named.every((names) => names !== null)
					? { names: unique(named.flat() as string[]) }
					: {}),
			},
			...groupScans(grouped, b),
		];
	}

	// A cohort breakdown: each row once for every listed cohort its person is
	// in now, and `all` for everyone, read once.
	const cohortScans: Scan[] = [];
	const memberships = (source: string): string => {
		if (!lines) return source;
		const joined = lines
			.flatMap((line, i) =>
				line.plan === null
					? []
					: [
							`\n        LEFT JOIN (${membersSql(line.plan, b, filterSql)}) m${i} ON m${i}.key = x.person`,
						],
			)
			.join("");
		for (const line of lines) {
			if (line.plan)
				cohortScans.push(...filterScans({ type: "cohort", not_in: false, plan: line.plan }, b));
		}
		const keys = lines.map((line, i) =>
			line.plan === null
				? literal(line.key)
				: `CASE WHEN m${i}.key IS NOT NULL THEN ${literal(line.key)} END`,
		);
		return `(
    SELECT * FROM (
        SELECT x.*, unnest(${dialect.array(...keys)}) AS v
        FROM ${source} x${joined}
    ) c
    WHERE v IS NOT NULL
)`;
	};
	let rowsName = "rows";
	if (lines) {
		ctes.push(`rowsv AS ${memberships("rows")}`);
		rowsName = "rowsv";
	}
	const rowKey = partitioned ? "person, v" : "person";
	const key = valued ? "person, v" : "person";

	// The first-time types' anchors: PostHog's first target event among those
	// passing the question's filters; for the first ever, it must match the
	// target's own, and for the first time, it is the first that does. By a
	// value, the first time is each value's first; the first ever's value is
	// its first event's.
	let firsts: ReturnType<typeof firstRows> | undefined;
	let anchors = "t";
	if (!recurring) {
		const firstEverOnly = firstEver;
		// The target's action is what its event is, so the first is the first of it.
		const { actions, rest } = actionsApart(query.target.filters);
		const among = firstEverOnly
			? allOf(query.filters, actions)
			: allOf(query.filters, query.target.filters);
		const matching = firstEverOnly ? rest : undefined;
		const value = part ? partValueSql(part, inWhere) : null;
		const valueColumns = part ? partColumns(part, inWhere) : [];
		const valueProperties = breakdownProperties(part ? [part] : []);
		firsts = firstRows(
			{
				event: query.target.event,
				window: query.window,
				...(among ? { among } : {}),
				...(matching ? { matching } : {}),
				row: inWhere,
				current,
				...(query.aggregation ? { actor } : {}),
				// A rolling window's first is a person's, whatever its value.
				...(value && perEvent && !rolling
					? { partition: { sql: value, columns: valueColumns, properties: valueProperties } }
					: {}),
				select: [
					...(value && !perEvent ? [{ sql: value, as: "v" }] : []),
					{ sql: actorWeight, as: "w" },
					...match.map(({ column, as }) => ({ sql: `e.${column}`, as })),
				],
				columns: [
					...(value && !perEvent ? valueColumns : []),
					...match.map(({ column }) => column),
					...(query.aggregation ? [] : ["sample_interval"]),
				],
				...(value && !perEvent ? { properties: valueProperties } : {}),
			},
			given,
			"t",
		);
		ctes.push(...firsts.ctes);
		if (lines) {
			ctes.push(`tv AS ${memberships("t")}`);
			anchors = "tv";
		}
	}

	let cells = "cells";
	// Whether the cells keep each event's time, which the actors list then reads.
	let timed = false;
	const n = Math.trunc(query.total_intervals);
	if (rolling) {
		// Each person once, at their first target event `t0`: in the window, or
		// a first time's anywhere before its end. A return counts in the window
		// it is in after `t0`, a period's length each, as PostHog's.
		const { unit, count } = ROLLING[query.interval];
		const startOf = (column: string) =>
			dialect.periodStart(unit, column, query.zone, query.week_start);
		const diff = `round((date_part('epoch', ${startOf("ts")}) - date_part('epoch', ${startOf("t0")})) / ${unit === "hour" ? 3600 : 86_400})`;
		const windowOf = `CAST(floor(${diff} / ${count}) AS BIGINT)`;
		// The first ever's value is its first event's.
		const firstValue = Boolean(part) && !perEvent;
		if (recurring) {
			ctes.push(
				`ra AS (SELECT *, min(CASE WHEN t = 1 THEN ts END) OVER (PARTITION BY person) AS t0 FROM ${rowsName})`,
			);
		} else {
			ctes.push(
				`a0 AS (SELECT person, min(first_ts) AS t0, min(w) AS w${firstMatch("first_ts")}${firstValue ? ", min(v) AS av" : ""} FROM t GROUP BY person)`,
			);
			ctes.push(
				`ra AS (SELECT x.*, a.t0${firstValue ? ", a.av" : ""} FROM ${rowsName} x JOIN a0 a ON a.person = x.person)`,
			);
		}
		const value = !valued ? null : firstValue ? "av" : "v";
		const v = value ? `${value} AS v, ` : "";
		const s0 = index("t0", query.zone);
		// From the rows, in one pass, where they say who is in a cohort: every
		// event from `t0` on is in its interval 0, and a return in its window
		// too; by a value, in every value's those events have, as PostHog's
		// buckets have it. Otherwise from the first rows, and returns after.
		const fromRows = recurring || perEvent;
		const source = fromRows
			? `SELECT person, ${v}${s0} AS s, unnest(CASE WHEN r = 1 THEN ${dialect.array("0", windowOf)} ELSE ${dialect.array("0")} END) AS k, r, ts, w${fields} FROM ra WHERE t0 IS NOT NULL AND ts >= t0`
			: `${
					lines
						? `SELECT DISTINCT person, v, ${index("first_ts", query.zone)} AS s, 0 AS k, 0 AS r, first_ts AS ts, w${fields} FROM tv`
						: `SELECT person, ${v}${s0} AS s, 0 AS k, 0 AS r, t0 AS ts, w${fields} FROM a0`
				}
        UNION ALL
        SELECT person, ${v}${s0} AS s, ${windowOf} AS k, r, ts, w${fields} FROM ra WHERE r = 1 AND ts >= t0`;
		// A window is a return where the returning event happened often enough in it.
		ctes.push(`cells AS (
    SELECT ${key}, s, k, min(ts) AS ts, min(w) AS w${firstMatch("ts")}
    FROM (
        ${source}
    ) x
    WHERE k < ${n}
    GROUP BY ${key}, s, k
    HAVING k = 0 OR sum(r) >= ${minimum}
)`);
		timed = true;
	} else if (aggregate) {
		// The values each cell sums: in a later interval, each return's; in the
		// cohort's own, the returns from its first target event on, that one
		// included where the target is the returning event, and only after it
		// where it is another, its own value then never counted.
		const same = JSON.stringify(query.target) === JSON.stringify(query.returning);
		if (recurring) {
			ctes.push(
				`starts AS (SELECT ${rowKey}, idx AS s, min(ts) AS start_ts, min(w) AS w${firstMatch("ts")} FROM ${rowsName} WHERE t = 1 GROUP BY ${rowKey}, idx)`,
			);
		} else {
			ctes.push(`starts AS (
    SELECT ${key}, s, min(first_ts) AS start_ts, min(w) AS w${firstMatch("first_ts")}
    FROM (SELECT ${key}, first_ts, w${fields}, ${index("first_ts", query.zone)} AS s FROM ${anchors}) a
    GROUP BY ${key}, s
)`);
		}
		const on = partitioned ? " AND ro.v IS NOT DISTINCT FROM c.v" : "";
		const cols = key
			.split(", ")
			.map((column) => `c.${column}`)
			.join(", ");
		ctes.push(`cells AS (
    SELECT ${cols}, c.s, ro.idx - c.s AS k, ro.x, ro.ts, c.w${match.map(({ as }) => `, ro.${as}`).join("")}
    FROM starts c
    JOIN ${rowsName} ro ON ro.person = c.person${on}
    WHERE ro.r = 1 AND ro.idx >= c.s AND ro.idx - c.s < ${n}
      AND (ro.idx > c.s OR ro.ts ${same ? ">=" : ">"} c.start_ts)
    UNION ALL
    SELECT ${key}, s, 0 AS k, 0 AS x, start_ts AS ts, w${fields} FROM starts
)`);
		timed = true;
	} else {
		// A period is a return where the returning event happened often enough in it.
		let periods = rowsName;
		if (minimum > 1) {
			ctes.push(
				`per AS (SELECT ${rowKey}, idx, max(t) AS t, sum(r) AS r, min(w) AS w FROM ${rowsName} GROUP BY ${rowKey}, idx)`,
			);
			periods = "per";
		}
		const returned = minimum > 1 ? `r >= ${minimum}` : "r = 1";
		if (recurring) {
			ctes.push(`lists AS (
    SELECT ${rowKey}, min(w) AS w,
        array_agg(DISTINCT idx) FILTER (WHERE t = 1) AS starts,
        array_agg(DISTINCT idx) FILTER (WHERE ${returned}) AS returns
    FROM ${periods}
    GROUP BY ${rowKey}
)`);
			ctes.push(
				`cohorts AS (SELECT ${rowKey}, w, unnest(starts) AS s, returns FROM lists WHERE starts IS NOT NULL)`,
			);
		} else {
			ctes.push(`lists AS (
    SELECT ${rowKey}, array_agg(DISTINCT idx) AS returns
    FROM ${periods}
    WHERE ${returned}
    GROUP BY ${rowKey}
)`);
			// The first ever's value is its first event's: one a person.
			const firstOf =
				part && !perEvent
					? `SELECT person, min(v) AS v, min(${index("first_ts", query.zone)}) AS s, min(w) AS w FROM ${anchors} GROUP BY person`
					: `SELECT ${key}, ${index("first_ts", query.zone)} AS s, min(w) AS w FROM ${anchors} GROUP BY ${key}, ${index("first_ts", query.zone)}`;
			const on = partitioned ? " AND a.v IS NOT DISTINCT FROM l.v" : "";
			const cols = key
				.split(", ")
				.map((column) => `a.${column}`)
				.join(", ");
			ctes.push(`cohorts AS (
    SELECT ${cols}, a.s, a.w, l.returns
    FROM (${firstOf}) a
    LEFT JOIN lists l ON a.person = l.person${on}
)`);
		}
		// Each cohort paired with itself, for interval 0, and with every return.
		ctes.push(
			`pairs AS (SELECT ${key}, s, w, unnest(array_prepend(s, coalesce(returns, ${dialect.array("s")}))) AS r FROM cohorts)`,
		);
		const brackets = query.brackets?.length ? bracketSpans(query.brackets) : null;
		const k = brackets
			? `CASE WHEN r = s THEN 0 ${brackets.map(([, to], j) => `WHEN r - s <= ${to} THEN ${j + 1}`).join(" ")} END`
			: "r - s";
		const last = brackets ? (brackets[brackets.length - 1]?.[1] ?? 0) : n - 1;
		ctes.push(
			`cells AS (SELECT ${key}, s, r, w, ${k} AS k FROM pairs WHERE r >= s AND r - s <= ${last})`,
		);
	}
	if (query.cumulative) {
		ctes.push(`kmax AS (SELECT ${key}, s, max(k) AS k, min(w) AS w FROM cells GROUP BY ${key}, s)`);
		cells = "kmax";
	}
	// The overrides the rows need, now that what they read is known: from the
	// first arrival of any, or every one where the first rows read all of history.
	const since = overridesSince([...scans, ...(firsts?.scans ?? [])]);
	ctes[0] = overridesCte(b, since);
	// People as they are now, after `overrides`, for whichever rows read them.
	const rowsNow = current && !rollup;
	if (rowsNow || (firsts?.persons ?? 0) > 0) ctes.splice(1, 0, personsNowCte(b));
	// Every read of `overrides` and `persons_now`: the rows once, again where
	// an aggregate joins them to their cohorts, and the first rows as they say.
	const reads = aggregate && recurring ? 2 : 1;
	const all = [
		...Array.from({ length: reads }, () => scans).flat(),
		...joins.scans(),
		...cohortScans,
		...(firsts?.scans ?? []),
		...sideScans(
			reads + (firsts?.overrides ?? 0),
			(rowsNow ? reads : 0) + (firsts?.persons ?? 0),
			since,
		),
	];
	return {
		query,
		ctes,
		all,
		rollup,
		firsts,
		rolledWindow,
		recurring,
		/** The cells: per person or partition, cohort and interval. */
		cells,
		timed,
		key,
		rowKey,
		rows: rowsName,
		anchors,
	};
}

export interface RetentionCohort {
	/** The cohort's period start, epoch ms. */
	period: number;
	/** Persons retained at each interval that has begun: `[0]` is the cohort. */
	retained: number[];
	/** With an aggregate: each interval's sum, or its average per person retained. */
	values?: number[];
}

/** One line of a retention: every cohort, of a breakdown's value or of everyone. */
export interface RetentionLine {
	/** 0 a value, or everyone without a breakdown; 1 the events without one; 2 "other". */
	kind: 0 | 1 | 2;
	bucket: string | null;
	cohorts: RetentionCohort[];
}

/**
 * The rows, as lines of cohorts: one cohort per period, each listing the
 * intervals, or brackets, that have begun by the window's end, zero where
 * nobody came back. With a breakdown, a line for each value kept, in rank,
 * then "other"; without one, a single line.
 */
export function readRetentionLines(
	query: RetentionQuery,
	rows: Array<Record<string, unknown>>,
): RetentionLine[] {
	const periods = retentionPeriods(query);
	const columns = retentionColumns(query);
	const spans = query.brackets?.length ? bracketSpans(query.brackets) : null;
	// The columns a cohort has had: those whose first period is within the window.
	const begun = (c: number) => {
		const left = periods.length - c;
		if (!spans) return Math.max(0, Math.min(columns, left));
		return 1 + spans.filter(([from]) => from < left).length;
	};
	const lines = new Map<string, { kind: 0 | 1 | 2; bucket: string | null; rank: number }>();
	const cells = new Map<string, { n: number; x: number }>();
	const lineKey = (kind: number, bucket: string | null) => `${kind}/${bucket ?? ""}`;
	for (const row of rows) {
		const other = Number(row.other ?? 0) === 1;
		const bucket =
			other || row.bucket === null || row.bucket === undefined ? null : String(row.bucket);
		const kind: 0 | 1 | 2 = other ? 2 : query.breakdown && bucket === null ? 1 : 0;
		const name = lineKey(kind, bucket);
		const rank = other ? Number.POSITIVE_INFINITY : Number(row.rank ?? 0);
		const seen = lines.get(name);
		if (!seen || rank < seen.rank) lines.set(name, { kind, bucket, rank });
		cells.set(`${name}/${Number(row.cohort)}/${Number(row.k)}`, {
			n: Number(row.persons ?? 0),
			x: Number(row.x ?? 0),
		});
	}
	if (!query.breakdown) lines.set(lineKey(0, null), { kind: 0, bucket: null, rank: 0 });
	const ordered = [...lines.entries()].sort(([, a], [, b]) => a.rank - b.rank);
	return ordered.map(([name, line]) => ({
		kind: line.kind,
		bucket: line.bucket,
		cohorts: periods.map((period, c) => {
			const count = begun(c);
			const at = (k: number) => cells.get(`${name}/${c}/${k}`) ?? { n: 0, x: 0 };
			// Cumulative: those whose furthest is at or after each interval.
			const n = (k: number) => {
				if (!query.cumulative) return at(k).n;
				let sum = 0;
				for (let j = k; j < columns; j++) sum += at(j).n;
				return sum;
			};
			const retained = Array.from({ length: count }, (_, k) => n(k));
			if (!query.aggregate) return { period, retained };
			const values = Array.from({ length: count }, (_, k) => {
				const cell = at(k);
				if (query.aggregate?.math === "sum") return cell.x;
				return cell.n === 0 ? 0 : cell.x / cell.n;
			});
			return { period, retained, values };
		}),
	}));
}

/** The rows as cohorts, of a retention with no breakdown: its one line's. */
export function readRetention(
	query: RetentionQuery,
	rows: Array<Record<string, unknown>>,
): RetentionCohort[] {
	return readRetentionLines(query, rows)[0]?.cohorts ?? [];
}
