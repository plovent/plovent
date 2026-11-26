/**
 * What surveys' answers are, read back (API.md §5.19), as PostHog's survey
 * API reads them (`products/surveys/backend/responses/` at `6e7cc9f`).
 *
 * A survey's responses are its events: `survey sent`, and a `survey
 * dismissed` or `survey abandoned` that says it was partly answered. One
 * respondent's answers can come in several of them, which share a
 * `$survey_submission_id`; an event without one is a submission of its own.
 *
 * - **Counted**, a submission is its latest event, the greater uuid
 *   breaking a tie (`stats.py`'s `argMax(uuid, tuple(timestamp, uuid))`),
 *   and an archived response is left out by that event's uuid.
 * - **Answered**, a submission's answer to each question is the latest one
 *   given (`fetch_rows.py`'s `argMaxIf`).
 * - **An answer** is `$survey_response_<question id>`, or the older
 *   `$survey_response_<index>` (`$survey_response` for the first), empty
 *   being none: PostHog's `getSurveyResponse`.
 * - **People** are each event's `person_id` as it was written, as PostHog
 *   counts them without merges.
 * - **Weighted** (`weight`): a submission, its latest event, counts as many
 *   as that event stands for, and a person as their least weight, so a
 *   sampled project's counts are those of everyone it kept one of. An
 *   answer's value is the same to every one of them, so it is not; nor is
 *   the responses list, whose rows are the submissions kept.
 *
 * Windows are instants, both ends included; with no end, everything since.
 *
 * A window function's keys here are columns of a stage below it (`found`,
 * then `ev`; `ev`, then `merged`), never a property read written into its
 * `PARTITION BY` or `ORDER BY`: DuckDB, from 2.0, refuses a volatile key,
 * which a read held there to Basin SQL's cap on a JSON document is
 * (`JSON_CAP_MACROS` in `duckdb.ts`).
 */

import { type Built, built, projectArrivalWhere, weight, windowScanOf } from "./common.ts";
import { literal, timestamp } from "./dialect.ts";
import { propertyColumns, propertyText, type RowContext } from "./filters.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

export const SURVEY_SHOWN = "survey shown";
export const SURVEY_DISMISSED_EVENT = "survey dismissed";
export const SURVEY_SENT = "survey sent";
export const SURVEY_ABANDONED = "survey abandoned";

/** A survey's question, as its answers are found: by its id, and where it was. */
export interface SurveyQuestionRef {
	id: string;
	/** Its place in the survey, from 0. */
	index: number;
	type: string;
}

/** A window of instants, both ends included; no end is everything since. */
export interface SurveyWindow {
	from: Date;
	to: Date | null;
}

/** The project's responses' archive: the uuids left out where asked. */
type Excluded = readonly string[];

const row = (b: Built): RowContext => ({ dialect: b.dialect, events: "e." });

const prop = (b: Built, key: string) => propertyText({ type: "event", key }, row(b));

/** PostHog's `RESPONSE_EVENT_FILTER`: sent, or closed partly answered. */
function responseSql(b: Built): string {
	const partly = `coalesce(${prop(b, "$survey_partially_completed")}, '') = 'true'`;
	return `(e.event = ${literal(SURVEY_SENT)} OR (e.event IN (${literal(SURVEY_DISMISSED_EVENT)}, ${literal(SURVEY_ABANDONED)}) AND ${partly}))`;
}

/** PostHog's `SUBMISSION_GROUPING_KEY`: the submission id, or the event's own. */
function submissionSql(b: Built): string {
	const id = prop(b, "$survey_submission_id");
	return `CASE WHEN coalesce(${id}, '') = '' THEN e.event_id ELSE ${id} END`;
}

/** PostHog's `getSurveyResponse(index, id)`: by id, then by index, empty being none. */
export function answerSql(b: Built, question: SurveyQuestionRef): string {
	const byIndex = question.index === 0 ? "$survey_response" : `$survey_response_${question.index}`;
	const byId = question.id ? `nullif(${prop(b, `$survey_response_${question.id}`)}, ''), ` : "";
	return `coalesce(${byId}nullif(${prop(b, byIndex)}, ''))`;
}

/** Whether an answer has anything but spaces in it: ClickHouse's `trim` takes only spaces. */
const answered = (b: Built, answer: string) =>
	b.dialect.regex(`coalesce(${answer}, '')`, literal("[^ ]"));

