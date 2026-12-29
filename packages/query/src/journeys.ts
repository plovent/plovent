/**
 * Journeys (API.md §5.11): PostHog's newer paths, its `PathsV2Query`, as its
 * runner builds them (`products/product_analytics/backend/hogql_queries/paths_v2/`
 * at `6e7cc9f`), as SQL. The paths question's default; PostHog's first paths
 * are `paths.ts`'s.
 *
 * - **A path item** is an event of one of the step sources and, for a source
 *   with a naming property, that property's value as text, cleaned by the
 *   path cleaning rules in order: `(event, label)`, the label `''` where the
 *   property is missing, and `''` for a source without one.
 * - **Each person's events**, of the sources and the window and not of an
 *   excluded item, in time order, split into journeys wherever more than the
 *   gap passes between two: exactly the gap keeps them together. An
 *   immediate repeat of an item is one step, unless asked.
 * - **Anchored**, one sequence a person: from their first time at the anchor
 *   item, up to the conversion window on; or, an end anchor, up to their last
 *   time there, the window before it, read backward from it.
 * - **The grid**: each journey's first `max_steps` items; at each step, how
 *   many people had an item there, the commonest `max_rows_per_step` named
 *   and the rest one "other" row, each person once, as many as they stand
 *   for in a weighted project (`common.ts`'s `weight`); the edges between
 *   adjacent steps, their ends "other" where those are; and how many people's
 *   journeys end there. Open, each named edge also has its count at any step
 *   of a whole journey; anchored, each displayed chain from the anchor its
 *   count.
 *
 * PostHog builds each journey as an array and cuts it with lambdas, which
 * Basin SQL lacks; window functions over each person say the same of each
 * step. Events at one instant are ordered by id, where PostHog's order is
 * whichever its arrays met them in.
 */

import { type ActorRows, matchedColumns, MATCHED_SELECT } from "./actors.ts";
import { quantizeWindow } from "./catalog.ts";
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
import { literal } from "./dialect.ts";
import {
	filterColumns,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	propertyColumns,
	propertyText,
	type RowContext,
} from "./filters.ts";
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import type { PathCleaning } from "./paths.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

/** What makes a path item: an event, and the property that names its items. */
export interface StepSource {
	event: string;
	naming_property?: string;
}

/** A path item: its event, and its label, null for a source without a naming property. */
export interface JourneyItem {
	event: string;
	label: string | null;
}

export type JourneyUnit = "second" | "minute" | "hour" | "day" | "week" | "month";

/** Seconds in a unit, as PostHog's funnels realize a window: a month 31 days, never a calendar's. */
export const JOURNEY_UNIT_SECONDS: Readonly<Record<JourneyUnit, number>> = {
	second: 1,
	minute: 60,
	hour: 3600,
	day: 86_400,
	week: 604_800,
	month: 2_678_400,
};

/** PostHog's `CONVERSION_WINDOW_INTERVAL_BOUNDS`: a gap's or a window's least and most, by unit. */
export const JOURNEY_BOUNDS: Readonly<Record<JourneyUnit, readonly [number, number]>> = {
	second: [1, 3600],
	minute: [1, 1440],
	hour: [1, 24],
	day: [1, 365],
	week: [1, 53],
	month: [1, 12],
};

/** PostHog's defaults (`path_item.py`): five steps, three rows, 30 minutes, page views by path. */
export const JOURNEYS_DEFAULTS = {
	max_steps: 5,
	max_rows_per_step: 3,
	gap: { value: 30, unit: "minute" as JourneyUnit },
	collapse_repeats: true,
	conversion_window: { value: 30, unit: "minute" as JourneyUnit },
	sources: [{ event: "$pageview", naming_property: "$pathname" }] as readonly StepSource[],
} as const;

/** The "other" row's event: PostHog's `PATHS_V2_OTHER`, never a real event's name. */
export const JOURNEY_OTHER = "$$__posthog_other__$$";

/** PostHog's `MAX_PREFIX_ROWS`: the anchored chains counted, commonest first. */
export const MAX_PREFIX_ROWS = 10_000;

export interface JourneysQuery {
	window: TimeWindow;
	sources: readonly StepSource[];
	max_steps: number;
	max_rows_per_step: number;
	/** The inactivity gap that splits journeys, in seconds. */
	gap_s: number;
	collapse_repeats: boolean;
	anchor?: { type: "start" | "end"; item: JourneyItem };
	/** Anchored, the conversion window, in seconds. */
	window_s: number;
	excluded?: readonly JourneyItem[];
	/** The project's path cleaning rules, where asked, then the question's own. */
	cleaning?: readonly PathCleaning[];
	filters?: FilterNode;
	person_properties?: "at_event" | "current";
}

