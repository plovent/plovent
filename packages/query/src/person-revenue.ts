/**
 * A person's revenue and MRR now, PostHog's `$virt_revenue` and `$virt_mrr`,
 * and a group's (`posthog/hogql/database/schema/persons_revenue_analytics.py`
 * and `groups_revenue_analytics.py` at `938cae8f0d`, MIT); and the revenue
 * table they read history from (`REVENUE_EVENTS_SCHEMA`).
 *
 * ## A person's
 *
 * PostHog sums, for each source with a customer, a revenue item and an MRR
 * view, each customer's revenue items and MRR, and gives them to the
 * customer's person: an event's customer is its person; a Stripe customer's,
 * the person its `posthog_person_distinct_id` is now. Here so:
 *
 * - **From events**: every revenue event there has ever been, from the
 *   revenue table as far as reconciliation has checked it, and from the
 *   events that arrived since; each event once. Its MRR from the events of
 *   its own few months, as its view's.
 * - **From Stripe**: each customer's revenue items and MRR, through its
 *   views, to the person its distinct id belongs to now.
 *
 * A person with none of either is none, as PostHog's join leaves them; but
 * where a project names revenue events every person is a customer, as
 * PostHog's events customer view has every person with an event, and their
 * revenue is 0 (`revenueDefault`).
 *
 * ## A group's
 *
 * The revenue of the events in it, by its key in its type; and the MRR of
 * every person with a revenue event in it, each person's whole, as PostHog
 * gives a customer's MRR to every group it appears in. Stripe customers are
 * no group's: PostHog's needs a join the project defines, which there is
 * not here.
 *
 * Where a project samples its visitors (`weight`), a person's revenue and
 * MRR are their own, as stored; a group's are summed across people, so each
 * event's amount counts as many times as it is weighted, and each person's
 * MRR as many as they stand for, their least weight: what the group would
 * have of everyone sampling kept one of.
 */

import { EVENTS_SCHEMA } from "@plovent/schema";
import { catalogOf } from "./catalog.ts";
import { overridesScan, overridesWhere, projectWhere, unique } from "./common.ts";
import { literal, MAX_WHOLE_ROWS, timestamp } from "./dialect.ts";
import {
	type EventRevenueOptions,
	type EventsRead,
	eventItemsSql,
	eventMrrSql,
	itemColumns,
	type RevenueEvent,
} from "./revenue-events.ts";
import { DECIMAL, decimal, type DefinedView, eventRevenueLabel, type MadeView } from "./revenue.ts";
import type { KeyShard, QueryPlan, Scan, TableOptions, TimeWindow } from "./types.ts";

import { isVirtualRevenue } from "./virtual-revenue.ts";

export {
	isVirtualRevenue,
	VIRTUAL_REVENUE,
	type VirtualRevenue,
	virtualColumn,
} from "./virtual-revenue.ts";

/** A row's columns: the events table's, as `REVENUE_EVENTS_SCHEMA` makes them. */
const ROW_OF_EVENTS: readonly string[] = EVENTS_SCHEMA.map((column) => column.name);

/** Slack on the pruning bound around arrivals: two hosts' clocks. */
const SKEW_MS = 5 * 60_000;

/** The last instant a `Date` holds: a scan's arrivals with no end. */
const NO_END = new Date(8_640_000_000_000_000);

/** One Stripe source's views a person's revenue reads, by their CTEs. */
export interface StripeRevenueRefs {
	customer: string;
	revenue_item: string;
	mrr: string;
}

/**
 * What a person's and a group's revenue are read with: the project's revenue
 * events and how their amounts are read, how far the revenue table answers,
 * and its Stripe sources' views.
 */
export interface RevenueReads {
	events: readonly RevenueEvent[];
	options: EventRevenueOptions;
	/**
	 * How far the revenue table answers, epoch ms: arrivals before this from
	 * it, and since from the events. Null: all of history from the events.
	 */
	until: number | null;
	/** Each Stripe source with revenue analytics on: its views. */
	sources: readonly StripeRevenueRefs[];
	/** The views those read, `exchange_rate` among them, in the order they are defined. */
	views: readonly DefinedView[];
	/** The group types whose revenue a question reads, by name: their groups' joins carry it (`groups.ts`). */
	groups?: readonly string[];
}

/**
 * A person's `$virt_revenue` where nothing of theirs is revenue: 0 where the
 * project names revenue events, as every person is then a customer, and none
 * otherwise. A group's is none.
 */
export function revenueDefault(reads: RevenueReads): string | null {
	return reads.events.length > 0 ? decimal("0") : null;
}

/** The columns every revenue row is read with, beside those an event's settings read. */
const ROW_COLUMNS = [
	"event_id",
	"event",
	"timestamp",
	"person_key",
	"person_id",
	"distinct_id",
	"session_id",
	"ingested_at",
	"sample_interval",
];

