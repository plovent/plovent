/**
 * Who is in a cohort, as SQL over the tables: for a question's `cohort`
 * filter (API.md §5.2), worked out the way PostHog's cohort query works one
 * out (`posthog/hogql_queries/hogql_cohort_query.py`), which is its batch
 * path, and what its insights read.
 *
 * - **People are as they are now**: the persons table's latest versions,
 *   merged-away and erased ones left out, as `persons_now` has them. A
 *   cohort is who they are, not who they were at an event.
 * - **A person condition** is the question's own filter on their properties
 *   now (`filters.ts`), a property missing or a comparison that cannot be
 *   made counting as no match, then `negation` inverting it, as a cohort's
 *   conditions are matched in flags.
 * - **A behavioural condition** is who did what in the events: each person's
 *   events through `person_overrides`, as every question reads them. Its
 *   windows arrive resolved against the question's clock and zone.
 * - **A static cohort** is the people added to it, by their keys as they
 *   were added, and whoever each has since been merged into.
 *
 * Every piece is a subquery the filter carries whole, so a builder needs only
 * the person each row is (`RowContext.person`), and adds the scans it reads
 * (`cohortScans`) where it counts the rest.
 */

import { arrivalWhere, projectWhere, someone, windowScanOf } from "./common.ts";
import { type Dialect, literal, timestamp } from "./dialect.ts";
import {
	type FilterNode,
	filterProperties,
	type PropertyFilter,
	type RowContext,
} from "./filters.ts";
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import { personRevenueSql, type RevenueReads, revenueDefault } from "./person-revenue.ts";
import type { Catalog, LateArrivals, Scan, TimeWindow } from "./types.ts";
import { isVirtualRevenue } from "./virtual-revenue.ts";

/** How many times, compared: PostHog's count operators. */
export interface Count {
	operator: "gt" | "gte" | "lt" | "lte" | "exact";
	value: number;
}

/**
 * What a person did, as a behavioural condition asks it, windows resolved.
 * `filters` are the events' own properties, which PostHog applies to these
 * kinds and not to the rest.
 */
export type Behaviour =
	/** An event in the window; with `count`, that many. */
	/**
	 * An event in the window; with `count`, that many. `after`: only after the
	 * window's start, not at it, as PostHog's inline filter asks.
	 */
	(
		| { kind: "performed"; window: TimeWindow; count?: Count; after?: boolean }
		/** Their first such event ever falls in the window. */
		| { kind: "first_time"; window: TimeWindow }
		/** `event` in the window, then `next`, by `next_filters`, within `within_seconds` of it. */
		| {
				kind: "sequence";
				next: string | null;
				next_filters?: FilterNode;
				window: TimeWindow;
				within_seconds: number;
		  }
		/** In the window, and not in its `recent` end. */
		| { kind: "stopped"; window: TimeWindow; recent: TimeWindow }
		/** In `recent`, not for the first time, and not in `before`. */
		| { kind: "restarted"; before: TimeWindow; recent: TimeWindow }
		/** `count` times a period, in at least `min_periods` of `periods`. */
		| { kind: "regularly"; periods: TimeWindow[]; count: Count; min_periods: number }
	) & {
		/** The event's name; null for an action's, which is among `filters`. */
		event: string | null;
		filters?: FilterNode;
	};

/**
 * Who is in a cohort: the people added to it by key, or its conditions. Or
 * who did something, whether the persons table holds them or not: a
 * question's behavioral filter, as PostHog's inline one asks the events.
 */
export type CohortPlan = { static: string[] } | { conditions: CohortNode } | { behaved: Behaviour };

export type CohortNode =
	| { any: CohortNode[] }
	| { all: CohortNode[] }
	| { person: PropertyFilter; negated: boolean }
	| { cohort: CohortPlan; not_in: boolean; negated: boolean }
	| { behaviour: Behaviour; negated: boolean };

/** A question's filter on a cohort: the person each row is, in it or not. */
export interface CohortFilter {
	type: "cohort";
	not_in: boolean;
	plan: CohortPlan;
}

/** What a filter on a behaviour's events reads: its columns, and the event names it keeps to. */
export interface CohortReads {
	columns(node: FilterNode): string[];
	names(node: FilterNode): string[] | null;
}

/** Where membership reads its tables from, and whose rows. */
export interface CohortTables {
	/** The project whose rows every read keeps to: `BuildOptions.project`. */
	project: string;
	catalog: Catalog;
	dialect: Dialect;
	/** How late an event may arrive after it happened: windows on `__ingest_ts` are widened by it. */
	lag: number;
	/** Where windows' events arrived later still: `BuildOptions.late`. */
	late?: LateArrivals;
	/** What a person's revenue now is read with, where a condition reads it: `BuildOptions.revenue`. */
	revenue?: RevenueReads;
}