/** The window's predicates: its arrivals, to prune, then when it happened, both ends in. */
function windowWhere(b: Built, window: SurveyWindow, now: Date): string[] {
	const to = window.to ?? now;
	const arrivals: TimeWindow = { from: window.from, to: new Date(to.getTime() + 1) };
	return [
		...projectArrivalWhere(arrivals, b, "e."),
		`e.timestamp >= ${timestamp(window.from)}`,
		...(window.to ? [`e.timestamp <= ${timestamp(window.to)}`] : []),
	];
}

function scanOf(
	b: Built,
	window: SurveyWindow,
	now: Date,
	columns: string[],
	names?: string[],
): Scan {
	const to = window.to ?? now;
	return {
		table: "events",
		columns: [
			...new Set([
				"project_id",
				"__ingest_ts",
				"timestamp",
				"event",
				"event_id",
				"sample_interval",
				...columns,
			]),
		],
		...windowScanOf({ from: window.from, to: new Date(to.getTime() + 1) }, b.lag, b.late),
		...(names ? { names } : {}),
	};
}

function plan(sql: string, scans: Scan[]): QueryPlan {
	return {
		sql,
		reads: [...new Set(scans.flatMap((scan) => scan.columns))],
		tables: ["events"],
		source: "raw",
		scans,
	};
}

/** Instants out of SQL: microseconds since the epoch, exact. */
const micros = (expr: string) => `CAST(round(date_part('epoch', ${expr}) * 1000000) AS BIGINT)`;

const notIn = (column: string, uuids: Excluded) =>
	uuids.length > 0 ? [`${column} NOT IN (${uuids.map(literal).join(", ")})`] : [];

const SURVEY_EVENTS = [SURVEY_SHOWN, SURVEY_DISMISSED_EVENT, SURVEY_SENT, SURVEY_ABANDONED];

export interface SurveyStatsQuery {
	/** The surveys counted: one, or every survey of the project not archived. */
	surveys: readonly string[];
	window: SurveyWindow;
	/** Archived responses left out, where asked. */
	excluded: Excluded;
	now: Date;
}

/**
 * A survey's stats (`get_survey_stats`, `stats.py:199-366`): each kind of
 * event counted, with its people and its first and last; a response being a
 * submission's latest event, and counting as sent; and how many people both
 * dismissed it and answered it, whom the dismissals' people leave out.
 */
export function surveyStatsQuery(query: SurveyStatsQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { catalog } = b;
	const response = responseSql(b);
	const surveyId = prop(b, "$survey_id");
	const where = [
		...windowWhere(b, query.window, query.now),
		`${surveyId} IN (${query.surveys.map(literal).join(", ")})`,
		`(e.event IN (${[SURVEY_SHOWN, SURVEY_DISMISSED_EVENT, SURVEY_SENT].map(literal).join(", ")}) OR ${response})`,
	];
	const sql = `WITH found AS (
  SELECT e.event AS event, e.event_id AS uuid, e.person_id AS person_id, e.timestamp AS ts,
    ${response} AS response, ${weight("e")} AS w,
    ${surveyId} AS survey, ${submissionSql(b)} AS sub
  FROM ${catalog.events} e
  WHERE ${where.join("\n    AND ")}
),
ev AS (
  SELECT event, uuid, person_id, ts, response, w,
    row_number() OVER (PARTITION BY survey, sub, response ORDER BY ts DESC, uuid DESC) AS rn
  FROM found
),
kept AS (
  SELECT * FROM ev${query.excluded.length > 0 ? `\n  WHERE ${notIn("uuid", query.excluded).join(" AND ")}` : ""}
),
counted AS (
  SELECT CASE WHEN response THEN ${literal(SURVEY_SENT)} ELSE event END AS event_name, person_id, ts, w,
    row_number() OVER (PARTITION BY CASE WHEN response THEN ${literal(SURVEY_SENT)} ELSE event END, person_id ORDER BY w) AS person_rank
  FROM kept
  WHERE NOT response OR rn = 1
)
SELECT event_name, CAST(sum(w) AS BIGINT) AS total_count,
  coalesce(CAST(sum(CASE WHEN person_rank = 1 AND person_id IS NOT NULL THEN w END) AS BIGINT), 0) AS unique_persons,
  ${micros("min(ts)")} AS first_seen, ${micros("max(ts)")} AS last_seen
FROM counted
GROUP BY event_name
UNION ALL
SELECT 'dismissed_and_sent' AS event_name, coalesce(CAST(sum(w) AS BIGINT), 0) AS total_count, 0 AS unique_persons,
  CAST(NULL AS BIGINT) AS first_seen, CAST(NULL AS BIGINT) AS last_seen
FROM (
  SELECT person_id, min(w) AS w FROM kept
  WHERE event = ${literal(SURVEY_DISMISSED_EVENT)} OR response
  GROUP BY person_id
  HAVING sum(CASE WHEN event = ${literal(SURVEY_DISMISSED_EVENT)} AND NOT response THEN 1 ELSE 0 END) > 0
    AND sum(CASE WHEN response THEN 1 ELSE 0 END) > 0
) both_ways`;
	return plan(sql, [
		scanOf(b, query.window, query.now, ["person_id", "properties"], SURVEY_EVENTS),
	]);
}