/** The project's revenue events' names, each once. */
const namesOf = (reads: RevenueReads) => unique(reads.events.map((event) => event.event));

/**
 * Every revenue event there has ever been, each once (`event_id`): from the
 * revenue table, those that arrived before `until`, and from the events,
 * those since; or all from the events, where the table answers nothing. As
 * the CTE `__revenue_rows`, with the overrides it is read through,
 * `__revenue_owners`.
 */
function revenueRows(reads: RevenueReads, read: EventsRead): { ctes: string[]; scans: Scan[] } {
	const { catalog, dialect } = read;
	const columns = unique([
		...ROW_COLUMNS,
		...reads.events.flatMap((event) => itemColumns(event, reads.options)),
	]);
	const names = namesOf(reads);
	const is = [
		projectWhere(read.project),
		names.length === 1
			? `event = ${literal(names[0] as string)}`
			: `event IN (${names.map(literal).join(", ")})`,
	];
	const at = (ms: number) => timestamp(new Date(ms));
	const until = reads.until;
	const parts =
		until === null
			? [`SELECT ${columns.join(", ")} FROM ${catalog.events} WHERE ${is.join(" AND ")}`]
			: [
					`SELECT ${columns.join(", ")} FROM ${catalog.revenue_events} WHERE ${[...is, `ingested_at < ${at(until)}`].join(" AND ")}`,
					`SELECT ${columns.join(", ")} FROM ${catalog.events} WHERE ${[...is, `__ingest_ts >= ${at(until - SKEW_MS)}`, `ingested_at >= ${at(until)}`].join(" AND ")}`,
				];
	const latest = (column: string) => `${dialect.first(column, "version DESC")} AS ${column}`;
	const named = { names };
	const scanned = [...columns, "project_id"];
	return {
		ctes: [
			`__revenue_owners AS (
    SELECT from_person_key, ${latest("person_key")}, ${latest("person_id")}
    FROM ${catalog.person_overrides}${overridesWhere(read.project, null)}
    GROUP BY from_person_key
)`,
			`__revenue_rows AS (
    SELECT * FROM (
        ${parts.join("\n        UNION ALL\n        ")}
    ) d
    QUALIFY row_number() OVER (PARTITION BY d.event_id ORDER BY d.ingested_at) = 1
)`,
		],
		scans: [
			overridesScan(["from_person_key", "person_key", "person_id", "version"], null),
			...(until === null
				? [{ table: "events" as const, columns: scanned, ...named }]
				: [
						{ table: "revenue_events" as const, columns: scanned, ...named },
						{
							table: "events" as const,
							columns: [...scanned, "__ingest_ts"],
							ingest: { from: new Date(until - SKEW_MS), to: NO_END },
							...named,
						},
					]),
		],
	};
}

/** The revenue rows read as events `e`, their people as `ov`. */
const ROWS_FROM = `__revenue_rows e
        LEFT JOIN __revenue_owners ov ON e.person_key = ov.from_person_key`;

/** Each view a person's revenue reads, by CTE, and what it scans, those it reads in turn included. */
function viewScans(cte: string, views: readonly DefinedView[]): Scan[] {
	const view = views.find((one) => one.cte === cte);
	if (!view) return [];
	return [
		...view.scans.map((scan) => ({
			table: `warehouse:${scan.location}` as const,
			columns: [...scan.columns],
		})),
		...view.uses.flatMap((use) => viewScans(use, views)),
	];
}

/** The views a person's revenue reads, as the CTEs of its own `WITH`. */
function viewCtes(reads: RevenueReads, read: EventsRead): string[] {
	return reads.views.map((view) => `${view.cte} AS (\n    ${view.sql[read.dialect.name]}\n)`);
}

/** Each Stripe customer's revenue and MRR, by the person its distinct id belongs to now. */
function stripeParts(reads: RevenueReads, read: EventsRead): { parts: string[]; scans: Scan[] } {
	const { catalog, dialect } = read;
	const latest = `${dialect.first("person_key", "version DESC")} AS person_key`;
	const parts = reads.sources.map(
		(
			source,
		) => `SELECT p.person_key AS key, coalesce(r.revenue, ${decimal("0")}) AS revenue, coalesce(m.mrr, ${decimal("0")}) AS mrr
        FROM ${source.customer} c
        JOIN (SELECT distinct_id, ${latest} FROM ${catalog.person_distinct_ids} WHERE ${projectWhere(read.project)} GROUP BY distinct_id) p ON p.distinct_id = c.posthog_person_distinct_id
        LEFT JOIN (SELECT customer_id, sum(amount) AS revenue FROM ${source.revenue_item} GROUP BY customer_id) r ON r.customer_id = c.id
        LEFT JOIN (SELECT customer_id, sum(mrr) AS mrr FROM ${source.mrr} GROUP BY customer_id) m ON m.customer_id = c.id`,
	);
	const scans = reads.sources.flatMap((source) => [
		...viewScans(source.customer, reads.views),
		...viewScans(source.revenue_item, reads.views),
		...viewScans(source.mrr, reads.views),
		{
			table: "person_distinct_ids" as const,
			columns: ["project_id", "distinct_id", "person_key", "version"],
		},
	]);
	return { parts, scans };
}

