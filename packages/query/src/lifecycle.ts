/**
 * Lifecycle, on PostHog's definitions (API.md §5.10): in each period, the
 * people who were new, returning or resurrecting, and those who went dormant.
 * Read from PostHog's
 * `products/product_analytics/backend/hogql_queries/lifecycle/lifecycle_query_runner.py`,
 * at 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2.
 *
 * A person's periods with the event, in order, each classified against the
 * one before it — or, for their first, against the period they were created
 * in:
 *
 * - **new**: their first period with the event is the one they were created in;
 * - **returning**: they had the event the period before too;
 * - **resurrecting**: neither — a gap before it, or a first period after the
 *   one they were created in;
 * - **dormant**: counted, negative, in the period after any period with the
 *   event that the next one does not follow.
 *
 * Events are read from one period before the window, so its first period is
 * classified against the one before, as PostHog reads them. Events of no
 * person are left out (`person_mode` propertyless): PostHog leaves out those
 * sent with `$process_person_profile: false`, which is what a project that
 * opts out of person processing makes of every event too.
 *
 * PostHog collects each person's periods into arrays and classifies them
 * with lambdas, which Basin SQL lacks; `lag` and `lead` over a person's
 * periods say the same of each.
 *
 * Weighted (`weight` in `common.ts`): a person counts as many people as
 * they stand for, their least weight; a group, which copies of a person
 * share, once.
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
	projectWhere,
	sideScans,
	unique,
	weight,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { literal, type PeriodUnit } from "./dialect.ts";
import {
	filterColumns,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	namedScan,
	type RowContext,
} from "./filters.ts";
import { groupAliases, groupJoins, groupKeySql, groupScans, groupTypesOf } from "./groups.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow, WeekStart } from "./types.ts";
import { Zone } from "./zone.ts";
import { type ActorRows, matchedColumns } from "./actors.ts";

export const LIFECYCLE_STATUSES = ["new", "returning", "resurrecting", "dormant"] as const;

export type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number];

export interface LifecycleQuery {
	/** Its periods: from the one its start falls in to the one its end does. */
	window: TimeWindow;
	interval: PeriodUnit;
	zone: string;
	week_start: WeekStart;
	/** An event name, or null for any. */
	event: string | null;
	filters?: FilterNode;
	person_properties?: "at_event" | "current";
	/**
	 * A group type, by name, whose groups are classified in place of persons:
	 * PostHog's `aggregation_group_type_index`. A group is new in the period it
	 * was made in, by the groups table. Events in no group of it are left out.
	 */
	aggregation?: string;
}

/** The starts of the periods a lifecycle answers for, epoch ms. */
export function lifecyclePeriods(
	query: Pick<LifecycleQuery, "window" | "interval" | "zone" | "week_start">,
): number[] {
	const window = quantizeWindow(query.window);
	return Zone.of(query.zone).periods(
		{ from: window.from.getTime(), to: window.to.getTime() },
		query.interval,
		query.week_start,
	);
}

/** What events are read from: the period before the window's first, to the end of its last. */
export function lifecycleWindow(
	query: Pick<LifecycleQuery, "window" | "interval" | "zone" | "week_start">,
): TimeWindow {
	const zone = Zone.of(query.zone);
	const periods = lifecyclePeriods(query);
	const first =
		periods[0] ?? zone.startOf(query.window.from.getTime(), query.interval, query.week_start);
	const last = periods.at(-1) ?? first;
	return {
		from: new Date(zone.add(first, query.interval, -1)),
		to: new Date(zone.add(last, query.interval, 1)),
	};
}