export interface SurveyEventStats {
	total_count: number;
	unique_persons: number;
	first_seen: string | null;
	last_seen: string | null;
	unique_persons_only_seen: number;
	total_count_only_seen: number;
}

export interface SurveyRates {
	response_rate: number;
	dismissal_rate: number;
	unique_users_response_rate: number;
	unique_users_dismissal_rate: number;
}

/** An instant as PostHog's stats write it (`_isoformat_utc_z`): microseconds where there are any. */
export function utcZ(microseconds: number): string {
	const at = new Date(Math.floor(microseconds / 1000)).toISOString().slice(0, 19);
	const fraction = microseconds % 1_000_000;
	return fraction === 0 ? `${at}Z` : `${at}.${String(fraction).padStart(6, "0")}Z`;
}

/** Python's `round(x, 2)` on a share, as PostHog's rates are rounded. */
function percent(
	part: number,
	whole: number,
	round: (x: number, digits: number) => number,
): number {
	return round((part / whole) * 100, 2);
}

/**
 * PostHog's stats from the rows (`stats.py:100-178, 327-366`): the three
 * kinds, each zero where none; dismissals' people less those who also
 * answered; who only saw it; and the rates, zero where nobody saw it.
 */
export function readSurveyStats(
	rows: ReadonlyArray<Record<string, unknown>>,
	round: (x: number, digits: number) => number,
): { stats: Record<string, SurveyEventStats>; rates: SurveyRates } {
	const empty = (): SurveyEventStats => ({
		total_count: 0,
		unique_persons: 0,
		first_seen: null,
		last_seen: null,
		unique_persons_only_seen: 0,
		total_count_only_seen: 0,
	});
	const stats: Record<string, SurveyEventStats> = {
		[SURVEY_SHOWN]: empty(),
		[SURVEY_DISMISSED_EVENT]: empty(),
		[SURVEY_SENT]: empty(),
	};
	let both = 0;
	for (const one of rows) {
		const name = String(one.event_name);
		if (name === "dismissed_and_sent") {
			both = Number(one.total_count);
			continue;
		}
		const kind = stats[name];
		if (!kind) continue;
		kind.total_count = Number(one.total_count);
		kind.unique_persons = Number(one.unique_persons);
		kind.first_seen = one.first_seen === null ? null : utcZ(Number(one.first_seen));
		kind.last_seen = one.last_seen === null ? null : utcZ(Number(one.last_seen));
	}
	const shown = stats[SURVEY_SHOWN] as SurveyEventStats;
	const dismissed = stats[SURVEY_DISMISSED_EVENT] as SurveyEventStats;
	const sent = stats[SURVEY_SENT] as SurveyEventStats;
	dismissed.unique_persons = Math.max(0, dismissed.unique_persons - both);
	shown.unique_persons_only_seen = Math.max(
		0,
		shown.unique_persons - dismissed.unique_persons - sent.unique_persons,
	);
	shown.total_count_only_seen = Math.max(
		0,
		shown.total_count - dismissed.total_count - sent.total_count,
	);
	const rates: SurveyRates =
		shown.total_count > 0
			? {
					response_rate: percent(sent.total_count, shown.total_count, round),
					dismissal_rate: percent(dismissed.total_count, shown.total_count, round),
					unique_users_response_rate:
						shown.unique_persons > 0
							? percent(sent.unique_persons, shown.unique_persons, round)
							: 0,
					unique_users_dismissal_rate:
						shown.unique_persons > 0
							? percent(dismissed.unique_persons, shown.unique_persons, round)
							: 0,
				}
			: {
					response_rate: 0,
					dismissal_rate: 0,
					unique_users_response_rate: 0,
					unique_users_dismissal_rate: 0,
				};
	return { stats, rates };
}

export interface ResponsesCountQuery {
	/** The earliest launch of any survey of the project: responses from then on. */
	since: Date;
	/** Only these surveys; null for any. */
	surveys: readonly string[] | null;
	excluded: Excluded;
	now: Date;
}

