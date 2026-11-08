/**
 * Error tracking's issue list (API.md §5.22), as PostHog's
 * `ErrorTrackingQuery` counts it (`products/error_tracking/backend/
 * hogql_queries/error_tracking_query_builder.py` at `6e7cc9f`): the
 * `$exception` events of a window, each in its issue, counted per issue.
 *
 * - **An event's issue** is the one ingestion linked it to,
 *   `$exception_issue_id`; or, for a fingerprint a merge or a split moved
 *   since, the issue it is in now, from the issues object, written into the
 *   SQL as PostHog once wrote its overrides table. Fingerprints are moved
 *   only by hand, so they are few.
 * - **Occurrences** are its events, each once; **sessions** its non-empty
 *   session ids; **users** its people as stored, never as merged since, as
 *   PostHog's test insists.
 * - **Volume** is its events in `buckets` bins of whole seconds from the
 *   window's start: an event in bin `⌊s / max(1, ⌊T / R⌋)⌋`, the last bin
 *   taking the remainder.
 *
 * Issue state — status, name, severity, first sighting — is the object's,
 * which the API joins, filters, orders and pages by.
 *
 * One issue's occurrences are counted two more ways, as PostHog's issue page
 * counts them: by the values of event properties (`ErrorTrackingBreakdownsQuery`,
 * `error_tracking_breakdowns_query_runner.py`), and by app release over time
 * (`ErrorTrackingReleasesQuery`, `error_tracking_releases_query_runner.py`).
 * Both count each event once, as the list does, where PostHog's `count()`
 * counts a copy stored twice by a retried batch twice: one issue's page
 * agrees with itself.
 *
 * Every count is weighted (`weight`): an occurrence counts as many as its
 * event stands for, and a session or a user as their least weight, so a
 * project sampling its visitors counts what it would have of all of them.
 * An issue, a release and a property's value are what copies of a person
 * share, and are not.
 */