const COUNT_OPS = { gt: ">", gte: ">=", lt: "<", lte: "<=", exact: "=" } as const;

/**
 * Whether `x` is among a subquery's keys, or not. R2 SQL refuses `NOT IN
 * (SELECT …)` wherever a key may be NULL, which an aggregate's always may
 * ("not supported when the join column may contain NULLs", 2026-09-30), and
 * runs `(x IN (…)) IS NOT TRUE`, which is the same where no key is NULL.
 */
function among(x: string, keys: string, outside: boolean): string {
	return outside ? `(${x} IN (${keys})) IS NOT TRUE` : `${x} IN (${keys})`;
}

/** People as they are now, one row each, with their key and properties. */
function personsNow(t: CohortTables): string {
	const latest = (column: string) => `${t.dialect.first(column, "version DESC")} AS ${column}`;
	return `(SELECT ${latest("key")}, ${latest("properties")}, ${latest("is_deleted")}
        FROM ${t.catalog.persons}
        WHERE ${projectWhere(t.project)}
        GROUP BY id)`;
}

/** Each anonymous key's person now, as `overridesCte` has it. */
function overrides(t: CohortTables): string {
	return `(SELECT from_person_key, ${t.dialect.first("person_key", "version DESC")} AS person_key
        FROM ${t.catalog.person_overrides}
        WHERE ${projectWhere(t.project)}
        GROUP BY from_person_key)`;
}

/**
 * A time window on `timestamp`, and on its arrivals to prune: within the lag
 * on `__ingest_ts`, or late (`arrivalWhere`). None reads all.
 */
function windowWhere(window: TimeWindow | null, t: CohortTables, after = false): string[] {
	if (!window) return [];
	return [
		...arrivalWhere(window, t.lag, "e.", t.late),
		`e.timestamp ${after ? ">" : ">="} ${timestamp(window.from)}`,
		`e.timestamp < ${timestamp(window.to)}`,
	];
}

/**
 * One event's rows, each with its person now (`key`) and when (`ts`): in a
 * window, or in all of history.
 */
function eventRows(
	event: string | null,
	window: TimeWindow | null,
	filters: FilterNode | undefined,
	t: CohortTables,
	sql: (node: FilterNode, row: RowContext) => string,
	after = false,
): string {
	const where = [
		projectWhere(t.project, "e."),
		...(event === null ? [] : [`e.event = ${literal(event)}`]),
		...windowWhere(window, t, after),
	];
	// The groups its filters read, as they are now (`groups.ts`).
	const grouped = groupTypesOf(filterProperties(filters));
	const aliases = groupAliases(grouped);
	if (filters) where.push(sql(filters, { dialect: t.dialect, events: "e.", groups: aliases }));
	// No one's events make no member.
	where.push(someone("e"));
	return `(SELECT coalesce(ov.person_key, e.person_key) AS key, e.timestamp AS ts
        FROM ${t.catalog.events} e
        LEFT JOIN ${overrides(t)} ov ON e.person_key = ov.from_person_key${groupJoins(t, grouped, aliases, "e.")}
        WHERE ${where.join(" AND ")})`;
}

