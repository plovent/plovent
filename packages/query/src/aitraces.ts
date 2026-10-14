/**
 * AI observability's plans (API.md §5.34): the trace list's page and its
 * rows, one trace, the AI sessions and the users, as PostHog's
 * `TracesQuery`, `TraceQuery`, sessions list and users view read them
 * (posthog/hogql_queries/ai/ and products/ai_observability/backend/ at
 * 938cae8f0d), over the events table.
 *
 * ## One source
 *
 * Nothing AI is a column: every `$ai_*` property is read from `properties`,
 * as stored. PostHog moved them to a table of their own, `ai_events`, typed
 * columns beside the prompts and outputs, because reading `properties` reads
 * those too. Every plan here reads through `aiSource`, a CTE named
 * `ai_events` with the fields named as that table names them, so such a
 * table can replace the CTE's body without changing a plan or the contract.
 *
 * - **Text** fields, `$ai_trace_id` and the rest, are `jsonText`: a number
 *   as its digits, so a parent named `12345` finds the trace `"12345"`, as
 *   PostHog compares them, as text.
 * - **Numbers**, costs and latency, are `try_cast(… AS DOUBLE)` of that.
 * - **`$ai_error`, `$ai_is_error` and the token counts** are raw JSON
 *   (`jsonRaw`), whose type decides them: the Worker applies the redesign's
 *   truthiness and reads `{"total": N}` as N (`aitree.ts`); the sessions and
 *   users aggregates apply the same rule here, in SQL (`failedSql`).
 *
 * ## The trace list, in two queries, as PostHog's
 *
 * 1. **The page** (`aiTracesPageQuery`): the six events of the window, 10
 *    minutes either side, each trace's first and last event and whether one
 *    of its events matched the filters, the search and the session; those
 *    overlapping the window, newest first by their first event, then by id.
 * 2. **Its rows** (`aiTraceRowsQuery`): the page's traces' events between
 *    their earliest and latest times, in the page's order, which the Worker
 *    puts together (`aitree.ts`) a trace at a time.
 */

import { AI_TRACE_EVENTS, PREVIEW_CHARS } from "./aitree.ts";
import { quantizeWindow } from "./catalog.ts";
import {
	type Built,
	built,
	overridesScan,
	overridesSinceWindow,
	overridesWhere,
	PERSON,
	personsNowCte,
	projectArrivalWhere,
	sideScans,
	unique,
	windowScanOf,
} from "./common.ts";
import { literal, timestamp } from "./dialect.ts";
import {
	CohortJoins,
	filterColumns,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	type RowContext,
} from "./filters.ts";
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import { PROPERTIES_READS, propertiesSql } from "./properties.ts";
import type { BuildOptions, QueryPlan, Scan, TableOptions, TimeWindow } from "./types.ts";

/** How far either side of its window a trace list reads: PostHog's capture range. */
export const CAPTURE_MS = 10 * 60_000;

/** How far after `at` one trace is read: PostHog's bound on a trace's duration. */
export const TRACE_AFTER_MS = 7 * 86_400_000;

/** The most events one trace answers: PostHog's `MAX_TRACE_EVENTS`. */
export const MAX_TRACE_EVENTS = 50_000;

/** The properties that hold a conversation: what `detail: "summary"` leaves out. */
export const HEAVY_PROPERTIES = [
	"$ai_input",
	"$ai_output",
	"$ai_output_choices",
	"$ai_input_state",
	"$ai_output_state",
	"$ai_tools",
] as const;

/** The events a session's traces are counted from: PostHog's sessions list's. */
export const AI_SESSION_EVENTS = ["$ai_generation", "$ai_span", "$ai_embedding", "$ai_trace"];

/** Fields read as text, by name, and the property each is. */
const TEXT_FIELDS = {
	trace_id: "$ai_trace_id",
	session_id: "$ai_session_id",
	parent_id: "$ai_parent_id",
	span_id: "$ai_span_id",
	generation_id: "$ai_generation_id",
	span_name: "$ai_span_name",
	trace_name: "$ai_trace_name",
	model: "$ai_model",
	provider: "$ai_provider",
	ingestion_source: "$ai_ingestion_source",
	tools_called: "$ai_tools_called",
} as const;

/** Fields read as numbers. */
const NUMBER_FIELDS = {
	latency: "$ai_latency",
	input_cost_usd: "$ai_input_cost_usd",
	output_cost_usd: "$ai_output_cost_usd",
	request_cost_usd: "$ai_request_cost_usd",
	web_search_cost_usd: "$ai_web_search_cost_usd",
	total_cost_usd: "$ai_total_cost_usd",
} as const;