/**
 * Each person's revenue and MRR now, `(key, revenue, mrr)`, by the key
 * events carry (`PERSON`): a query of its own, its views and rows in its
 * own `WITH`. None for a person nothing is revenue of.
 */
export function personRevenueSql(reads: RevenueReads, read: EventsRead): MadeView {
	const zero = decimal("0");
	const parts: string[] = [];
	const scans: Scan[] = [];
	const ctes = viewCtes(reads, read);
	if (reads.events.length > 0) {
		const rows = revenueRows(reads, read);
		ctes.push(...rows.ctes);
		scans.push(...rows.scans);
		for (const event of reads.events) {
			const label = eventRevenueLabel(event.event);
			parts.push(`SELECT i.person_key AS key, i.amount AS revenue, ${zero} AS mrr
        FROM (${eventItemsSql(event, reads.options, read, ROWS_FROM, [], label)}) i`);
			const mrr = eventMrrSql(event, reads.options, read, label);
			if (mrr) {
				parts.push(`SELECT m.person_key AS key, ${zero} AS revenue, m.mrr
        FROM (${mrr.sql}) m`);
				scans.push(...mrr.scans);
			}
		}
	}
	const stripe = stripeParts(reads, read);
	parts.push(...stripe.parts);
	scans.push(...stripe.scans);
	if (parts.length === 0) {
		return {
			sql: `SELECT CAST(NULL AS VARCHAR) AS key, CAST(NULL AS ${DECIMAL}) AS revenue, CAST(NULL AS ${DECIMAL}) AS mrr FROM ${read.catalog.persons} WHERE false`,
			scans: [],
		};
	}
	const sql = `${ctes.length ? `WITH ${ctes.join(",\n")}\n` : ""}SELECT u.key, sum(u.revenue) AS revenue, sum(u.mrr) AS mrr
    FROM (
        ${parts.join("\n        UNION ALL\n        ")}
    ) u
    WHERE u.key IS NOT NULL
    GROUP BY u.key`;
	return { sql, scans };
}

/**
 * A person's revenue and MRR now joined to rows whose person is `person`, as
 * `__prv`, where `properties` read `$virt_revenue` or `$virt_mrr`: the join,
 * the values as a row reads them (`RowContext.revenue`), and what it scans.
 * Null where none of them does.
 */
export function personRevenueJoin(
	read: EventsRead & { revenue?: RevenueReads | undefined },
	properties: ReadonlyArray<{ type: string; key: string }>,
	person: string,
): { join: string; revenue: { revenue: string; mrr: string }; scans: Scan[] } | null {
	if (!properties.some((property) => property.type === "person" && isVirtualRevenue(property.key)))
		return null;
	if (!read.revenue) throw new Error("a person's revenue is read with `BuildOptions.revenue`");
	const made = personRevenueSql(read.revenue, read);
	const fallback = revenueDefault(read.revenue);
	const value = (column: string) =>
		fallback === null ? `__prv.${column}` : `coalesce(__prv.${column}, ${fallback})`;
	return {
		join: `\n    LEFT JOIN (${made.sql}) __prv ON __prv.key = ${person}`,
		revenue: { revenue: value("revenue"), mrr: value("mrr") },
		scans: made.scans,
	};
}

/**
 * Each group's revenue and MRR now, of the type `type`, `(key, revenue,
 * mrr)`: its events' revenue, by its key in that type; and the MRR of each
 * person with a revenue event in it. None where the project names no
 * revenue events, or the type is not one of the five PostHog's `$group_N`
 * name: Stripe customers are no group's.
 */