/** The keys of the people who did what a behavioural condition asks. */
function behaved(
	b: Behaviour,
	t: CohortTables,
	sql: (node: FilterNode, row: RowContext) => string,
): string {
	const at = (instant: Date) => timestamp(instant);
	switch (b.kind) {
		case "performed": {
			const rows = eventRows(b.event, b.window, b.filters, t, sql, b.after);
			if (!b.count) return `SELECT DISTINCT r.key FROM ${rows} r`;
			return `SELECT c.key FROM (SELECT r.key, count(*) AS n FROM ${rows} r GROUP BY r.key) c
        WHERE c.n ${COUNT_OPS[b.count.operator]} ${Math.trunc(b.count.value)}`;
		}
		case "first_time": {
			// Their first such event ever: all of history is read, then its earliest kept.
			const rows = eventRows(b.event, null, b.filters, t, sql);
			return `SELECT f.key FROM (SELECT r.key, min(r.ts) AS first FROM ${rows} r GROUP BY r.key) f
        WHERE f.first >= ${at(b.window.from)} AND f.first < ${at(b.window.to)}`;
		}
		case "sequence": {
			const first = eventRows(b.event, b.window, b.filters, t, sql);
			const until = new Date(b.window.to.getTime() + b.within_seconds * 1000);
			const then = eventRows(b.next, { from: b.window.from, to: until }, b.next_filters, t, sql);
			return `SELECT DISTINCT a.key FROM ${first} a
        JOIN ${then} z ON z.key = a.key AND z.ts > a.ts AND z.ts <= a.ts + INTERVAL '${Math.trunc(b.within_seconds)} seconds'`;
		}
		case "stopped": {
			const full = eventRows(b.event, b.window, b.filters, t, sql);
			const recent = eventRows(b.event, b.recent, b.filters, t, sql);
			return `SELECT DISTINCT r.key FROM ${full} r
        WHERE ${among("r.key", `SELECT q.key FROM ${recent} q`, true)}`;
		}
		case "restarted": {
			// One read of all history: done lately, done before `before` began, and not during it.
			const rows = eventRows(b.event, null, b.filters, t, sql);
			const inBefore = `r.ts >= ${at(b.before.from)} AND r.ts < ${at(b.before.to)}`;
			return `SELECT s.key FROM (
            SELECT r.key, min(r.ts) AS first,
                sum(CASE WHEN r.ts >= ${at(b.recent.from)} AND r.ts < ${at(b.recent.to)} THEN 1 ELSE 0 END) AS lately,
                sum(CASE WHEN ${inBefore} THEN 1 ELSE 0 END) AS before
            FROM ${rows} r
            GROUP BY r.key
        ) s
        WHERE s.lately > 0 AND s.first < ${at(b.recent.from)} AND s.before = 0`;
		}
		case "regularly": {
			const span = {
				from: new Date(Math.min(...b.periods.map((p) => p.from.getTime()))),
				to: new Date(Math.max(...b.periods.map((p) => p.to.getTime()))),
			};
			const rows = eventRows(b.event, span, b.filters, t, sql);
			const period = `CASE ${b.periods
				.map((p, i) => `WHEN r.ts >= ${at(p.from)} AND r.ts < ${at(p.to)} THEN ${i}`)
				.join(" ")} END`;
			return `SELECT g.key FROM (
            SELECT c.key, count(*) AS periods FROM (
                SELECT r.key, ${period} AS period, count(*) AS n FROM ${rows} r GROUP BY r.key, ${period}
            ) c
            WHERE c.period IS NOT NULL AND c.n ${COUNT_OPS[b.count.operator]} ${Math.trunc(b.count.value)}
            GROUP BY c.key
        ) g
        WHERE g.periods >= ${Math.trunc(b.min_periods)}`;
		}
	}
}

/** Whether a condition tree reads a person's revenue now, `$virt_revenue` or `$virt_mrr`. */
function readsRevenue(node: CohortNode): boolean {
	if ("any" in node) return node.any.some(readsRevenue);
	if ("all" in node) return node.all.some(readsRevenue);
	if ("person" in node) {
		return filterProperties(node.person).some(
			(property) => property.type === "person" && isVirtualRevenue(property.key),
		);
	}
	return false;
}

/** A condition tree, as a boolean over one person now, `pn`, their revenue as `revenue` where joined. */
function conditionSql(
	node: CohortNode,
	t: CohortTables,
	sql: (node: FilterNode, row: RowContext) => string,
	revenue?: RowContext["revenue"],
): string {
	if ("any" in node) {
		if (node.any.length === 0) return "FALSE";
		return `(${node.any.map((child) => conditionSql(child, t, sql, revenue)).join(" OR ")})`;
	}
	if ("all" in node) {
		if (node.all.length === 0) return "TRUE";
		return `(${node.all.map((child) => conditionSql(child, t, sql, revenue)).join(" AND ")})`;
	}
	if ("person" in node) {
		// Missing, or not comparable, is no match; then negated.
		const row: RowContext = {
			dialect: t.dialect,
			events: "pn.",
			current: "pn.properties",
			...(revenue ? { revenue } : {}),
		};
		const matched = `coalesce(${sql(node.person, row)}, FALSE)`;
		return node.negated ? `NOT ${matched}` : matched;
	}
	const inside =
		"cohort" in node ? membersSql(node.cohort, t, sql) : behaved(node.behaviour, t, sql);
	const outside = ("cohort" in node && node.not_in) !== node.negated;
	return among("pn.key", inside, outside);
}

/**
 * A person's revenue and MRR now, joined to people now as `__prv`: where the
 * project names revenue events every person has some, 0 where nothing of
 * theirs is revenue (`revenueDefault`).
 */
function revenueJoin(t: CohortTables): {
	join: string;
	revenue: NonNullable<RowContext["revenue"]>;
} {
	if (!t.revenue) {
		throw new Error("a condition on a person's revenue reads it: `BuildOptions.revenue`");
	}
	const fallback = revenueDefault(t.revenue);
	const value = (column: string) =>
		fallback === null ? `__prv.${column}` : `coalesce(__prv.${column}, ${fallback})`;
	return {
		join: `\n    LEFT JOIN (${personRevenueSql(t.revenue, t).sql}) __prv ON __prv.key = pn.key`,
		revenue: { revenue: value("revenue"), mrr: value("mrr") },
	};
}