/** An item's label as its identity has it: `''` for none. */
const labelOf = (item: JourneyItem) => item.label ?? "";

/** An item of a source, its label as the source reads it: `''` where it names none. */
export function itemOf(sources: readonly StepSource[], item: JourneyItem): JourneyItem {
	const source = sources.find((one) => one.event === item.event);
	return {
		event: item.event,
		label: source && source.naming_property === undefined ? null : item.label,
	};
}

/** `(event, label)` columns equal to an item's. */
function itemIs(event: string, label: string, item: JourneyItem): string {
	return `(${event} = ${literal(item.event)} AND ${label} = ${literal(labelOf(item))})`;
}

/** The SQL every reading of the journeys shares, ending in `jpos`, and what it reads. */
interface Journeyed {
	ctes: string[];
	scans: Scan[];
	b: Built;
	query: JourneysQuery;
	/** The order a journey reads in: by time, backward for an end anchor. */
	order: string;
}

// Each node carries its own event. Edges use the next event in journey
// order, including when an end anchor makes that order run backwards.
const matchFields = ", msid, meid, mwid";
const nextFields = ", nmsid AS msid, nmeid AS meid, nmwid AS mwid";

function journeyed(input: JourneysQuery, given: BuildOptions, matched = false): Journeyed {
	// Rounded down to the roll interval, so the same question is the same SQL.
	const query: JourneysQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b = built(given);
	const { catalog, dialect, lag } = b;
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
	const columns = new Set<string>([
		"project_id",
		"__ingest_ts",
		"timestamp",
		"person_key",
		"event",
		"event_id",
		"sample_interval",
	]);

	// The label: the naming property's text, cleaned in order; '' where there is none.
	const named = query.sources.filter((source) => source.naming_property !== undefined);
	let label = "''";
	if (named.length > 0) {
		const cases = named.map((source) => {
			const property = { type: "event" as const, key: source.naming_property as string };
			for (const column of propertyColumns(property, row)) columns.add(column);
			return `WHEN e.event = ${literal(source.event)} THEN ${propertyText(property, row)}`;
		});
		let raw = `CASE ${cases.join(" ")} END`;
		for (const cleaning of query.cleaning ?? []) {
			raw = dialect.replaceAll(raw, cleaning.regex, cleaning.alias);
		}
		label = `coalesce(${raw}, '')`;
	}
	const where = [
		windowSql(query.window, b, "e."),
		`e.event IN (${query.sources.map((source) => literal(source.event)).join(", ")})`,
		// No one's events (`personOf`) make no journey: each was kept on its own.
		someone("e"),
	];
	if (query.filters) {
		where.push(filterSql(query.filters, row));
		for (const column of filterColumns(query.filters, row)) columns.add(column);
	}
	const now = current && filterProperties(query.filters).some((p) => p.type === "person");
	const excluded = query.excluded ?? [];
	const anchor = query.anchor;
	// An event stored twice keeps its id, so its item breaks a tie the two can
	// still make: every read, and every copy of a person, in one order.
	const order =
		anchor?.type === "end" ? "ts DESC, id DESC, event DESC, label DESC" : "ts, id, event, label";
	const interval = (seconds: number) => `INTERVAL '${Math.round(seconds)} seconds'`;
	const fields = matched ? matchFields : "";
	const scanned = windowScanOf(query.window, lag, b.late);
	const since = overridesSince([{ table: "events", columns: [], ...scanned }]);
	const ctes = [
		overridesCte(b, since),
		...(now ? [personsNowCte(b)] : []),
		`jraw AS (
    SELECT ${PERSON} AS actor, e.timestamp AS ts, e.event_id AS id, e.event AS event, ${label} AS label, ${weight("e")} AS w${matched ? matchedColumns(columns) : ""}
    FROM ${catalog.events} e${personJoins(catalog, now)}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
    WHERE ${where.join("\n      AND ")}
)`,
		// An excluded item is out of the universe, as though its event were no source's.
		`jev AS (SELECT * FROM jraw${excluded.length ? ` WHERE NOT (${excluded.map((item) => itemIs("event", "label", item)).join(" OR ")})` : ""})`,
	];
	if (anchor) {
		const end = anchor.type === "end";
		ctes.push(
			`janchor AS (SELECT actor, ${end ? "max" : "min"}(ts) AS at FROM jev WHERE ${itemIs("event", "label", anchor.item)} GROUP BY actor)`,
			`jsrc AS (
    SELECT j.*
    FROM jev j JOIN janchor a ON a.actor = j.actor
    WHERE ${end ? `j.ts <= a.at AND j.ts >= a.at - ${interval(query.window_s)}` : `j.ts >= a.at AND j.ts <= a.at + ${interval(query.window_s)}`}
)`,
			// One sequence: every event is within the window of the anchor.
			"jsplit AS (SELECT *, 1 AS journey FROM jsrc)",
		);
	} else {
		ctes.push(
			"jgap AS (SELECT *, lag(ts) OVER (PARTITION BY actor ORDER BY ts, id, event, label) AS prev FROM jev)",
			`jsplit AS (
    SELECT actor, ts, id, event, label, w${fields},
        sum(CASE WHEN prev IS NULL OR ts > prev + ${interval(query.gap_s)} THEN 1 ELSE 0 END)
            OVER (PARTITION BY actor ORDER BY ts, id, event, label ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS journey
    FROM jgap
)`,
		);
	}
	const within = `PARTITION BY actor, journey ORDER BY ${order}`;
	if (query.collapse_repeats) {
		ctes.push(
			`jprev AS (SELECT *, lag(event) OVER (${within}) AS pe, lag(label) OVER (${within}) AS pl FROM jsplit)`,
			`jkept AS (SELECT actor, journey, ts, id, event, label, w${fields} FROM jprev WHERE pe IS NULL OR pe <> event OR pl <> label)`,
		);
	} else {
		ctes.push("jkept AS (SELECT * FROM jsplit)");
	}
	ctes.push(`jpos AS (
    SELECT actor, journey, ts, id, event, label, w${fields},
        row_number() OVER (${within}) AS pos,
        count(*) OVER (PARTITION BY actor, journey) AS len,
        lead(event) OVER (${within}) AS nevent,
        lead(label) OVER (${within}) AS nlabel,
        lead(ts) OVER (${within}) AS nts${matched ? MATCHED_SELECT.map(({ as }) => `, lead(${as}) OVER (${within}) AS n${as}`).join("") : ""}
    FROM jkept
)`);
	const scans: Scan[] = [
		{ table: "events", columns: unique(columns), ...scanned },
		...filterScans(query.filters, b),
		...groupScans(grouped, b),
		...sideScans(1, now ? 1 : 0, since),
	];
	return { ctes, scans, b, query, order };
}