/** Fields read as raw JSON, which the Worker reads by their type. */
const RAW_FIELDS = {
	input_tokens: "$ai_input_tokens",
	output_tokens: "$ai_output_tokens",
	cache_read_input_tokens: "$ai_cache_read_input_tokens",
	cache_creation_input_tokens: "$ai_cache_creation_input_tokens",
	is_error: "$ai_is_error",
	error: "$ai_error",
} as const;

type TextField = keyof typeof TEXT_FIELDS;
type NumberField = keyof typeof NUMBER_FIELDS;
type RawField = keyof typeof RAW_FIELDS;

/** Every field a row of one event has: what `aitree.ts` reads one from. */
export const AI_ROW_FIELDS: ReadonlyArray<TextField | NumberField | RawField> = [
	...(Object.keys(TEXT_FIELDS) as TextField[]),
	...(Object.keys(NUMBER_FIELDS) as NumberField[]),
	...(Object.keys(RAW_FIELDS) as RawField[]),
];

/** Which events of a listed trace come with their properties. */
export type AiEventsShown = "summary" | "all" | "none";

/** How much of an event's content an answer carries: `summary` leaves the conversation out. */
export type AiDetail = "full" | "summary";

/** What the plans read events by, beside their own fields. */
export interface AiScope {
	/** Filters every event read must match: the project's test accounts, or one trace's own. */
	where?: FilterNode;
	/** How person properties are read: as of the event, or as the person is now. */
	person_properties?: "at_event" | "current";
}

/**
 * The AI events a plan reads, as a CTE named `ai_events`: one place, so a
 * dedicated table can replace it (see the top of this file). AI evaluations'
 * results are read through it too (`aievaluations.ts`).
 */
export class AiSource {
	readonly b: Built;
	readonly row: RowContext;
	readonly columns = new Set(["project_id", "event", "timestamp", "__ingest_ts", "properties"]);
	private readonly joins: CohortJoins;
	private readonly grouped: string[];
	private readonly current: boolean;
	/** Whether the person each event is now is read: `owners` is joined. */
	private owned = false;

	constructor(
		b: Built,
		nodes: ReadonlyArray<FilterNode | undefined>,
		personProperties: "at_event" | "current" = "at_event",
	) {
		this.b = b;
		const properties = nodes.flatMap((node) => filterProperties(node));
		this.current =
			personProperties === "current" && properties.some((property) => property.type === "person");
		this.joins = new CohortJoins(PERSON, b);
		this.grouped = groupTypesOf(properties);
		this.row = {
			dialect: b.dialect,
			events: "e.",
			...(this.current ? { current: "p.properties" } : {}),
			person: PERSON,
			joins: this.joins,
			groups: groupAliases(this.grouped),
		};
		// A filter on the person, or a cohort's, tests the person each event is now.
		if (nodes.some((node) => readsPerson(node))) this.owned = true;
	}

	text(key: string): string {
		return this.b.dialect.jsonText("e.properties", literal(key));
	}

	field(name: TextField | NumberField | RawField): string {
		if (Object.hasOwn(TEXT_FIELDS, name)) return this.text(TEXT_FIELDS[name as TextField]);
		if (Object.hasOwn(NUMBER_FIELDS, name)) {
			return `try_cast(${this.text(NUMBER_FIELDS[name as NumberField])} AS DOUBLE)`;
		}
		return this.b.dialect.jsonRaw("e.properties", literal(RAW_FIELDS[name as RawField]));
	}

	filter(node: FilterNode): string {
		for (const column of filterColumns(node, this.row)) this.columns.add(column);
		return filterSql(node, this.row);
	}

	/** The person the event is now, merges applied: its id. */
	person(): string {
		this.owned = true;
		this.columns.add("person_id");
		return "coalesce(ov.person_id, e.person_id)";
	}

	/** Its properties as sent, the columns ingest moved them into put back. */
	properties(): string {
		for (const column of PROPERTIES_READS) this.columns.add(column);
		return propertiesSql(this.b.dialect);
	}

