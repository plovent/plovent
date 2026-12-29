/**
 * Funnel correlation, PostHog's (API.md §5.33): which events, event
 * property values, and person or group property values go with converting
 * through a funnel, by odds ratio. Ported from PostHog's
 * `FunnelCorrelationQueryRunner`
 * (`products/product_analytics/backend/hogql_queries/funnels/
 * funnel_correlation_query_runner.py`, MIT, (c) PostHog Inc.) at
 * `938cae8f0d`.
 *
 * ## Who is counted, and over what
 *
 * Everyone who entered the funnel, once, at their counted attempt
 * (`funnelPeople`): converted, at its last step, or dropped. Each has a
 * stretch, as PostHog's `_get_events_join_query` has it: a converter's from
 * their counted attempt's step 1 to its last step, both left out; anyone
 * else's from their step 1 to a conversion window after it, past the step
 * they stopped at too. Only events in the funnel's window count.
 *
 * - `events`: each event the actor did in their stretch, but those a step
 *   can be (an event's name, or every name its action's steps name, as
 *   `_get_funnel_step_names`) and those excluded. No filter applies: not the
 *   funnel's, its test accounts or its days of the week.
 * - `event_properties`: each property value of the listed events in the
 *   stretch, the JSON's keys and the promoted columns', null values out;
 *   an `$autocapture` event is one pair, its `$event_type` and its element
 *   chain, as PostHog's.
 * - `properties`: a person's or a group's properties as they are now: the
 *   named ones, null where the profile has none, or every one it has.
 *
 * Per candidate, the distinct actors of each side who had it, each as many
 * as they stand for in a weighted project (`common.ts`'s `weight`); with the
 * totals, PostHog's odds ratio with a prior of one in each cell; those held
 * by fewer than PostHog's minimum left out; the ten highest ratios and the
 * ten lowest, ties by event, property, value.
 *
 * ## In one query
 *
 * Basin SQL evaluates a CTE at each reference (`common.ts`, `sideScans`), so
 * the funnel is referenced once: its actors carry the totals as window sums,
 * and an actor with no candidate is still a row, a null one, which carries
 * them when no candidate is left. At most 21 rows come back.
 *
 * Where this differs from PostHog's, on purpose (API.md §5.33): every
 * candidate is ranked, where PostHog's query keeps an arbitrary 100; a
 * funnel with optional steps answers; an OR step's children are left out
 * by name, where PostHog refuses; times are instants in `[from, to)`; a
 * named property's missing value is null; only `$autocapture` is read as
 * chains; rows are fields; ties are ordered; the totals are everyone who
 * entered, and are answered.
 */

