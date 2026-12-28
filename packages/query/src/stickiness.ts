/**
 * Stickiness, on PostHog's definitions (API.md §5.9): of the people who did a
 * series' event in the window, how many did it in exactly one of its
 * periods, how many in two, and so on to every one. Read from PostHog's
 * `products/product_analytics/backend/hogql_queries/stickiness/stickiness_query_runner.py`,
 * at 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2.
 *
 * - **Active in a period**: did the event in it at all, or with `criteria`, at
 *   least, at most or exactly that many times, as PostHog's `HAVING count()`.
 * - **Periods** are the zone's own, weeks on its week start, from the start
 *   of the one the window begins in: PostHog reads events from there too.
 * - **`interval_count`**: periods of that many units, counted back from the
 *   window's end by whole units elapsed, as PostHog's `age()` counts them —
 *   calendar days and months in the zone, with the time of day or of the
 *   month deciding a part one. With it, even 1, a day is the 24 hours before
 *   the end's time, not a calendar day, as in PostHog.
 * - **`cumulative`**: each count is of the people active in that many periods
 *   or more.
 *
 * One query, a branch per series joined by `UNION ALL`; each row is a series,
 * a number of periods, and how many people were active in that many. The
 * reader fills in the numbers no one reached.
 *
 * The rollup answers a series with no filters and no `interval_count`, by
 * the day or longer, in UTC: its rows are a person's day with an event, and
 * how many times they did it.
 *
 * Weighted (`weight` in `common.ts`): a person counts as many people as
 * they stand for, their least weight, and is active by their own events,
 * kept whole, as they are; a group, or an expression's value, which copies
 * of a person share, counts once, and is active by every copy's events,
 * each counted as many as it stands for. So each row is `c`, the events it
 * counts towards the criteria, and `w`, its actor's weight.
 */