/** `responses_count` (`stats.py:369-417`): each survey's submissions since the first launch. */
export function responsesCountQuery(query: ResponsesCountQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const surveyId = prop(b, "$survey_id");
	const window = { from: query.since, to: null };
	const where = [
		...windowWhere(b, window, query.now),
		responseSql(b),
		...(query.surveys ? [`${surveyId} IN (${query.surveys.map(literal).join(", ")})`] : []),
	];
	const sql = `WITH found AS (
  SELECT ${surveyId} AS survey_id, e.event_id AS uuid, e.timestamp AS ts, ${weight("e")} AS w,
    ${submissionSql(b)} AS sub
  FROM ${b.catalog.events} e
  WHERE ${where.join("\n    AND ")}
),
ev AS (
  SELECT survey_id, uuid, w,
    row_number() OVER (PARTITION BY survey_id, sub ORDER BY ts DESC, uuid DESC) AS rn
  FROM found
)
SELECT survey_id, CAST(sum(w) AS BIGINT) AS responses
FROM ev
WHERE ${["rn = 1", ...notIn("uuid", query.excluded)].join(" AND ")}
GROUP BY survey_id`;
	return plan(sql, [
		scanOf(
			b,
			window,
			query.now,
			["properties"],
			[SURVEY_SENT, SURVEY_DISMISSED_EVENT, SURVEY_ABANDONED],
		),
	]);
}

/** The metadata a response row carries: PostHog's `_METADATA_COLUMNS`. */
export const RESPONSE_EXTRA = [
	["session_id", "$session_id"],
	["device_type", "$device_type"],
	["browser", "$browser"],
	["os", "$os"],
	["geoip_country_code", "$geoip_country_code"],
	["geoip_country_name", "$geoip_country_name"],
	["geoip_city_name", "$geoip_city_name"],
	["current_url", "$current_url"],
	["iteration", "$survey_iteration"],
] as const;

export interface SurveyResponsesQuery {
	survey: string;
	questions: readonly SurveyQuestionRef[];
	window: SurveyWindow;
	/** Only submissions that answered this question, and only its answer. */
	question?: SurveyQuestionRef;
	/** Only answers, read as numbers, at most and at least these. */
	scoreLte?: number;
	scoreGte?: number;
	excluded: Excluded;
	limit: number;
	offset: number;
	now: Date;
}

/** The merged submissions: each one's latest event, and each question's latest answer. */
function mergedCtes(
	b: Built,
	survey: string,
	questions: readonly SurveyQuestionRef[],
	window: SurveyWindow,
	now: Date,
	extra: boolean,
): { sql: string; columns: string[] } {
	const columns = new Set(["properties", "distinct_id"]);
	const metadata = extra
		? RESPONSE_EXTRA.map(([alias, key]) => {
				for (const column of propertyColumns({ type: "event", key }, {})) columns.add(column);
				return `${prop(b, key)} AS x_${alias}`;
			})
		: [];
	const answers = questions.map((question, i) => `${answerSql(b, question)} AS a${i}`);
	const where = [
		...windowWhere(b, window, now),
		responseSql(b),
		`${prop(b, "$survey_id")} = ${literal(survey)}`,
	];
	const whole = "ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING";
	const merged = questions.map(
		(_, i) =>
			`${b.dialect.lastNonNull(`a${i}`, `OVER (PARTITION BY sub ORDER BY ts, uuid ${whole})`)} AS m${i}`,
	);
	const sql = `ev AS (
  SELECT e.event_id AS uuid, e.distinct_id AS distinct_id, e.timestamp AS ts, ${weight("e")} AS w,${metadata.map((m) => `\n    ${m},`).join("")}${answers.map((a) => `\n    ${a},`).join("")}
    ${submissionSql(b)} AS sub
  FROM ${b.catalog.events} e
  WHERE ${where.join("\n    AND ")}
),
merged AS (
  SELECT ev.*,${merged.map((m) => `\n    ${m},`).join("")}
    row_number() OVER (PARTITION BY sub ORDER BY ts DESC, uuid DESC) AS rn
  FROM ev
)`;
	return { sql, columns: [...columns] };
}

/**
 * The responses list (`fetch_response_rows`, `fetch_rows.py:147-277`): a row
 * a submission, newest first, with its latest event's metadata and each
 * question's latest answer; a page of them and one more, to say there are
 * more. Basin SQL has no `OFFSET`: the page is cut by position.
 */
