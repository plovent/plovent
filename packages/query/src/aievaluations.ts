/**
 * AI evaluations' results (API.md §5.43): a page of `$ai_evaluation`
 * events, the same counted per evaluation and interval, and the sentiment
 * the trace questions' `include_sentiment` reads. PostHog reads the first
 * two in its web app, as HogQL — products/ai_observability/frontend/
 * evaluations/constants.ts and evaluationMetricsLogic.ts, and utils.ts's
 * `queryEvaluationRuns` — and the third in its trace runners,
 * posthog/hogql_queries/ai/sentiment_evaluations.py, all at 019dfc5109.
 *
 * ## One source, a row a result
 *
 * An `$ai_evaluation` is an AI event like the rest: every plan here reads it
 * through `aitraces.ts`'s `AiSource`, the CTE `ai_events`, so a table of AI
 * events, should one replace the CTE, holds these too, as PostHog's does.
 * Each property is read as HogQL's `properties.x` reads it (`jsonText`: a
 * string itself, anything else its JSON text, null none), so PostHog's
 * predicates hold as written, against the text `'true'`.
 *
 * A result is one uuid. Its event can be stored twice: by Pipelines, as any
 * event can, two copies the same; or by a run judged twice, when the queue
 * delivered it twice, two copies under the one uuid the run derives from
 * what it judged (`packages/evaluations/src/event.ts`), perhaps with
 * different verdicts. One copy is read, whole, so no answer mixes the two:
 * the last to arrive, then the latest, as ClickHouse's `ReplacingMergeTree`
 * keeps the last row inserted.
 *
 * ## The rules in the SQL
 *
 * A result's outcome is judged by its evaluation's rule as it is now, which
 * the API reads from the evaluation's document and hands to these plans
 * (`EvaluationRule`): a detector's polarity, a numeric threshold, a
 * categorical evaluation's passing keys. They go into the SQL, a branch for
 * each evaluation, as PostHog's web app writes them into its HogQL
 * (`transform`, `multiIf`), rather than the rows coming back for the Worker
 * to judge. So a page asked for one outcome is paged by the engine, and a
 * summary counts in the engine, both answers no bigger than what they
 * answer, where judging in the Worker would read every result of the
 * window into it. And the SQL is the cache's key: a changed rule asks again
 * rather than answering from what an old one counted.
 *
 * PostHog's rules (`constants.ts`), each of a result not skipped:
 *
 * - **Graded**: a boolean (or untyped) result with `$ai_evaluation_result`;
 *   a numeric one with a score, unless not applicable; a categorical one
 *   that is applicable.
 * - **Passed**: a boolean result `true`, or `false` for a detector
 *   (`true_is_failure`); a score at or above (`gte`) or at or below (`lte`)
 *   the threshold; a non-empty set of categories each among the passing
 *   ones, or, with none passing, an empty set. A graded result that does not
 *   pass fails, and a numeric or categorical evaluation without a passing
 *   rule passes and fails nothing.
 * - **Not applicable**: `$ai_evaluation_applicable` false.
 *
 * An evaluation's categories are its result's JSON list of keys. Basin
 * SQL's JSON functions take no list apart that DuckDB's take apart alike, so
 * the list is read as its text: a key is passing where its JSON string is,
 * and a list passes where nothing is left once the passing keys and the
 * list's punctuation are taken out.
 */

import { AI_TRACE_EVENTS } from "./aitree.ts";
import { AiSource, type AiScope, CAPTURE_MS } from "./aitraces.ts";
import { type Built, built, unique, weight } from "./common.ts";
import { literal, MAX_LIMIT, type PeriodUnit, timestamp } from "./dialect.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow, WeekStart } from "./types.ts";

/** The event an evaluation's run emits. */
export const AI_EVALUATION_EVENT = "$ai_evaluation";

/** A result's outcome under its evaluation's current rule. */
export const EVALUATION_OUTCOMES = ["pass", "fail", "na", "skipped"] as const;
export type EvaluationOutcome = (typeof EVALUATION_OUTCOMES)[number];

/**
 * How long after its generation a sentiment evaluation may be dated, beyond
 * the lag: a run starts once its generation is stored — up to the lag after
 * it happened, as every read here allows — and the queue starts it within
 * minutes, retries and their back-off included.
 */
export const SENTIMENT_RUN_MS = 10 * 60_000;