import { quantizeWindow, startsOnDay } from "./catalog.ts";
import {
	type Built,
	built,
	overridesCte,
	overridesSince,
	PERSON,
	periodIndexSql,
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
import { isUtc, literal, type PeriodUnit } from "./dialect.ts";
import {
	allOf,
	expressionSql,
	filterColumns,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	namedScan,
	type RowContext,
	type SqlExpression,
} from "./filters.ts";
import { rolledRows } from "./rollup.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow, WeekStart } from "./types.ts";
import { groupAliases, groupJoins, groupKeySql, groupScans, groupTypesOf } from "./groups.ts";
import { Zone } from "./zone.ts";
import { type ActorRows, matchedColumns } from "./actors.ts";

export interface StickinessSeries {
	/** An event name, or null for every event. */
	event: string | null;
	filters?: FilterNode;
	/**
	 * A group type, by name, whose groups are counted in place of persons:
	 * PostHog's `unique_group` math. Events in no group of it are left out.
	 */
	group?: string;
	/**
	 * An expression whose values are counted in place of persons, as text:
	 * PostHog's `math_hogql`. Events where it has none are left out.
	 */
	sql?: SqlExpression;
}

/** PostHog's `stickinessCriteria`: how often in a period makes a person active in it. */
export interface StickinessCriteria {
	operator: "gte" | "lte" | "exact";
	value: number;
}

export interface StickinessQuery {
	/** Events in it count; its start is moved back to its period's. */
	window: TimeWindow;
	interval: PeriodUnit;
	/** Periods of this many units, counted back from the window's end. */
	interval_count?: number;
	zone: string;
	week_start: WeekStart;
	series: StickinessSeries[];
	filters?: FilterNode;
	person_properties?: "at_event" | "current";
	criteria?: StickinessCriteria;
}

const HOUR_S = 3600;
const DAY_S = 86_400;

const COUNT_OPERATORS = { gte: ">=", lte: "<=", exact: "=" } as const;

/** The window events are read from: from the start of the period it begins in. */
export function stickinessWindow(
	query: Pick<StickinessQuery, "window" | "interval" | "zone" | "week_start">,
): TimeWindow {
	const from = Zone.of(query.zone).startOf(
		query.window.from.getTime(),
		query.interval,
		query.week_start,
	);
	return { from: new Date(from), to: query.window.to };
}

/**
 * How many periods a person can be active in: every period the window
 * touches, or with `interval_count` those grouped that many to a period,
 * the last one short.
 */
export function stickinessPeriods(
	query: Pick<StickinessQuery, "window" | "interval" | "interval_count" | "zone" | "week_start">,
): number {
	const window = quantizeWindow(stickinessWindow(query));
	const periods = Zone.of(query.zone).periods(
		{ from: window.from.getTime(), to: window.to.getTime() },
		query.interval,
		query.week_start,
	).length;
	return Math.ceil(periods / (query.interval_count ?? 1));
}

/** Non-negative `a` over positive `k`, rounded down, in either dialect. */
function quotient(a: string, k: number): string {
	return `CAST(((${a}) - ((${a}) % ${k})) / ${k} AS BIGINT)`;
}

/**
 * Whole `unit`s from `column` to `end`, as ClickHouse's `age()` counts them in
 * `zone`: the difference of the two periods' indexes, one less where the
 * column is further into its period than the end is into its own.
 */
function ageSql(
	query: StickinessQuery,
	unit: PeriodUnit,
	column: string,
	end: number,
	dialectLocal: (column: string, zone: string) => string,
): string {
	const zone = Zone.of(query.zone);
	if (unit === "hour") {
		const hourStart = `date_trunc('hour', ${column})`;
		const index = `CAST(round(date_part('epoch', ${hourStart}) / ${HOUR_S}) AS BIGINT)`;
		const into = `(date_part('epoch', ${column}) - date_part('epoch', ${hourStart}))`;
		const endIndex = Math.floor(end / 1000 / HOUR_S);
		const endInto = end / 1000 - endIndex * HOUR_S;
		return `(${endIndex} - ${index} - CASE WHEN ${into} > ${endInto} THEN 1 ELSE 0 END)`;
	}
	const local = dialectLocal(column, query.zone);
	const wall = zone.wall(end);
	if (unit === "month") {
		const monthStart = `date_trunc('month', ${local})`;
		const index = `CAST(date_part('year', ${local}) * 12 + date_part('month', ${local}) AS BIGINT)`;
		const into = `(date_part('epoch', ${local}) - date_part('epoch', ${monthStart}))`;
		const endInto =
			(wall.day - 1) * DAY_S + wall.hour * HOUR_S + wall.minute * 60 + wall.second + wall.ms / 1000;
		return `(${wall.year * 12 + wall.month} - ${index} - CASE WHEN ${into} > ${endInto} THEN 1 ELSE 0 END)`;
	}
	const dayStart = `date_trunc('day', ${local})`;
	const index = `CAST(round(date_part('epoch', ${dayStart}) / ${DAY_S}) AS BIGINT)`;
	const into = `(date_part('epoch', ${local}) - date_part('epoch', ${dayStart}))`;
	const endIndex = Math.round(Date.UTC(wall.year, wall.month - 1, wall.day) / 1000 / DAY_S);
	const endInto = wall.hour * HOUR_S + wall.minute * 60 + wall.second + wall.ms / 1000;
	const days = `(${endIndex} - ${index} - CASE WHEN ${into} > ${endInto} THEN 1 ELSE 0 END)`;
	return unit === "week" ? quotient(days, 7) : days;
}

/**
 * Whether the rollup can answer a series, and may: a person's UTC days with
 * an event, and how many times, say every period of a day or longer in UTC.
 */
function rollable(query: StickinessQuery, series: StickinessSeries, given: BuildOptions): boolean {
	// Its rows are a person's: a group's, or an expression's values, are not kept.
	if (series.group || series.sql) return false;
	if (given.source === "raw" || given.derived?.rollup === false) return false;
	if (query.interval === "hour" || query.interval_count !== undefined) return false;
	if (!isUtc(query.zone) || query.filters || series.filters) return false;
	if (given.source === "rollup") return true;
	return startsOnDay(quantizeWindow(stickinessWindow(query), given));
}

/**
 * A series' events, as rows of `(person, idx, c, w)`: its actor, the period,
 * the events it counts for, and its actor's weight; and, `ts`, each event's
 * time, for who the number counts.
 */
function eventRows(
	query: StickinessQuery,
	series: StickinessSeries,
	name: string,
	b: Built,
	row: RowContext,
	period: string,
	details: "counts" | "actors" | "recordings" = "counts",
): { cte: string; scans: Scan[]; now: boolean } {
	const { catalog, dialect, lag } = b;
	const window = stickinessWindow(query);
	const current = query.person_properties === "current";
	const columns = new Set<string>([
		"project_id",
		"__ingest_ts",
		"timestamp",
		"person_key",
		"sample_interval",
	]);
	const where = [windowSql(window, b, "e.")];
	if (series.event !== null) {
		where.push(`e.event = ${literal(series.event)}`);
		columns.add("event");
	}
	const filters = allOf(query.filters, series.filters);
	if (filters) {
		where.push(filterSql(filters, row));
		for (const column of filterColumns(filters, row)) columns.add(column);
	}
	if (series.group) {
		where.push(`${groupKeySql(series.group, "e.", dialect)} IS NOT NULL`);
		columns.add("groups");
	}
	const actor = series.sql
		? `CAST((${expressionSql(series.sql, "e.", dialect)}) AS VARCHAR)`
		: series.group
			? groupKeySql(series.group, "e.", dialect)
			: PERSON;
	// An actor that is none is left out: a value of none, or an event of no one (`personOf`).
	if (series.sql || !series.group) where.push(`${actor} IS NOT NULL`);
	if (series.sql) for (const column of series.sql.columns) columns.add(column);
	// People as they are now, only where a filter reads a person property.
	const now = current && filterProperties(filters).some((p) => p.type === "person");
	const grouped = groupTypesOf(filterProperties(filters));
	// A person's own events, as they are; a value copies share, every copy's.
	const shared = Boolean(series.sql || series.group);
	const counts = shared ? `${weight("e")} AS c, 1 AS w` : `1 AS c, ${weight("e")} AS w`;
	const cte = `${name} AS (
    SELECT ${actor} AS person, ${period} AS idx, ${counts}${details !== "counts" ? ", e.timestamp AS ts" : ""}${details === "recordings" ? matchedColumns(columns) : ""}
    FROM ${catalog.events} e${personJoins(catalog, now)}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
    WHERE ${where.join("\n      AND ")}
)`;
	return {
		cte,
		scans: [
			{
				table: "events",
				columns: unique(columns),
				...windowScanOf(window, lag, b.late),
				...namedScan(series.event, filters),
			},
			...filterScans(filters, b),
			...groupScans(grouped, b),
		],
		now,
	};
}

/** Which of a stickiness' numbers: a series, and how many periods its people were active in. */
export interface StickinessCell {
	matched?: boolean;
	series: number;
	intervals: number;
	/** `cumulative`: active in that many periods or more. */
	cumulative?: boolean;
}

/**
 * Who a stickiness number counts, as PostHog's stickiness `to_actors_query`:
 * the people active in exactly that many periods, or as many or more for
 * `cumulative`, each with their events of the series in the window.
 */
export function stickinessActorRows(
	input: StickinessQuery,
	cell: StickinessCell,
	given: BuildOptions,
): ActorRows {
	const plan = stickinessParts(input, given);
	const series = plan.query.series[cell.series];
	if (!series) throw new Error(`no series ${cell.series}`);
	const rows = eventRows(
		plan.query,
		series,
		"s",
		plan.b,
		plan.row,
		plan.periodOf("e.timestamp"),
		cell.matched ? "recordings" : "actors",
	);
	const since = overridesSince(rows.scans);
	return {
		...(cell.matched ? { matched: "events" as const } : {}),
		ctes: [
			overridesCte(plan.b, since),
			...(rows.now ? [personsNowCte(plan.b)] : []),
			rows.cte,
			`active AS (
    SELECT person, count(*) AS n
    FROM (SELECT person, idx FROM s GROUP BY person, idx HAVING ${plan.having}) a
    GROUP BY person
)`,
		],
		sql: `SELECT s.person AS actor, s.ts${cell.matched ? ", s.msid, s.meid, s.mwid" : ""} FROM s JOIN active a ON a.person = s.person WHERE a.n ${cell.cumulative ? ">=" : "="} ${Math.trunc(cell.intervals)}`,
		// Its rows read twice: for who was active how often, and for their events.
		scans: [...rows.scans, ...rows.scans, ...sideScans(2, rows.now ? 2 : 0, since)],
		...(series.group ? { group: series.group } : {}),
		...(series.sql ? { by: "value" as const } : {}),
	};
}

/** What every stickiness plan shares: the question as asked, its row context, its periods and its criterion. */
function stickinessParts(input: StickinessQuery, given: BuildOptions) {
	const query: StickinessQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b = built(given);
	const { dialect } = b;
	const window = stickinessWindow(query);
	const base = window.from.getTime();
	const current = query.person_properties === "current";
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		tables: b,
		groups: groupAliases(
			groupTypesOf(
				query.series.flatMap((series) => filterProperties(allOf(query.filters, series.filters))),
			),
		),
	};
	const having = query.criteria
		? `sum(c) ${COUNT_OPERATORS[query.criteria.operator]} ${Math.trunc(query.criteria.value)}`
		: "sum(c) > 0";
	/** The period a time falls in: its index from the first, or its group counted back from the end. */
	const periodOf = (column: string, zoneName: string = query.zone): string => {
		if (query.interval_count !== undefined) {
			// The end, as PostHog's inclusive `date_to`: the window's last instant.
			const age = ageSql(query, query.interval, column, window.to.getTime() - 1, (c, z) =>
				dialect.local(c, z),
			);
			return query.interval_count === 1 ? age : quotient(age, query.interval_count);
		}
		return periodIndexSql(dialect, query.interval, column, zoneName, base, query.week_start);
	};
	return { query, b, row, having, periodOf, window };
}