	/**
	 * The CTEs and the `ai_events` relation: `select` over `e`, the events of
	 * `names` whose arrivals `arrivals` can have, at `happened`, which every
	 * predicate of `where` holds of; with a non-empty trace id, unless
	 * `traced` is false, as the users view counts every generation.
	 */
	sql(
		select: readonly string[],
		read: { arrivals: TimeWindow; happened: { from: Date; to: Date; inclusive?: boolean } },
		names: readonly string[],
		where: readonly string[],
		traced = true,
	): string {
		const { catalog, dialect, lag } = this.b;
		const conditions = [
			...projectArrivalWhere(read.arrivals, this.b, "e."),
			`e.timestamp >= ${timestamp(read.happened.from)}`,
			`e.timestamp ${read.happened.inclusive ? "<=" : "<"} ${timestamp(read.happened.to)}`,
			`e.event IN (${names.map(literal).join(", ")})`,
			...(traced ? [`${this.field("trace_id")} <> ''`] : []),
			...where,
		];
		const ctes: string[] = [];
		if (this.owned) {
			this.columns.add("person_key");
			ctes.push(`owners AS (
    SELECT from_person_key, ${dialect.first("person_key", "version DESC")} AS person_key,
        ${dialect.first("person_id", "version DESC")} AS person_id
    FROM ${catalog.person_overrides}${overridesWhere(this.b.project, overridesSinceWindow(read.arrivals, lag))}
    GROUP BY from_person_key
)`);
		}
		if (this.current) ctes.push(personsNowCte(this.b));
		const joins = [
			...(this.owned ? ["LEFT JOIN owners ov ON e.person_key = ov.from_person_key"] : []),
			...(this.current ? [`LEFT JOIN persons_now p ON p.key = ${PERSON}`] : []),
		];
		ctes.push(`ai_events AS (
    SELECT ${select.join(",\n        ")}
    FROM ${catalog.events} e${joins.map((join) => `\n    ${join}`).join("")}${this.joins.sql()}${groupJoins(this.b, this.grouped, this.row.groups ?? new Map(), "e.")}
    WHERE ${conditions.join("\n      AND ")}
)`);
		return `WITH ${ctes.join(",\n")}`;
	}

	scans(
		read: { arrivals: TimeWindow; happened: TimeWindow },
		names: readonly string[],
		nodes: ReadonlyArray<FilterNode | undefined>,
	): Scan[] {
		const window = windowScanOf(read.arrivals, this.b.lag, this.b.late);
		return [
			{
				table: "events",
				columns: [...this.columns],
				...window,
				happened: read.happened,
				names,
			},
			...(this.owned
				? [
						overridesScan(
							["from_person_key", "person_key", "person_id", "version"],
							overridesSinceWindow(read.arrivals, this.b.lag),
						),
					]
				: []),
			...sideScans(0, this.current ? 1 : 0),
			...nodes.flatMap((node) => filterScans(node, this.b)),
			...this.joins.scans(),
			...groupScans(this.grouped),
		];
	}
}

/** Whether a filter reads the person an event is now: a person id's or a cohort's. */
function readsPerson(node: FilterNode | undefined): boolean {
	if (!node) return false;
	if ("any" in node) return node.any.some(readsPerson);
	if ("all" in node) return node.all.some(readsPerson);
	if (node.type === "cohort") return true;
	if (node.type === "action") return node.action.steps.some((step) => readsPerson(step.properties));
	return node.type === "event_metadata" && node.key === "person_id";
}

