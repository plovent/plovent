/**
 * Lists, a page at a time: events, and people. API.md §5.6 and §5.7.
 *
 * R2 SQL refuses `OFFSET` in every form, and orders by any column
 * (`research/r2-sql-limits-2026-09-26.md`). So a page starts after the last
 * row of the one before — ordered by time, then id, and past that pair — which
 * reads only its window, whatever the page, and which rows arriving meanwhile
 * cannot shift. Each plan asks one row more than the page holds, to say
 * whether there is another.
 *
 * An event's key is its time, its id, and when it arrived: an event stored
 * twice — a retried batch, at least once — shares its time and id with its
 * copy, and a page ending between them would lose the second. Copies from
 * one request share all three, so a page ending between those lists the
 * event once: every event is listed, not every copy.
 */

import { COLUMN_PROPERTIES, EVENTS_VIEW, type EventsViewName } from "@plovent/schema";
import {
	built,
	overridesScan,
	overridesSinceWindow,
	overridesWhere,
	PERSON,
	personsNowCte,
	projectWhere,
	sideScans,
	unique,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { literal, timestamp } from "./dialect.ts";
import {
	filterColumns,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	type Property,
	propertyColumns,
	propertyText,
	type RowContext,
} from "./filters.ts";
import { PROPERTIES_READS, propertiesSql } from "./properties.ts";
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import { personRevenueJoin } from "./person-revenue.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

/** The `events` virtual table's columns (API.md §6.2), and where each is kept. */
const EVENT_COLUMNS = Object.freeze(
	Object.fromEntries(
		EVENTS_VIEW.map((column) => [
			column.name,
			column.merged ? "coalesce(ov.person_id, e.person_id)" : `e.${column.stored}`,
		]),
	),
) as Readonly<Record<EventsViewName, string>>;

export type EventColumnName = EventsViewName;

/** A column of an events list: one of the table's, or a property of the event or its person. */
export type EventColumn =
	| { kind: "column"; name: EventColumnName }
	| { kind: "property"; property: Property };

/** The columns an events list has unless it names them: PostHog's `EventsQuery`'s. */
export const DEFAULT_EVENT_COLUMNS: readonly string[] = [
	"uuid",
	"event",
	"timestamp",
	"distinct_id",
	"person_id",
	"properties",
];

/**
 * A column as a list names it — `timestamp`, `$session_id`,
 * `properties.$browser`, `properties['$browser']`, `person.properties.email`
 * — or null when it names none.
 */
export function eventColumnOf(text: string): EventColumn | null {
	if (text === "$session_id" || text === "$window_id")
		return { kind: "column", name: text.slice(1) as EventColumnName };
	if (Object.hasOwn(EVENT_COLUMNS, text)) return { kind: "column", name: text as EventColumnName };
	const property = /^(person\.)?properties(?:\.(.+)|\['(.+)'\])$/.exec(text);
	const key = property?.[2] ?? property?.[3];
	if (!property || !key) return null;
	// Kept in a column of its own, and read there, as SQL reads it.
	const column =
		!property[1] && Object.hasOwn(COLUMN_PROPERTIES, key) ? COLUMN_PROPERTIES[key] : undefined;
	if (column) return { kind: "column", name: column as EventColumnName };
	return { kind: "property", property: { type: property[1] ? "person" : "event", key } };
}

/** The last row of a page, which the next starts after. */
export interface EventAfter {
	timestamp: number;
	event_id: string;
	/** When it arrived, epoch ms. */
	ingested_at: number;
}

export interface EventsList {
	window: TimeWindow;
	/** Names, any of them; none for every event. */
	events?: readonly string[];
	/** One person's events, under every id they carry: their key, overrides applied. */
	person_key?: string;
	distinct_id?: string;
	filters?: FilterNode;
	columns: readonly EventColumn[];
	order: "desc" | "asc";
	/** Rows a page holds. */
	limit: number;
	after?: EventAfter;
	person_properties?: "at_event" | "current";
}

/**
 * A page of events: the columns asked for as `c0`, `c1`, …, and each row's
 * key as `__ts`, `__id` and `__at`, which the next page's cursor is made of.
 */
/** A time as PostHog's API writes one: RFC 3339 in UTC, the microseconds only where there are some. */
export function microsAnswer(micros: number): string {
	const ms = Math.floor(micros / 1000);
	const rest = micros - ms * 1000;
	const text = `${new Date(ms).toISOString().slice(0, 23)}${String(rest).padStart(3, "0")}Z`;
	return text.endsWith(".000000Z") ? `${text.slice(0, -8)}Z` : text;
}

export function eventsList(list: EventsList, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { catalog, dialect, lag } = b;
	const read = [
		...filterProperties(list.filters),
		...list.columns.flatMap((column) => (column.kind === "property" ? [column.property] : [])),
	];
	const current =
		list.person_properties === "current" && read.some((property) => property.type === "person");
	const grouped = groupTypesOf(read);
	// A person's revenue now, joined where a column reads it (§5.35).
	const revenueJoin = personRevenueJoin(
		b,
		list.columns.flatMap((column) => (column.kind === "property" ? [column.property] : [])),
		PERSON,
	);
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		tables: b,
		groups: groupAliases(grouped),
		...(revenueJoin ? { revenue: revenueJoin.revenue } : {}),
	};
	const columns = new Set<string>([
		"project_id",
		"__ingest_ts",
		"timestamp",
		"event_id",
		"ingested_at",
	]);
	const select = list.columns.map((column, i) => {
		if (column.kind === "property") {
			for (const c of propertyColumns(column.property, row)) columns.add(c);
			return `${propertyText(column.property, row)} AS c${i}`;
		}
		// Its properties as sent: those ingest moved into columns put back.
		if (column.name === "properties") {
			for (const c of PROPERTIES_READS) columns.add(c);
			return `${propertiesSql(dialect)} AS c${i}`;
		}
		const sql = EVENT_COLUMNS[column.name];
		if (column.name === "person_id") columns.add("person_id").add("person_key");
		else columns.add(sql.slice(2));
		return `${sql} AS c${i}`;
	});
	const where = [windowSql(list.window, b, "e.")];
	if (list.events?.length) {
		where.push(`e.event IN (${list.events.map(literal).join(", ")})`);
		columns.add("event");
	}
	if (list.person_key) {
		where.push(`${PERSON} = ${literal(list.person_key)}`);
		columns.add("person_key");
	}
	if (list.distinct_id !== undefined) {
		where.push(`e.distinct_id = ${literal(list.distinct_id)}`);
		columns.add("distinct_id");
	}
	if (list.filters) {
		where.push(filterSql(list.filters, row));
		for (const c of filterColumns(list.filters, row)) columns.add(c);
	}
	const direction = list.order === "asc" ? "ASC" : "DESC";
	if (list.after) {
		const past = list.order === "asc" ? ">" : "<";
		const at = timestamp(new Date(list.after.timestamp));
		const id = literal(list.after.event_id);
		const arrived = timestamp(new Date(list.after.ingested_at));
		where.push(
			`(e.timestamp ${past} ${at} OR (e.timestamp = ${at} AND (e.event_id ${past} ${id} OR (e.event_id = ${id} AND e.ingested_at ${past} ${arrived}))))`,
		);
	}
	const since = overridesSinceWindow(list.window, lag);
	const owners = `owners AS (
    SELECT from_person_key, ${dialect.first("person_key", "version DESC")} AS person_key,
        ${dialect.first("person_id", "version DESC")} AS person_id
    FROM ${catalog.person_overrides}${overridesWhere(b.project, since)}
    GROUP BY from_person_key
)`;
	const joins = [
		`LEFT JOIN owners ov ON e.person_key = ov.from_person_key`,
		...(current ? [`LEFT JOIN persons_now p ON p.key = ${PERSON}`] : []),
	];
	columns.add("person_key");
	const sql = `WITH ${[owners, ...(current ? [personsNowCte(b)] : [])].join(",\n")}
SELECT ${[...select, "e.timestamp AS __ts", "e.event_id AS __id", "e.ingested_at AS __at"].join(", ")}
FROM ${catalog.events} e
    ${joins.join("\n    ")}${revenueJoin?.join ?? ""}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
WHERE ${where.join("\n  AND ")}
ORDER BY e.timestamp ${direction}, e.event_id ${direction}, e.ingested_at ${direction}
LIMIT ${Math.trunc(list.limit) + 1}`;
	const scans: Scan[] = [
		{
			table: "events",
			columns: unique(columns),
			...windowScanOf(list.window, lag, b.late),
			...(list.events?.length ? { names: list.events } : {}),
		},
		overridesScan(["from_person_key", "person_key", "person_id", "version"], since),
		...sideScans(0, current ? 1 : 0),
		...filterScans(list.filters, b),
		...groupScans(grouped, b),
		...(revenueJoin?.scans ?? []),
	];
	return {
		sql,
		reads: unique(columns),
		tables: unique(scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/** The last person of a page, which the next starts after. */
export interface PersonAfter {
	/** Their `created_at` or `last_seen_at`, as the list is ordered; null for none. */
	at: number | null;
	id: string;
}

export interface PersonsList {
	/** Person properties as they are now. */
	filters?: FilterNode;
	/** Text in `email` or `name`, either case; or a person id, exactly. */
	search?: string;
	/** Only people with an event in it. */
	window?: TimeWindow;
	order: "created_at" | "last_seen_at";
	limit: number;
	after?: PersonAfter;
}

/**
 * A page of people as they are now — each id's latest version, merged-away
 * and erased ones left out — newest first by `order`, then by id.
 */
export function personsList(list: PersonsList, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { catalog, dialect, lag } = b;
	const latest = (column: string) => `${dialect.first(column, "version DESC")} AS ${column}`;
	const row: RowContext = {
		dialect,
		events: "p.",
		current: "p.properties",
		person: "p.key",
		tables: b,
	};
	const ctes = [
		`people AS (
    SELECT * FROM (
        SELECT id, ${["key", "created_at", "properties", "is_identified", "last_seen_at", "is_deleted"].map(latest).join(", ")}
        FROM ${catalog.persons}
        WHERE ${projectWhere(b.project)}
        GROUP BY id
    ) latest
    WHERE is_deleted = false
)`,
	];
	const where: string[] = [];
	if (list.filters) where.push(filterSql(list.filters, row));
	if (list.search) {
		const text = (key: string) =>
			`strpos(lower(${dialect.jsonText("p.properties", literal(key))}), lower(${literal(list.search as string)})) > 0`;
		where.push(`(${text("email")} OR ${text("name")} OR p.id = ${literal(list.search)})`);
	}
	const scans: Scan[] = [
		{
			table: "persons",
			columns: [
				"project_id",
				"id",
				"key",
				"created_at",
				"properties",
				"is_identified",
				"last_seen_at",
				"is_deleted",
				"version",
			],
		},
	];
	if (list.window) {
		const since = overridesSinceWindow(list.window, lag);
		ctes.push(`owners AS (
    SELECT from_person_key, ${dialect.first("person_key", "version DESC")} AS person_key
    FROM ${catalog.person_overrides}${overridesWhere(b.project, since)}
    GROUP BY from_person_key
)`);
		ctes.push(`active AS (
    SELECT DISTINCT coalesce(ov.person_key, e.person_key) AS key
    FROM ${catalog.events} e
    LEFT JOIN owners ov ON e.person_key = ov.from_person_key
    WHERE ${windowSql(list.window, b, "e.")}
)`);
		where.push("p.key IN (SELECT key FROM active)");
		scans.push(
			{
				table: "events",
				columns: ["project_id", "person_key", "timestamp", "__ingest_ts"],
				...windowScanOf(list.window, lag, b.late),
			},
			overridesScan(["from_person_key", "person_key", "version"], since),
		);
	}
	scans.push(...filterScans(list.filters, b));
	const by = `p.${list.order}`;
	if (list.after) {
		const id = literal(list.after.id);
		if (list.after.at === null) {
			// The newest-first list puts people never seen last.
			where.push(`(${by} IS NULL AND p.id < ${id})`);
		} else {
			const at = timestamp(new Date(list.after.at));
			where.push(`(${by} < ${at} OR (${by} = ${at} AND p.id < ${id}) OR ${by} IS NULL)`);
		}
	}
	const sql = `WITH ${ctes.join(",\n")}
SELECT p.id, p.created_at, p.properties, p.is_identified, p.last_seen_at
FROM people p${where.length ? `\nWHERE ${where.join("\n  AND ")}` : ""}
ORDER BY ${by} DESC NULLS LAST, p.id DESC
LIMIT ${Math.trunc(list.limit) + 1}`;
	return {
		sql,
		reads: scans[0]?.columns ?? [],
		tables: unique(scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}