import {
	type Built,
	built,
	ONCE,
	overridesCte,
	overridesSince,
	PERSON,
	personJoins,
	projectArrivalWhere,
	projectWhere,
	unique,
	weight,
	windowScanOf,
} from "./common.ts";
import { literal, MAX_LIMIT, timestamp } from "./dialect.ts";
import { BREAKDOWN_NULL_LABEL } from "./experiments.ts";
import {
	CohortJoins,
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
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

export interface ErrorIssuesScope {
	/** From its start, included, to its end, not. */
	window: TimeWindow;
	/** The question's filters: which events count. */
	filters?: FilterNode;
	/** The project's test account filters, where asked. */
	tests?: FilterNode;
	/** One issue only. */
	issue?: string;
	/**
	 * PostHog's search: every token in an exception's types, messages,
	 * sources or functions, or the `email` of the event or its person, any
	 * case; or the issue with this id.
	 */
	search?: { tokens: readonly string[]; issue?: string };
	/** Fingerprints a merge or a split moved, and the issue each is in now. */
	moved: ReadonlyArray<{ fingerprint: string; issue_id: string }>;
	/** Each issue's first and last events, whole. */
	firstEvent?: boolean;
	lastEvent?: boolean;
}

const fingerprintOf = (b: Built) =>
	b.dialect.jsonText("e.properties", literal("$exception_fingerprint"));

/** An event's issue: the one it was linked to, unless its fingerprint has moved since. */
function issueSql(b: Built, moved: ErrorIssuesScope["moved"]): string {
	const stamped = b.dialect.jsonText("e.properties", literal("$exception_issue_id"));
	if (moved.length === 0) return stamped;
	const cases = moved
		.map((one) => `WHEN ${literal(one.fingerprint)} THEN ${literal(one.issue_id)}`)
		.join(" ");
	return `CASE ${fingerprintOf(b)} ${cases} ELSE ${stamped} END`;
}

/** A token in the text, any case, as `multiSearchAnyCaseInsensitive` finds it. */
const containsSql = (text: string, token: string) =>
	`coalesce(strpos(lower(${text}), ${literal(token.toLowerCase())}) > 0, FALSE)`;

/** The searched texts: the exception's lists as their JSON, and the emails. */
function searchedTexts(b: Built): string[] {
	const text = (key: string) => b.dialect.jsonText("e.properties", literal(key));
	return [
		text("$exception_types"),
		text("$exception_values"),
		text("$exception_sources"),
		text("$exception_functions"),
		text("email"),
		b.dialect.jsonText("e.person_properties", literal("email")),
	];
}

class Reading {
	readonly row: RowContext;
	readonly columns = new Set([
		"project_id",
		"event",
		"timestamp",
		"__ingest_ts",
		"properties",
		"event_id",
		"person_key",
		"sample_interval",
	]);
	private readonly b: Built;
	private readonly joins: CohortJoins;
	private readonly grouped: string[];

	constructor(b: Built, nodes: ReadonlyArray<FilterNode | undefined>) {
		this.b = b;
		this.joins = new CohortJoins(PERSON, b);
		this.grouped = groupTypesOf(nodes.flatMap((node) => filterProperties(node)));
		this.row = {
			dialect: b.dialect,
			events: "e.",
			person: PERSON,
			joins: this.joins,
			groups: groupAliases(this.grouped),
		};
	}

	filter(node: FilterNode): string {
		for (const column of filterColumns(node, this.row)) this.columns.add(column);
		return filterSql(node, this.row);
	}

	from(): string {
		const { catalog } = this.b;
		return `${catalog.events} e${personJoins(catalog, false)}${this.joins.sql()}${groupJoins(this.b, this.grouped, this.row.groups ?? new Map(), "e.")}`;
	}

	scans(window: TimeWindow, nodes: Array<FilterNode | undefined>): Scan[] {
		return [
			{
				table: "events",
				columns: [...this.columns],
				...windowScanOf(window, this.b.lag, this.b.late),
				names: ["$exception"],
			},
			...nodes.flatMap((node) => filterScans(node, this.b)),
			...this.joins.scans(),
			...groupScans(this.grouped),
		];
	}
}

/** The window's exceptions, each with its issue: a CTE, and what it scans. */
function exceptionsCte(
	scope: ErrorIssuesScope,
	b: Built,
	carried: readonly string[],
	/** Event properties it carries as text, each as its alias: `[alias, key]`. */
	texts: ReadonlyArray<readonly [string, string]> = [],
): { cte: string; scans: Scan[] } {
	const reading = new Reading(b, [scope.filters, scope.tests]);
	const read = texts.map(([alias, key]) => {
		const property: Property = { type: "event", key };
		for (const column of propertyColumns(property, reading.row)) reading.columns.add(column);
		return `, ${propertyText(property, reading.row)} AS ${alias}`;
	});
	const issue = issueSql(b, scope.moved);
	const where = [
		...projectArrivalWhere(scope.window, b, "e."),
		`e.timestamp >= ${timestamp(scope.window.from)}`,
		`e.timestamp < ${timestamp(scope.window.to)}`,
		"e.event = '$exception'",
		`${fingerprintOf(b)} IS NOT NULL`,
	];
	if (scope.filters) where.push(reading.filter(scope.filters));
	if (scope.tests) where.push(reading.filter(scope.tests));
	if (scope.search && scope.search.tokens.length > 0) {
		reading.columns.add("person_properties");
		const texts = searchedTexts(b);
		const every = scope.search.tokens
			.map((token) => `(${texts.map((text) => containsSql(text, token)).join(" OR ")})`)
			.join(" AND ");
		where.push(
			scope.search.issue === undefined
				? every
				: `((${every}) OR ${issue} = ${literal(scope.search.issue)})`,
		);
	}
	for (const column of carried) reading.columns.add(column);
	// Each event once, so an occurrence is a sum of weights; and its weight, `w`.
	const cte = `exceptions AS (
    SELECT ${issue} AS issue_id, ${weight("e")} AS w${carried.map((column) => `, e.${column}`).join("")}${read.join("")}
    FROM ${reading.from()}
    WHERE ${where.join("\n      AND ")}
    ${ONCE}
)`;
	return { cte, scans: reading.scans(scope.window, [scope.filters, scope.tests]) };
}

function planOf(
	cte: { cte: string; scans: Scan[] },
	select: string,
	b: Built,
	/** What the select reads itself, beside the exceptions. */
	more: Scan[] = [],
): QueryPlan {
	const events = cte.scans.filter((scan) => scan.table === "events");
	const overrides = overridesCte(b, overridesSince(events));
	const scans = [...cte.scans, ...more];
	return {
		sql: `WITH ${overrides},\n${cte.cte}\n${select}`,
		reads: unique(scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(scans.map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/** A count as a sum of weights, as an integer: DuckDB's sum of integers is a wider one, written as text. */
const COUNT = (weights: string) => `CAST(sum(${weights}) AS BIGINT)`;

const issueWhere = (scope: ErrorIssuesScope) =>
	`WHERE issue_id IS NOT NULL${scope.issue === undefined ? "" : ` AND issue_id = ${literal(scope.issue)}`}`;

/**
 * Each issue's exceptions that arrived in an hour, by when ingest took them
 * (`__ingest_ts`), each event once, under the issue it was linked to: what
 * reconciliation holds the issues shards' own count of that hour to (the
 * urgent errors path's step 11). Unweighted, as a shard counts each link.
 */
export function issueArrivalsQuery(hour: Date, given: BuildOptions): QueryPlan {
	const b = built(given);
	const to = new Date(hour.getTime() + 3_600_000);
	const stamped = b.dialect.jsonText("e.properties", literal("$exception_issue_id"));
	const sql = `SELECT issue_id, count(*) AS arrived
FROM (
    SELECT ${stamped} AS issue_id
    FROM ${b.catalog.events} e
    WHERE ${projectWhere(b.project, "e.")}
      AND e.__ingest_ts >= ${timestamp(hour)}
      AND e.__ingest_ts < ${timestamp(to)}
      AND e.event = '$exception'
    ${ONCE}
) arrived
WHERE issue_id IS NOT NULL
GROUP BY issue_id
LIMIT 100000`;
	const scans: Scan[] = [
		{
			table: "events",
			columns: ["project_id", "__ingest_ts", "event", "event_id", "properties"],
			ingest: { from: hour, to },
			names: ["$exception"],
		},
	];
	return {
		sql,
		reads: scans[0]?.columns ?? [],
		tables: ["events"],
		source: "raw",
		scans,
	};
}

/** Each issue's arrivals, as `issueArrivalsQuery` answers them. */
export function readIssueArrivals(
	rows: ReadonlyArray<Record<string, unknown>>,
): Map<string, number> {
	const out = new Map<string, number>();
	for (const row of rows) {
		if (typeof row.issue_id !== "string") continue;
		out.set(row.issue_id, Number(row.arrived ?? 0));
	}
	return out;
}

/** Each issue's numbers in the window: one row an issue with an event in it. */
export function errorIssuesQuery(scope: ErrorIssuesScope, given: BuildOptions): QueryPlan {
	const b = built(given);
	const carried = [
		"event_id",
		"session_id",
		"person_id",
		"timestamp",
		"lib",
		"distinct_id",
		"properties",
	];
	const cte = exceptionsCte(scope, b, carried);
	const order = "timestamp, event_id";
	const text = (key: string) => b.dialect.jsonText("properties", literal(key));
	const ends = [
		...(scope.firstEvent
			? [
					`${b.dialect.first("event_id", order)} AS first_uuid`,
					`${b.dialect.first("distinct_id", order)} AS first_distinct_id`,
					`min(timestamp) AS first_timestamp`,
					`${b.dialect.first("properties", order)} AS first_properties`,
				]
			: []),
		...(scope.lastEvent
			? [
					`${b.dialect.last("event_id", order)} AS last_uuid`,
					`${b.dialect.last("distinct_id", order)} AS last_distinct_id`,
					`${b.dialect.last("properties", order)} AS last_properties`,
				]
			: // The latest event's, only where its stack was stored pending: its names are read
				// translated (§5.22), as last_event's are.
				[
					`${b.dialect.last(`CASE WHEN ${text("$exception_symbolication")} = 'pending' THEN properties END`, order)} AS pending_properties`,
				]),
	];
	// A session and a user once each, at their least weight: the first of theirs by it. Not by
	// the issue where one is asked: DataFusion's plan check refuses a window partitioned by a
	// column the filter fixes (DataFusion 54, measured 2026-11-02).
	const by = scope.issue === undefined ? "issue_id, " : "";
	const select = `SELECT issue_id,
    ${COUNT("w")} AS occurrences,
    coalesce(${COUNT("CASE WHEN session_rank = 1 AND session_id <> '' THEN w END")}, 0) AS sessions,
    coalesce(${COUNT("CASE WHEN user_rank = 1 AND person_id IS NOT NULL THEN w END")}, 0) AS users,
    max(timestamp) AS last_seen,
    ${b.dialect.last(text("$exception_functions"), order)} AS functions,
    ${b.dialect.last(text("$exception_sources"), order)} AS sources,
    ${b.dialect.last("lib", order)} AS library${ends.map((one) => `,\n    ${one}`).join("")}
FROM (
    SELECT *,
        row_number() OVER (PARTITION BY ${by}session_id ORDER BY w) AS session_rank,
        row_number() OVER (PARTITION BY ${by}person_id ORDER BY w) AS user_rank
    FROM exceptions
    ${issueWhere(scope)}
) ranked
GROUP BY issue_id
LIMIT 100000`;
	return planOf(cte, select, b);
}

/** The bins' width in whole seconds: PostHog's `max(1, ⌊T / R⌋)`. */
export function binSeconds(window: TimeWindow, buckets: number): number {
	const seconds = Math.floor(window.to.getTime() / 1000) - Math.floor(window.from.getTime() / 1000);
	return Math.max(1, Math.floor(seconds / buckets));
}

/** Each issue's events in each of `buckets` bins of the window. */
export function errorIssueVolumeQuery(
	scope: ErrorIssuesScope,
	buckets: number,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const cte = exceptionsCte(scope, b, ["event_id", "timestamp"]);
	const from = Math.floor(scope.window.from.getTime() / 1000);
	const step = binSeconds(scope.window, buckets);
	const seconds = `CAST(floor(date_part('epoch', timestamp)) AS BIGINT) - ${from}`;
	const raw = `CAST(floor((${seconds}) / ${step}.0) AS BIGINT)`;
	const bin = `CASE WHEN ${raw} > ${buckets - 1} THEN ${buckets - 1} ELSE ${raw} END`;
	const select = `SELECT issue_id, bin, ${COUNT("w")} AS occurrences
FROM (
    SELECT issue_id, w, ${bin} AS bin
    FROM exceptions
    ${issueWhere(scope)}
) binned
GROUP BY issue_id, bin
LIMIT 100000`;
	return planOf(cte, select, b);
}

/** One issue's occurrences, to break down or to count by release. */
export type OneIssueScope = ErrorIssuesScope & { issue: string };

/**
 * One issue's occurrences by each property's values, as PostHog's
 * `ErrorTrackingBreakdownsQuery` counts them: a property's value as text,
 * PostHog's `$$_posthog_breakdown_null_$$` where it has none; the values
 * with the most occurrences, `limit` of each property, ties by value; and
 * each property's every occurrence. The properties are counted in one pass,
 * a grouping set each.
 */
export function errorIssueBreakdownsQuery(
	scope: OneIssueScope,
	properties: readonly string[],
	limit: number,
	given: BuildOptions,
): QueryPlan {
	if (properties.length === 0) throw new Error("A breakdown names a property");
	const b = built(given);
	const aliases = properties.map((_, i) => `v${i}`);
	const cte = exceptionsCte(
		scope,
		b,
		["event_id"],
		properties.map((key, i) => [aliases[i] as string, key] as const),
	);
	const labelled = aliases.map(
		(alias) => `coalesce(${alias}, ${literal(BREAKDOWN_NULL_LABEL)}) AS ${alias}`,
	);
	const which = aliases.map((alias, i) => `WHEN ${alias} IS NOT NULL THEN ${i}`).join(" ");
	const select = `SELECT property, value, occurrences, total
FROM (
    SELECT property, value, occurrences,
        sum(occurrences) OVER (PARTITION BY property) AS total,
        row_number() OVER (PARTITION BY property ORDER BY occurrences DESC, value) AS place
    FROM (
        SELECT CASE ${which} END AS property, coalesce(${aliases.join(", ")}) AS value, occurrences
        FROM (
            SELECT ${aliases.join(", ")}, ${COUNT("w")} AS occurrences
            FROM (
                SELECT w, ${labelled.join(", ")}
                FROM exceptions
                ${issueWhere(scope)}
            ) labelled
            GROUP BY GROUPING SETS (${aliases.map((alias) => `(${alias})`).join(", ")})
        ) grouped
    ) valued
) ranked
WHERE place <= ${Math.max(0, Math.floor(limit))}
ORDER BY property, occurrences DESC, value`;
	return planOf(cte, select, b);
}

/** A property's most frequent values, and its every occurrence. */
export interface IssueBreakdown {
	values: Array<{ value: string; count: number }>;
	total_count: number;
}

/** The breakdowns by property name, as PostHog answers them: only properties with a value. */
export function readIssueBreakdowns(
	rows: ReadonlyArray<Record<string, unknown>>,
	properties: readonly string[],
): Record<string, IssueBreakdown> {
	const out: Record<string, IssueBreakdown> = Object.create(null);
	for (const row of rows) {
		const name = properties[asNumber(row.property)];
		if (name === undefined) continue;
		const breakdown = (out[name] ??= { values: [], total_count: asNumber(row.total) });
		breakdown.values.push({ value: String(row.value), count: asNumber(row.occurrences) });
	}
	return out;
}

/** PostHog's cap on the releases its query hands back for folding: `MAX_QUERY_RELEASES`. */
export const MAX_QUERY_RELEASES = 5000;

/**
 * One issue's occurrences by app release, in bins of `bucketSeconds` from
 * the epoch, as PostHog's `ErrorTrackingReleasesQuery` counts them: a
 * release its event's `$app_namespace`, `$app_version` and `$app_build`, as
 * text. The releases with the most occurrences, ties by release, as many
 * as asked; each row a release's bin.
 */
export function errorIssueReleasesQuery(
	scope: OneIssueScope,
	bins: {
		/** Each bin's width, in seconds. */
		seconds: number;
		/** The most releases handed back: `MAX_QUERY_RELEASES` unless said. */
		releases?: number;
	},
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const cte = exceptionsCte(
		scope,
		b,
		["timestamp", "event_id"],
		[
			["namespace", "$app_namespace"],
			["version", "$app_version"],
			["build", "$app_build"],
		],
	);
	const step = Math.max(1, Math.floor(bins.seconds));
	const releases = Math.max(1, Math.floor(bins.releases ?? MAX_QUERY_RELEASES));
	const bucket = `CAST(floor(date_part('epoch', timestamp) / ${step}.0) AS BIGINT) * ${step}`;
	const release = "namespace, version, build";
	const select = `SELECT ${release}, bucket, occurrences, total
FROM (
    SELECT ${release}, bucket, occurrences, total,
        dense_rank() OVER (ORDER BY total DESC, namespace NULLS LAST, version NULLS LAST, build NULLS LAST) AS place
    FROM (
        SELECT ${release}, bucket, occurrences,
            sum(occurrences) OVER (PARTITION BY ${release}) AS total
        FROM (
            SELECT ${release}, bucket, ${COUNT("w")} AS occurrences
            FROM (
                SELECT ${release}, ${bucket} AS bucket, w
                FROM exceptions
                ${issueWhere(scope)}
            ) binned
            GROUP BY ${release}, bucket
        ) counted
    ) totalled
) ranked
WHERE place <= ${releases}
LIMIT ${MAX_LIMIT}`;
	return planOf(cte, select, b);
}

/** A release's occurrences in one bin, as the SQL answers them. */
export interface IssueReleaseRow {
	namespace: string | null;
	version: string | null;
	build: string | null;
	/** The bin's start, epoch seconds. */
	bucket: number;
	occurrences: number;
}

const textOrNull = (value: unknown) =>
	value === null || value === undefined ? null : String(value);

export function readIssueReleaseRows(
	rows: ReadonlyArray<Record<string, unknown>>,
): IssueReleaseRow[] {
	return rows.map((row) => ({
		namespace: textOrNull(row.namespace),
		version: textOrNull(row.version),
		build: textOrNull(row.build),
		bucket: asNumber(row.bucket),
		occurrences: asNumber(row.occurrences),
	}));
}

/**
 * Which issues go with sessions not doing an event, as PostHog's
 * `ErrorTrackingIssueCorrelationQuery` counts them
 * (`error_tracking_issue_correlation_query_runner.py`), over the sessions
 * with an event in the window: for each issue with an exception in one,
 * the sessions it is in (`a`); for each event asked, those also doing the
 * event (`w<k>`) and those doing it after the issue's first exception
 * (`f<k>`); and every session (`n`) and those doing each event (`b<k>`).
 * An issue's last exception in a session (`last_seen`), and its `$lib`.
 */
export function errorIssueCorrelationQuery(
	scope: Pick<ErrorIssuesScope, "window" | "moved">,
	events: readonly string[],
	given: BuildOptions,
): QueryPlan {
	if (events.length === 0) throw new Error("A correlation names an event");
	const b = built(given);
	const cte = exceptionsCte({ window: scope.window, moved: scope.moved }, b, [
		"event_id",
		"session_id",
		"timestamp",
		"lib",
	]);
	const ks = events.map((_, k) => k);
	const where = [
		...projectArrivalWhere(scope.window, b, "s."),
		`s.timestamp >= ${timestamp(scope.window.from)}`,
		`s.timestamp < ${timestamp(scope.window.to)}`,
		"s.session_id <> ''",
	];
	const firstOf = (k: number) =>
		`min(CASE WHEN s.event = ${literal(events[k] as string)} THEN s.timestamp END) AS s${k}`;
	const select = `,
sessions AS (
    SELECT s.session_id, min(${weight("s")}) AS w${ks.map((k) => `, ${firstOf(k)}`).join("")}
    FROM ${b.catalog.events} s
    WHERE ${where.join("\n      AND ")}
    GROUP BY s.session_id
),
firsts AS (
    SELECT session_id, issue_id, min(timestamp) AS first_at, max(timestamp) AS last_at,
        ${b.dialect.last("lib", "timestamp, event_id")} AS library
    FROM exceptions
    WHERE issue_id IS NOT NULL AND session_id <> ''
    GROUP BY session_id, issue_id
),
totals AS (
    SELECT ${COUNT("w")} AS n${ks.map((k) => `, ${COUNT(`CASE WHEN s${k} IS NOT NULL THEN w ELSE 0 END`)} AS b${k}`).join("")}
    FROM sessions
)
SELECT f.issue_id, max(f.last_at) AS last_seen,
    ${b.dialect.last("f.library", "f.last_at, f.session_id")} AS library,
    ${COUNT("s.w")} AS a,
    max(t.n) AS n${ks
			.map(
				(k) => `,
    ${COUNT(`CASE WHEN s.s${k} IS NOT NULL THEN s.w ELSE 0 END`)} AS w${k},
    ${COUNT(`CASE WHEN f.first_at < s.s${k} THEN s.w ELSE 0 END`)} AS f${k},
    max(t.b${k}) AS b${k}`,
			)
			.join("")}
FROM firsts f
JOIN sessions s ON s.session_id = f.session_id
CROSS JOIN totals t
GROUP BY f.issue_id
LIMIT ${MAX_LIMIT}`;
	const sessions: Scan = {
		table: "events",
		columns: ["project_id", "event", "timestamp", "__ingest_ts", "session_id", "sample_interval"],
		...windowScanOf(scope.window, b.lag, b.late),
	};
	return planOf(cte, select, b, [sessions]);
}

/** PostHog's four counts of sessions, for an issue and an event. */
export interface Population {
	/** The issue's first exception, then the event. */
	both: number;
	/** The event, and none of the issue's exceptions. */
	success_only: number;
	/** The issue's exception, and not the event. */
	exception_only: number;
	/** Neither. */
	neither: number;
}

/** An issue's sessions, against each event asked. */
export interface IssueCorrelation {
	issue_id: string;
	last_seen: unknown;
	library: string | null;
	/** By event, as asked. */
	populations: Population[];
}

export function readIssueCorrelations(
	rows: ReadonlyArray<Record<string, unknown>>,
	events: readonly string[],
): IssueCorrelation[] {
	return rows.map((row) => {
		const a = asNumber(row.a);
		const n = asNumber(row.n);
		return {
			issue_id: String(row.issue_id),
			last_seen: row.last_seen,
			library: typeof row.library === "string" ? row.library : null,
			populations: events.map((_, k) => {
				const doing = asNumber(row[`b${k}`]);
				const also = asNumber(row[`w${k}`]);
				return {
					both: asNumber(row[`f${k}`]),
					success_only: doing - also,
					exception_only: a - also,
					neither: n - a - doing + also,
				};
			}),
		};
	});
}

/** An event as PostHog's issue list gives a first or last one. */
export interface IssueEvent {
	uuid: string;
	distinct_id: string;
	timestamp: unknown;
	properties: string;
}

/** An issue's numbers, as the SQL answers them. */
export interface IssueCounts {
	issue_id: string;
	occurrences: number;
	sessions: number;
	users: number;
	last_seen: unknown;
	/** The last of the latest event's in-app functions, and sources. */
	function: string | null;
	source: string | null;
	library: string | null;
	first_event?: IssueEvent | null;
	last_event?: IssueEvent | null;
	/** The latest event's properties where its stack was stored pending, last_event not asked. */
	pending?: string | null;
}

/** The last element of a JSON list of texts, as `$exception_functions[-1]` reads it. */
function lastOf(text: unknown): string | null {
	if (typeof text !== "string") return null;
	try {
		const list: unknown = JSON.parse(text);
		if (!Array.isArray(list) || list.length === 0) return null;
		const last = list[list.length - 1];
		return typeof last === "string" ? last : null;
	} catch {
		return null;
	}
}

const asNumber = (value: unknown) =>
	typeof value === "bigint" ? Number(value) : Number(value ?? 0);

export function readErrorIssues(rows: ReadonlyArray<Record<string, unknown>>): IssueCounts[] {
	return rows.map((row) => {
		const event = (prefix: "first" | "last"): IssueEvent | null =>
			row[`${prefix}_uuid`] === null || row[`${prefix}_uuid`] === undefined
				? null
				: {
						uuid: String(row[`${prefix}_uuid`]),
						distinct_id: String(row[`${prefix}_distinct_id`] ?? ""),
						timestamp: prefix === "first" ? row.first_timestamp : row.last_seen,
						properties: String(row[`${prefix}_properties`] ?? "{}"),
					};
		return {
			issue_id: String(row.issue_id),
			occurrences: asNumber(row.occurrences),
			sessions: asNumber(row.sessions),
			users: asNumber(row.users),
			last_seen: row.last_seen,
			function: lastOf(row.functions),
			source: lastOf(row.sources),
			library: typeof row.library === "string" ? row.library : null,
			...("first_uuid" in row ? { first_event: event("first") } : {}),
			...("last_uuid" in row ? { last_event: event("last") } : {}),
			...("pending_properties" in row
				? {
						pending: typeof row.pending_properties === "string" ? row.pending_properties : null,
					}
				: {}),
		};
	});
}

/** Each issue's counts in each bin, as `buckets` numbers. */
export function readIssueVolumes(
	rows: ReadonlyArray<Record<string, unknown>>,
	buckets: number,
): Map<string, number[]> {
	const volumes = new Map<string, number[]>();
	for (const row of rows) {
		const id = String(row.issue_id);
		const bins = volumes.get(id) ?? Array.from({ length: buckets }, () => 0);
		const bin = asNumber(row.bin);
		if (bin >= 0 && bin < buckets) bins[bin] = (bins[bin] ?? 0) + asNumber(row.occurrences);
		volumes.set(id, bins);
	}
	return volumes;
}