export function groupRevenueSql(reads: RevenueReads, read: EventsRead, type: string): MadeView {
	const index = reads.options.groupTypes.indexOf(type);
	if (reads.events.length === 0 || index < 0 || index > 4) {
		return {
			sql: `SELECT CAST(NULL AS VARCHAR) AS key, CAST(NULL AS ${DECIMAL}) AS revenue, CAST(NULL AS ${DECIMAL}) AS mrr FROM ${read.catalog.groups} WHERE false`,
			scans: [],
		};
	}
	const zero = decimal("0");
	const key = `group_${index}_key`;
	const ctes = viewCtes(reads, read);
	const rows = revenueRows(reads, read);
	ctes.push(...rows.ctes);
	const scans = [...rows.scans];
	const parts: string[] = [];
	const items = reads.events.map((event) => {
		const label = eventRevenueLabel(event.event);
		return `(${eventItemsSql(event, reads.options, read, ROWS_FROM, [], label)})`;
	});
	for (const item of items) {
		parts.push(`SELECT i.${key} AS key, CAST(i.amount * i.sample_weight AS ${DECIMAL}) AS revenue, ${zero} AS mrr
        FROM ${item} i
        WHERE i.${key} IS NOT NULL`);
	}
	const mrrs = reads.events.flatMap((event) => {
		const mrr = eventMrrSql(event, reads.options, read, eventRevenueLabel(event.event));
		if (!mrr) return [];
		scans.push(...mrr.scans);
		return [`SELECT m.person_key, m.mrr FROM (${mrr.sql}) m`];
	});
	if (mrrs.length > 0) {
		// Each person's MRR, whole, to each group they have a revenue event in, as many times as
		// they stand for.
		parts.push(`SELECT g.key, ${zero} AS revenue, CAST(p.mrr * g.w AS ${DECIMAL}) AS mrr
        FROM (SELECT person_key, key, min(w) AS w FROM (${items.map((item) => `SELECT i.person_key, i.${key} AS key, i.sample_weight AS w FROM ${item} i WHERE i.${key} IS NOT NULL`).join(" UNION ALL ")}) d GROUP BY person_key, key) g
        JOIN (SELECT person_key, sum(mrr) AS mrr FROM (${mrrs.join(" UNION ALL ")}) a GROUP BY person_key) p ON p.person_key = g.person_key`);
	}
	return {
		sql: `WITH ${ctes.join(",\n")}
SELECT u.key, sum(u.revenue) AS revenue, sum(u.mrr) AS mrr
    FROM (
        ${parts.join("\n        UNION ALL\n        ")}
    ) u
    GROUP BY u.key`,
		scans,
	};
}

/**
 * What the revenue table lacks of these hours of arrival: their events of
 * the revenue events' `names` it does not hold yet, by `event_id`, each
 * once. Asked once the hours settle, it is what to write; asked again once
 * that has landed, it answers nothing — or what did not land
 * (`packages/rollup/src/revenue.ts`).
 *
 * Reads the hours' events whole, and two narrow columns of this table,
 * whole. At most `MAX_WHOLE_ROWS` rows, as the rows are whole events and the
 * Worker has to hold them: an hour with more than that is asked a `shard` of
 * person keys at a time. Every project's events of the names, each row
 * keeping its own project, which the readers keep to.
 */
export function freshRevenueEvents(
	arrivals: TimeWindow,
	names: readonly string[],
	given: TableOptions = {},
	shard?: KeyShard,
): QueryPlan {
	const catalog = catalogOf(given);
	const at = (ms: number) => timestamp(new Date(ms));
	const from = arrivals.from.getTime();
	const to = arrivals.to.getTime();
	const arrived = [
		`e.__ingest_ts >= ${at(from - SKEW_MS)}`,
		`e.__ingest_ts < ${at(to + SKEW_MS)}`,
		`e.ingested_at >= ${at(from)}`,
		`e.ingested_at < ${at(to)}`,
		names.length === 1
			? `e.event = ${literal(names[0] as string)}`
			: `e.event IN (${names.map(literal).join(", ")})`,
		...(shard
			? [`e.person_key >= ${literal(shard.from)}`, `e.person_key < ${literal(shard.to)}`]
			: []),
	];
	const sql = `SELECT ${ROW_OF_EVENTS.map((column) => `e.${column}`).join(", ")}
FROM ${catalog.events} e
LEFT JOIN (
    SELECT DISTINCT event_id FROM ${catalog.revenue_events}
    WHERE ingested_at >= ${at(from)} AND ingested_at < ${at(to)}
) k ON k.event_id = e.event_id
WHERE ${arrived.join("\n  AND ")}
  AND k.event_id IS NULL
QUALIFY row_number() OVER (PARTITION BY e.event_id ORDER BY e.__ingest_ts) = 1
LIMIT ${MAX_WHOLE_ROWS}`;
	const ingest = { from: new Date(from - SKEW_MS), to: new Date(to + SKEW_MS) };
	return {
		sql,
		reads: unique([...ROW_OF_EVENTS, "__ingest_ts"]),
		tables: [],
		source: "raw",
		scans: [
			{ table: "revenue_events", columns: ["event_id", "ingested_at"] },
			{
				table: "events",
				columns: unique([...ROW_OF_EVENTS, "__ingest_ts"]),
				ingest,
				names: [...names],
			},
		],
	};
}
