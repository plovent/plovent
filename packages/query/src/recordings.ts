/**
 * Recordings, a page at a time (REPLAY.md §5): a session a row, its blocks
 * summed, as PostHog's `session_recording_list_from_query` sums its
 * `session_replay_events` (`posthog/session_recordings/queries/`, at
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2).
 *
 * - A block's row may be stored twice: a request sent again writes its block
 *   over itself and its row a second time. So rows are first taken once a
 *   block, then summed.
 * - A session with a row marked `is_deleted` is left out, as PostHog leaves
 *   out one with its tombstone row; whatever else is asked, that row is kept
 *   to say so.
 * - Asked for both distinct ids and a person, a session of either is listed,
 *   as PostHog ORs them.
 * - A session is listed by when it started, and kept until the start of the
 *   day it started plus its retention, as PostHog keeps one.
 * - Its blocks arrive from its start until a day after it, its longest, and
 *   up to 7 days after their events, past which PostHog's consumer drops
 *   them: so that is the arrivals read.
 * - The order and the page follow PostHog: by a sum or the start, then the
 *   session id, the cursor past that pair, one row more than the page.
 * - A session with console lines that match, as PostHog's
 *   `console_log_filters`: one line must hold every filter, or with `or` any
 *   line one, searched from a day before the window to a day after its end,
 *   where an end was asked.
 *
 * What a session must hold is matched as PostHog's `sub_queries/` match it,
 * each against the session's rows, and joined by `operand`:
 * - each event or action, with its own filters, and each event property
 *   filter: a subquery of the events a day either side of the window, a
 *   session with any event that holds it;
 * - the person property and cohort filters, one subquery of them: the
 *   people, as they are now, whom a row's distinct id belongs to now;
 * - the session property filters, all of them, one subquery of the sessions;
 * - and the console lines, one subquery of them.
 * A negative event property filter, under `and`, is PostHog's blocklist
 * instead: a session with any event that holds its positive form is left out,
 * one without events kept. The project's test account filters are matched
 * the same way and always all of them, whatever the operand. A recording's
 * own filters among them — the pages it visited, its sums — are its
 * session's, joined by the operand among themselves, as PostHog's HAVING
 * holds them.
 */

import {
	type Built,
	built,
	overridesScan,
	overridesSinceWindow,
	overridesWhere,
	PERSON,
	projectWhere,
	unique,
	windowScanOf,
	windowSql,
} from "./common.ts";
import type { ActionSpec } from "./actions.ts";
import { literal, timestamp } from "./dialect.ts";
import {
	allOf,
	type FilterNode,
	filterColumns,
	filterProperties,
	filterReadsPerson,
	filterScans,
	filterSql,
	namedScan,
	type PropertyFilter,
	type RowContext,
	type TextOperator,
} from "./filters.ts";
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import { perLine } from "./lines.ts";
import { sessionsCtes } from "./sessions.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";
import { type ExposureArm, exposureArmSql } from "./variants.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Before a session starts, its blocks may arrive this early: the clock-skew correction rounds. */
const ARRIVED_BEFORE_MS = HOUR_MS;
/** A session's longest, a day, and the 7 days a block may come after its events. */
const ARRIVED_AFTER_MS = 8 * DAY_MS;

/** What a list may be ordered by: PostHog's `RecordingOrder`, less what this does not keep. */
export const RECORDING_ORDERS = [
	"start_time",
	"duration",
	"active_seconds",
	"inactive_seconds",
	"click_count",
	"keypress_count",
	"mouse_activity_count",
	"console_error_count",
	"activity_score",
] as const;

export type RecordingOrder = (typeof RECORDING_ORDERS)[number];

/** What a list may filter on: PostHog's recording filters on a session's sums. */
export const RECORDING_FILTER_KEYS = [
	"duration",
	"active_seconds",
	"inactive_seconds",
	"click_count",
	"keypress_count",
	"mouse_activity_count",
	"console_log_count",
	"console_warn_count",
	"console_error_count",
	"snapshot_source",
] as const;