export function stickinessQuery(input: StickinessQuery, given: BuildOptions): QueryPlan {
	// Rounded down to the roll interval, so the same question is the same SQL.
	const { query, b, row, having, periodOf, window } = stickinessParts(input, given);

	const ctes: string[] = [];
	const selects: string[] = [];
	const scans: Scan[] = [];
	let persons = 0;
	let personsNow = 0;
	let rolled = false;
	const derived: Array<{ table: "rollup"; window: TimeWindow }> = [];

	query.series.forEach((series, index) => {
		const name = `s${index}`;
		if (rollable(query, series, given)) {
			const rows = rolledRows(
				window,
				["day", "person_key", "events", "sample_interval"],
				given,
				series.event === null ? undefined : [series.event],
				`${name}_rolled`,
			);
			// A row's events are weighted: its person's own are as many over their weight.
			ctes.push(
				rows.cte,
				`${name} AS (
    SELECT ${personOf("r")} AS person, ${periodOf("r.day", "UTC")} AS idx,
        r.events / ${weight("r")} AS c, ${weight("r")} AS w
    FROM ${name}_rolled r
    LEFT JOIN overrides ov ON r.person_key = ov.from_person_key
    WHERE ${someone("r")}
)`,
			);
			scans.push(...rows.scans);
			derived.push({ table: "rollup", window: rows.window });
			persons++;
			rolled = true;
		} else {
			const rows = eventRows(query, series, name, b, row, periodOf("e.timestamp", query.zone));
			ctes.push(rows.cte);
			scans.push(...rows.scans);
			persons++;
			if (rows.now) personsNow++;
		}
		selects.push(`SELECT ${index} AS series, n, CAST(sum(w) AS BIGINT) AS actors
FROM (
    SELECT person, count(*) AS n, min(w) AS w
    FROM (SELECT person, idx, min(w) AS w FROM ${name} GROUP BY person, idx HAVING ${having}) a
    GROUP BY person
) t
GROUP BY n`);
	});

	const since = overridesSince(scans);
	const sql = `WITH ${[
		overridesCte(b, since),
		...(personsNow > 0 ? [personsNowCte(b)] : []),
		...ctes,
	].join(",\n")}
${selects.join("\nUNION ALL\n")}`;
	const all = [...scans, ...sideScans(persons, personsNow, since)];
	const main = rolled && derived.length === query.series.length ? "rollup" : "events";
	return {
		sql,
		reads: unique(all.filter((scan) => scan.table === main).flatMap((scan) => scan.columns)),
		tables: unique(all.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: rolled ? "rollup" : "raw",
		scans: all,
		...(derived.length
			? {
					derived: [
						{
							table: "rollup" as const,
							window: {
								from: new Date(Math.min(...derived.map((d) => d.window.from.getTime()))),
								to: new Date(Math.max(...derived.map((d) => d.window.to.getTime()))),
							},
						},
					],
				}
			: {}),
	};
}

export interface StickinessLine {
	series: number;
	/** People active in 1, 2, … periods: or in that many or more, cumulative. */
	values: number[];
	/** Everyone active at all. */
	total: number;
}

/** A stickiness question's rows, as its answer: every count from 1 to the periods there are. */
export function readStickiness(
	query: StickinessQuery,
	rows: Array<Record<string, unknown>>,
	cumulative = false,
): { intervals: number[]; lines: StickinessLine[] } {
	const periods = stickinessPeriods(query);
	const intervals = Array.from({ length: periods }, (_, i) => i + 1);
	const lines = query.series.map((_, series): StickinessLine => {
		const values = intervals.map(() => 0);
		for (const row of rows) {
			if (Number(row.series) !== series) continue;
			const n = Number(row.n);
			if (n >= 1 && n <= periods) values[n - 1] = Number(row.actors);
		}
		const total = values.reduce((sum, value) => sum + value, 0);
		if (cumulative) {
			for (let i = values.length - 2; i >= 0; i--)
				values[i] = (values[i] ?? 0) + (values[i + 1] ?? 0);
		}
		return { series, values, total };
	});
	return { intervals, lines };
}