export function surveyResponsesQuery(query: SurveyResponsesQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const inScope = query.question ? [query.question] : query.questions;
	const { sql: ctes, columns } = mergedCtes(
		b,
		query.survey,
		inScope,
		query.window,
		query.now,
		true,
	);
	const having = ["rn = 1"];
	if (query.question) {
		having.push(answered(b, "m0"));
		if (query.scoreLte !== undefined) having.push(`try_cast(m0 AS DOUBLE) <= ${query.scoreLte}`);
		if (query.scoreGte !== undefined) having.push(`try_cast(m0 AS DOUBLE) >= ${query.scoreGte}`);
	}
	having.push(...notIn("uuid", query.excluded));
	const extra = RESPONSE_EXTRA.map(([alias]) => `x_${alias}`);
	const sql = `WITH ${ctes},
kept AS (
  SELECT uuid, distinct_id, ${micros("ts")} AS submitted_at, ${[...extra, ...inScope.map((_, i) => `m${i}`)].join(", ")},
    row_number() OVER (ORDER BY ts DESC, uuid DESC) AS pos
  FROM merged
  WHERE ${having.join("\n    AND ")}
)
SELECT * FROM kept
WHERE pos > ${query.offset} AND pos <= ${query.offset + query.limit + 1}
ORDER BY pos`;
	return plan(sql, [
		scanOf(b, query.window, query.now, columns, [
			SURVEY_SENT,
			SURVEY_DISMISSED_EVENT,
			SURVEY_ABANDONED,
		]),
	]);
}

/** PostHog's cap on the distinct answers each question's stats read. */
export const PER_QUESTION_ANSWERS = 200;

export interface PerQuestionQuery {
	survey: string;
	questions: readonly SurveyQuestionRef[];
	window: SurveyWindow;
	now: Date;
}

/**
 * Each question's answers, counted (`fetch_per_question_stats`,
 * `per_question_stats.py:32-210`): an open question's answered submissions;
 * any other's merged answers and how many gave each, the most given first,
 * up to 200.
 */
export function perQuestionQuery(query: PerQuestionQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { sql: ctes, columns } = mergedCtes(
		b,
		query.survey,
		query.questions,
		query.window,
		query.now,
		false,
	);
	const branches = query.questions.map((question, i) =>
		question.type === "open"
			? `SELECT ${i} AS q, CAST(NULL AS VARCHAR) AS answer, coalesce(CAST(sum(w) AS BIGINT), 0) AS n FROM merged WHERE rn = 1 AND ${answered(b, `m${i}`)}`
			: `SELECT * FROM (SELECT ${i} AS q, m${i} AS answer, CAST(sum(w) AS BIGINT) AS n FROM merged WHERE rn = 1 AND ${answered(b, `m${i}`)} GROUP BY m${i} ORDER BY n DESC, m${i} LIMIT ${PER_QUESTION_ANSWERS}) top${i}`,
	);
	const sql = `WITH ${ctes}
${branches.join("\nUNION ALL\n")}`;
	return plan(sql, [
		scanOf(b, query.window, query.now, columns, [
			SURVEY_SENT,
			SURVEY_DISMISSED_EVENT,
			SURVEY_ABANDONED,
		]),
	]);
}

export interface SurveySentQuery {
	surveys: readonly string[];
	since: Date;
	/** Each submission once, as the responses limit counts; or every event, as sampling does. */
	submissions: boolean;
	now: Date;
}

/**
 * How many times each survey was sent: its submissions, as
 * `stop_surveys_reached_target` counts them, or its `survey sent` events,
 * as `update_survey_adaptive_sampling` does. Only `survey sent`: a partly
 * answered closing is no response to either.
 */
export function surveySentQuery(query: SurveySentQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const surveyId = prop(b, "$survey_id");
	const window = { from: query.since, to: null };
	const where = [
		...windowWhere(b, window, query.now),
		`e.event = ${literal(SURVEY_SENT)}`,
		`${surveyId} IN (${query.surveys.map(literal).join(", ")})`,
	];
	// Each submission its least weight, or each event its own: as many as were sent.
	const once = query.submissions ? `\n  GROUP BY ${surveyId}, ${submissionSql(b)}` : "";
	const sql = `SELECT survey_id, CAST(sum(w) AS BIGINT) AS sent
FROM (
  SELECT ${surveyId} AS survey_id, ${query.submissions ? `min(${weight("e")})` : weight("e")} AS w
  FROM ${b.catalog.events} e
  WHERE ${where.join("\n    AND ")}${once}
) sent
GROUP BY survey_id`;
	return plan(sql, [scanOf(b, window, query.now, ["properties"], [SURVEY_SENT])]);
}