export type RecordingFilterKey = (typeof RECORDING_FILTER_KEYS)[number];

export interface RecordingFilter {
	key: RecordingFilterKey;
	/** Numbers compare; `snapshot_source` takes `exact` and `is_not`. */
	operator: "gt" | "gte" | "lt" | "lte" | "exact" | "is_not";
	value: number | string;
}

/** What PostHog's `visited_page` compares the pages by: as text. */
export const VISITED_PAGE_OPERATORS = [
	"exact",
	"is_not",
	"icontains",
	"not_icontains",
	"starts_with",
	"not_starts_with",
	"ends_with",
	"not_ends_with",
	"regex",
	"not_regex",
	"is_set",
	"is_not_set",
] as const;

/**
 * PostHog's `visited_page`: a page the session's recording went to, by the
 * URLs its blocks name (`urls`). Any page matching is a match; for a
 * negative operator, no page may match its positive form, so a recording of
 * no pages passes it.
 */
export type VisitedPage =
	| { operator: TextOperator | "exact" | "is_not"; value: readonly string[] }
	| { operator: "is_set" | "is_not_set" };

/** A recording's own filter among a list's `properties`: joined by the operand, as PostHog's HAVING joins them. */
export type RecordingCondition =
	| { kind: "sum"; filter: RecordingFilter }
	| { kind: "visited_page"; page: VisitedPage };

/**
 * An event a session must hold: PostHog's `events` and `actions` entities,
 * each with its own filters.
 */
export interface RecordingEntity {
	/** The event's name; null for an action, whose steps say what its events are. */
	event: string | null;
	action?: ActionSpec;
	/** Its own filters: PostHog's entity `properties`. */
	filters?: FilterNode;
}

/** Console lines a session must have: PostHog's `console_log_filters`. */
export interface ConsoleLogMatch {
	/** `log_entry` filters, on a line's `level` and `message`. */
	filters: readonly PropertyFilter[];
	/** Whether the window's end was asked: PostHog bounds the lines by it only then. */
	bounded: boolean;
}

/** The last session of a page, which the next starts after. */
export interface RecordingAfter {
	/** Its value of the order: epoch ms for `start_time`, else the number. */
	value: number;
	session_id: string;
}

export interface RecordingsList {
	/** When the sessions started. */
	window: TimeWindow;
	/**
	 * When their rows arrived, where the caller knows better than the window
	 * says: one recording's blocks were written when R2 says.
	 */
	arrivals?: TimeWindow;
	/** Now, epoch ms: a session expired by then is left out. */
	now: number;
	session_ids?: readonly string[];
	distinct_ids?: readonly string[];
	/** Sessions in which this person, by key, overrides applied, did anything. */
	person_key?: string;
	/** Sessions with these events. */
	events?: readonly string[];
	/** Sessions with these events or actions, each with its own filters. */
	entities?: readonly RecordingEntity[];
	/**
	 * PostHog's `properties`: each an event's (any event filter: an event,
	 * group, element or event metadata property, or SQL), a person's or
	 * cohort's, or a session's, matched by its kind.
	 */
	properties?: readonly FilterNode[];
	/** A recording's own filters among them, its pages and sums. */
	conditions?: readonly RecordingCondition[];
	/** The project's test account filters, matched as `properties` are, all of them always. */
	test_accounts?: readonly FilterNode[];
	/** Sessions with these console lines. */
	console_logs?: ConsoleLogMatch;
	/**
	 * PostHog's: whether a session must match every event, property and
	 * console filter, the default, or any one.
	 */
	operand?: "and" | "or";
	filters?: readonly RecordingFilter[];
	/**
	 * Plovent's: only sessions with a block recorded in an experiment's arm,
	 * as its row's `exposures` names it (`variants.ts`). `@plovent/browser`'s
	 * recorder names its arms; posthog-js's, and rows written before the
	 * column, name none.
	 */
	exposure?: ExposureArm;
	order: RecordingOrder;
	direction: "desc" | "asc";
	limit: number;
	after?: RecordingAfter;
}

