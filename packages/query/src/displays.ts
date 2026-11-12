/**
 * A trend's displays that are not its lines, as PostHog's runners answer
 * them (`products/product_analytics/backend/hogql_queries/trends/` at
 * `6e7cc9f`):
 *
 * - **A box plot** (`boxplot_trends_query_runner.py`): each period, the
 *   spread of a property's values over a series' events — the least, the
 *   quartiles, the greatest and the mean; over its sessions, a session's.
 * - **A calendar heatmap** (`calendar_heatmap_query_runner.py`): events, or
 *   people, by the day of the week and the hour they happened in, each day's
 *   and each hour's, and all of them.
 *
 * Both weighted (`weight` in `common.ts`): an event's value, or a session's,
 * as many times as it stands for, a session as its person; a person as many
 * people as they stand for, their least weight.
 */

import { quantizeWindow } from "./catalog.ts";
import {
	built,
	overridesCte,
	overridesSince,
	PERSON,
	periodIndexSql,
	personJoins,
	personsNowCte,
	sideScans,
	someone,
	unique,
	weight,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { literal, type PeriodUnit, timestamp } from "./dialect.ts";
import {
	allOf,
	filterColumns,
	type FilterNode,
	filterProperties,
	filterReadsPerson,
	filterScans,
	filterSql,
	namedScan,
	type Property,
	propertyColumns,
	propertyNumber,
	type RowContext,
} from "./filters.ts";
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import { personRevenueJoin } from "./person-revenue.ts";
import { SESSION_PROPERTIES } from "./session-properties.ts";
import { sessionsCtes } from "./sessions.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow, WeekStart } from "./types.ts";
import { weightedPercentileSql } from "./quantiles.ts";
import { Zone } from "./zone.ts";

// ---------------------------------------------------------------------------
// Box plots.

export interface BoxPlotSeries {
	/** An event name, or null for every event. */
	event: string | null;
	/** Whose values: an event's or a person's property, or a session's, of each session once a period. */
	property: Property;
	filters?: FilterNode;
}

export interface BoxPlotQuery {
	window: TimeWindow;
	interval: PeriodUnit;
	/** An IANA time zone: periods are cut in it. */
	zone: string;
	week_start: WeekStart;
	series: BoxPlotSeries[];
	filters?: FilterNode;
	person_properties?: "at_event" | "current";
}

/** One period's spread: PostHog's `BoxPlotDatum`, 0 throughout where it has no value. */
export interface BoxPlotBox {
	min: number;
	p25: number;
	median: number;
	p75: number;
	max: number;
	mean: number;
	/** How many values: events with the property as a number, or sessions. */
	count: number;
}

export function boxPlotQuery(input: BoxPlotQuery, given: BuildOptions): QueryPlan {
	const query: BoxPlotQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b = built(given);
	const { catalog, dialect, lag } = b;
	const current = query.person_properties === "current";
	const groups = groupAliases(
		groupTypesOf([
			...filterProperties(query.filters),
			...query.series.flatMap((series) => [...filterProperties(series.filters), series.property]),
		]),
	);
	const shared: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		tables: b,
		groups,
		session: "s.",
	};
	const base = Zone.of(query.zone).startOf(
		query.window.from.getTime(),
		query.interval,
		query.week_start,
	);
	const index = periodIndexSql(
		dialect,
		query.interval,
		"e.timestamp",
		query.zone,
		base,
		query.week_start,
	);

	const ctes: string[] = [];
	const selects: string[] = [];
	const scans: Scan[] = [];
	// How many series' rows join `overrides`, and `persons_now`: each reads it again.
	let persons = 0;
	let anyCurrent = 0;
	let sessioned = false;
	query.series.forEach((series, i) => {
		const columns = new Set(["project_id", "__ingest_ts", "timestamp", "sample_interval"]);
		const select = [`${index} AS idx`, `${weight("e")} AS w`];
		// A person's revenue now, joined where the series' property is it (§5.35).
		const revenueJoin = personRevenueJoin(b, [series.property], PERSON);
		const row = revenueJoin ? { ...shared, revenue: revenueJoin.revenue } : shared;
		// A session's value, once a period: events in no session are one, of 0, as PostHog's join leaves them.
		const session = series.property.type === "session" ? series.property : null;
		if (session) {
			const field = SESSION_PROPERTIES[session.key];
			if (!field || field.kind === "text" || field.kind === "time")
				throw new Error(`${session.key} is not a session property with a number`);
			select.push("e.session_id AS sid", `coalesce(CAST(s.${field.column} AS DOUBLE), 0) AS x`);
			columns.add("session_id");
		} else {
			select.push(`${propertyNumber(series.property, row)} AS x`);
			for (const column of propertyColumns(series.property, row)) columns.add(column);
		}
		const filters = allOf(query.filters, series.filters);
		const where = [windowSql(query.window, b, "e.")];
		if (series.event !== null) {
			where.push(`e.event = ${literal(series.event)}`);
			columns.add("event");
		}
		if (filters) {
			where.push(filterSql(filters, row));
			for (const column of filterColumns(filters, row)) columns.add(column);
		}
		const read = [...filterProperties(filters), series.property];
		const now = current && read.some((property) => property.type === "person");
		const tested = filterReadsPerson(filters);
		if (tested || revenueJoin) columns.add("person_key");
		const joined = now || tested || revenueJoin !== null;
		if (joined) persons += 1;
		if (now) anyCurrent += 1;
		const sessions = Boolean(session) || read.some((property) => property.type === "session");
		if (sessions) columns.add("session_id");
		sessioned ||= sessions;
		const grouped = groupTypesOf(read);
		ctes.push(`b${i} AS (
    SELECT ${select.join(", ")}
    FROM ${catalog.events} e${joined ? personJoins(catalog, now) : ""}${revenueJoin?.join ?? ""}${groupJoins(b, grouped, groups, "e.")}${sessions ? "\n    LEFT JOIN sessions s ON s.sid = lower(e.session_id)" : ""}
    WHERE ${where.join("\n      AND ")}
)`);
		let source = `b${i}`;
		if (session) {
			// Each session once, as its person; events in no session one, which copies share.
			ctes.push(
				`v${i} AS (SELECT idx, max(x) AS x, CASE WHEN sid IS NULL THEN 1 ELSE min(w) END AS w FROM b${i} GROUP BY idx, sid)`,
			);
			source = `v${i}`;
		}
		// The quartiles weighted, and beside them how many values, the least, greatest and mean.
		const box = weightedPercentileSql(
			source,
			["idx"],
			[
				["q1", 0.25],
				["q2", 0.5],
				["q3", 0.75],
			],
			[
				"sum(CASE WHEN x IS NULL THEN 0 ELSE w END) AS n",
				"min(x) AS lo",
				"max(x) AS hi",
				"CAST(sum(x * w) AS DOUBLE) / sum(CASE WHEN x IS NOT NULL THEN w END) AS mean",
			],
		);
		selects.push(
			`SELECT ${i} AS series, idx, CAST(n AS BIGINT) AS n, lo, q1, q2, q3, hi, mean FROM (${box}) q${i}`,
		);
		scans.push(
			{
				table: "events",
				columns: unique(columns),
				...windowScanOf(query.window, lag, b.late),
				...namedScan(series.event, filters),
			},
			...filterScans(filters, b),
			...groupScans(grouped, b),
			...(revenueJoin?.scans ?? []),
		);
	});
	const since = overridesSince(scans);
	const sessions = sessioned ? sessionsCtes(query.window, b) : null;
	const all = [
		...(persons ? [overridesCte(b, since)] : []),
		...(anyCurrent ? [personsNowCte(b)] : []),
		...(sessions?.ctes ?? []),
		...ctes,
	];
	const reads = [
		...scans,
		...(sessions ? [sessions.scan] : []),
		...sideScans(persons, anyCurrent, since),
	];
	return {
		sql: `WITH ${all.join(",\n")}
${selects.join("\nUNION ALL\n")}`,
		reads: unique(reads.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(reads.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans: reads,
	};
}

/** Each series' boxes, a period at a time, as PostHog fills them: 0 throughout where there is no value. */
export function readBoxPlot(
	query: BoxPlotQuery,
	periods: readonly number[],
	rows: Array<Record<string, unknown>>,
): BoxPlotBox[][] {
	const empty: BoxPlotBox = { min: 0, p25: 0, median: 0, p75: 0, max: 0, mean: 0, count: 0 };
	const boxes = query.series.map(() => periods.map(() => ({ ...empty })));
	const number = (value: unknown) => (value === null || value === undefined ? 0 : Number(value));
	for (const row of rows) {
		const line = boxes[Number(row.series)];
		const at = Number(row.idx);
		if (!line || at < 0 || at >= line.length) continue;
		line[at] = {
			min: number(row.lo),
			p25: number(row.q1),
			median: number(row.q2),
			p75: number(row.q3),
			max: number(row.hi),
			mean: number(row.mean),
			count: number(row.n),
		};
	}
	return boxes;
}

// ---------------------------------------------------------------------------
// Calendar heatmaps.

export interface HeatmapQuery {
	window: TimeWindow;
	/** An IANA time zone: days and hours are its. */
	zone: string;
	/** An event name, or null for every event. */
	event: string | null;
	/** `total` counts events; `dau`, people. */
	math: "total" | "dau";
	/**
	 * PostHog's `bucketBySessionStart`: with `dau`, each session's person,
	 * once, at the session's first event, read from a day before the window;
	 * events in no session are left out.
	 */
	by_session_start?: boolean;
	filters?: FilterNode;
	person_properties?: "at_event" | "current";
}

/** A heatmap's counts: `day` from 1, Monday, to 7; `hour` from 0 to 23. */
export interface Heatmap {
	cells: Array<{ day: number; hour: number; value: number }>;
	days: Array<{ day: number; value: number }>;
	hours: Array<{ hour: number; value: number }>;
	total: number;
}

/** A session's lookback before the window, as PostHog's: posthog-js's longest session. */
const SESSION_LOOKBACK_MS = 24 * 3600_000;

export function heatmapQuery(input: HeatmapQuery, given: BuildOptions): QueryPlan {
	const query: HeatmapQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b = built(given);
	const { catalog, dialect, lag } = b;
	const current = query.person_properties === "current";
	const read = filterProperties(query.filters);
	const groups = groupAliases(groupTypesOf(read));
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		tables: b,
		groups,
		session: "s.",
	};
	const unique_ = query.math === "dau";
	const bySession = unique_ && query.by_session_start === true;
	// A session's start is read from a day before the window, as PostHog's is.
	const window: TimeWindow = bySession
		? { from: new Date(query.window.from.getTime() - SESSION_LOOKBACK_MS), to: query.window.to }
		: query.window;
	const columns = new Set(["project_id", "__ingest_ts", "timestamp", "sample_interval"]);
	const where = [windowSql(window, b, "e.")];
	if (query.event !== null) {
		where.push(`e.event = ${literal(query.event)}`);
		columns.add("event");
	}
	if (query.filters) {
		where.push(filterSql(query.filters, row));
		for (const column of filterColumns(query.filters, row)) columns.add(column);
	}
	if (bySession) {
		where.push("e.session_id IS NOT NULL", "e.session_id <> ''");
		columns.add("session_id");
	}
	// No one (`personOf`), an event kept on its own, is a person in a cell.
	if (unique_) where.push(someone("e"));
	const now = current && read.some((property) => property.type === "person");
	const tested = filterReadsPerson(query.filters);
	const persons = unique_ || now || tested;
	if (persons) columns.add("person_key");
	const sessioned = read.some((property) => property.type === "session");
	if (sessioned) columns.add("session_id");
	const w = `${weight("e")} AS w`;
	const select = bySession
		? [`${PERSON} AS person`, "e.session_id AS sid", "e.timestamp AS ts", w]
		: [...(unique_ ? [`${PERSON} AS person`] : []), "e.timestamp AS ts", w];
	const ctes: string[] = [];
	const scan: Scan = {
		table: "events",
		columns: unique(columns),
		...windowScanOf(window, lag, b.late),
		...namedScan(query.event, query.filters),
	};
	const since = overridesSince([scan]);
	if (persons) ctes.push(overridesCte(b, since));
	if (now) ctes.push(personsNowCte(b));
	const sessions = sessioned ? sessionsCtes(query.window, b) : null;
	if (sessions) ctes.push(...sessions.ctes);
	ctes.push(`hm AS (
    SELECT ${select.join(", ")}
    FROM ${catalog.events} e${persons ? personJoins(catalog, now) : ""}${groupJoins(b, groupTypesOf(read), groups, "e.")}${sessioned ? "\n    LEFT JOIN sessions s ON s.sid = lower(e.session_id)" : ""}
    WHERE ${where.join("\n      AND ")}
)`);
	let source = "hm";
	if (bySession) {
		// Each session once: its person, at its first event, if that is in the window.
		ctes.push(`hs AS (
    SELECT min(person) AS person, min(ts) AS ts, min(w) AS w FROM hm GROUP BY sid
)`);
		ctes.push(
			`hw AS (SELECT person, ts, w FROM hs WHERE ts >= ${timestamp(query.window.from)} AND ts < ${timestamp(query.window.to)})`,
		);
		source = "hw";
	}
	const local = dialect.local("ts", query.zone);
	ctes.push(`hc AS (
    SELECT ${unique_ ? "person, " : ""}w, CAST(CASE WHEN date_part('dow', ${local}) = 0 THEN 7 ELSE date_part('dow', ${local}) END AS BIGINT) AS d,
        CAST(date_part('hour', ${local}) AS BIGINT) AS h
    FROM ${source}
)`);
	const scans: Scan[] = [
		scan,
		...filterScans(query.filters, b),
		...groupScans(groupTypesOf(read), b),
		...(sessions ? [sessions.scan] : []),
		...sideScans(persons ? 1 : 0, now ? 1 : 0, since),
	];
	return {
		// Events as many as they stand for; a person, in each cell, day and hour, once, as many as they stand for.
		sql: `WITH ${ctes.join(",\n")}
${
	unique_
		? `SELECT d, h, CAST(sum(w) AS BIGINT) AS v
FROM (
    SELECT d, h, grouping(d) AS gd, grouping(h) AS gh, person, min(w) AS w
    FROM hc
    GROUP BY GROUPING SETS ((d, h, person), (d, person), (h, person), (person))
) u
GROUP BY d, h, gd, gh`
		: `SELECT d, h, CAST(sum(w) AS BIGINT) AS v
FROM hc
GROUP BY CUBE(d, h)`
}`,
		reads: unique(columns),
		tables: unique(scans.filter((s) => !s.ingest).map((s) => s.table)),
		source: "raw",
		scans,
	};
}

/** A heatmap's rows, as its answer: each cell, day and hour with any, in order, and the total. */
export function readHeatmap(rows: Array<Record<string, unknown>>): Heatmap {
	const heatmap: Heatmap = { cells: [], days: [], hours: [], total: 0 };
	const at = (value: unknown) => (value === null || value === undefined ? null : Number(value));
	for (const row of rows) {
		const day = at(row.d);
		const hour = at(row.h);
		const value = Number(row.v);
		if (day !== null && hour !== null) {
			if (value > 0) heatmap.cells.push({ day, hour, value });
		} else if (day !== null) {
			if (value > 0) heatmap.days.push({ day, value });
		} else if (hour !== null) {
			if (value > 0) heatmap.hours.push({ hour, value });
		} else heatmap.total = value;
	}
	heatmap.cells.sort((a, b) => a.day - b.day || a.hour - b.hour);
	heatmap.days.sort((a, b) => a.day - b.day);
	heatmap.hours.sort((a, b) => a.hour - b.hour);
	return heatmap;
}