import { COLUMN_PROPERTIES, PROMOTED_PROPERTIES } from "@plovent/schema";
import { type ActorRows, matchedColumns, MATCHED_SELECT } from "./actors.ts";
import {
	built,
	personsNowCte,
	projectWhere,
	sideScans,
	unique,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { type Dialect, literal } from "./dialect.ts";
import type { FilterNode } from "./filters.ts";
import { type FunnelPeople, funnelPeople, type FunnelQuery } from "./funnels.ts";
import { groupScans } from "./groups.ts";
import type { BuildOptions, QueryPlan, Scan } from "./types.ts";

/** What is correlated: PostHog's `funnelCorrelationType`, `event_with_properties` as `event_properties`. */
export type CorrelationKind = "events" | "event_properties" | "properties";

export interface CorrelationQuery {
	/** The funnel: who entered, and who converted. Its breakdown and view are set aside. */
	funnel: FunnelQuery;
	correlate: CorrelationKind;
	/** `event_properties`: the events whose property values are candidates. */
	events?: readonly string[];
	/** `properties`: the names, or every one a profile has. */
	properties?: readonly string[] | "all";
	/** Left out: events' names for `events`; property keys otherwise. */
	exclude?: readonly string[];
	/**
	 * PostHog's `MIN_PERSON_COUNT` and `MIN_PERSON_PERCENTAGE`, `SIGNIFICANCE`
	 * unless said: its own tests change them.
	 */
	significance?: Significance;
}

/** A candidate is left out when fewer than the lesser of `count` and `share` of everyone had it. */
export interface Significance {
	count: number;
	share: number;
}

/** PostHog's `MIN_PERSON_COUNT` and `MIN_PERSON_PERCENTAGE`. */
export const SIGNIFICANCE: Significance = { count: 25, share: 0.02 };

/** PostHog's `PRIOR_COUNT`: one in each cell of the table. */
const PRIOR = 1;

/** How many of each type an answer lists, as PostHog's. */
export const EACH_WAY = 10;

/** PostHog's `$autocapture`, read as its element chain. */
export const AUTOCAPTURE = "$autocapture";

/**
 * PostHog's `get_entity_odds_ratio`: the odds of converting with the
 * candidate over the odds without it, a prior of one in each cell.
 * `converted` and `dropped` are the candidate's; `won` and `lost` the totals.
 */
export function oddsRatio(converted: number, dropped: number, won: number, lost: number): number {
	return (
		((converted + PRIOR) * (lost - dropped + PRIOR)) /
		((won - converted + PRIOR) * (dropped + PRIOR))
	);
}

/**
 * PostHog's `are_results_insignificant`: held by fewer than the lesser of
 * `count` actors and `share` of everyone.
 */
export function insignificant(
	converted: number,
	dropped: number,
	won: number,
	lost: number,
	significance: Significance = SIGNIFICANCE,
): boolean {
	return converted + dropped < Math.min(significance.count, significance.share * (won + lost));
}

/**
 * PostHog's skew: one side more than ten times the other, which it warns of.
 * No one on a side is skewed too, where PostHog answers nothing.
 */
export function skewed(won: number, lost: number): boolean {
	return won === 0 || lost === 0 || won / lost > 10 || lost / won > 10;
}

/**
 * The event names a funnel's steps can be, as PostHog's
 * `_get_funnel_step_names`: a step's event, or every name its action's steps
 * give; an OR step's every child's. A step of any event gives none.
 */
export function stepNames(funnel: FunnelQuery): string[] {
	const names = new Set<string>();
	const walk = (node: FilterNode | undefined) => {
		if (!node) return;
		if ("any" in node) node.any.forEach(walk);
		else if ("all" in node) node.all.forEach(walk);
		else if (node.type === "action") {
			for (const step of node.action.steps) if (step.event) names.add(step.event);
		}
	};
	for (const step of funnel.steps) {
		if (step.event !== null) names.add(step.event);
		else walk(step.filters);
	}
	return [...names].sort();
}

/** `AND <column> NOT IN (…)`, or nothing for an empty list. */
function notIn(column: string, names: readonly string[]): string {
	return names.length ? `\n      AND ${column} NOT IN (${names.map(literal).join(", ")})` : "";
}

/** The properties ingest promotes to columns, each by its column: an event property's value is read there. */
const PROMOTED = Object.entries(PROMOTED_PROPERTIES);

/** The events columns promoted properties are read from. */
const PROMOTED_COLUMNS = unique(PROMOTED.map(([, column]) => column));

/** Keys never candidates: `$groups` and the element forms, read only by SQL (API.md §5.2). */
const NEVER = Object.keys(COLUMN_PROPERTIES);

/** Text in order, nulls last: the tie order, the same in both engines. */
const nullsLast = (column: string) => `CASE WHEN ${column} IS NULL THEN 1 ELSE 0 END, ${column}`;

/** What a plan or an actors' list is built from: the funnel's people, and its actors with their stretches. */
interface Correlated {
	people: FunnelPeople;
	ctes: string[];
	scans: Scan[];
	dialect: Dialect;
}

/**
 * The funnel's actors who entered: `actors (actor, won, w, since, until,
 * won_all, all_n)`, each converter's stretch from their step 1 to their
 * last step, anyone else's to a conversion window after their step 1;
 * `won_all` and `all_n` the totals, on every row. Each actor counts as many
 * as they stand for, `w` (`common.ts`'s `weight`): a person kept whole of
 * `n` is `n` people with the same stretch and the same candidates; a group,
 * once.
 */
function correlated(query: CorrelationQuery, given: BuildOptions, matchEntry = false): Correlated {
	const people = funnelPeople(query.funnel, given, matchEntry);
	const { dialect } = built(given);
	const n = query.funnel.steps.length;
	const won = people.reached(n);
	const ctes = [
		...people.ctes,
		`actors AS (
    SELECT person AS actor, CASE WHEN ${won} THEN 1 ELSE 0 END AS won, w, t1 AS since${matchEntry ? ", mk" : ""},
        CASE WHEN ${won} THEN t${n} ELSE t1 + INTERVAL '${people.seconds} seconds' END AS until,
        sum(CASE WHEN ${won} THEN w ELSE 0 END) OVER () AS won_all, sum(w) OVER () AS all_n
    FROM people
    WHERE ${people.reached(1)}
)`,
	];
	return { people, ctes, scans: [...people.scans], dialect };
}

/**
 * The events of the window an actor's stretch can hold, as `seen (actor,
 * ts, name, k, v)`: their actor as the funnel takes it, never a step's
 * event. For `events`, `k` and `v` are null; for `event_properties`, a row
 * a property value of the listed events, or an `$autocapture`'s type and
 * chain. `exclude` leaves out events, or keys; an actors' list reads them
 * all, as PostHog's.
 */
function seenCte(
	query: CorrelationQuery,
	c: Correlated,
	given: BuildOptions,
	only: { event?: string; exclude: boolean; matched?: boolean },
): string {
	const b = built(given);
	const { catalog, dialect, lag, late } = b;
	const { people } = c;
	const steps = stepNames(query.funnel);
	const join = people.person
		? "\n    LEFT JOIN overrides ov ON e.person_key = ov.from_person_key"
		: "";
	const where = windowSql(people.window, b, "e.");
	const excluded = only.exclude ? (query.exclude ?? []) : [];
	const columns = new Set([
		"project_id",
		"person_key",
		"timestamp",
		"event",
		"__ingest_ts",
		...people.columns,
	]);
	const select = only.matched ? matchedColumns(columns) : "";
	const matches = only.matched ? MATCHED_SELECT.map(({ as }) => `, ${as}`).join("") : "";
	const scan = (more: readonly string[], names?: readonly string[]): Scan => ({
		table: "events",
		columns: unique([...columns, ...more]),
		...windowScanOf(people.window, lag, late),
		...(names ? { names } : {}),
	});
	if (query.correlate === "events") {
		c.scans.push(
			scan([], only.event === undefined ? undefined : [only.event]),
			...sideScans(people.person ? 1 : 0, 0, people.since),
		);
		const one = only.event === undefined ? "" : `\n      AND e.event = ${literal(only.event)}`;
		return `seen AS (
    SELECT ${people.actor} AS actor, e.timestamp AS ts, e.event AS name${select},
        CAST(NULL AS VARCHAR) AS k, CAST(NULL AS VARCHAR) AS v
    FROM ${catalog.events} e${join}
    WHERE ${where}${notIn("e.event", steps)}${notIn("e.event", excluded)}${one}
)`;
	}
	// The listed events a step cannot be; one, for an actors' list.
	const listed = (only.event === undefined ? unique(query.events ?? []) : [only.event]).filter(
		(name) => !steps.includes(name),
	);
	const chains = listed.includes(AUTOCAPTURE);
	c.scans.push(
		scan(["properties", ...PROMOTED_COLUMNS, ...(chains ? ["elements_chain"] : [])], listed),
		...sideScans(people.person ? 1 : 0, 0, people.since),
	);
	// Each event's properties a document at a time (`jsonParts`), so a key past
	// Basin SQL's cap on JSON is read too; and a null one, its promoted columns'
	// keys. An `$autocapture`, the null one alone, for its type and chain.
	const nothing = dialect.array("CAST(NULL AS VARCHAR)");
	const documents = `array_concat(${nothing}, ${dialect.jsonParts("e.properties")})`;
	const parts = chains
		? `CASE WHEN e.event = ${literal(AUTOCAPTURE)} THEN ${nothing} ELSE ${documents} END`
		: documents;
	const promoted = dialect.array(...PROMOTED.map(([key]) => literal(key)));
	const keys = `CASE WHEN part IS NULL THEN ${chains ? `CASE WHEN name = ${literal(AUTOCAPTURE)} THEN ${nothing} ELSE ${promoted} END` : promoted} ELSE ${dialect.jsonPartKeys("part")} END`;
	const value = `CASE k ${PROMOTED.map(([key, column]) => `WHEN ${literal(key)} THEN ${column}`).join(" ")} ELSE ${dialect.jsonText("part", "k")} END`;
	const chain = (then: string, otherwise: string) =>
		chains
			? `CASE WHEN name = ${literal(AUTOCAPTURE)} THEN ${then} ELSE ${otherwise} END`
			: otherwise;
	// A listed event that is none: no row can be one.
	const named = listed.length ? `e.event IN (${listed.map(literal).join(", ")})` : "FALSE";
	const carried = [...PROMOTED_COLUMNS, ...(chains ? ["elements_chain", "properties"] : [])];
	return `seen AS (
    SELECT actor, ts, name${matches}, k, v FROM (
        SELECT actor, ts, name${matches},
            ${chain(dialect.jsonText("properties", literal("$event_type")), "k")} AS k,
            ${chain("elements_chain", value)} AS v,
            ${chains ? `CASE WHEN name = ${literal(AUTOCAPTURE)} THEN 1 ELSE 0 END` : "0"} AS chain
        FROM (
            SELECT actor, ts, name${matches}, part, ${carried.join(", ")}, unnest(${keys}) AS k
            FROM (
                SELECT ${people.actor} AS actor, e.timestamp AS ts, e.event AS name${select},
                    ${carried.map((column) => `e.${column} AS ${column}`).join(", ")},
                    unnest(${parts}) AS part
                FROM ${catalog.events} e${join}
                WHERE ${where.replaceAll("\n      ", "\n                  ")}
                  AND ${named}
            ) parted
        ) x
    ) y
    WHERE chain = 1 OR (v IS NOT NULL${notIn("k", NEVER)}${notIn("k", excluded)})
)`;
}

/**
 * Profiles as they are now, by key, as `profiles (key, properties)`: a
 * person's latest version, or a group's of the funnel's type.
 */
function profilesCte(c: Correlated, given: BuildOptions): string {
	const b = built(given);
	const { catalog, dialect } = b;
	const { people } = c;
	if (people.group !== undefined) {
		c.scans.push(...groupScans([people.group]));
		return `profiles AS (
    SELECT group_key AS key, ${dialect.first("properties", "version DESC")} AS properties
    FROM ${catalog.groups}
    WHERE ${projectWhere(b.project)}
      AND group_type = ${literal(people.group)}
    GROUP BY group_key
)`;
	}
	c.scans.push(...sideScans(0, 1));
	// The funnel's own, where it read people now; or one of its own.
	const own = c.ctes.some((cte) => cte.startsWith("persons_now AS"));
	return own
		? "profiles AS (SELECT key, properties FROM persons_now)"
		: personsNowCte(b).replace("persons_now AS", "profiles AS");
}

/** A question's plan: the funnel, its actors' candidates counted, ranked, and cut to ten each way. */
export function correlationPlan(query: CorrelationQuery, given: BuildOptions): QueryPlan {
	check(query);
	const c = correlated(query, given);
	const { dialect } = c;
	const significance = query.significance ?? SIGNIFICANCE;
	const ctes = [...c.ctes];
	let candidate: string;
	if (query.correlate === "properties") {
		ctes.push(profilesCte(c, given));
		const names = query.properties === "all" ? null : unique(query.properties ?? []);
		// A null key first, for every actor: what carries the totals.
		const nothing = dialect.array("CAST(NULL AS VARCHAR)");
		// A named property read by its name, so a profile past Basin SQL's cap on
		// JSON is read too; every one a profile has, a document at a time.
		const value = !names
			? `CASE WHEN k IS NOT NULL THEN ${dialect.jsonText("properties", "k")} END`
			: names.length === 0
				? "CAST(NULL AS VARCHAR)"
				: `CASE k ${names.map((name) => `WHEN ${literal(name)} THEN ${dialect.jsonText("properties", literal(name))}`).join(" ")} END`;
		// A named property counts without a value too; every one a profile has, with one.
		const exclude = query.exclude ?? [];
		const keep = [
			...(names ? [] : ["v IS NOT NULL"]),
			...(exclude.length ? [`k NOT IN (${exclude.map(literal).join(", ")})`] : []),
		];
		ctes.push(
			`profiled AS (
    SELECT a.actor, a.won, a.w, a.won_all, a.all_n, pr.properties
    FROM actors a
    LEFT JOIN profiles pr ON pr.key = a.actor
)`,
			...(names
				? [
						`keyed AS (SELECT actor, won, w, won_all, all_n, properties, unnest(${dialect.array("CAST(NULL AS VARCHAR)", ...names.map(literal))}) AS k FROM profiled)`,
					]
				: [
						`parted AS (SELECT actor, won, w, won_all, all_n, unnest(array_concat(${nothing}, ${dialect.jsonParts("properties")})) AS part FROM profiled)`,
						`keyed AS (SELECT actor, won, w, won_all, all_n, part AS properties, unnest(${dialect.jsonPartKeys("part")}) AS k FROM parted)`,
					]),
			`pairs AS (
    SELECT actor, won, w, won_all, all_n, CAST(NULL AS VARCHAR) AS name, k, v FROM (
        SELECT actor, won, w, won_all, all_n, k, ${value} AS v
        FROM keyed
    ) x${keep.length ? `\n    WHERE k IS NULL OR (${keep.join(" AND ")})` : ""}
)`,
		);
		candidate = "k IS NOT NULL";
	} else {
		ctes.push(seenCte(query, c, given, { exclude: true }));
		ctes.push(`pairs AS (
    SELECT a.actor, a.won, a.w, a.won_all, a.all_n, s.name, s.k, s.v
    FROM actors a
    LEFT JOIN seen s ON s.actor = a.actor AND s.ts > a.since AND s.ts < a.until
    GROUP BY a.actor, a.won, a.w, a.won_all, a.all_n, s.name, s.k, s.v
)`);
		candidate = "name IS NOT NULL";
	}
	// PostHog's event properties keep only what more than two had: its query's `HAVING`.
	const more = query.correlate === "event_properties" ? " AND converted + dropped > 2" : "";
	const ties = [nullsLast("name"), nullsLast("k"), nullsLast("v")].join(", ");
	const ratio = `CAST((converted + ${PRIOR}) * (all_n - won_all - dropped + ${PRIOR}) AS DOUBLE) / CAST((won_all - converted + ${PRIOR}) * (dropped + ${PRIOR}) AS DOUBLE)`;
	const least = `least(CAST(${significance.count} AS DOUBLE), CAST(${significance.share} AS DOUBLE) * CAST(all_n AS DOUBLE))`;
	ctes.push(
		`counted AS (
    SELECT name, k, v, sum(won * w) AS converted, sum(w) - sum(won * w) AS dropped,
        max(won_all) AS won_all, max(all_n) AS all_n
    FROM pairs
    GROUP BY name, k, v
)`,
		`graded AS (
    SELECT *, ${ratio} AS odds_ratio,
        CASE WHEN ${candidate} AND CAST(converted + dropped AS DOUBLE) >= ${least}${more} THEN 1 ELSE 0 END AS kept
    FROM counted
)`,
		`ranked AS (
    SELECT *,
        row_number() OVER (PARTITION BY kept, success ORDER BY CASE WHEN success = 1 THEN -odds_ratio ELSE odds_ratio END, ${ties}) AS rank,
        row_number() OVER (ORDER BY kept DESC, ${ties}) AS carrier
    FROM (SELECT *, CASE WHEN odds_ratio > 1 THEN 1 ELSE 0 END AS success FROM graded) g
)`,
	);
	const sql = `WITH ${ctes.join(",\n")}
SELECT name, k, v, converted, dropped, won_all, all_n, odds_ratio, success, rank,
    CASE WHEN kept = 1 AND rank <= ${EACH_WAY} THEN 1 ELSE 0 END AS listed
FROM ranked
WHERE (kept = 1 AND rank <= ${EACH_WAY}) OR carrier = 1`;
	const { people } = c;
	return {
		sql,
		reads: unique(
			c.scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns),
		),
		tables: unique(c.scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: people.derived ? "rollup" : "raw",
		funnelStage: c.people.funnelStage,
		scans: c.scans,
		...(people.derived ? { derived: [people.derived] } : {}),
	};
}

/** The question's own errors, as the API words them before asking (`question.ts`). */
function check(query: CorrelationQuery): void {
	if (query.correlate === "event_properties" && !query.events?.length)
		throw new Error(
			"Event Property Correlation expects atleast one event name to run correlation on",
		);
	if (query.correlate === "properties") {
		if (query.properties !== "all" && !query.properties?.length)
			throw new Error("Property Correlation expects atleast one Property to run correlation on");
		if (query.funnel.aggregation_sql && !query.funnel.aggregation)
			throw new Error("An expression's values have no properties to correlate");
	}
}

/** One of the answer's rows. */
export interface Correlation {
	type: "success" | "failure";
	/** `events` and `event_properties`: the event. */
	event?: string;
	/** `event_properties` and `properties`: the property and its value, null without one. */
	property?: string;
	value?: string | null;
	/** An `$autocapture`'s: its `$event_type` and its element chain, each null without one. */
	event_type?: string | null;
	elements_chain?: string | null;
	/** The actors who had it, converted and not. */
	converted: number;
	dropped: number;
	odds_ratio: number;
}

/** The answer: the totals, whether they are skewed, and the rows, successes first. */
export interface CorrelationAnswer {
	/** Everyone who entered: converted, and not. */
	converted: number;
	dropped: number;
	skewed: boolean;
	correlations: Correlation[];
}

const text = (value: unknown) => (value === null || value === undefined ? null : String(value));

/**
 * The plan's rows, as the answer: the totals from any row; each listed row
 * as the SQL ranked it, successes first, its ratio from its counts as
 * PostHog's arithmetic has it; nothing where a side is empty, as PostHog
 * answers nothing.
 */
export function readCorrelation(
	query: CorrelationQuery,
	rows: ReadonlyArray<Record<string, unknown>>,
): CorrelationAnswer {
	const first = rows[0];
	const won = first ? Number(first.won_all) : 0;
	const lost = first ? Number(first.all_n) - won : 0;
	if (won === 0 || lost === 0)
		return { converted: won, dropped: lost, skewed: true, correlations: [] };
	const listed = rows
		.filter((row) => Number(row.listed) === 1)
		.sort((a, b) => Number(b.success) - Number(a.success) || Number(a.rank) - Number(b.rank));
	const correlations = listed.map((row): Correlation => {
		const converted = Number(row.converted);
		const dropped = Number(row.dropped);
		const odds_ratio = oddsRatio(converted, dropped, won, lost);
		const type = Number(row.success) === 1 ? "success" : "failure";
		const counts = { converted, dropped, odds_ratio };
		const name = text(row.name) as string;
		if (query.correlate === "events") return { type, event: name, ...counts };
		if (query.correlate === "properties")
			return { type, property: text(row.k) as string, value: text(row.v), ...counts };
		if (name === AUTOCAPTURE)
			return { type, event: name, event_type: text(row.k), elements_chain: text(row.v), ...counts };
		return { type, event: name, property: text(row.k) as string, value: text(row.v), ...counts };
	});
	return { converted: won, dropped: lost, skewed: skewed(won, lost), correlations };
}

/**
 * Who one of the answer's numbers counts: `row`, one of its rows by its
 * fields, or without it everyone who entered; `converted`, those who did, or
 * not, or both. As PostHog's `FunnelCorrelationActorsQuery`, read as the count
 * reads it.
 */
export interface CorrelationCell {
	/** Match the events behind this row, or the counted entry for totals and profiles. */
	matched?: boolean;
	row?: {
		event?: string;
		property?: string;
		value?: string | null;
		event_type?: string | null;
		elements_chain?: string | null;
	};
	converted?: boolean;
}

/**
 * The rows of a correlation's number, `(actor, ts)`: for an event's or an
 * event property's, each of the actor's events it counts, in their stretch;
 * for a property's and the totals, one row an actor, at their step 1, as a
 * funnel lists each actor once.
 */
export function correlationActorRows(
	query: CorrelationQuery,
	cell: CorrelationCell,
	given: BuildOptions,
): ActorRows {
	check(query);
	const matched = !cell.matched
		? undefined
		: cell.row && query.correlate !== "properties"
			? "events"
			: "actor";
	const c = correlated(query, given, matched === "actor");
	const ctes = [...c.ctes];
	const where: string[] = [];
	if (cell.converted !== undefined) where.push(`a.won = ${cell.converted ? 1 : 0}`);
	const row = cell.row;
	let sql: string;
	const entry = `SELECT a.actor, a.since AS ts${matched === "actor" ? ", a.mk" : ""} FROM actors a`;
	if (!row) {
		sql = entry;
	} else if (query.correlate === "properties") {
		ctes.push(profilesCte(c, given));
		const value = c.dialect.jsonText("pr.properties", literal(row.property ?? ""));
		where.push(
			row.value === null || row.value === undefined
				? `${value} IS NULL`
				: `${value} = ${literal(row.value)}`,
		);
		sql = `${entry} LEFT JOIN profiles pr ON pr.key = a.actor`;
	} else {
		ctes.push(
			seenCte(query, c, given, { event: row.event ?? "", exclude: false, matched: cell.matched }),
		);
		const same = (column: string, value: string | null | undefined) =>
			value === null || value === undefined
				? `s.${column} IS NULL`
				: `s.${column} = ${literal(value)}`;
		if (query.correlate === "event_properties") {
			if (row.event === AUTOCAPTURE)
				where.push(same("k", row.event_type), same("v", row.elements_chain));
			else where.push(same("k", row.property), same("v", row.value));
		}
		sql = `SELECT a.actor, s.ts${matched ? ", s.msid, s.meid, s.mwid" : ""} FROM actors a JOIN seen s ON s.actor = a.actor AND s.ts > a.since AND s.ts < a.until`;
	}
	if (where.length) sql += `\nWHERE ${where.join(" AND ")}`;
	const { people } = c;
	// A session's actors list its person: the least of its events'.
	const sessions = people.by === "session";
	return {
		ctes,
		...(matched ? { matched } : {}),
		sql: sessions
			? `SELECT r.*, sp.ap AS person FROM (${sql}) r LEFT JOIN (SELECT person, min(ap) AS ap FROM ev GROUP BY person) sp ON sp.person = r.actor`
			: sql,
		funnelStage: c.people.funnelStage,
		scans: [...c.scans, ...(sessions ? [people.events] : [])],
		...(people.group === undefined ? {} : { group: people.group }),
		...(people.by ? { by: people.by } : {}),
	};
}