/** The columns read of `session_replay_events`. */
const ROW_COLUMNS = [
	"session_id",
	"block_key",
	"distinct_id",
	"first_timestamp",
	"last_timestamp",
	"first_url",
	"click_count",
	"keypress_count",
	"mouse_activity_count",
	"active_milliseconds",
	"console_log_count",
	"console_warn_count",
	"console_error_count",
	"size",
	"event_count",
	"snapshot_source",
	"snapshot_library",
	"retention_period_days",
	"is_deleted",
	"__ingest_ts",
];

/** Each block's numbers, summed for its session. */
const SUMMED = [
	"click_count",
	"keypress_count",
	"mouse_activity_count",
	"active_milliseconds",
	"console_log_count",
	"console_warn_count",
	"console_error_count",
	"size",
	"event_count",
];

const COMPARE = { gt: ">", gte: ">=", lt: "<", lte: "<=", exact: "=", is_not: "<>" } as const;

/** A filter's SQL over the session's columns. */
function recordingFilterSql(filter: RecordingFilter): string {
	const op = COMPARE[filter.operator];
	if (filter.key === "snapshot_source") {
		return `coalesce(snapshot_source, 'web') ${op} ${literal(String(filter.value))}`;
	}
	return `${filter.key} ${op} ${Number(filter.value)}`;
}

/**
 * PostHog's negative operators (`NEGATIVE_OPERATORS`), each with its
 * positive form (`INVERSE_OPERATOR_FOR`): under `and`, a session with an
 * event that holds the positive form is left out.
 */
const INVERSE: Readonly<Record<string, PropertyFilter["operator"]>> = {
	is_not: "exact",
	not_icontains: "icontains",
	not_starts_with: "starts_with",
	not_ends_with: "ends_with",
	not_regex: "regex",
	is_not_set: "is_set",
};

/** Whether a filter is one of PostHog's negative property filters. */
function negative(node: FilterNode): node is PropertyFilter {
	return "operator" in node && Object.hasOwn(INVERSE, node.operator);
}

/** A negative filter's positive form. */
function inverted(node: PropertyFilter): PropertyFilter {
	const operator = INVERSE[node.operator] as PropertyFilter["operator"];
	if (operator === "is_set") {
		const { type, key, group_type } = node;
		return { type, key, ...(group_type === undefined ? {} : { group_type }), operator };
	}
	return { ...node, operator } as PropertyFilter;
}

/** The operators a missing property passes (`filters.ts`): the negative ones, and `not_between`. */
const PASS_MISSING = new Set([...Object.keys(INVERSE), "not_between"]);

/** What a property filter of `properties` is matched against: an event, a person, or a session. */
function levelOf(node: FilterNode): "event" | "person" | "session" {
	if ("any" in node || "all" in node) return "event";
	if (node.type === "cohort" || node.type === "person") return "person";
	return node.type === "session" ? "session" : "event";
}

/** What an event must be, and hold, for its session to match. */
interface EventTest {
	event: string | null;
	filters?: FilterNode;
}

/** A recording's pages, a block's: its URLs as JSON, a page a line, as `lines.ts` reads lines. */
function pagesOf(urls: string, b: Built): string {
	// `["a","b"]`: `","` is only ever between two pages, a quote within one being escaped.
	return `CASE WHEN ${urls} IS NULL OR ${urls} = '[]' THEN NULL ELSE regexp_replace(substr(${urls}, 3, ${b.dialect.textLength(urls)} - 4), '","', chr(10), 'g') END`;
}

/** A page as it is written among them: its JSON, without the quotes. */
const escaped = (page: string) => JSON.stringify(page).slice(1, -1);

/**
 * Whether a block visited a page the filter's positive form matches: over
 * its pages as JSON writes them, the value written the same way, so a page
 * is compared whole and never across two. A regular expression runs a page
 * at a time: over the lines in R2 SQL (`lines.ts`), and over the decoded
 * pages in DuckDB, whose RE2 has no classes to intersect.
 */