/** The keys of a cohort's people now. */
export function membersSql(
	plan: CohortPlan,
	t: CohortTables,
	sql: (node: FilterNode, row: RowContext) => string,
): string {
	if ("behaved" in plan) return behaved(plan.behaved, t, sql);
	const members = `SELECT pn.key FROM ${personsNow(t)} pn`;
	if ("static" in plan) {
		if (plan.static.length === 0) return `${members} WHERE FALSE`;
		const keys = plan.static.map(literal).join(", ");
		return `${members}
    WHERE pn.is_deleted = false
      AND (pn.key IN (${keys})
        OR pn.key IN (SELECT o.person_key FROM ${overrides(t)} o WHERE o.from_person_key IN (${keys})))`;
	}
	if (readsRevenue(plan.conditions)) {
		const { join, revenue } = revenueJoin(t);
		return `${members}${join}
    WHERE pn.is_deleted = false AND ${conditionSql(plan.conditions, t, sql, revenue)}`;
	}
	return `${members}
    WHERE pn.is_deleted = false AND ${conditionSql(plan.conditions, t, sql)}`;
}

/**
 * A `cohort` filter, as a boolean over one row: the person it is, in the
 * cohort now or not.
 */
export function cohortFilterSql(
	filter: CohortFilter,
	row: RowContext,
	sql: (node: FilterNode, row: RowContext) => string,
): string {
	if (!row.person || !row.tables) {
		throw new Error("a cohort filter needs the person each row is, and the tables to read");
	}
	return among(row.person, membersSql(filter.plan, row.tables, sql), filter.not_in);
}

/**
 * What one reading of a filter's cohorts scans: the persons table once for
 * each cohort, `person_overrides` for each static cohort and each event read,
 * and the events each behavioural condition reads.
 */
export function cohortScans(plan: CohortPlan, t: CohortTables, read: CohortReads): Scan[] {
	// Who did something is read from the events alone.
	const scans: Scan[] =
		"behaved" in plan
			? []
			: [
					{
						table: "persons",
						columns: ["project_id", "id", "key", "properties", "is_deleted", "version"],
					},
				];
	const overridesScan: Scan = {
		table: "person_overrides",
		columns: ["project_id", "from_person_key", "person_key", "version"],
	};
	if ("static" in plan) {
		if (plan.static.length > 0) scans.push(overridesScan);
		return scans;
	}
	const events = (event: string | null, window: TimeWindow | null, filters?: FilterNode) => {
		scans.push(overridesScan, ...groupScans(groupTypesOf(filterProperties(filters))));
		const names = event === null ? (filters ? read.names(filters) : null) : [event];
		scans.push({
			table: "events",
			columns: [
				...new Set([
					"project_id",
					"__ingest_ts",
					"timestamp",
					"event",
					"person_key",
					...(filters ? read.columns(filters) : []),
				]),
			],
			...(window ? windowScanOf(window, t.lag, t.late) : {}),
			...(names ? { names } : {}),
		});
	};
	const behaviour = (b: Behaviour) => {
		switch (b.kind) {
			case "performed":
				events(b.event, b.window, b.filters);
				break;
			case "first_time":
				events(b.event, null, b.filters);
				break;
			case "sequence":
				events(b.event, b.window, b.filters);
				events(
					b.next,
					{ from: b.window.from, to: new Date(b.window.to.getTime() + b.within_seconds * 1000) },
					b.next_filters,
				);
				break;
			case "stopped":
				events(b.event, b.window, b.filters);
				events(b.event, b.recent, b.filters);
				break;
			case "restarted":
				events(b.event, null, b.filters);
				break;
			case "regularly":
				events(
					b.event,
					{
						from: new Date(Math.min(...b.periods.map((p) => p.from.getTime()))),
						to: new Date(Math.max(...b.periods.map((p) => p.to.getTime()))),
					},
					b.filters,
				);
				break;
		}
	};
	const walk = (node: CohortNode) => {
		if ("any" in node) node.any.forEach(walk);
		else if ("all" in node) node.all.forEach(walk);
		else if ("cohort" in node) scans.push(...cohortScans(node.cohort, t, read));
		else if ("behaviour" in node) behaviour(node.behaviour);
	};
	if ("behaved" in plan) behaviour(plan.behaved);
	else walk(plan.conditions);
	// A person's revenue now: what it reads, once for each reading of the people.
	if ("conditions" in plan && readsRevenue(plan.conditions) && t.revenue) {
		scans.push(...personRevenueSql(t.revenue, t).scans);
	}
	return scans;
}
