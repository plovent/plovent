/**
 * What a findings digest reads of the events (API.md §5.58, the internal
 * plan's D3): one plan, `findingsCellsQuery`, answering each
 * period's sessions, the sessions that converted and their revenue, as a
 * whole and split four ways, and the whole's visitors.
 *
 * - **Periods** are windows, each from its start, included, to its end,
 *   not: a digest's are the last seven days and the same weekdays of each
 *   week before (`findings-stats.ts`), `explain_change`'s any two. A
 *   session is of the period it began in, as web analytics credit one.
 * - **The four ways**: how the session came (PostHog's channel type, from
 *   its first view, `sessions.ts`), the page it came in on (its entry
 *   path, its trailing slashes aside), and its first view's `$device_type`
 *   and `$geoip_country_code`. Each dimension's most common values over
 *   every period are answered (`per_dimension`), the rest summed as
 *   `$other` (`OTHER_VALUE`), so a dimension's rows always sum to the
 *   whole: what the mix-against-rate split needs. A missing value is `''`.
 * - **A conversion** is a session with the goal's event in it; its
 *   **revenue** the sum of the revenue event's numeric property over its
 *   events (no currency is converted: the amounts as sent).
 *
 * Counts are of the visitors a sampled project's stand for (`weight`): a
 * session counts its least weight, its conversion and revenue as many
 * times, a visitor their weight once a period. An event stored twice
 * counts once. Only `$pageview`, `$screen` and the goal's and revenue's
 * events are read, by name; device and country are promoted columns, the
 * revenue property is read past Basin SQL's 2,000-byte JSON cap as every
 * property is (`json.ts`). One row a dimension, value and period: at most
 * `(1 + 4 × (per_dimension + 1)) × periods`.
 */