function visitedSql(page: VisitedPage, urls: string, b: Built): string {
	const lines = pagesOf(urls, b);
	const operator = (INVERSE[page.operator] ?? page.operator) as VisitedPage["operator"];
	if (operator === "is_set" || !("value" in page)) return `${lines} IS NOT NULL`;
	const nl = "chr(10)";
	const each = (test: (value: string) => string) =>
		page.value.length === 1
			? test(page.value[0] as string)
			: `(${page.value.map(test).join(" OR ")})`;
	const lower = (value: string) => `lower(${literal(escaped(value))})`;
	switch (operator) {
		case "exact":
			return each(
				(v) =>
					`strpos(concat(${nl}, ${lines}, ${nl}), concat(${nl}, ${literal(escaped(v))}, ${nl})) > 0`,
			);
		case "icontains":
			return each((v) => `strpos(lower(${lines}), ${lower(v)}) > 0`);
		case "starts_with":
			return each((v) => `strpos(concat(${nl}, lower(${lines})), concat(${nl}, ${lower(v)})) > 0`);
		case "ends_with":
			return each((v) => `strpos(concat(lower(${lines}), ${nl}), concat(${lower(v)}, ${nl})) > 0`);
		case "regex":
			if (b.dialect.name === "duckdb") {
				return `len(list_filter(from_json(${urls}, '["VARCHAR"]'), lambda u: ${each(
					(v) => `regexp_matches(u, ${literal(`(?s)${v}`)})`,
				)})) > 0`;
			}
			return each((v) => b.dialect.regex(lines, literal(perLine(v))));
		default:
			throw new Error(`\`visited_page\` is not compared by ${operator}`);
	}
}

/** Whether `x` is among a subquery's, or not: R2 SQL runs `(x IN (…)) IS NOT TRUE` for `NOT IN`. */
const among = (x: string, keys: string, outside = false) =>
	outside ? `(${x} IN (${keys})) IS NOT TRUE` : `${x} IN (${keys})`;

/**
 * A page of recordings: each session's sums, its times, its first page and
 * its source, as PostHog's list has them, with `arrived`, its latest block's
 * arrival, which says whether it is still going.
 */