/**
 * The people of `from`'s rows in each group of `by`, as `name`: each person
 * once, as many as they stand for, their least weight (`common.ts`'s
 * `weight`), so a person kept of `n` is `n` people at every step.
 */
function people(from: string, by: readonly string[], name: string, where?: string): string {
	const keys = by.join(", ");
	return `SELECT ${keys}, sum(w) AS ${name} FROM (
        SELECT ${keys}, actor, min(w) AS w FROM ${from}${where ? ` WHERE ${where}` : ""} GROUP BY ${keys}, actor
    ) a GROUP BY ${keys}`;
}

/** The grid's elements, each person's, and each mapped to the rows shown: `jel`, `jtop`, `jmap`. */
function gridCtes(j: Journeyed, matched = false): string[] {
	const fields = matched ? matchFields : "";
	const max = Math.trunc(j.query.max_steps);
	const other = literal(JOURNEY_OTHER);
	return [
		`jel AS (
    SELECT actor, w, 'node' AS kind, pos AS step, event, label, '' AS tevent, '' AS tlabel, ts${fields} FROM jpos WHERE pos <= ${max}
    UNION ALL
    SELECT actor, w, 'edge' AS kind, pos AS step, event, label, nevent AS tevent, nlabel AS tlabel, nts AS ts${matched ? nextFields : ""} FROM jpos WHERE nevent IS NOT NULL AND pos < ${max}
    UNION ALL
    SELECT actor, w, 'dropoff' AS kind, len AS step, '' AS event, '' AS label, '' AS tevent, '' AS tlabel, ts${fields} FROM jpos WHERE pos = len AND len <= ${max}
)`,
		`jcount AS (${people("jel", ["step", "event", "label"], "n", "kind = 'node'")})`,
		`jtop AS (
    SELECT step, event, label FROM (
        SELECT step, event, label, row_number() OVER (PARTITION BY step ORDER BY n DESC, event, label) AS r FROM jcount
    ) t
    WHERE r <= ${Math.trunc(j.query.max_rows_per_step)}
)`,
		`jmap AS (
    SELECT x.*,
        CASE WHEN x.kind = 'dropoff' OR s.step IS NOT NULL THEN x.event ELSE ${other} END AS sevent,
        CASE WHEN x.kind = 'dropoff' OR s.step IS NOT NULL THEN x.label ELSE '' END AS slabel,
        CASE WHEN x.kind <> 'edge' OR t.step IS NOT NULL THEN x.tevent ELSE ${other} END AS mevent,
        CASE WHEN x.kind <> 'edge' OR t.step IS NOT NULL THEN x.tlabel ELSE '' END AS mlabel
    FROM jel x
    LEFT JOIN jtop s ON x.kind <> 'dropoff' AND s.step = x.step AND s.event = x.event AND s.label = x.label
    LEFT JOIN jtop t ON x.kind = 'edge' AND t.step = x.step + 1 AND t.event = x.tevent AND t.label = x.tlabel
)`,
	];
}