export function lifecycleQuery(input: LifecycleQuery, given: BuildOptions): QueryPlan {
	const { ctes, scans, last } = lifecycleParts(input, given, "counts");
	const sql = `WITH ${ctes.join(",\n")}
SELECT idx, status, CAST(sum(w) AS BIGINT) AS people
FROM statuses
WHERE idx >= 0 AND idx <= ${last}
GROUP BY idx, status`;
	return {
		sql,
		reads: unique(scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/** Which of a lifecycle's numbers: a period's, and a status'. */
export interface LifecycleCell {
	matched?: boolean;
	/** The period's index in `lifecyclePeriods`. */
	period: number;
	status: LifecycleStatus;
}

/**
 * Who a lifecycle number counts, as PostHog's lifecycle `to_actors_query`:
 * each person, or group, of that status in that period, with their events
 * in it — none for the dormant, who had none.
 */
export function lifecycleActorRows(
	input: LifecycleQuery,
	cell: LifecycleCell,
	given: BuildOptions,
): ActorRows {
	const { ctes, scans } = lifecycleParts(input, given, cell.matched ? "recordings" : "actors");
	return {
		...(cell.matched ? { matched: "events" as const } : {}),
		ctes,
		sql: `SELECT st.person AS actor, r.ts${cell.matched ? ", r.msid, r.meid, r.mwid" : ""} FROM statuses st LEFT JOIN activity_rows r ON r.person = st.person AND r.idx = st.idx WHERE st.idx = ${Math.trunc(cell.period)} AND st.status = ${literal(cell.status)}`,
		// The rows read twice: by the statuses, and for the events listed.
		scans: [...scans, ...scans.filter((scan) => scan.table === "events")],
		...(input.aggregation ? { group: input.aggregation } : {}),
	};
}

/** A lifecycle's CTEs, to `statuses`; for actor lists, each event's row kept, as `activity_rows`. */
function lifecycleParts(
	input: LifecycleQuery,
	given: BuildOptions,
	details: "counts" | "actors" | "recordings",
) {
	// Rounded down to the roll interval, so the same question is the same SQL.
	const query: LifecycleQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b = built(given);
	const { catalog, dialect, lag } = b;
	const periods = lifecyclePeriods(query);
	const base = periods[0] ?? query.window.from.getTime();
	const last = Math.max(0, periods.length - 1);
	const read = lifecycleWindow(query);
	const current = query.person_properties === "current";
	const grouped = groupTypesOf(filterProperties(query.filters));
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		tables: b,
		groups: groupAliases(grouped),
	};
	const index = (column: string) =>
		periodIndexSql(dialect, query.interval, column, query.zone, base, query.week_start);
	// Who is classified: the person, or the event's group of the type asked.
	const actor = query.aggregation ? groupKeySql(query.aggregation, "e.", dialect) : PERSON;

	const columns = new Set<string>([
		"project_id",
		"__ingest_ts",
		"timestamp",
		"person_key",
		"person_mode",
		...(query.aggregation ? [] : ["sample_interval"]),
	]);
	const where = [windowSql(read, b, "e."), "e.person_mode <> 'propertyless'"];
	if (query.aggregation) {
		where.push(`${actor} IS NOT NULL`);
		columns.add("groups");
	}
	if (query.event !== null) {
		where.push(`e.event = ${literal(query.event)}`);
		columns.add("event");
	}
	if (query.filters) {
		where.push(filterSql(query.filters, row));
		for (const column of filterColumns(query.filters, row)) columns.add(column);
	}
	const now = current && filterProperties(query.filters).some((p) => p.type === "person");
	const latest = (column: string) => `${dialect.first(column, "version DESC")}`;
	// How many each actor stands for: a person their least weight, a group one.
	const w = (column: string) => (query.aggregation ? "1" : `min(${column})`);
	const ctes = [
		overridesCte(
			b,
			overridesSince([{ table: "events", columns: [], ...windowScanOf(read, lag, b.late) }]),
		),
		...(now ? [personsNowCte(b)] : []),
		// When each person, or group, was created: the period their first may be new in.
		query.aggregation
			? `created AS (
    SELECT group_key AS key, ${latest("created_at")} AS created_at
    FROM ${catalog.groups}
    WHERE ${projectWhere(b.project)}
      AND group_type = ${literal(query.aggregation)}
    GROUP BY group_key
)`
			: `created AS (
    SELECT key, ${latest("created_at")} AS created_at
    FROM ${catalog.persons}
    WHERE ${projectWhere(b.project)}
    GROUP BY key
)`,
		...(details !== "counts"
			? [
					`activity_rows AS (
    SELECT ${actor} AS person, ${index("e.timestamp")} AS idx, e.timestamp AS ts, ${weight("e")} AS w${details === "recordings" ? matchedColumns(columns) : ""}
    FROM ${catalog.events} e${personJoins(catalog, now)}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
    WHERE ${where.join("\n      AND ")}
)`,
					`activity AS (SELECT person, idx, ${w("w")} AS w FROM activity_rows GROUP BY person, idx)`,
				]
			: [
					`activity AS (
    SELECT ${actor} AS person, ${index("e.timestamp")} AS idx, ${w(weight("e"))} AS w
    FROM ${catalog.events} e${personJoins(catalog, now)}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
    WHERE ${where.join("\n      AND ")}
    GROUP BY ${actor}, ${index("e.timestamp")}
)`,
				]),
		`steps AS (
    SELECT person, idx, min(w) OVER (PARTITION BY person) AS w,
        lag(idx) OVER (PARTITION BY person ORDER BY idx) AS prev,
        lead(idx) OVER (PARTITION BY person ORDER BY idx) AS next
    FROM activity
)`,
		`statuses AS (
    SELECT s.person, s.idx, s.w,
        CASE
            WHEN s.prev IS NULL THEN CASE WHEN ${index("c.created_at")} = s.idx THEN 'new' ELSE 'resurrecting' END
            WHEN s.prev = s.idx - 1 THEN 'returning'
            ELSE 'resurrecting'
        END AS status
    FROM steps s
    LEFT JOIN created c ON c.key = s.person
    UNION ALL
    SELECT person, idx + 1 AS idx, w, 'dormant' AS status
    FROM steps
    WHERE next IS NULL OR next <> idx + 1
)`,
	];
	const since = overridesSince([
		{ table: "events", columns: [], ...windowScanOf(read, lag, b.late) },
	]);
	const scans: Scan[] = [
		{
			table: "events",
			columns: unique(columns),
			...windowScanOf(read, lag, b.late),
			...namedScan(query.event, query.filters),
		},
		...filterScans(query.filters, b),
		...groupScans(grouped, b),
		query.aggregation
			? {
					table: "groups",
					columns: ["project_id", "group_type", "group_key", "created_at", "version"],
				}
			: { table: "persons", columns: ["project_id", "key", "created_at", "version"] },
		...sideScans(1, now ? 1 : 0, since),
	];
	return { ctes, scans, last };
}

export interface LifecycleAnswer {
	/** Each period's start, epoch ms. */
	periods: number[];
	/** Per status, one count per period: dormant ones negative, as PostHog has them. */
	statuses: Record<LifecycleStatus, number[]>;
}

export function readLifecycle(
	query: LifecycleQuery,
	rows: Array<Record<string, unknown>>,
): LifecycleAnswer {
	const periods = lifecyclePeriods(query);
	const statuses = Object.fromEntries(
		LIFECYCLE_STATUSES.map((status) => [status, periods.map(() => 0)]),
	) as Record<LifecycleStatus, number[]>;
	for (const row of rows) {
		const status = String(row.status) as LifecycleStatus;
		const idx = Number(row.idx);
		const counts = statuses[status];
		if (!counts || idx < 0 || idx >= periods.length) continue;
		const people = Number(row.people);
		counts[idx] = status === "dormant" ? -people : people;
	}
	return { periods, statuses };
}
