/**
 * `person_event_first`: each person's first event of each name
 * (`FIRSTS_SCHEMA` says why it exists).
 *
 * Two kinds of query. Reconciliation's, which writes the table and checks it
 * (`packages/rollup/src/firsts.ts`): the events of some hours of arrival that
 * are the first of their project, person and name, as far as the table
 * knows, every project's at once. And the readers': each person's first event
 * of a name, and the rows at it, which a first-time question reads from this
 * table, or from every event there is, of its project alone.
 *
 * ## What a first is
 *
 * A person's first event of a name is the earliest of every event of it that
 * has arrived, through `person_overrides`, as PostHog takes `min(timestamp)`
 * over all history per `person_id`. So history has no end on arrival: an event
 * that arrives a day late, and happened first, is the first. The row at the
 * first is read as a window's rows are, arriving within the lag of the window,
 * so the event counted is one the window's other questions see.
 */

import { groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import { EVENTS_SCHEMA } from "@plovent/schema";
import {
	arrivalsOf,
	arrivalWhere,
	built,
	lateOf,
	lateScans,
	PERSON,
	personJoins,
	projectWhere,
	unique,
	weight,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { catalogOf } from "./catalog.ts";
import { literal, MAX_WHOLE_ROWS, timestamp } from "./dialect.ts";
import {
	filterColumns,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	namedScan,
	type Property,
	type RowContext,
} from "./filters.ts";
import type { BuildOptions, KeyShard, QueryPlan, Scan, TableOptions, TimeWindow } from "./types.ts";

/** Slack on the pruning bound around arrivals: two hosts' clocks. */
const SKEW_MS = 5 * 60_000;

/** The last instant a `Date` holds: a scan's arrivals with no end. */
const NO_END = new Date(8_640_000_000_000_000);

/** A row's columns: the events table's, as `FIRSTS_SCHEMA` makes them. */
export const FIRST_COLUMNS: readonly string[] = EVENTS_SCHEMA.map((column) => column.name);

/**
 * What the table lacks of these hours of arrival: their events at their
 * person and name's earliest among them, where the table holds nothing as
 * early for the pair. Asked once the hours settle, it is what to write; asked
 * again once that has landed, it answers nothing — or what did not land.
 *
 * Reads the hours' events narrow, twice, and whole, once; and four narrow
 * columns of this table, whole. At most `MAX_WHOLE_ROWS` rows, as the rows are
 * whole events and the Worker has to hold them: an hour with more fresh pairs
 * than that is asked a `shard` of person keys at a time.
 *
 * Only strictly earlier events are fresh: one sharing its pair's first
 * millisecond with a row already written is not, or the check would never
 * find the hour complete. Events sharing a millisecond arrive together, as a
 * rule, and those are all kept.
 *
 * `since` counts the events that arrived from it to the hours asked as
 * written, landed or not: a run catching up writes its hours a piece at a
 * time, seconds apart, and each piece's rows land minutes later. Without it
 * every piece wrote again each pair an earlier one had — measured on the
 * test deployment, 188,984 rows for two hours' worth of pairs.
 */
export function freshFirsts(
	arrivals: TimeWindow,
	given: TableOptions = {},
	shard?: KeyShard,
	since?: Date,
): QueryPlan {
	const catalog = catalogOf(given);
	const at = (ms: number) => timestamp(new Date(ms));
	const from = arrivals.from.getTime();
	const to = arrivals.to.getTime();
	const arrived = (alias: string, start = from, end = to) =>
		[
			`${alias}__ingest_ts >= ${at(start - SKEW_MS)}`,
			`${alias}__ingest_ts < ${at(end + SKEW_MS)}`,
			`${alias}ingested_at >= ${at(start)}`,
			`${alias}ingested_at < ${at(end)}`,
			...(shard
				? [
						`${alias}person_key >= ${literal(shard.from)}`,
						`${alias}person_key < ${literal(shard.to)}`,
					]
				: []),
		].join("\n      AND ");
	const before = since && since.getTime() < from ? since.getTime() : null;
	const pair = (a: string, b: string) =>
		["project_id", "person_key", "event"].map((c) => `${a}.${c} = ${b}.${c}`).join(" AND ");
	const sql = `WITH seen AS (
    SELECT project_id, person_key, event, min(timestamp) AS first
    FROM ${catalog.events}
    WHERE ${arrived("")}
    GROUP BY project_id, person_key, event
),
known AS (
    SELECT f.project_id, f.person_key, f.event, min(f.timestamp) AS first
    FROM (
        SELECT project_id, person_key, event, timestamp FROM ${catalog.firsts}${
					before === null
						? ""
						: `
        UNION ALL
        SELECT project_id, person_key, event, timestamp FROM ${catalog.events}
        WHERE ${arrived("", before, from).replace(/\n {6}/g, "\n          ")}`
				}
    ) f
    JOIN seen s ON ${pair("f", "s")}
    GROUP BY f.project_id, f.person_key, f.event
),
fresh AS (
    SELECT s.project_id, s.person_key, s.event, s.first
    FROM seen s
    LEFT JOIN known k ON ${pair("s", "k")}
    WHERE k.first IS NULL OR s.first < k.first
)
SELECT ${FIRST_COLUMNS.map((column) => `e.${column}`).join(", ")}
FROM ${catalog.events} e
JOIN fresh n ON ${pair("e", "n")} AND e.timestamp = n.first
WHERE ${arrived("e.")}
LIMIT ${MAX_WHOLE_ROWS}`;
	const narrow = ["project_id", "person_key", "event", "timestamp", "ingested_at", "__ingest_ts"];
	const whole = unique([...FIRST_COLUMNS, "__ingest_ts"]);
	const ingest = { from: new Date(from - SKEW_MS), to: new Date(to + SKEW_MS) };
	return {
		sql,
		reads: whole,
		tables: [],
		source: "raw",
		scans: [
			// `seen`, once for each CTE that reads it.
			{ table: "events", columns: narrow, ingest },
			{ table: "events", columns: narrow, ingest },
			{ table: "firsts", columns: ["project_id", "person_key", "event", "timestamp"] },
			...(before === null
				? []
				: [
						{
							table: "events" as const,
							columns: narrow,
							ingest: { from: new Date(before - SKEW_MS), to: new Date(from + SKEW_MS) },
						},
					]),
			{ table: "events", columns: whole, ingest },
		],
	};
}

/** What a first-time question asks of a name's first events. */
export interface FirstsAsked {
	/** The name, or null for any event: a person's first event of all. */
	event: string | null;
	/** Where a person's first must fall to count. */
	window: TimeWindow;
	/**
	 * Which events count at all, before the first is taken: PostHog's first
	 * matching event, or a retention's global filters. Only the events table
	 * can say which of a person's events these were, so with them every event
	 * there is is read, and the first-seen table does not answer.
	 */
	among?: FilterNode;
	/** What an event at the first must match: PostHog's check of the first ever. */
	matching?: FilterNode;
	/**
	 * A value a first is of, over the events `e`: each person's first is then
	 * taken for each value their events have, as PostHog's retention takes a
	 * first time for each breakdown value, and the rows at it carry it as
	 * `v`. Only the events table holds it, so every event there is is read.
	 */
	partition?: { sql: string; columns: Iterable<string>; properties?: readonly Property[] };
	/** More of each row at the first: an expression over the row `e`, and its name. */
	select?: ReadonlyArray<{ sql: string; as: string }>;
	/** The columns `select` reads. */
	columns?: Iterable<string>;
	/** The properties `select` reads: a group's are joined for it (`groups.ts`). */
	properties?: readonly Property[];
	/** How rows are read: `events` must be `e.`. */
	row: RowContext;
	/**
	 * Who a first is of, over the events `e`: the person, unless a group's key
	 * is given, whose firsts are then read from every event, the first-seen
	 * table keeping only persons'. Events with no actor are left out.
	 */
	actor?: string;
	/** Whether the rows join `persons_now`, as `p`, for `matching` or `select`. */
	current: boolean;
	/**
	 * Whether each row at a first carries `w`, how many events it stands for
	 * (`weight` in `common.ts`): its person's weight, sampled, by which a
	 * count of the people whose first it is is weighed. The first-seen table
	 * keeps it as the events table does.
	 */
	weighed?: boolean;
}

export interface FirstsRead {
	/**
	 * `${name}_first`, each person's first as `(person, first_ts)`;
	 * `${name}_at`, the rows in the window; and `${name}`, the rows at a first
	 * that match, as `(person, first_ts, …select)` — one per event there, so a person whose
	 * first events share a millisecond has a row for each that matched — and
	 * `w`, `weighed`.
	 */
	ctes: string[];
	scans: Scan[];
	/** How many times `overrides` is read, and `persons_now`. */
	overrides: number;
	persons: number;
	/** What the first-seen table answers of it, when it does. */
	derived?: { table: "firsts"; window: TimeWindow };
}

/**
 * Each person's first event of a name, and the rows at it in a window: from
 * the first-seen table and the events that arrived since it was last checked
 * (`rollup_until`), or from every event there is.
 *
 * Needs `overrides`, and `persons_now` when `current`, among the CTEs before
 * these.
 */
export function firstRows(asked: FirstsAsked, given: BuildOptions, name: string): FirstsRead {
	const b = built(given);
	const { catalog, lag, late } = b;
	const project = projectWhere(b.project);
	// What the filters' cohorts read, each time the rows they are on are read.
	const cohortScans = (node: FilterNode | undefined) => filterScans(node, b);
	const from = asked.window.from.getTime();
	const to = asked.window.to.getTime();
	// How long before the window its rows may have arrived: its lag, and as far ahead of its
	// arrival as an event may be dated.
	const early = from - arrivalsOf(asked.window, lag).from.getTime();
	const at = (ms: number) => timestamp(new Date(ms));
	const is = asked.event === null ? [] : [`event = ${literal(asked.event)}`];
	const row: RowContext = { ...asked.row, events: "e." };
	const columnsOf = (node: FilterNode | undefined) => filterColumns(node, row);
	// The groups each read joins: those its filters, and the rows' select, read.
	const aliases = asked.row.groups ?? new Map<string, string>();
	const groupsOf = (...nodes: Array<FilterNode | undefined>) =>
		groupTypesOf([
			...nodes.flatMap((node) => filterProperties(node)),
			...(nodes.length > 1 ? (asked.properties ?? []) : []),
		]);
	// A partition's groups are joined wherever it is read: for the first, and at it.
	const partitioned = asked.partition?.properties ?? [];
	const amongGroups = unique([...groupsOf(asked.among), ...groupTypesOf(partitioned)]);
	const rowGroups = unique([
		...groupsOf(asked.among, asked.matching),
		...groupTypesOf(partitioned),
	]);
	const joinGroups = (names: readonly string[]) => groupJoins(b, names, aliases, "e.");
	const readsNow = (node: FilterNode | undefined) =>
		asked.current && filterProperties(node).some((property) => property.type === "person");

	// The rows at the first: what they read, and what they must match.
	const wanted = unique([
		"project_id",
		"person_key",
		"timestamp",
		"event",
		...(asked.actor ? ["groups"] : []),
		...(asked.weighed ? ["sample_interval"] : []),
		...(asked.columns ?? []),
		...(asked.partition?.columns ?? []),
		...columnsOf(asked.among),
		...columnsOf(asked.matching),
	]);
	const conditions = [asked.among, asked.matching].flatMap((node) =>
		node ? [filterSql(node, row)] : [],
	);
	const partition = asked.partition;
	const weighed = asked.weighed ? [{ sql: weight("e"), as: "w" }] : [];
	const extras = [
		...(partition ? [{ sql: partition.sql, as: "v" }] : []),
		...(asked.select ?? []),
		...weighed,
	]
		.map((s) => `, ${s.sql} AS ${s.as}`)
		.join("");
	const joined = `${name} AS (
    SELECT a.person, a.timestamp AS first_ts${partition ? ", a.v" : ""}${[...(asked.select ?? []), ...weighed].map((s) => `, a.${s.as}`).join("")}
    FROM ${name}_at a
    JOIN ${name}_first f ON a.person = f.person AND a.timestamp = f.first_ts${partition ? " AND a.v IS NOT DISTINCT FROM f.v" : ""}
)`;
	const windowRows = ["timestamp", "__ingest_ts", ...wanted];
	// The events every scan here reads, where they are named: by the name, or an action among.
	const named = namedScan(asked.event, asked.among);

	if (
		given.source === "raw" ||
		given.derived?.firsts === false ||
		asked.among ||
		asked.actor ||
		partition
	) {
		// Every event there is, narrow, for the first; the window's, for the rows.
		const amongNow =
			readsNow(asked.among) ||
			(asked.current && partitioned.some((property) => property.type === "person"));
		const actor = asked.actor ?? PERSON;
		// An actor that is none is left out: an event of no group, or of no one (`personOf`).
		const acting = [`${actor} IS NOT NULL`];
		const first = `${name}_first AS (
    SELECT ${actor} AS person${partition ? `, ${partition.sql} AS v` : ""}, min(e.timestamp) AS first_ts
    FROM ${catalog.events} e${personJoins(catalog, amongNow)}${joinGroups(amongGroups)}
    WHERE ${[projectWhere(b.project, "e."), ...is.map((c) => `e.${c}`), `e.timestamp < ${at(to)}`, ...acting, ...(asked.among ? [filterSql(asked.among, row)] : [])].join("\n      AND ")}
    GROUP BY ${actor}${partition ? `, ${partition.sql}` : ""}
)`;
		const rows = `${name}_at AS (
    SELECT ${actor} AS person, e.timestamp${extras}
    FROM ${catalog.events} e${personJoins(catalog, asked.current)}${joinGroups(rowGroups)}
    WHERE ${[windowSql(asked.window, b, "e."), ...is.map((c) => `e.${c}`), ...acting, ...conditions].join("\n      AND ")}
)`;
		return {
			ctes: [first, rows, joined],
			scans: [
				{
					table: "events",
					columns: unique([
						"project_id",
						"person_key",
						"timestamp",
						"event",
						...(asked.actor ? ["groups"] : []),
						...(partition?.columns ?? []),
						...columnsOf(asked.among),
					]),
					...named,
				},
				{
					table: "events",
					columns: unique(windowRows),
					...windowScanOf(asked.window, lag, late),
					...named,
				},
				...cohortScans(asked.among),
				...cohortScans(asked.among),
				...cohortScans(asked.matching),
				...groupScans(amongGroups, b),
				...groupScans(rowGroups, b),
			],
			overrides: 2,
			persons: (amongNow ? 1 : 0) + (asked.current ? 1 : 0),
		};
	}

	// The table, and the events that arrived since it was last checked: those
	// the table may not have yet.
	const until = given.rollup_until?.getTime();
	const since = (where: string[]) =>
		until === undefined
			? []
			: [`__ingest_ts >= ${at(until - SKEW_MS)}`, `ingested_at >= ${at(until)}`, ...where];
	const before = until === undefined ? [] : [`ingested_at < ${at(until)}`];
	const union = (columns: string, table: string[], events: string[]) => {
		const kept = `        SELECT ${columns}
        FROM ${catalog.firsts}
        WHERE ${[project, ...is, ...table, ...before].join("\n          AND ")}`;
		if (until === undefined) return kept;
		return `${kept}
        UNION ALL
        SELECT ${columns}
        FROM ${catalog.events}
        WHERE ${[project, ...is, ...since(events)].join("\n          AND ")}`;
	};
	const first = `${name}_first AS (
    SELECT coalesce(ov.person_key, f.person_key) AS person, min(f.timestamp) AS first_ts
    FROM (
${union("person_key, timestamp", [`timestamp < ${at(to)}`], [`timestamp < ${at(to)}`])}
    ) f
    LEFT JOIN overrides ov ON f.person_key = ov.from_person_key
    GROUP BY coalesce(ov.person_key, f.person_key)
)`;
	const inWindow = [`timestamp >= ${at(from)}`, `timestamp < ${at(to)}`];
	// Arrived within the window's lag, or in one of its late ranges: on the
	// table's `ingested_at`, and on the events' as `arrivalWhere` reads them.
	const ranges = lateOf(asked.window, lag, late);
	const keptWithin = [`ingested_at >= ${at(from - early)}`, `ingested_at < ${at(to + lag)}`];
	const kept = ranges.length
		? [
				`((${keptWithin.join(" AND ")})${ranges.map((range) => `\n            OR (ingested_at >= ${at(range.from.getTime())} AND ingested_at < ${at(range.to.getTime())})`).join("")})`,
			]
		: keptWithin;
	const rows = `${name}_at AS (
    SELECT ${PERSON} AS person, e.timestamp${extras}
    FROM (
${union(wanted.join(", "), [...inWindow, ...kept], [...arrivalWhere(asked.window, lag, "", late), ...inWindow])}
    ) e${personJoins(catalog, asked.current)}${joinGroups(rowGroups)}${conditions.length ? `\n    WHERE ${conditions.join("\n      AND ")}` : ""}
)`;
	const scans: Scan[] = [
		{
			table: "firsts",
			columns: ["project_id", "event", "timestamp", "person_key", "ingested_at"],
			...named,
		},
		{
			table: "firsts",
			columns: unique([...wanted, "ingested_at"]),
			happened: asked.window,
			...named,
		},
		...cohortScans(asked.among),
		...cohortScans(asked.matching),
		...groupScans(rowGroups, b),
	];
	if (until !== undefined) {
		scans.push(
			{
				table: "events",
				columns: ["project_id", "event", "timestamp", "person_key", "ingested_at", "__ingest_ts"],
				ingest: { from: new Date(until - SKEW_MS), to: NO_END },
				...named,
			},
			{
				table: "events",
				columns: unique([...windowRows, "ingested_at"]),
				ingest: {
					from: new Date(Math.max(until - SKEW_MS, from - early)),
					to: new Date(to + lag),
				},
				...(ranges.some((range) => range.to.getTime() > until)
					? { late: lateScans(ranges.filter((range) => range.to.getTime() > until)) }
					: {}),
				...named,
			},
		);
	}
	return {
		ctes: [first, rows, joined],
		scans,
		overrides: 2,
		persons: asked.current ? 1 : 0,
		derived: { table: "firsts", window: asked.window },
	};
}

/**
 * When the first event happened: what `all` means as a date, as PostHog finds
 * it (`timestamp_utils.py`). Of any event, after 2015 —
 * `get_earliest_timestamp_unfiltered`, which funnels and retention use; or,
 * given names, of those, after 1980 — `get_earliest_timestamp_from_series`,
 * which trends use, and where a null name is any event. The floors leave out
 * clocks that thought it was 1970.
 *
 * A column or two, whole, and the narrowest there are: `timestamp` compresses
 * to kilobytes a million events, and `event` to less.
 */
export function firstEventPlan(
	given: BuildOptions,
	events?: ReadonlyArray<string | null>,
): QueryPlan {
	const { catalog, project } = built(given);
	const floor = events ? Date.UTC(1980, 0, 1) : Date.UTC(2015, 0, 1);
	const names = events && !events.includes(null) ? (events as string[]) : null;
	const where = [
		projectWhere(project),
		`timestamp > ${timestamp(new Date(floor))}`,
		...(names ? [`event IN (${[...new Set(names)].map(literal).join(", ")})`] : []),
	];
	const columns = names ? ["project_id", "timestamp", "event"] : ["project_id", "timestamp"];
	return {
		sql: `SELECT min(timestamp) AS first FROM ${catalog.events} WHERE ${where.join(" AND ")}`,
		reads: columns,
		tables: [],
		source: "raw",
		scans: [{ table: "events", columns }],
	};
}