function planOf(j: Journeyed, ctes: string[], select: string): QueryPlan {
	const { scans } = j;
	return {
		sql: `WITH ${ctes.join(",\n")}\n${select}`,
		reads: unique(scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/**
 * The grid: each element's people, `(kind, step, sevent, slabel, tevent,
 * tlabel, actors)`, a step 1-based, an edge's its source's; `readJourneys`
 * reads it.
 */
export function journeysQuery(input: JourneysQuery, given: BuildOptions): QueryPlan {
	const j = journeyed(input, given);
	return planOf(
		j,
		[...j.ctes, ...gridCtes(j)],
		`SELECT kind, step, sevent, slabel, mevent AS tevent, mlabel AS tlabel, actors
FROM (${people("jmap", ["kind", "step", "sevent", "slabel", "mevent", "mlabel"], "actors")}) g`,
	);
}

/**
 * Open, the people with each displayed named edge's two items adjacent
 * anywhere in a whole journey, the display's cut aside: PostHog's
 * `anyStepCount`, which the edge's funnel counts. Anchored, the chains from
 * the anchor, commonest first, each with its people: PostHog's prefixes,
 * `MAX_PREFIX_ROWS` of them, which `readJourneys` keeps to those displayed.
 */
export function journeysDetailQuery(input: JourneysQuery, given: BuildOptions): QueryPlan {
	const j = journeyed(input, given);
	const other = literal(JOURNEY_OTHER);
	if (!j.query.anchor) {
		return planOf(
			j,
			[
				...j.ctes,
				...gridCtes(j),
				`jshown AS (
    SELECT DISTINCT sevent, slabel, mevent, mlabel FROM jmap
    WHERE kind = 'edge' AND sevent <> ${other} AND mevent <> ${other}
)`,
			],
			`SELECT event, label, nevent AS tevent, nlabel AS tlabel, actors
FROM (${people(
				`(SELECT p.* FROM jpos p
    JOIN jshown s ON s.sevent = p.event AND s.slabel = p.label AND s.mevent = p.nevent AND s.mlabel = p.nlabel) x`,
				["event", "label", "nevent", "nlabel"],
				"actors",
			)}) g`,
		);
	}
	const max = Math.trunc(j.query.max_steps);
	const positions = Array.from({ length: max }, (_, i) => i + 1);
	const pivot = positions.map(
		(k) =>
			`max(CASE WHEN pos = ${k} THEN event END) AS e${k}, max(CASE WHEN pos = ${k} THEN label END) AS l${k}`,
	);
	const branches = positions.map((k) => {
		const kept = positions.flatMap((i) => (i <= k ? [`e${i}`, `l${i}`] : []));
		const blank = positions.flatMap((i) =>
			i <= k ? [] : [`CAST(NULL AS VARCHAR) AS e${i}`, `CAST(NULL AS VARCHAR) AS l${i}`],
		);
		// One row an actor: their people are their weights.
		return `SELECT ${k} AS len, ${[...kept, ...blank].join(", ")}, sum(w) AS actors FROM jseq WHERE e${k} IS NOT NULL GROUP BY ${kept.join(", ")}`;
	});
	const order = positions.flatMap((i) => [`e${i}`, `l${i}`]);
	return planOf(
		j,
		[
			...j.ctes,
			`jseq AS (SELECT actor, min(w) AS w, ${pivot.join(", ")} FROM jpos WHERE pos <= ${max} GROUP BY actor)`,
			`jprefix AS (\n    ${branches.join("\n    UNION ALL\n    ")}\n)`,
		],
		`SELECT * FROM jprefix
ORDER BY actors DESC, len, ${order.join(", ")}
LIMIT ${MAX_PREFIX_ROWS}`,
	);
}

export interface JourneyRow {
	item: JourneyItem;
	count: number;
}

export interface JourneyStep {
	/** 1-based. */
	step: number;
	/** The commonest items at the step, most people first. */
	rows: JourneyRow[];
	/** People at the step whose item is beyond the rows. */
	other_count: number;
	/** People whose journey ends at the step. */
	drop_off_count: number;
}

export interface JourneyEdge {
	/** Its source's step, 1-based; its target's is the next. */
	step: number;
	/** Null for its column's "other" row. */
	source: JourneyItem | null;
	target: JourneyItem | null;
	count: number;
	/** Open, between two named items: the people who took it at any step of a whole journey. */
	any_step_count: number | null;
}

export interface JourneyPrefix {
	items: JourneyItem[];
	count: number;
}

export interface Journeys {
	steps: JourneyStep[];
	edges: JourneyEdge[];
	/** Anchored: each displayed chain from the anchor, and its people. */
	prefixes: JourneyPrefix[];
}

/** Python's order of strings, which PostHog sorts its answer in: by code point. */
function compareText(a: string, b: string): number {
	const points = (text: string) => Array.from(text, (char) => char.codePointAt(0) ?? 0);
	const [x, y] = [points(a), points(b)];
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		const d = (x[i] as number) - (y[i] as number);
		if (d !== 0) return d;
	}
	return x.length - y.length;
}

/**
 * The grid, as PostHog's `_to_results` makes it: each step's rows most
 * people first, then by event and label; the edges by step, most people
 * first, then by their ends, "other" last; anchored, the chains whose every
 * item is a row shown at its step.
 */
export function readJourneys(
	query: Pick<JourneysQuery, "sources" | "anchor">,
	grid: ReadonlyArray<Record<string, unknown>>,
	detail: ReadonlyArray<Record<string, unknown>>,
): Journeys {
	const itemFrom = (event: unknown, label: unknown): JourneyItem | null =>
		String(event) === JOURNEY_OTHER
			? null
			: itemOf(query.sources, { event: String(event), label: String(label ?? "") });
	const steps = new Map<number, JourneyStep>();
	const stepAt = (step: number) => {
		const found = steps.get(step) ?? { step, rows: [], other_count: 0, drop_off_count: 0 };
		steps.set(step, found);
		return found;
	};
	const edges: JourneyEdge[] = [];
	for (const row of grid) {
		const step = Number(row.step);
		const count = Number(row.actors);
		if (row.kind === "dropoff") stepAt(step).drop_off_count = count;
		else if (row.kind === "node") {
			const item = itemFrom(row.sevent, row.slabel);
			if (item === null) stepAt(step).other_count = count;
			else stepAt(step).rows.push({ item, count });
		} else if (row.kind === "edge") {
			edges.push({
				step,
				source: itemFrom(row.sevent, row.slabel),
				target: itemFrom(row.tevent, row.tlabel),
				count,
				any_step_count: null,
			});
		}
	}
	const itemOrder = (a: JourneyItem | null, b: JourneyItem | null) =>
		a === null || b === null
			? (a === null ? 1 : 0) - (b === null ? 1 : 0)
			: compareText(a.event, b.event) || compareText(labelOf(a), labelOf(b));
	for (const step of steps.values()) {
		step.rows.sort((a, b) => b.count - a.count || itemOrder(a.item, b.item));
	}
	edges.sort(
		(a, b) =>
			a.step - b.step ||
			b.count - a.count ||
			itemOrder(a.source, b.source) ||
			itemOrder(a.target, b.target),
	);
	const ordered = [...steps.values()].sort((a, b) => a.step - b.step);
	let prefixes: JourneyPrefix[] = [];
	const key = (item: JourneyItem) => `${item.event}\u0000${labelOf(item)}`;
	if (query.anchor) {
		const shown = new Set(
			ordered.flatMap((step) => step.rows.map((row) => `${step.step}\u0000${key(row.item)}`)),
		);
		for (const row of detail) {
			const length = Number(row.len);
			const items = Array.from({ length }, (_, i) =>
				itemOf(query.sources, {
					event: String(row[`e${i + 1}`]),
					label: String(row[`l${i + 1}`] ?? ""),
				}),
			);
			// Only chains the grid shows whole: a label it hides behind "other" goes nowhere.
			if (items.every((item, i) => shown.has(`${i + 1}\u0000${key(item)}`))) {
				prefixes.push({ items, count: Number(row.actors) });
			}
		}
	} else {
		const counts = new Map<string, number>();
		for (const row of detail) {
			const source = itemOf(query.sources, { event: String(row.event), label: String(row.label) });
			const target = itemOf(query.sources, {
				event: String(row.tevent),
				label: String(row.tlabel),
			});
			counts.set(`${key(source)}\u0001${key(target)}`, Number(row.actors));
		}
		for (const edge of edges) {
			if (edge.source === null || edge.target === null) continue;
			edge.any_step_count = counts.get(`${key(edge.source)}\u0001${key(edge.target)}`) ?? null;
		}
		prefixes = [];
	}
	return { steps: ordered, edges, prefixes };
}

/**
 * Which of the grid's numbers, as PostHog's `PathsV2ElementSelector`: a
 * step's item, its "other" row or its drop-offs; an edge, its ends' items or
 * their columns' "other" rows, or with `any_step` its two items adjacent
 * anywhere in a whole journey; or, anchored, a chain from the anchor. Steps
 * 1-based.
 */
export type JourneyElement =
	| { type: "node"; step: number; item: JourneyItem }
	| { type: "other"; step: number }
	| { type: "drop_off"; step: number }
	| { type: "edge"; step: number; source?: JourneyItem; target?: JourneyItem }
	| { type: "any_step_edge"; source: JourneyItem; target: JourneyItem }
	| { type: "chain"; chain: readonly JourneyItem[] };

/**
 * Who an element's number counts, as PostHog's `to_actors_query`: each
 * person once for every time they are at it, at that time — so the list is
 * the number's people, by construction.
 */
export function journeysActorRows(
	input: JourneysQuery,
	element: JourneyElement,
	given: BuildOptions,
	matched = false,
): ActorRows {
	const fields = matched ? matchFields : "";
	const j = journeyed(input, given, matched);
	const other = literal(JOURNEY_OTHER);
	const is = (event: string, label: string, item: JourneyItem) => itemIs(event, label, item);
	let ctes = [...j.ctes, ...gridCtes(j, matched)];
	let sql: string;
	switch (element.type) {
		case "node":
			sql = `SELECT actor, ts${fields} FROM jel WHERE kind = 'node' AND step = ${Math.trunc(element.step)} AND ${is("event", "label", element.item)}`;
			break;
		case "other":
			sql = `SELECT actor, ts${fields} FROM jmap WHERE kind = 'node' AND step = ${Math.trunc(element.step)} AND sevent = ${other}`;
			break;
		case "drop_off":
			sql = `SELECT actor, ts${fields} FROM jel WHERE kind = 'dropoff' AND step = ${Math.trunc(element.step)}`;
			break;
		case "edge": {
			const where = [`kind = 'edge'`, `step = ${Math.trunc(element.step)}`];
			where.push(element.source ? is("event", "label", element.source) : `sevent = ${other}`);
			where.push(element.target ? is("tevent", "tlabel", element.target) : `mevent = ${other}`);
			sql = `SELECT actor, ts${fields} FROM jmap WHERE ${where.join(" AND ")}`;
			break;
		}
		case "any_step_edge":
			ctes = j.ctes;
			sql = `SELECT actor, nts AS ts${matched ? nextFields : ""} FROM jpos WHERE ${is("event", "label", element.source)} AND ${is("nevent", "nlabel", element.target)}`;
			break;
		case "chain": {
			ctes = j.ctes;
			const length = element.chain.length;
			const match = element.chain.map(
				(item, i) =>
					`max(CASE WHEN pos = ${i + 1} AND ${is("event", "label", item)} THEN 1 ELSE 0 END) = 1`,
			);
			ctes = [
				...ctes,
				`jchain AS (SELECT actor FROM jpos WHERE pos <= ${Math.min(length, Math.trunc(j.query.max_steps))} GROUP BY actor HAVING ${match.join(" AND ")})`,
			];
			sql = `SELECT p.actor, p.ts${fields} FROM jpos p JOIN jchain c ON c.actor = p.actor WHERE p.pos = ${length}`;
			break;
		}
	}
	return { ctes, sql, scans: j.scans, ...(matched ? { matched: "events" as const } : {}) };
}