function planOf(sql: string, scans: Scan[]): QueryPlan {
	return {
		sql,
		reads: unique(scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(scans.map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/** `$ai_is_error` true, or `$ai_error` truthy JSON: `aitree.ts`'s `flagOf` and `isTruthyJson`, in SQL. */
function failedSql(source: AiSource): string {
	const { dialect } = source.b;
	const flag = source.field("is_error");
	const flagText = source.text("$ai_is_error");
	const error = source.field("error");
	// `true` or `1`, or a string that is either once trimmed, any case.
	const flagged = `(${flag} = 'true' OR coalesce(try_cast(${flag} AS DOUBLE) = 1, FALSE) OR (starts_with(${flag}, '"') AND ${dialect.regex(`lower(${flagText})`, literal("^\\s*(true|1)\\s*$"))}))`;
	// Python's truthiness of the JSON: none, null, false, 0, "", [] and {} are not.
	const truthy = `(${error} IS NOT NULL AND ${error} NOT IN ('null', 'false', '""', '[]', '{}') AND NOT coalesce(try_cast(${error} AS DOUBLE) = 0, FALSE))`;
	return `CASE WHEN ${flagged} OR ${truthy} THEN 1 ELSE 0 END`;
}

// ---------------------------------------------------------------------------
// The trace list.

/** What a trace list reads by: its window and its filters. */
export interface AiTracesScope extends AiScope {
	/** The window traces are listed for, `[from, to)`: their events are read 10 minutes either side. */
	window: TimeWindow;
	/** One event of a trace must match them all: the question's filters, its person and its group. */
	filters?: FilterNode;
	/** Text in a generation's or embedding's `$ai_input`, `$ai_output` or `$ai_output_choices`, any case. */
	search?: string;
	/** Traces any of whose events carry this `$ai_session_id`. */
	session?: string;
}

/** The last trace of a page, which the next starts after. */
export interface AiTraceAfter {
	/** Its first event's time, epoch ms. */
	first_at: number;
	trace_id: string;
}

/** The window a list reads, its ends floored to five minutes, and padded: what both its queries read. */
export function aiTracesRead(window: TimeWindow, given: TableOptions = {}) {
	const asked = quantizeWindow(window, given);
	return {
		asked,
		arrivals: {
			from: new Date(asked.from.getTime() - CAPTURE_MS),
			to: new Date(asked.to.getTime() + CAPTURE_MS),
		},
	};
}

/** The events a search reads: those whose input or output hold the text. */
function searchSql(source: AiSource, term: string): string {
	const needle = `lower(${literal(term)})`;
	const holds = (key: string) =>
		`coalesce(strpos(lower(${source.text(key)}), ${needle}) > 0, FALSE)`;
	return `(e.event IN ('$ai_generation', '$ai_embedding') AND (${holds("$ai_input")} OR ${holds("$ai_output")} OR ${holds("$ai_output_choices")}))`;
}

/**
 * A page of the trace list: each trace's id, first and last event, those
 * overlapping the window — first before its end, last at or after its
 * start — that one event matched the filters, the search and the session
 * of; newest first by their first event, ties by id, `limit` and one more.
 */
export function aiTracesPageQuery(
	page: AiTracesScope & { limit: number; after?: AiTraceAfter },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const { asked, arrivals } = aiTracesRead(page.window, given);
	const source = new AiSource(b, [page.filters, page.where], page.person_properties);
	const select = [`${source.field("trace_id")} AS trace_id`, "e.timestamp AS timestamp"];
	const having = [
		`min(timestamp) < ${timestamp(asked.to)}`,
		`max(timestamp) >= ${timestamp(asked.from)}`,
	];
	const flag = (name: string, condition: string) => {
		select.push(`CASE WHEN ${condition} THEN 1 ELSE 0 END AS ${name}`);
		having.push(`sum(${name}) > 0`);
	};
	if (page.filters) flag("matched", source.filter(page.filters));
	if (page.search) flag("searched", searchSql(source, page.search));
	if (page.session !== undefined) {
		flag("in_session", `${source.field("session_id")} = ${literal(page.session)}`);
	}
	if (page.after) {
		const at = timestamp(new Date(page.after.first_at));
		having.push(
			`(min(timestamp) < ${at} OR (min(timestamp) = ${at} AND trace_id < ${literal(page.after.trace_id)}))`,
		);
	}
	const where = page.where ? [source.filter(page.where)] : [];
	const ctes = source.sql(select, { arrivals, happened: arrivals }, AI_TRACE_EVENTS, where);
	const sql = `${ctes}
SELECT trace_id, min(timestamp) AS first_at, max(timestamp) AS last_at
FROM ai_events
GROUP BY trace_id
HAVING ${having.join("\n   AND ")}
ORDER BY first_at DESC, trace_id DESC
LIMIT ${Math.trunc(page.limit) + 1}`;
	return planOf(
		sql,
		source.scans({ arrivals, happened: arrivals }, AI_TRACE_EVENTS, [page.filters, page.where]),
	);
}

/**
 * One event's fields, as `aitree.ts` reads a row — the light ones, and what
 * the answer carries — each `[name, sql]`.
 */
function rowFields(
	source: AiSource,
	content: {
		/** Which events carry their properties: SQL over the row, or none. */
		properties?: string;
		/** A `$ai_trace` event's states, and a generation's previews. */
		full: boolean;
	},
): Array<[string, string]> {
	const fields: Array<[string, string]> = [
		["uuid", "e.event_id"],
		["event", "e.event"],
		["timestamp", "e.timestamp"],
		["distinct_id", "e.distinct_id"],
		["person_id", source.person()],
		...AI_ROW_FIELDS.map((name): [string, string] => [name, source.field(name)]),
	];
	source.columns.add("event_id").add("distinct_id");
	if (content.properties) {
		fields.push(["properties", `CASE WHEN ${content.properties} THEN ${source.properties()} END`]);
	}
	if (content.full) {
		const state = (key: string) =>
			`CASE WHEN e.event = '$ai_trace' THEN ${source.b.dialect.jsonRaw("e.properties", literal(key))} END`;
		const preview = (key: string) =>
			`CASE WHEN e.event = '$ai_generation' THEN substr(${source.text(key)}, 1, ${PREVIEW_CHARS}) END`;
		fields.push(
			["input_state", state("$ai_input_state")],
			["output_state", state("$ai_output_state")],
			["input_preview", preview("$ai_input")],
			["output_preview", preview("$ai_output_choices")],
		);
	}
	return fields;
}

const selected = (fields: ReadonlyArray<[string, string]>) =>
	fields.map(([name, sql]) => `${sql} AS ${name}`);

/** Which of a listed trace's events carry their properties: PostHog's list's, or `SessionQuery`'s. */
function shownSql(source: AiSource, events: AiEventsShown): string | undefined {
	if (events === "none") return undefined;
	if (events === "all") return "e.event <> '$ai_trace'";
	// Metrics, feedback, and the trace's direct children, their parent compared as text.
	return `(e.event IN ('$ai_metric', '$ai_feedback') OR ${source.field("parent_id")} = ${source.field("trace_id")})`;
}

/**
 * The rows of a page's traces: every event of each between the page's
 * earliest and latest, read as the page's query read them, a row an event —
 * a copy each, should one be stored twice — in the page's order, then by
 * time and id. `traces` in the page's order.
 */
export function aiTraceRowsQuery(
	read: AiTracesScope & {
		traces: readonly string[];
		/** The page's earliest first event and latest last event, epoch ms, both included. */
		between: { from: number; to: number };
		events: AiEventsShown;
		detail: AiDetail;
	},
	given: BuildOptions,
): QueryPlan {
	if (read.traces.length === 0) throw new Error("A page's rows are of its traces");
	const b = built(given);
	const { arrivals } = aiTracesRead(read.window, given);
	const source = new AiSource(b, [read.where], read.person_properties);
	const shown = shownSql(source, read.events);
	const select = selected(
		rowFields(source, { ...(shown ? { properties: shown } : {}), full: read.detail === "full" }),
	);
	const ids = read.traces.map(literal);
	const where = [`${source.field("trace_id")} IN (${ids.join(", ")})`];
	if (read.where) where.push(source.filter(read.where));
	const happened = {
		from: new Date(read.between.from),
		to: new Date(read.between.to),
		inclusive: true,
	};
	const place = `CASE trace_id ${ids.map((id, i) => `WHEN ${id} THEN ${i}`).join(" ")} END`;
	const sql = `${source.sql(select, { arrivals, happened }, AI_TRACE_EVENTS, where)}
SELECT *, ${place} AS place
FROM ai_events
ORDER BY place, timestamp, uuid`;
	return planOf(
		sql,
		source.scans(
			{ arrivals, happened: { from: happened.from, to: new Date(read.between.to + 1) } },
			AI_TRACE_EVENTS,
			[read.where],
		),
	);
}

// ---------------------------------------------------------------------------
// One trace.

/**
 * One trace's events in `read`, `[from, to)`, matching `where`: each once,
 * by time, then id, `limit` and one more. Its `$ai_trace` events carry no
 * properties: the answer lists every event but those.
 */
export function aiTraceQuery(
	trace: AiScope & {
		trace_id: string;
		read: TimeWindow;
		detail: AiDetail;
		limit: number;
	},
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const read = { arrivals: trace.read, happened: trace.read };
	const source = new AiSource(b, [trace.where], trace.person_properties);
	const fields = rowFields(source, { properties: "e.event <> '$ai_trace'", full: true });
	const where = [`${source.field("trace_id")} = ${literal(trace.trace_id)}`];
	if (trace.where) where.push(source.filter(trace.where));
	// One row an event: an event stored twice is two identical copies.
	const sql = `${source.sql(selected(fields), read, AI_TRACE_EVENTS, where)}
SELECT uuid, ${fields
		.flatMap(([name]) => (name === "uuid" ? [] : [`min(${name}) AS ${name}`]))
		.join(", ")}
FROM ai_events
GROUP BY uuid
ORDER BY timestamp, uuid
LIMIT ${Math.trunc(trace.limit) + 1}`;
	return planOf(sql, source.scans(read, AI_TRACE_EVENTS, [trace.where]));
}

// ---------------------------------------------------------------------------
// Sessions and users: aggregates, a page at a time.

/** What a sessions or users page reads: its window, every event read held to `where`. */
export interface AiAggregateScope extends AiScope {
	/** `[from, to)`, applied to each event, unpadded. */
	window: TimeWindow;
}

/** A page of an aggregate, by one of its columns, ties by id. */
export interface AiAggregatePage<Order extends string> extends AiAggregateScope {
	order_by: Order;
	direction: "asc" | "desc";
	limit: number;
	/** The last row of the page before: its value of `order_by`, and its id. */
	after?: { value: number; id: string };
}

export const AI_SESSIONS_ORDERS = [
	"traces",
	"spans",
	"generations",
	"embeddings",
	"errors",
	"total_cost",
	"total_latency",
	"first_seen",
	"last_seen",
] as const;

export type AiSessionsOrder = (typeof AI_SESSIONS_ORDERS)[number];

export const AI_USERS_ORDERS = [
	"traces",
	"generations",
	"errors",
	"total_cost",
	"first_seen",
	"last_seen",
] as const;

export type AiUsersOrder = (typeof AI_USERS_ORDERS)[number];

/** Whether a column of an aggregate is a time: what its keyset compares as one. */
const isTime = (column: string) => column === "first_seen" || column === "last_seen";

/**
 * A column as pages are cut by it: a cost unknown below every cost there
 * is, so the order and the keyset agree.
 */
function orderKey(column: string): string {
	return column === "total_cost" ? "coalesce(total_cost, -1)" : column;
}

/**
 * The page after `after`, by `order_by` and then by `id`: its predicate and
 * its order. A time is compared as one, to the millisecond, as the lists'
 * cursors compare theirs; a number as the number the engine answered.
 */
function keyset(
	page: AiAggregatePage<string>,
	id: string,
): { where: string; order: string; limit: string } {
	const key = orderKey(page.order_by);
	const direction = page.direction === "asc" ? "ASC" : "DESC";
	const past = page.direction === "asc" ? ">" : "<";
	let where = "";
	if (page.after) {
		const value = isTime(page.order_by)
			? timestamp(new Date(page.after.value))
			: numberSql(page.after.value);
		const last = literal(page.after.id);
		where = `\nWHERE (${key} ${past} ${value} OR (${key} = ${value} AND ${id} ${past} ${last}))`;
	}
	return {
		where,
		order: `ORDER BY ${key} ${direction}, ${id} ${direction}`,
		limit: `LIMIT ${Math.trunc(page.limit) + 1}`,
	};
}

/** A number as SQL: never exponent notation, which not every engine reads. */
function numberSql(value: number): string {
	if (!Number.isFinite(value)) throw new Error(`not a finite number: ${value}`);
	if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
	return `CAST(${literal(String(value))} AS DOUBLE)`;
}

/** The first non-empty value of a field by time, in an aggregate; null where none is. */
function firstNonEmpty(b: Built, field: string, order: string): string {
	return `nullif(${b.dialect.first(field, `CASE WHEN ${field} IS NULL OR ${field} = '' THEN 1 ELSE 0 END, ${order}`)}, '')`;
}

/**
 * Each AI event of the window once — an event stored twice is two identical
 * copies — with what sessions and users count, as the CTEs `ai_events` and
 * `deduped`.
 */
function dedupedEvents(
	source: AiSource,
	scope: AiAggregateScope,
	names: readonly string[],
	fields: Record<string, string>,
	/** Each field's aggregate over an event's copies. */
	of: Record<string, "min" | "max">,
	/** Whether only events with a trace id count. */
	traced = true,
): string {
	const read = { arrivals: scope.window, happened: scope.window };
	const select = [
		"e.event_id AS uuid",
		"e.event AS event",
		"e.timestamp AS timestamp",
		"e.distinct_id AS distinct_id",
		...Object.entries(fields).map(([name, sql]) => `${sql} AS ${name}`),
	];
	source.columns.add("event_id").add("distinct_id");
	const where = scope.where ? [source.filter(scope.where)] : [];
	const columns = ["event", "timestamp", "distinct_id", ...Object.keys(fields)];
	return `${source.sql(select, read, names, where, traced)},
deduped AS (
    SELECT uuid, ${columns.map((name) => `${of[name] ?? "min"}(${name}) AS ${name}`).join(", ")}
    FROM ai_events
    GROUP BY uuid
)`;
}

/** A session's trace: its first non-empty session id, by the time of its events. */
function traceSessionSql(b: Built): string {
	return firstNonEmpty(b, "session_id", "timestamp, uuid");
}

/**
 * The trace a sessions page counts per trace (PostHog's sessions list's
 * inner query): its session, its events by kind, its errors, its distinct
 * id — the redesign's, the earliest `$ai_trace` event's that has one, else
 * the earliest event's — its cost, its latency — the trace list's rule — and
 * its first and last event.
 */
function sessionTracesCte(b: Built): string {
	const latency = `coalesce(
            max(CASE WHEN event = '$ai_trace' AND latency > 0 THEN latency END),
            CASE WHEN sum(CASE WHEN latency > 0 AND event <> '$ai_generation' THEN 1 ELSE 0 END) = 0
                  AND sum(CASE WHEN latency > 0 AND event = '$ai_generation' THEN 1 ELSE 0 END) > 0
                THEN sum(CASE WHEN event = '$ai_generation' AND latency > 0 THEN latency END)
                ELSE coalesce(sum(CASE WHEN parent_id IS NULL OR parent_id = '' OR parent_id = trace_id THEN latency END), 0)
            END)`;
	const distinct = `nullif(${b.dialect.first(
		"distinct_id",
		"CASE WHEN distinct_id IS NULL OR distinct_id = '' THEN 1 ELSE 0 END, CASE WHEN event = '$ai_trace' THEN 0 ELSE 1 END, timestamp, uuid",
	)}, '')`;
	return `traces AS (
    SELECT trace_id,
        ${traceSessionSql(b)} AS session_id,
        sum(CASE WHEN event = '$ai_span' THEN 1 ELSE 0 END) AS spans,
        sum(CASE WHEN event = '$ai_generation' THEN 1 ELSE 0 END) AS generations,
        sum(CASE WHEN event = '$ai_embedding' THEN 1 ELSE 0 END) AS embeddings,
        sum(failed) AS errors,
        ${distinct} AS distinct_id,
        sum(CASE WHEN event IN ('$ai_generation', '$ai_embedding') THEN total_cost_usd END) AS cost,
        ${latency} AS latency,
        min(timestamp) AS first_seen,
        max(timestamp) AS last_seen
    FROM deduped
    GROUP BY trace_id
)`;
}

/**
 * A page of AI sessions, as PostHog's sessions list counts them
 * (`sessions.sql`): each session of the traces with an event in the window,
 * its traces, their spans, generations, embeddings and errors, the distinct
 * id of its earliest trace, its cost to four places and latency to two, its
 * first and last event; by `order_by`, ties by session id.
 */
export function aiSessionsQuery(
	page: AiAggregatePage<AiSessionsOrder>,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const window = quantizeWindow(page.window, given);
	const scope = { ...page, window };
	const source = new AiSource(b, [page.where], page.person_properties);
	const fields = {
		trace_id: source.field("trace_id"),
		session_id: source.field("session_id"),
		parent_id: source.field("parent_id"),
		latency: source.field("latency"),
		total_cost_usd: source.field("total_cost_usd"),
		failed: failedSql(source),
	};
	const cut = keyset(page, "ai_session_id");
	const sql = `${dedupedEvents(source, scope, AI_SESSION_EVENTS, fields, { failed: "max" })},
${sessionTracesCte(b)},
sessions AS (
    SELECT session_id AS ai_session_id,
        count(*) AS traces,
        sum(spans) AS spans,
        sum(generations) AS generations,
        sum(embeddings) AS embeddings,
        sum(errors) AS errors,
        ${b.dialect.first("distinct_id", "first_seen, trace_id")} AS distinct_id,
        round(sum(cost), 4) AS total_cost,
        round(sum(latency), 2) AS total_latency,
        min(first_seen) AS first_seen,
        max(last_seen) AS last_seen
    FROM traces
    WHERE session_id IS NOT NULL
    GROUP BY session_id
)
SELECT * FROM sessions${cut.where}
${cut.order}
${cut.limit}`;
	return planOf(
		sql,
		source.scans({ arrivals: window, happened: window }, AI_SESSION_EVENTS, [page.where]),
	);
}

/**
 * The tools each of a page's sessions' generations called: a row each
 * session's distinct `$ai_tools_called`, which the Worker splits. A second,
 * narrower query, since Basin SQL gates `array_agg` and `string_agg` on its
 * budget: over the events between the page's first and last, a trace's
 * session read as the sessions page reads it, so its tools go where its
 * events are counted.
 */
export function aiSessionToolsQuery(
	read: AiAggregateScope & {
		sessions: readonly string[];
		/** The page's sessions' first and last event, epoch ms, both included. */
		between: { from: number; to: number };
	},
	given: BuildOptions,
): QueryPlan {
	if (read.sessions.length === 0) throw new Error("A page's tools are of its sessions");
	const b = built(given);
	const window = quantizeWindow(read.window, given);
	const source = new AiSource(b, [read.where], read.person_properties);
	const select = [
		"e.event_id AS uuid",
		"e.event AS event",
		"e.timestamp AS timestamp",
		`${source.field("trace_id")} AS trace_id`,
		`${source.field("session_id")} AS session_id`,
		`${source.field("tools_called")} AS tools_called`,
	];
	source.columns.add("event_id");
	const happened = {
		from: new Date(Math.max(read.between.from, window.from.getTime())),
		to: new Date(Math.min(read.between.to, window.to.getTime() - 1)),
		inclusive: true,
	};
	const where = read.where ? [source.filter(read.where)] : [];
	const sql = `${source.sql(select, { arrivals: window, happened }, AI_SESSION_EVENTS, where)},
trace_tools AS (
    SELECT trace_id,
        CASE WHEN event = '$ai_generation' AND tools_called <> '' THEN tools_called END AS tools,
        ${traceSessionSql(b)} AS session_id,
        min(CASE WHEN session_id <> '' THEN timestamp END) AS session_at
    FROM ai_events
    GROUP BY trace_id, CASE WHEN event = '$ai_generation' AND tools_called <> '' THEN tools_called END
),
trace_sessions AS (
    SELECT trace_id, ${b.dialect.first("session_id", "CASE WHEN session_at IS NULL THEN 1 ELSE 0 END, session_at, session_id")} AS session_id
    FROM trace_tools
    GROUP BY trace_id
)
SELECT s.session_id AS ai_session_id, t.tools AS tools_called
FROM trace_tools t
JOIN trace_sessions s ON s.trace_id = t.trace_id
WHERE t.tools IS NOT NULL AND s.session_id IN (${read.sessions.map(literal).join(", ")})
GROUP BY s.session_id, t.tools`;
	const scan = source.scans(
		{ arrivals: window, happened: { from: happened.from, to: new Date(read.between.to + 1) } },
		AI_SESSION_EVENTS,
		[read.where],
	);
	// The two references to `trace_tools` are each a reading of the events.
	const events = scan.filter((one) => one.table === "events");
	return planOf(sql, [...scan, ...events]);
}

/**
 * A page of the people who made generations, as PostHog's users view counts
 * them, by distinct id: their traces — distinct non-empty ids — generations,
 * errors, cost to four places, first and last generation; by `order_by`,
 * ties by distinct id. `person_id` is the person their latest generation
 * belongs to now.
 */
export function aiUsersQuery(page: AiAggregatePage<AiUsersOrder>, given: BuildOptions): QueryPlan {
	const b = built(given);
	const window = quantizeWindow(page.window, given);
	const scope = { ...page, window };
	const source = new AiSource(b, [page.where], page.person_properties);
	const fields = {
		person_id: source.person(),
		trace_id: source.field("trace_id"),
		total_cost_usd: source.field("total_cost_usd"),
		failed: failedSql(source),
	};
	const cut = keyset(page, "distinct_id");
	// Every generation, a trace's or not, as PostHog's users view counts them.
	const sql = `${dedupedEvents(source, scope, ["$ai_generation"], fields, { failed: "max" }, false)},
per_trace AS (
    SELECT distinct_id, trace_id,
        count(*) AS generations,
        sum(failed) AS errors,
        sum(total_cost_usd) AS cost,
        min(timestamp) AS first_seen,
        max(timestamp) AS last_seen,
        ${b.dialect.last("person_id", "timestamp, uuid")} AS person_id
    FROM deduped
    GROUP BY distinct_id, trace_id
),
users AS (
    SELECT distinct_id,
        ${b.dialect.last("person_id", "last_seen, trace_id")} AS person_id,
        sum(CASE WHEN trace_id IS NOT NULL AND trace_id <> '' THEN 1 ELSE 0 END) AS traces,
        sum(generations) AS generations,
        sum(errors) AS errors,
        round(sum(cost), 4) AS total_cost,
        min(first_seen) AS first_seen,
        max(last_seen) AS last_seen
    FROM per_trace
    GROUP BY distinct_id
)
SELECT * FROM users${cut.where}
${cut.order}
${cut.limit}`;
	return planOf(
		sql,
		source.scans({ arrivals: window, happened: window }, ["$ai_generation"], [page.where]),
	);
}