/** An evaluation's rule as it is now: what its results are judged by. */
export interface EvaluationRule {
	/** The evaluation's id, its results' `$ai_evaluation_id`. */
	id: string;
	/** A boolean evaluation that detects a problem: its `true` is the failure (PostHog's detector). */
	true_is_failure?: boolean;
	/** A numeric evaluation's passing rule: a score at or above (`gte`), or at or below (`lte`), the threshold. */
	numeric?: { operator: "gte" | "lte"; threshold: number };
	/**
	 * A categorical evaluation's passing keys: a non-empty result passes when
	 * every key in it is one of these; with none, only an empty result passes.
	 */
	categories?: readonly string[];
}

/** What both results questions read by. */
export interface AiEvaluationsScope extends AiScope {
	/** When the results were emitted, `[from, to)`. */
	window: TimeWindow;
	/** Only these evaluations' results. */
	evaluation_ids?: readonly string[];
	/** Only results about this trace: its own, and its generations'. */
	trace_id?: string;
	/** Only results about this `$ai_session_id`: its own, and its traces' and their generations'. */
	ai_session_id?: string;
	/** Only this backfill's results. */
	backfill_id?: string;
	/** Each evaluation's current rule. A result of an evaluation not here is judged by PostHog's defaults. */
	rules: readonly EvaluationRule[];
}

/** The last result of a page, which the next starts after. */
export interface AiEvaluationAfter {
	/** Its time, epoch ms. */
	at: number;
	uuid: string;
}

/** What a summary counts by, beside the evaluation: an interval of the zone's calendar. */
export interface AiEvaluationIntervals {
	unit: PeriodUnit;
	zone: string;
	week_start: WeekStart;
}

// ---------------------------------------------------------------------------
// The rules, in SQL.

/** A number as SQL, never in exponent notation, which not every engine reads. */
function numberSql(value: number): string {
	if (!Number.isFinite(value)) throw new Error(`not a finite number: ${value}`);
	if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
	return `CAST(${literal(String(value))} AS DOUBLE)`;
}