import {
	type Built,
	built,
	overridesCte,
	overridesSince,
	PERSON,
	personJoins,
	personsNowCte,
	sideScans,
	someone,
	unique,
	weight,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { literal, timestamp } from "./dialect.ts";
import {
	CohortJoins,
	filterColumns,
	type FilterNode,
	filterProperties,
	filterSql,
	propertyColumns,
	propertyNumber,
	propertyText,
	type RowContext,
} from "./filters.ts";
import {
	FINDINGS_DIMENSIONS,
	type FindingsCells,
	type FindingsDimension,
	OTHER_VALUE,
} from "./findings-stats.ts";
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import { sessionIdSql, sessionsCtes, sessionsWindow } from "./sessions.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

/** The most periods one read answers. */
export const MOST_PERIODS = 9;
/** The most values a dimension answers before `$other`. */
export const MOST_PER_DIMENSION = 12;

export interface FindingsCellsQuery {
	/** The periods, the window read first; each from its start, included, to its end, not. None overlap. */
	periods: readonly TimeWindow[];
	/** A conversion's event: none, no conversions. */
	goal?: { event: string } | null;
	/** The revenue event and its numeric property: none, no revenue. */
	revenue?: { event: string; property: string } | null;
	/** The project's test account filters, or any other on the events. */
	filters?: FilterNode;
	person_properties?: "at_event" | "current";
	/** The most values a dimension answers, the rest `$other`. */
	per_dimension: number;
}

/** A path as compared: its trailing slashes aside, `/` itself. */
function pagePathSql(text: string): string {
	return `CASE WHEN ${text} IS NULL OR rtrim(${text}, '/') = '' THEN ${text} ELSE rtrim(${text}, '/') END`;
}

/** The read's whole span: the earliest start to the latest end. */
export function spanOf(periods: readonly TimeWindow[]): TimeWindow {
	return {
		from: new Date(Math.min(...periods.map((one) => one.from.getTime()))),
		to: new Date(Math.max(...periods.map((one) => one.to.getTime()))),
	};
}

/**
 * The plan: rows of `dimension` (`total`, `channel`, `page`, `device`,
 * `country`), `value`, `period` (its index), `sessions`, `conversions`,
 * `revenue` and, of the total, `visitors`. `readFindingsCells` reads them.
 */
export function findingsCellsQuery(input: FindingsCellsQuery, given: BuildOptions): QueryPlan {
	if (input.periods.length === 0 || input.periods.length > MOST_PERIODS) {
		throw new RangeError(`a findings read takes 1 to ${MOST_PERIODS} periods`);
	}
	const b: Built = built(given);
	const { catalog, dialect, lag } = b;
	const span = spanOf(input.periods);
	const read = sessionsWindow(span);
	const properties = filterProperties(input.filters);
	const current =
		input.person_properties === "current" &&
		properties.some((property) => property.type === "person");
	const joins = new CohortJoins(PERSON, b);
	const grouped = groupTypesOf(properties);
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		joins,
		groups: groupAliases(grouped),
	};
	const columns = new Set([
		"project_id",
		"person_key",
		"timestamp",
		"event",
		"event_id",
		"session_id",
		"__ingest_ts",
		"sample_interval",
	]);
	for (const column of filterColumns(input.filters, row)) columns.add(column);
	const text = (key: string) => {
		const property = { type: "event" as const, key };
		for (const column of propertyColumns(property, row)) columns.add(column);
		return `nullif(nullif(${propertyText(property, row)}, ''), 'null')`;
	};
	const device = text("$device_type");
	const country = text("$geoip_country_code");
	let amount = "CAST(NULL AS DOUBLE)";
	if (input.revenue) {
		const property = { type: "event" as const, key: input.revenue.property };
		for (const column of propertyColumns(property, row)) columns.add(column);
		amount = `CASE WHEN e.event = ${literal(input.revenue.event)} THEN ${propertyNumber(property, row)} END`;
	}
	const names = unique([
		"$pageview",
		"$screen",
		...(input.goal ? [input.goal.event] : []),
		...(input.revenue ? [input.revenue.event] : []),
	]);
	const goal = input.goal
		? `CASE WHEN e.event = ${literal(input.goal.event)} THEN 1 ELSE 0 END`
		: "0";
	const eventsScan: Scan = {
		table: "events",
		columns: unique([...columns]),
		...windowScanOf(read, lag, b.late),
		names,
	};
	const sessions = sessionsCtes(span, b, { channel: true, weighted: true });
	const since = overridesSince([eventsScan, sessions.scan]);
	const where = [
		windowSql(read, b, "e."),
		sessionIdSql("e.session_id", b),
		`e.event IN (${names.map(literal).join(", ")})`,
		...(input.filters ? [filterSql(input.filters, row)] : []),
	];
	const from = `${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}`;
	const period = `CASE ${input.periods
		.map(
			(one, i) =>
				`WHEN s.start_ts >= ${timestamp(one.from)} AND s.start_ts < ${timestamp(one.to)} THEN ${i}`,
		)
		.join(" ")} END`;
	const first = (x: string) =>
		dialect.first(x, `CASE WHEN ${x} IS NULL THEN 1 ELSE 0 END, pri, ts, id`);
	const per = Math.max(1, Math.min(MOST_PER_DIMENSION, Math.floor(input.per_dimension)));
	const values: Record<FindingsDimension, string> = {
		channel: "channel",
		page: "page",
		device: "device",
		country: "country",
	};
	const ctes = [
		overridesCte(b, since),
		...(current ? [personsNowCte(b)] : []),
		...sessions.ctes,
		`fev AS (
    SELECT lower(e.session_id) AS sid, e.event_id AS id, e.timestamp AS ts,
        CASE WHEN e.event IN ('$pageview', '$screen') THEN 0 ELSE 1 END AS pri,
        CASE WHEN ${someone("e")} THEN ${PERSON} END AS person,
        ${device} AS device, ${country} AS country,
        ${goal} AS goal, ${amount} AS amount, ${weight("e")} AS w
    FROM ${from}
    WHERE ${where.join("\n      AND ")}
)`,
		// Each event once, however often it was stored.
		`fon AS (
    SELECT sid, id, min(ts) AS ts, min(pri) AS pri, min(person) AS person, max(device) AS device,
        max(country) AS country, max(goal) AS goal, max(amount) AS amount, min(w) AS w
    FROM fev
    GROUP BY sid, id
)`,
		`fsa AS (
    SELECT sid, min(person) AS person, min(w) AS w, max(goal) AS converted,
        coalesce(sum(amount), 0) AS revenue, ${first("device")} AS device, ${first("country")} AS country
    FROM fon
    GROUP BY sid
)`,
		`ff AS (
    SELECT * FROM (
        SELECT ${period} AS period, coalesce(s.channel_type, '') AS channel,
            coalesce(${pagePathSql("s.entry_pathname")}, '') AS page,
            coalesce(a.device, '') AS device, coalesce(a.country, '') AS country,
            a.person AS person, a.w AS w, a.converted AS converted, a.revenue AS revenue
        FROM sessions s
        JOIN fsa a ON a.sid = s.sid
    ) t
    WHERE period IS NOT NULL
)`,
		`fd AS (
    ${FINDINGS_DIMENSIONS.map(
			(dimension) =>
				`SELECT ${literal(dimension)} AS dimension, ${values[dimension]} AS value, period, w, converted, revenue FROM ff`,
		).join("\n    UNION ALL\n    ")}
)`,
		`fv AS (
    SELECT dimension, value, period, sum(w) AS sessions, sum(converted * w) AS conversions,
        sum(revenue * w) AS revenue
    FROM fd
    GROUP BY dimension, value, period
)`,
		`ft AS (
    SELECT dimension, value, sum(sessions) AS seen
    FROM fv
    GROUP BY dimension, value
)`,
		`fr AS (
    SELECT dimension, value, row_number() OVER (PARTITION BY dimension ORDER BY seen DESC, value) AS rn
    FROM ft
)`,
		`fk AS (
    SELECT v.dimension AS dimension, CASE WHEN r.rn <= ${per} THEN v.value ELSE ${literal(OTHER_VALUE)} END AS value,
        v.period AS period, sum(v.sessions) AS sessions, sum(v.conversions) AS conversions,
        sum(v.revenue) AS revenue
    FROM fv v
    JOIN fr r ON r.dimension = v.dimension AND r.value = v.value
    GROUP BY v.dimension, CASE WHEN r.rn <= ${per} THEN v.value ELSE ${literal(OTHER_VALUE)} END, v.period
)`,
		// A visitor once a period, as their least weight.
		`fp AS (
    SELECT period, person, min(w) AS w
    FROM ff
    WHERE person IS NOT NULL
    GROUP BY period, person
)`,
		`fvis AS (
    SELECT period, sum(w) AS visitors
    FROM fp
    GROUP BY period
)`,
		`ftot AS (
    SELECT period, sum(w) AS sessions, sum(converted * w) AS conversions, sum(revenue * w) AS revenue
    FROM ff
    GROUP BY period
)`,
	];
	const sql = `WITH ${ctes.join(",\n")}
SELECT dimension, value, period, CAST(sessions AS DOUBLE) AS sessions,
    CAST(conversions AS DOUBLE) AS conversions, CAST(revenue AS DOUBLE) AS revenue,
    CAST(NULL AS DOUBLE) AS visitors
FROM fk
UNION ALL
SELECT 'total' AS dimension, '' AS value, t.period AS period, CAST(t.sessions AS DOUBLE) AS sessions,
    CAST(t.conversions AS DOUBLE) AS conversions, CAST(t.revenue AS DOUBLE) AS revenue,
    CAST(coalesce(v.visitors, 0) AS DOUBLE) AS visitors
FROM ftot t
LEFT JOIN fvis v ON v.period = t.period
ORDER BY dimension, value, period`;
	const all = [
		eventsScan,
		sessions.scan,
		...sideScans(1, current ? 1 : 0, since),
		...joins.scans(),
		...groupScans(grouped),
	];
	return {
		sql,
		reads: unique([...eventsScan.columns, ...sessions.scan.columns]),
		tables: unique(all.filter((one) => !one.ingest).map((one) => one.table)),
		source: "raw",
		scans: all,
	};
}