export function recordingsList(list: RecordingsList, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { catalog, dialect, lag } = b;
	const arrivals = list.arrivals ?? {
		from: new Date(list.window.from.getTime() - ARRIVED_BEFORE_MS),
		to: new Date(Math.min(list.window.to.getTime() + ARRIVED_AFTER_MS, list.now + HOUR_MS)),
	};
	const conditions = list.conditions ?? [];
	const pages = conditions.some((condition) => condition.kind === "visited_page");
	const rowColumns = [
		...ROW_COLUMNS,
		...(pages ? ["urls"] : []),
		...(list.exposure ? ["exposures"] : []),
	];
	const scans: Scan[] = [
		{ table: "recordings", columns: [...rowColumns, "project_id"], ingest: arrivals },
	];
	// Events a session must hold: PostHog looks a day either side of the window.
	const eventsWindow = {
		from: new Date(list.window.from.getTime() - DAY_MS),
		to: new Date(list.window.to.getTime() + DAY_MS),
	};
	const since = overridesSinceWindow(eventsWindow, lag);
	const any = list.operand === "or";
	let owners = false;
	let people = false;
	let channel = false;
	let sessionReads = 0;

	/** The sessions with an event that holds any of `tests`, as a subquery's SQL, its read counted. */
	const holding = (tests: readonly EventTest[]): string => {
		const filters = tests.flatMap((test) => (test.filters ? [test.filters] : []));
		const person = filters.some((node) => filterReadsPerson(node));
		const grouped = groupTypesOf(filters.flatMap((node) => filterProperties(node)));
		const aliases = groupAliases(grouped);
		const row: RowContext = {
			dialect,
			events: "e.",
			...(person ? { person: PERSON } : {}),
			tables: b,
			groups: aliases,
		};
		const columns = new Set(["project_id", "session_id", "timestamp", "__ingest_ts"]);
		if (person) {
			owners = true;
			columns.add("person_key");
		}
		const clauses = tests.map((test) => {
			const parts: string[] = [];
			if (test.event !== null) {
				parts.push(`e.event = ${literal(test.event)}`);
				columns.add("event");
			}
			if (test.filters) {
				parts.push(filterSql(test.filters, row));
				for (const column of filterColumns(test.filters, row)) columns.add(column);
			}
			if (parts.length === 0) return "TRUE";
			return parts.length === 1 ? (parts[0] as string) : `(${parts.join(" AND ")})`;
		});
		const named = tests.map((test) => namedScan(test.event, test.filters).names ?? null);
		const names = named.some((one) => one === null)
			? undefined
			: unique(named.flatMap((one) => one ?? []));
		scans.push(
			{
				table: "events",
				columns: [...columns],
				...windowScanOf(eventsWindow, lag, b.late),
				...(names ? { names } : {}),
			},
			...filters.flatMap((node) => filterScans(node, b)),
			...groupScans(grouped),
			...(person ? [overridesScan(["from_person_key", "person_key", "version"], since)] : []),
		);
		const where = clauses.length === 1 ? clauses[0] : `(${clauses.join("\n          OR ")})`;
		return `SELECT e.session_id FROM ${catalog.events} e${
			person ? `\n        LEFT JOIN owners ov ON e.person_key = ov.from_person_key` : ""
		}${groupJoins(b, grouped, aliases, "e.")}
        WHERE ${windowSql(eventsWindow, b, "e.")}
          AND ${where}`;
	};

	/**
	 * The rows recorded under a distinct id whose person now holds the
	 * filters, all of them or any: PostHog's `PersonsPropertiesSubQuery` and
	 * `CohortPropertyGroupsSubQuery`, people as they are now.
	 */
	const personsHolding = (nodes: readonly FilterNode[], joined: "AND" | "OR"): string => {
		people = true;
		const row: RowContext = {
			dialect,
			events: "",
			current: "p.properties",
			person: "p.key",
			tables: b,
		};
		scans.push(
			{
				table: "person_distinct_ids",
				columns: ["project_id", "distinct_id", "person_id", "version"],
			},
			{
				table: "persons",
				columns: ["project_id", "id", "key", "properties", "is_deleted", "version"],
			},
			...nodes.flatMap((node) => filterScans(node, b)),
		);
		const where = nodes.map((node) => filterSql(node, row));
		return among(
			"r.distinct_id",
			`
        SELECT d.distinct_id FROM pdi_now d
        LEFT JOIN people_now p ON p.id = d.person_id
        WHERE ${where.length === 1 ? where[0] : `(${where.join(` ${joined} `)})`}
    `,
		);
	};

	/**
	 * The sessions whose session properties hold every filter: PostHog's join
	 * of `sessions`, through which a session without events has none of its
	 * properties, and so passes a filter only a missing property passes.
	 */
	const sessionsHolding = (nodes: readonly FilterNode[]): string => {
		if (
			nodes.some((node) =>
				filterProperties(node).some(
					(property) => property.type === "session" && property.key === "$channel_type",
				),
			)
		) {
			channel = true;
		}
		const row: RowContext = { dialect, events: "", session: "s." };
		const where = nodes.map((node) => filterSql(node, row)).join(" AND ");
		const held = among("r.session_id", `SELECT s.sid FROM sessions s WHERE ${where}`);
		const missing = nodes.every((node) => "operator" in node && PASS_MISSING.has(node.operator));
		// Each reference reads the events again, as R2 SQL evaluates a CTE once a reference.
		sessionReads += missing ? 2 : 1;
		if (!missing) return held;
		return `(${held} OR ${among("r.session_id", "SELECT s.sid FROM sessions s", true)})`;
	};

	// Whose: the distinct ids' rows, or the person's sessions, or both, ORed.
	const whose: string[] = [];
	if (list.distinct_ids?.length) {
		whose.push(`r.distinct_id IN (${list.distinct_ids.map(literal).join(", ")})`);
	}
	if (list.person_key) {
		owners = true;
		whose.push(`r.session_id IN (
        SELECT e.session_id FROM ${catalog.events} e
        LEFT JOIN owners ov ON e.person_key = ov.from_person_key
        WHERE ${PERSON} = ${literal(list.person_key)}
          AND ${windowSql(eventsWindow, b, "e.")}
    )`);
		scans.push(
			{
				table: "events",
				columns: ["project_id", "session_id", "person_key", "timestamp", "__ingest_ts"],
				...windowScanOf(eventsWindow, lag, b.late),
			},
			overridesScan(["from_person_key", "person_key", "version"], since),
		);
	}

	// What a session must match, joined by the operand.
	const matches: string[] = [];
	// What it must, whatever the operand: the test account filters and the blocklist.
	const always: string[] = [];
	const tests: EventTest[] = [
		...unique([...(list.events ?? [])]).map((event) => ({ event })),
		...(list.entities ?? []).map(({ event, action, filters }) => {
			const own = allOf(action ? { type: "action", action } : undefined, filters);
			return { event, ...(own ? { filters: own } : {}) };
		}),
	];
	// Under `and`, a negative filter blocks every session with an event that holds its positive form.
	const blocked: PropertyFilter[] = [];
	if (!any) {
		for (const entity of list.entities ?? []) {
			const own = entity.filters;
			const leaves = own === undefined ? [] : "all" in own ? own.all : [own];
			blocked.push(...leaves.filter(negative).map(inverted));
		}
	}
	const persons: FilterNode[] = [];
	const sessions: FilterNode[] = [];
	for (const node of list.properties ?? []) {
		const level = levelOf(node);
		if (level === "person") persons.push(node);
		else if (level === "session") sessions.push(node);
		else if (!any && negative(node)) blocked.push(inverted(node));
		else tests.push({ event: null, filters: node });
	}
	if (tests.length > 0) {
		// Any of them, in one subquery; or all, a subquery each.
		if (any) matches.push(among("r.session_id", holding(tests)));
		else for (const test of tests) matches.push(among("r.session_id", holding([test])));
	}
	if (persons.length > 0) matches.push(personsHolding(persons, any ? "OR" : "AND"));
	if (sessions.length > 0) matches.push(sessionsHolding(sessions));
	const consoleLogs = list.console_logs;
	if (consoleLogs?.filters.length) {
		const filters: FilterNode =
			consoleLogs.filters.length === 1
				? (consoleLogs.filters[0] as PropertyFilter)
				: any
					? { any: [...consoleLogs.filters] }
					: { all: [...consoleLogs.filters] };
		// A line arrives with its block; it is searched from a day before the
		// window, and to a day after its end where one was asked.
		const lineWhere = [
			projectWhere(b.project, "c."),
			`c.__ingest_ts >= ${timestamp(arrivals.from)}`,
			`c.__ingest_ts < ${timestamp(arrivals.to)}`,
			`c.timestamp >= ${timestamp(eventsWindow.from)}`,
			...(consoleLogs.bounded ? [`c.timestamp <= ${timestamp(eventsWindow.to)}`] : []),
			filterSql(filters, { dialect, events: "c." }),
		];
		matches.push(`r.session_id IN (
        SELECT c.session_id FROM ${catalog.console_logs} c
        WHERE ${lineWhere.join("\n          AND ")}
    )`);
		const keys = unique(consoleLogs.filters.map((filter) => filter.key));
		scans.push({
			table: "console_logs",
			columns: ["project_id", "session_id", "timestamp", ...keys, "__ingest_ts"],
			ingest: arrivals,
		});
	}

	// The project's test account filters, each matched as its kind is, all of them.
	const testPersons: FilterNode[] = [];
	const testSessions: FilterNode[] = [];
	for (const node of list.test_accounts ?? []) {
		const level = levelOf(node);
		if (level === "person") testPersons.push(node);
		else if (level === "session") testSessions.push(node);
		else if (negative(node)) blocked.push(inverted(node));
		else always.push(among("r.session_id", holding([{ event: null, filters: node }])));
	}
	if (testPersons.length > 0) always.push(personsHolding(testPersons, "AND"));
	if (testSessions.length > 0) always.push(sessionsHolding(testSessions));
	if (blocked.length > 0) {
		always.push(
			among("r.session_id", holding(blocked.map((filters) => ({ event: null, filters }))), true),
		);
	}

	// A row is kept when its session matches; a deletion's row always, to say it is gone.
	const held: string[] = [];
	if (whose.length === 1) held.push(whose[0] as string);
	if (whose.length > 1) held.push(`(${whose.join("\n        OR ")})`);
	if (matches.length === 1 || (matches.length > 1 && !any)) held.push(...matches);
	if (matches.length > 1 && any) held.push(`(${matches.join("\n      OR ")})`);
	held.push(...always);

	const blockWhere = [
		projectWhere(b.project, "r."),
		`r.__ingest_ts >= ${timestamp(arrivals.from)}`,
		`r.__ingest_ts < ${timestamp(arrivals.to)}`,
	];
	if (list.session_ids?.length) {
		blockWhere.push(`r.session_id IN (${list.session_ids.map(literal).join(", ")})`);
	}
	if (held.length > 0) {
		blockWhere.push(`(r.is_deleted = 1 OR (${held.join("\n      AND ")}))`);
	}

	// Each visited page, a block's and then its session's: whether any of its pages matches.
	const visited = conditions.flatMap((condition, i) =>
		condition.kind === "visited_page" ? [{ i, page: condition.page }] : [],
	);
	const flags = visited.map(({ i, page }) => ({
		block: `max(CASE WHEN ${visitedSql(page, "r.urls", b)} THEN 1 ELSE 0 END) AS vp${i}`,
		session: `max(vp${i}) AS vp${i}`,
	}));
	// A session with any block in the arm.
	if (list.exposure) {
		flags.push({
			block: `max(CASE WHEN ${exposureArmSql("r.exposures", list.exposure, b)} THEN 1 ELSE 0 END) AS in_arm`,
			session: "max(in_arm) AS in_arm",
		});
	}

	const ctes: string[] = [];
	if (owners) {
		ctes.push(`owners AS (
    SELECT from_person_key, ${dialect.first("person_key", "version DESC")} AS person_key
    FROM ${catalog.person_overrides}${overridesWhere(b.project, since)}
    GROUP BY from_person_key
)`);
	}
	if (sessionReads > 0) {
		const read = sessionsCtes(list.window, b, channel ? { channel: true } : {});
		ctes.push(...read.ctes);
		for (let i = 0; i < sessionReads; i++) scans.push(read.scan);
	}
	if (people) {
		const latest = (column: string) => `${dialect.first(column, "version DESC")} AS ${column}`;
		ctes.push(
			`pdi_now AS (
    SELECT distinct_id, ${latest("person_id")}
    FROM ${catalog.person_distinct_ids}
    WHERE ${projectWhere(b.project)}
    GROUP BY distinct_id
)`,
			`people_now AS (
    SELECT id, key, properties FROM (
        SELECT id, ${latest("key")}, ${latest("properties")}, ${latest("is_deleted")}
        FROM ${catalog.persons}
        WHERE ${projectWhere(b.project)}
        GROUP BY id
    ) latest
    WHERE is_deleted = false
)`,
		);
	}
	ctes.push(
		`blocks AS (
    SELECT r.session_id, r.block_key,
        min(r.distinct_id) AS distinct_id,
        min(r.first_timestamp) AS first_timestamp,
        max(r.last_timestamp) AS last_timestamp,
        min(r.first_url) AS first_url,
        ${SUMMED.map((c) => `max(r.${c}) AS ${c}`).join(",\n        ")},
        min(r.snapshot_source) AS snapshot_source,
        min(r.snapshot_library) AS snapshot_library,
        max(r.retention_period_days) AS retention_period_days,
        max(r.is_deleted) AS is_deleted,
        max(r.__ingest_ts) AS arrived${flags.map((flag) => `,\n        ${flag.block}`).join("")}
    FROM ${catalog.recordings} r
    WHERE ${blockWhere.join("\n      AND ")}
    GROUP BY r.session_id, r.block_key
)`,
		`recorded AS (
    SELECT session_id,
        min(distinct_id) AS distinct_id,
        min(first_timestamp) AS start_time,
        max(last_timestamp) AS end_time,
        ${dialect.first("first_url", "first_url IS NULL, first_timestamp")} AS first_url,
        ${SUMMED.map((c) => `sum(${c}) AS ${c}`).join(",\n        ")},
        ${dialect.first("snapshot_source", "first_timestamp")} AS snapshot_source,
        ${dialect.first("snapshot_library", "first_timestamp")} AS snapshot_library,
        max(retention_period_days) AS retention_period_days,
        max(is_deleted) AS is_deleted,
        max(arrived) AS arrived${flags.map((flag) => `,\n        ${flag.session}`).join("")}
    FROM blocks
    GROUP BY session_id
)`,
		// Whole seconds, as PostHog's dateDiff('SECOND', …) counts them.
		`rated AS (
    SELECT *,
        CAST(date_part('epoch', date_trunc('second', end_time)) AS BIGINT)
            - CAST(date_part('epoch', date_trunc('second', start_time)) AS BIGINT) AS duration,
        CAST(active_milliseconds AS DOUBLE) / 1000 AS active_seconds
    FROM recorded
    WHERE is_deleted = 0
      AND start_time >= ${timestamp(list.window.from)}
      AND start_time <= ${timestamp(list.window.to)}
      AND date_part('epoch', date_trunc('day', start_time)) + retention_period_days * 86400 >= ${Math.floor(list.now / 1000)}
)`,
		// PostHog's activity score: activity over everything that took time, 0 to 100.
		`scored AS (
    SELECT *,
        greatest(duration - active_seconds, 0) AS inactive_seconds,
        CASE
            WHEN mouse_activity_count + duration + console_error_count + console_log_count + console_warn_count = 0
                THEN CASE WHEN active_seconds + click_count + keypress_count + console_error_count > 0 THEN 100 ELSE 0 END
            ELSE round(least(greatest(
                (active_seconds + click_count + keypress_count + console_error_count)
                / CAST(mouse_activity_count + duration + console_error_count + console_log_count + console_warn_count AS DOUBLE)
                * 100, 0), 100), 2)
        END AS activity_score
    FROM rated
)`,
	);

	// The recording filters always hold; a recording's own among `properties` by the operand.
	const where: string[] = list.filters?.map(recordingFilterSql) ?? [];
	if (list.exposure) where.push("in_arm = 1");
	const own = conditions.map((condition, i) => {
		if (condition.kind === "sum") return recordingFilterSql(condition.filter);
		return condition.page.operator in INVERSE ? `vp${i} = 0` : `vp${i} = 1`;
	});
	if (own.length === 1 || (own.length > 1 && !any)) where.push(...own);
	if (own.length > 1 && any) where.push(`(${own.join(" OR ")})`);

	const direction = list.direction === "asc" ? "ASC" : "DESC";
	if (list.after) {
		const past = list.direction === "asc" ? ">" : "<";
		const value =
			list.order === "start_time"
				? timestamp(new Date(list.after.value))
				: String(Number(list.after.value));
		const id = literal(list.after.session_id);
		where.push(
			`(${list.order} ${past} ${value} OR (${list.order} = ${value} AND session_id ${past} ${id}))`,
		);
	}

	const sql = `WITH ${ctes.join(",\n")}
SELECT session_id, distinct_id, start_time, end_time, duration, active_seconds, inactive_seconds,
    first_url, ${SUMMED.join(", ")}, snapshot_source, snapshot_library, retention_period_days,
    arrived, activity_score
FROM scored${where.length ? `\nWHERE ${where.join("\n  AND ")}` : ""}
ORDER BY ${list.order} ${direction}, session_id ${direction}
LIMIT ${Math.trunc(list.limit) + 1}`;
	return {
		sql,
		reads: [...rowColumns, "project_id"],
		tables: unique(scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}