/** A text as a regular expression matching itself: RE2's and Rust's syntax alike. */
const escapeRegex = (text: string) => text.replaceAll(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** A result not skipped: `EVALUATION_NOT_SKIPPED_HOGQL`. */
const NOT_SKIPPED = "(skipped IS NULL OR skipped <> 'true')";

/** `EVALUATION_BOOLEAN_GRADED_HOGQL`: a boolean or untyped result with a verdict. */
const BOOLEAN_GRADED = `(result_type IS NULL OR result_type = 'boolean') AND verdict IS NOT NULL AND ${NOT_SKIPPED}`;

/** `EVALUATION_NUMERIC_GRADED_HOGQL`: a numeric result with a score, unless not applicable. */
const NUMERIC_GRADED = `result_type = 'numeric' AND numeric_text IS NOT NULL AND (applicable IS NULL OR applicable <> 'false') AND ${NOT_SKIPPED}`;

/** `EVALUATION_CATEGORICAL_GRADED_HOGQL`: an applicable categorical result. */
const CATEGORICAL_GRADED = `result_type = 'categorical' AND applicable = 'true' AND ${NOT_SKIPPED}`;

/** A score as a number: `toFloat`, null where it is none. */
const SCORE = "try_cast(numeric_text AS DOUBLE)";

/** `ids` as SQL's list, or none. */
const idList = (ids: readonly string[]) => ids.map(literal).join(", ");

/**
 * A categorical result's list as its JSON text, an empty list where it has
 * none or what it has is no list: PostHog's `JSONExtract(ifNull(…, '[]'),
 * 'Array(String)')`.
 */
const CATEGORIES = "CASE WHEN starts_with(categories, '[') THEN categories ELSE '[]' END";

/** Whether a categorical result passes `keys`: `categoricalEvaluationPassedHogQL`, over its text. */
function categoriesPass(b: Built, keys: readonly string[]): string {
	// Nothing but punctuation and space: the list is empty.
	const empty = `${b.dialect.replaceAll(CATEGORIES, "[\\[\\]\\s]", "")} = ''`;
	if (keys.length === 0) return empty;
	const passing = keys.map((key) => escapeRegex(JSON.stringify(key))).join("|");
	const rest = b.dialect.replaceAll(CATEGORIES, `(?:${passing})|[\\[\\],\\s]`, "");
	return `(NOT (${empty}) AND ${rest} = '')`;
}

/**
 * Each result's outcome under its evaluation's rule: `skipped`; `pass` or
 * `fail` where it is graded and its evaluation has a rule for its kind of
 * result; `na` for the rest — not applicable, a sentiment, a numeric or
 * categorical result its evaluation has no passing rule for, no verdict.
 */
function outcomeSql(b: Built, rules: readonly EvaluationRule[]): string {
	const detectors = rules.filter((rule) => rule.true_is_failure === true).map((rule) => rule.id);
	// `evaluationPassedHogQLForMany`: a detector passes on `false`.
	const booleanPass =
		detectors.length === 0
			? "verdict = 'true'"
			: `CASE WHEN evaluation_id IN (${idList(detectors)}) THEN verdict = 'false' ELSE verdict = 'true' END`;
	const numeric = rules.flatMap(({ id, numeric: rule }) => (rule ? [{ id, ...rule }] : []));
	const categorical = rules.flatMap(({ id, categories }) =>
		categories ? [{ id, categories }] : [],
	);
	const branches = [
		`WHEN skipped = 'true' THEN 'skipped'`,
		`WHEN ${BOOLEAN_GRADED} THEN CASE WHEN ${booleanPass} THEN 'pass' ELSE 'fail' END`,
	];
	if (numeric.length > 0) {
		// The threshold looked up by evaluation, as the web app's `transform` does.
		const pass = numeric
			.map(
				({ id, operator, threshold }) =>
					`WHEN ${literal(id)} THEN ${SCORE} ${operator === "gte" ? ">=" : "<="} ${numberSql(threshold)}`,
			)
			.join(" ");
		branches.push(
			`WHEN ${NUMERIC_GRADED} AND evaluation_id IN (${idList(numeric.map((rule) => rule.id))}) THEN CASE WHEN (CASE evaluation_id ${pass} END) THEN 'pass' ELSE 'fail' END`,
		);
	}
	if (categorical.length > 0) {
		const pass = categorical
			.map(({ id, categories }) => `WHEN ${literal(id)} THEN ${categoriesPass(b, categories)}`)
			.join(" ");
		branches.push(
			`WHEN ${CATEGORICAL_GRADED} AND evaluation_id IN (${idList(categorical.map((rule) => rule.id))}) THEN CASE WHEN (CASE evaluation_id ${pass} END) THEN 'pass' ELSE 'fail' END`,
		);
	}
	return `CASE ${branches.join("\n            ")}\n            ELSE 'na' END`;
}

// ---------------------------------------------------------------------------
// The results, a row a uuid.

/** A property each result is read with, by the name a plan gives it. */
const RESULT_PROPERTIES = {
	evaluation_id: "$ai_evaluation_id",
	evaluation_name: "$ai_evaluation_name",
	runtime: "$ai_evaluation_runtime",
	result_type: "$ai_evaluation_result_type",
	verdict: "$ai_evaluation_result",
	applicable: "$ai_evaluation_applicable",
	skipped: "$ai_evaluation_skipped",
	numeric_text: "$ai_evaluation_numeric_result",
	categories: "$ai_evaluation_categorical_result",
	trace_id: "$ai_trace_id",
	ai_session_id: "$ai_session_id",
} as const;

/** What a page shows of each result beside those. */
const SHOWN_PROPERTIES = {
	reasoning: "$ai_evaluation_reasoning",
	skip_reason: "$ai_evaluation_skip_reason",
	sentiment_label: "$ai_sentiment_label",
	target_type: "$ai_target_type",
	target_id: "$ai_target_id",
	eval_trigger: "$ai_evaluation_trigger",
	backfill_id: "$ai_evaluation_backfill_id",
	model: "$ai_model",
	provider: "$ai_provider",
} as const;

/** A judge's tokens and cost, as numbers: what ingest priced, as it prices a generation. */
const NUMBER_PROPERTIES = {
	input_tokens: "$ai_input_tokens",
	output_tokens: "$ai_output_tokens",
	cost_usd: "$ai_total_cost_usd",
} as const;

/**
 * The CTEs `ai_events`, the window's `$ai_evaluation` events matching the
 * scope; `evaluation_runs`, one copy of each; and `judged`, each with its
 * outcome. With `ai_session_id`, `ai_events` holds the session's AI events
 * too, 10 minutes either side of the window as the trace list reads them,
 * so a trace is the session's where one of its events carries it, as
 * `ai_traces` takes a session's traces: read once, in one scan, and told
 * apart there.
 */
function resultsCtes(
	scope: AiEvaluationsScope,
	b: Built,
	shown: boolean,
	more: readonly string[] = [],
): { sql: string; scans: Scan[] } {
	const source = new AiSource(b, [scope.where], scope.person_properties);
	const text = (key: string) => source.text(key);
	source.columns.add("event_id").add("distinct_id").add("sample_interval");
	const select = [
		"e.event_id AS uuid",
		"e.event AS event",
		"e.timestamp AS timestamp",
		"e.__ingest_ts AS arrived",
		"e.distinct_id AS distinct_id",
		// How many results this one stands for: its generation's person's weight, whose distinct id it carries.
		`${weight("e")} AS weight`,
		...Object.entries(RESULT_PROPERTIES).map(([name, key]) => `${text(key)} AS ${name}`),
		...Object.entries(NUMBER_PROPERTIES).map(
			([name, key]) => `try_cast(${text(key)} AS DOUBLE) AS ${name}`,
		),
	];
	if (shown) {
		// `$session_id` is a column of its own, which ingest moves it into.
		source.columns.add("session_id");
		select.push(
			"e.session_id AS session_id",
			...Object.entries(SHOWN_PROPERTIES).map(([name, key]) => `${text(key)} AS ${name}`),
		);
	}
	const own = [
		...(scope.evaluation_ids
			? [`${text("$ai_evaluation_id")} IN (${idList(scope.evaluation_ids)})`]
			: []),
		...(scope.trace_id === undefined
			? []
			: [`${text("$ai_trace_id")} = ${literal(scope.trace_id)}`]),
		...(scope.backfill_id === undefined
			? []
			: [`${text("$ai_evaluation_backfill_id")} = ${literal(scope.backfill_id)}`]),
	];
	const where = scope.where ? [source.filter(scope.where)] : [];
	const session = scope.ai_session_id;
	let read: { arrivals: TimeWindow; happened: TimeWindow };
	let names: readonly string[];
	let conditions: string[];
	if (session === undefined) {
		read = { arrivals: scope.window, happened: scope.window };
		names = [AI_EVALUATION_EVENT];
		conditions = [...own, ...where];
	} else {
		const padded = {
			from: new Date(scope.window.from.getTime() - CAPTURE_MS),
			to: new Date(scope.window.to.getTime() + CAPTURE_MS),
		};
		read = { arrivals: padded, happened: padded };
		names = [AI_EVALUATION_EVENT, ...AI_TRACE_EVENTS];
		const results = [
			`e.event = ${literal(AI_EVALUATION_EVENT)}`,
			`e.timestamp >= ${timestamp(scope.window.from)}`,
			`e.timestamp < ${timestamp(scope.window.to)}`,
			...own,
		];
		const traces = [
			`e.event <> ${literal(AI_EVALUATION_EVENT)}`,
			`${text("$ai_session_id")} = ${literal(session)}`,
			`${text("$ai_trace_id")} <> ''`,
			...(scope.trace_id === undefined
				? []
				: [`${text("$ai_trace_id")} = ${literal(scope.trace_id)}`]),
		];
		conditions = [`((${results.join(" AND ")}) OR (${traces.join(" AND ")}))`, ...where];
	}
	const ctes = source.sql(select, read, names, conditions, false);
	// The last copy to arrive, then the latest; and, for a session, whether
	// the result's trace has an event of it.
	const copies = [
		"row_number() OVER (PARTITION BY uuid ORDER BY arrived DESC, timestamp DESC) AS rn",
		...(session === undefined
			? []
			: [
					`max(CASE WHEN event <> ${literal(AI_EVALUATION_EVENT)} THEN 1 ELSE 0 END) OVER (PARTITION BY trace_id) AS session_trace`,
				]),
	];
	const kept = [
		"rn = 1",
		...(session === undefined
			? []
			: [
					`event = ${literal(AI_EVALUATION_EVENT)}`,
					`(ai_session_id = ${literal(session)} OR session_trace = 1)`,
				]),
	];
	const sql = `${ctes},
evaluation_runs AS (
    SELECT * FROM (
        SELECT *, ${copies.join(",\n            ")}
        FROM ai_events
    ) copies
    WHERE ${kept.join(" AND ")}
),
judged AS (
    SELECT *,
        ${outcomeSql(b, scope.rules)} AS outcome${more.map((column) => `,\n        ${column}`).join("")}
    FROM evaluation_runs
)`;
	return { sql, scans: source.scans(read, names, [scope.where]) };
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

/**
 * A page of results, newest first, ties by uuid, `limit` and one more: each
 * as the web app's runs table reads one, with its outcome; of one outcome
 * where asked, after `after` where given.
 */
export function aiEvaluationRunsQuery(
	page: AiEvaluationsScope & {
		outcome?: EvaluationOutcome;
		limit: number;
		after?: AiEvaluationAfter;
	},
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const { sql: ctes, scans } = resultsCtes(page, b, true);
	const where = [
		...(page.outcome === undefined ? [] : [`outcome = ${literal(page.outcome)}`]),
		...(page.after
			? [
					`(timestamp < ${timestamp(new Date(page.after.at))} OR (timestamp = ${timestamp(new Date(page.after.at))} AND uuid < ${literal(page.after.uuid)}))`,
				]
			: []),
	];
	const columns = [
		"uuid",
		"timestamp",
		"distinct_id",
		...Object.keys(RESULT_PROPERTIES),
		...Object.keys(SHOWN_PROPERTIES),
		...Object.keys(NUMBER_PROPERTIES),
		"session_id",
		"outcome",
	];
	const sql = `${ctes}
SELECT ${columns.join(", ")}
FROM judged${where.length ? `\nWHERE ${where.join("\n  AND ")}` : ""}
ORDER BY timestamp DESC, uuid DESC
LIMIT ${Math.trunc(page.limit) + 1}`;
	return planOf(sql, scans);
}

/**
 * The results counted, a row an evaluation, an interval of it where asked,
 * and a categorical result's list of keys: its graded runs grouped by what
 * they chose, so the keys can be counted without taking the lists apart in
 * SQL. The caller adds an evaluation's rows up: runs, graded, passed,
 * failed, not applicable, skipped, its scores' sum and count, its judges'
 * tokens and cost; and its latest time and name, which the caller names it
 * by where its document is gone. `MAX_LIMIT` rows at most.
 *
 * A result carries its generation's distinct id, so it is weighted as that
 * person's events are (`weight`): a project that samples its visitors counts
 * what every visitor's results would come to, their outcomes and scores.
 * The judges' tokens and cost are what its own runs spent, as they are:
 * runs the sampled-out visitors would have had were never made, nor paid
 * for. Of one trace or session, one person's, each result counts once. A
 * page of results lists them as they are, each its own.
 */
export function aiEvaluationSummaryQuery(
	scope: AiEvaluationsScope & { interval?: AiEvaluationIntervals },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const interval = scope.interval;
	const counted = [
		`CASE WHEN (${BOOLEAN_GRADED}) OR (${NUMERIC_GRADED}) OR (${CATEGORICAL_GRADED}) THEN 1 ELSE 0 END AS graded`,
		`CASE WHEN ${NOT_SKIPPED} AND applicable = 'false' THEN 1 ELSE 0 END AS not_applicable`,
		`CASE WHEN ${NUMERIC_GRADED} THEN ${SCORE} END AS score`,
		`CASE WHEN ${CATEGORICAL_GRADED} THEN ${CATEGORIES} END AS chosen`,
		...(interval
			? [
					`CAST(date_part('epoch', ${b.dialect.periodStart(interval.unit, "timestamp", interval.zone, interval.week_start)}) AS BIGINT) AS interval_start`,
				]
			: []),
	];
	const { sql: ctes, scans } = resultsCtes(scope, b, false, counted);
	const keys = ["evaluation_id", ...(interval ? ["interval_start"] : []), "chosen"];
	const name = b.dialect.first(
		"evaluation_name",
		"CASE WHEN evaluation_name IS NULL THEN 1 ELSE 0 END, timestamp DESC, uuid DESC",
	);
	// Each result counted as many as it stands for, its scores summed as many
	// times, where results of many people are counted; one trace's or
	// session's are one person's own, and counted as they are. Tokens and
	// cost are what was spent: never weighted.
	const w = scope.trace_id === undefined && scope.ai_session_id === undefined ? "weight" : "1";
	const sql = `${ctes}
SELECT ${keys.join(", ")},
    sum(${w}) AS runs,
    sum(graded * ${w}) AS graded_runs,
    sum(CASE WHEN outcome = 'pass' THEN ${w} ELSE 0 END) AS passed_runs,
    sum(CASE WHEN outcome = 'fail' THEN ${w} ELSE 0 END) AS failed_runs,
    sum(not_applicable * ${w}) AS na_runs,
    sum(CASE WHEN outcome = 'skipped' THEN ${w} ELSE 0 END) AS skipped_runs,
    sum(score * ${w}) AS score_sum,
    sum(CASE WHEN score IS NULL THEN 0 ELSE ${w} END) AS score_count,
    sum(input_tokens) AS input_tokens,
    sum(output_tokens) AS output_tokens,
    sum(cost_usd) AS cost_usd,
    max(timestamp) AS last_at,
    ${name} AS evaluation_name
FROM judged
GROUP BY ${keys.join(", ")}
ORDER BY ${keys.join(", ")}
LIMIT ${MAX_LIMIT}`;
	return planOf(sql, scans);
}

// ---------------------------------------------------------------------------
// Sentiment, for `include_sentiment`.

/**
 * The sentiment of the asked traces' generations, a row a trace and
 * generation, as PostHog's `_SENTIMENT_EVALUATIONS_SQL` reads it: of the
 * `$ai_evaluation` events whose runtime is `sentiment`, whose
 * `$ai_target_event_id` is not empty and whose `$ai_trace_id` is one asked,
 * each `$ai_sentiment_*` field the latest one set — ClickHouse's `argMax`
 * passes nulls over, so a later run that skipped does not hide an earlier
 * result — a generation kept where its latest message count is set and is
 * not `0`; by trace, then by when each was last evaluated. Each field as
 * its text, which `@plovent/evaluations`' `generationSentimentLookup` reads
 * as PostHog's `normalize_sentiment_result` does.
 *
 * PostHog reads them without bounds, from its table of AI events kept by
 * trace. Here the events table is read by time: `between`, the span of the
 * traces' events (epoch ms, both ends included), and after it the lag and a
 * run's start (`SENTIMENT_RUN_MS`), by when the last generation's
 * evaluation was emitted.
 */
export function aiSentimentQuery(
	read: { traces: readonly string[]; between: { from: number; to: number }; limit: number },
	given: BuildOptions,
): QueryPlan {
	if (read.traces.length === 0) throw new Error("A sentiment read is of traces");
	const b = built(given);
	const source = new AiSource(b, []);
	const text = (key: string) => source.text(key);
	source.columns.add("event_id");
	const happened = {
		from: new Date(read.between.from),
		to: new Date(read.between.to + b.lag + SENTIMENT_RUN_MS),
		inclusive: true,
	};
	const fields = {
		label: "$ai_sentiment_label",
		score: "$ai_sentiment_score",
		scores: "$ai_sentiment_scores",
		messages: "$ai_sentiment_messages",
		message_count: "$ai_sentiment_message_count",
	};
	const select = [
		"e.event_id AS uuid",
		"e.timestamp AS timestamp",
		"e.__ingest_ts AS arrived",
		`${text("$ai_trace_id")} AS trace_id`,
		`${text("$ai_target_event_id")} AS generation_id`,
		...Object.entries(fields).map(([name, key]) => `${text(key)} AS ${name}`),
	];
	const where = [
		`${text("$ai_evaluation_runtime")} = 'sentiment'`,
		`${text("$ai_target_event_id")} <> ''`,
		`${text("$ai_trace_id")} IN (${idList(read.traces)})`,
	];
	const window = { arrivals: happened, happened };
	const ctes = source.sql(select, window, [AI_EVALUATION_EVENT], where);
	// The latest of each that is set: nulls last, then by time, arrival and uuid.
	const latest = (name: string) =>
		b.dialect.first(
			name,
			`CASE WHEN ${name} IS NULL THEN 1 ELSE 0 END, timestamp DESC, arrived DESC, uuid DESC`,
		);
	const sql = `${ctes},
generations AS (
    SELECT trace_id, generation_id,
        ${Object.keys(fields)
					.map((name) => `${latest(name)} AS ${name}`)
					.join(",\n        ")},
        max(timestamp) AS last_at
    FROM ai_events
    GROUP BY trace_id, generation_id
)
SELECT trace_id, generation_id, ${Object.keys(fields).join(", ")}
FROM generations
WHERE message_count IS NOT NULL AND message_count <> '0'
ORDER BY trace_id, last_at, generation_id
LIMIT ${Math.min(Math.max(1, Math.trunc(read.limit)), MAX_LIMIT)}`;
	return planOf(
		sql,
		source.scans(
			{
				arrivals: happened,
				happened: { from: happened.from, to: new Date(happened.to.getTime() + 1) },
			},
			[AI_EVALUATION_EVENT],
			[],
		),
	);
}