const numberOf = (value: unknown) => {
	const n = Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};

/** `findingsCellsQuery`'s rows, read: each figure one a period, a period with no sessions all 0. */
export function readFindingsCells(
	rows: ReadonlyArray<Record<string, unknown>>,
	periods: number,
): FindingsCells {
	const zero = () => ({ sessions: 0, conversions: 0, revenue: 0 });
	const total = Array.from({ length: periods }, zero);
	const visitors = Array.from({ length: periods }, () => 0);
	const segments = Object.fromEntries(
		FINDINGS_DIMENSIONS.map((dimension) => [
			dimension,
			new Map<string, ReturnType<typeof zero>[]>(),
		]),
	) as Record<FindingsDimension, Map<string, ReturnType<typeof zero>[]>>;
	for (const row of rows) {
		const period = numberOf(row.period);
		if (!(period >= 0 && period < periods)) continue;
		const sums = {
			sessions: numberOf(row.sessions),
			conversions: numberOf(row.conversions),
			revenue: numberOf(row.revenue),
		};
		const dimension = String(row.dimension ?? "");
		if (dimension === "total") {
			total[period] = sums;
			visitors[period] = numberOf(row.visitors);
			continue;
		}
		const map = segments[dimension as FindingsDimension];
		if (!map) continue;
		const value = String(row.value ?? "");
		let periodsOf = map.get(value);
		if (!periodsOf) {
			periodsOf = Array.from({ length: periods }, zero);
			map.set(value, periodsOf);
		}
		periodsOf[period] = sums;
	}
	return {
		total,
		visitors,
		segments: Object.fromEntries(
			FINDINGS_DIMENSIONS.map((dimension) => [
				dimension,
				[...segments[dimension].entries()]
					.map(([value, periodsOf]) => ({ value, periods: periodsOf }))
					.sort(
						(a, b) =>
							Number(a.value === OTHER_VALUE) - Number(b.value === OTHER_VALUE) ||
							b.periods.reduce((x, p) => x + p.sessions, 0) -
								a.periods.reduce((x, p) => x + p.sessions, 0) ||
							(a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
					),
			]),
		) as FindingsCells["segments"],
	};
}

/**
 * A digest's periods, ending at `to` (a day's start, not included): the
 * last seven days, then each week before it, `weeks` of them, newest first.
 */
export function weeklyPeriods(to: Date, weeks: number): TimeWindow[] {
	const WEEK = 7 * 86_400_000;
	return Array.from({ length: weeks + 1 }, (_, i) => ({
		from: new Date(to.getTime() - (i + 1) * WEEK),
		to: new Date(to.getTime() - i * WEEK),
	}));
}
