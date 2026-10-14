/**
 * AI evaluations' results (API.md §5.43): `ai_evaluation_runs`, each
 * `$ai_evaluation` newest first a page at a time, and
 * `ai_evaluation_summary`, them counted per evaluation and interval, by
 * PostHog's graded and pass rules under each evaluation's current rule.
 * PostHog's web app reads them in the browser, in HogQL
 * (products/ai_observability/frontend/evaluations/constants.ts and
 * evaluationMetricsLogic.ts, and utils.ts's `queryEvaluationRuns` and its
 * row's normalizer, at 019dfc5109); here they are questions, priced and
 * cached as AI observability's are (`aitraces.ts`). The SQL, and why each
 * evaluation's rule is in it, is `aievaluations.ts` in `@plovent/query`.
 *
 * ## An evaluation's rule, as it is now
 *
 * Before either is asked, the router fetches the project's evaluation
 * documents, deleted ones too (`Answering.evaluations`). Each result is
 * judged by its evaluation's rule as its document has it now, read as
 * PostHog's web app reads `output_config` (`evaluationRules`), and named by
 * its name now; an evaluation without a document is judged by PostHog's
 * defaults — a boolean `true` passes; a score or a category passes and fails
 * nothing — and named as its latest result names it.
 *
 * ## Outcomes and counts
 *
 * A result's `outcome` is `skipped`; `pass` or `fail`, where it is graded
 * and its evaluation has a rule for it; or `na`, the rest: not applicable, a
 * sentiment, a score or category its evaluation has no passing rule for, no
 * verdict at all. A summary's `not_applicable` is PostHog's: results not
 * skipped whose `$ai_evaluation_applicable` is false. Its `pass_rate` is
 * passed of those with a verdict, as a percentage — passed of graded, as
 * PostHog has it, wherever the evaluation has a rule — and null without one,
 * as PostHog's is for a numeric or categorical evaluation without a rule.
 */

import {
	type AiEvaluationIntervals,
	aiEvaluationRunsQuery,
	type AiEvaluationsScope,
	aiEvaluationSummaryQuery,
	type BuildOptions,
	type EvaluationRule,
	lateBuilt,
	MAX_LIMIT,
	quantizeWindow,
	readTime,
	type TimeWindow,
	type Zone,
} from "@plovent/query";
import { aiMeta, type Read, runCached } from "./aitraces.ts";
import { invalid } from "./errors.ts";
import { decodeCursor, encodeCursor, fingerprint } from "./lists.ts";
import { type Answering, buildOf, MAX_CELLS, priced, type Setting, settingOf } from "./question.ts";
import type { AiEvaluationRunsQuestion, AiEvaluationSummaryQuestion } from "./schema.ts";
import { windowOf } from "./time.ts";

type Row = Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// The project's evaluations, as they are now.

/**
 * Each evaluation's rule as its document has it now, read as PostHog's web
 * app reads `output_config` (evaluationMetricsLogic.ts, constants.ts): a
 * detector, `true_is_failure` true (`evaluationIsDetector`); a numeric
 * evaluation's `passing_rule` with `gte` or `lte` and a finite threshold; a
 * categorical one's with a list of keys. Anything else is no rule.
 */
export function evaluationRules(docs: readonly Row[]): EvaluationRule[] {
	const rules: EvaluationRule[] = [];
	for (const doc of docs) {
		if (typeof doc.id !== "string") continue;
		const config = isRecord(doc.output_config) ? doc.output_config : {};
		const passing = isRecord(config.passing_rule) ? config.passing_rule : null;
		const rule: EvaluationRule = { id: doc.id };
		if (config.true_is_failure === true) rule.true_is_failure = true;
		if (
			doc.output_type === "numeric" &&
			passing &&
			(passing.operator === "gte" || passing.operator === "lte") &&
			typeof passing.threshold === "number" &&
			Number.isFinite(passing.threshold)
		) {
			rule.numeric = { operator: passing.operator, threshold: passing.threshold };
		}
		if (
			doc.output_type === "categorical" &&
			passing &&
			Array.isArray(passing.categories) &&
			passing.categories.every((key) => typeof key === "string")
		) {
			rule.categories = passing.categories as string[];
		}
		rules.push(rule);
	}
	return rules;
}

/** Each evaluation's name now, by id. */
function namesOf(docs: readonly Row[]): Map<string, string> {
	const names = new Map<string, string>();
	for (const doc of docs) {
		if (typeof doc.id === "string" && typeof doc.name === "string") names.set(doc.id, doc.name);
	}
	return names;
}

/** What both questions read by: their window, their filters, and the asked evaluations' rules. */
function scopeOf(
	question: AiEvaluationRunsQuestion | AiEvaluationSummaryQuestion,
	window: TimeWindow,
	setting: Setting,
	docs: readonly Row[],
): AiEvaluationsScope {
	const asked = question.evaluation_ids ? new Set(question.evaluation_ids) : null;
	return {
		window,
		// Only the asked evaluations' rules: the rest judge nothing read.
		rules: evaluationRules(docs).filter((rule) => !asked || asked.has(rule.id)),
		person_properties: setting.person_properties,
		...(setting.filters ? { where: setting.filters } : {}),
		...(question.evaluation_ids ? { evaluation_ids: question.evaluation_ids } : {}),
		...(question.trace_id === undefined ? {} : { trace_id: question.trace_id }),
		...(question.ai_session_id === undefined ? {} : { ai_session_id: question.ai_session_id }),
		...(question.backfill_id === undefined ? {} : { backfill_id: question.backfill_id }),
	};
}

/** The asked window: the last 7 days unless said, floored to five minutes. */
function windowFor(
	question: AiEvaluationRunsQuestion | AiEvaluationSummaryQuestion,
	setting: Setting,
	build: BuildOptions,
): TimeWindow {
	return quantizeWindow(windowOf(question.window, "-7d", setting.clock), build);
}

// ---------------------------------------------------------------------------
// A result, as PostHog's web app shows one.

const text = (value: unknown): string | null =>
	value === null || value === undefined ? null : String(value);

/** A number the engine may give as text; null where none, or not a finite one. */
function numberOf(value: unknown): number | null {
	if (value === null || value === undefined || value === "") return null;
	const number = typeof value === "number" ? value : Number(value);
	return Number.isFinite(number) ? number : null;
}

/** PostHog's `isExplicitEvaluationPass`, of a property read as text. */
const isExplicitPass = (value: string | null) =>
	value === "true" || value === "True" || value === "1";

const RUNTIMES: ReadonlySet<string> = new Set(["llm_judge", "hog", "sentiment"]);
const RESULT_TYPES: ReadonlySet<string> = new Set([
	"boolean",
	"sentiment",
	"numeric",
	"categorical",
]);

/**
 * A result as PostHog's runs table reads one (`mapEvaluationRunRow`,
 * `normalizeEvaluationResultProperties`): its result type, an old result
 * without one boolean unless it is a sentiment; `result` only a boolean's
 * applicable verdict; `numeric_result` only a numeric's applicable score;
 * `categories` only a categorical's applicable list, an empty one where it
 * had none.
 */
function runJson(row: Row, names: ReadonlyMap<string, string>, zone: Zone): Row {
	const runtime = text(row.runtime);
	const label = text(row.sentiment_label);
	const sentimentLabel = label === "" ? null : label;
	const typed = text(row.result_type);
	const resultType =
		typed !== null && RESULT_TYPES.has(typed)
			? typed
			: runtime === "sentiment" || sentimentLabel
				? "sentiment"
				: "boolean";
	const applicable = text(row.applicable);
	const notApplicable = applicable === "false";
	const verdict = text(row.verdict);
	let categories: string[] | null = null;
	if (resultType === "categorical" && !notApplicable) {
		const raw = text(row.categories);
		let list: unknown = null;
		if (raw === null) list = isExplicitPass(applicable) ? [] : null;
		else {
			try {
				list = JSON.parse(raw) as unknown;
			} catch {
				list = null;
			}
		}
		categories =
			Array.isArray(list) && list.every((key) => typeof key === "string")
				? (list as string[])
				: null;
	}
	const score = text(row.numeric_text);
	const evaluationId = String(row.evaluation_id ?? "");
	return {
		uuid: String(row.uuid),
		timestamp: zone.iso(readTime(row.timestamp) ?? 0),
		evaluation_id: evaluationId,
		evaluation_name: names.get(evaluationId) ?? text(row.evaluation_name),
		runtime: runtime !== null && RUNTIMES.has(runtime) ? runtime : null,
		result_type: resultType,
		outcome: String(row.outcome),
		result:
			resultType !== "boolean" || notApplicable || verdict === null
				? null
				: isExplicitPass(verdict),
		numeric_result:
			resultType === "numeric" && !notApplicable && score !== null && score.trim() !== ""
				? numberOf(score)
				: null,
		categories,
		sentiment_label: sentimentLabel,
		reasoning: text(row.reasoning),
		skip_reason: text(row.skip_reason),
		target_type: text(row.target_type),
		target_id: text(row.target_id),
		trace_id: text(row.trace_id),
		ai_session_id: text(row.ai_session_id),
		session_id: text(row.session_id),
		distinct_id: String(row.distinct_id ?? ""),
		trigger: text(row.eval_trigger),
		backfill_id: text(row.backfill_id) || null,
		model: text(row.model),
		provider: text(row.provider),
		input_tokens: numberOf(row.input_tokens),
		output_tokens: numberOf(row.output_tokens),
		cost_usd: numberOf(row.cost_usd),
	};
}

// ---------------------------------------------------------------------------
// `ai_evaluation_runs`.

export async function askAiEvaluationRuns(
	question: AiEvaluationRunsQuestion,
	answering: Answering,
): Promise<unknown> {
	const setting = settingOf(question, answering);
	const build = buildOf(answering);
	const q = await fingerprint(question as unknown as Record<string, unknown>);
	const cursor = question.cursor ? decodeCursor(question.cursor, "ai_evaluation_runs", q) : null;
	const window = cursor?.w
		? { from: new Date(cursor.w[0]), to: new Date(cursor.w[1]) }
		: windowFor(question, setting, build);
	const docs = answering.evaluations ?? [];
	const scope = scopeOf(question, window, setting, docs);
	const limit = question.limit ?? 100;
	const after = cursor ? { at: Number(cursor.a[0]), uuid: String(cursor.a[1]) } : undefined;
	const pageOf = (given: BuildOptions) =>
		aiEvaluationRunsQuery(
			{
				...scope,
				limit,
				...(question.outcome === undefined ? {} : { outcome: question.outcome }),
				...(after ? { after } : {}),
			},
			given,
		);
	const plan = await lateBuilt(pageOf, build, answering.late_index);
	const estimate = await priced(plan, question, setting, answering);
	if (question.dry_run) {
		return {
			kind: "ai_evaluation_runs",
			results: null,
			meta: aiMeta(setting.zone, window, estimate, [], [plan.sql]),
		};
	}
	const answered = await runCached(pageOf, window, question.refresh === true, answering);
	const found = answered.result.rows;
	const page = found.slice(0, limit);
	const last = page[page.length - 1];
	const names = namesOf(docs);
	return {
		kind: "ai_evaluation_runs",
		results: {
			runs: page.map((row) => runJson(row, names, setting.zone)),
			next_cursor:
				found.length > limit && last
					? encodeCursor({
							k: "ai_evaluation_runs",
							q,
							w: [window.from.getTime(), window.to.getTime()],
							a: [readTime(last.timestamp) ?? 0, String(last.uuid)],
						})
					: null,
		},
		meta: aiMeta(setting.zone, window, estimate, [answered.result], [answered.plan.sql]),
	};
}

// ---------------------------------------------------------------------------
// `ai_evaluation_summary`.

/** The longest each interval can be, for counting how many a window holds at most. */
const INTERVAL_MS = { hour: 3_600_000, day: 86_400_000, week: 604_800_000, month: 28 * 86_400_000 };

/** An evaluation's rows added up, an interval's where asked. */
interface Tally {
	evaluation_id: string;
	interval_start: number | null;
	runs: number;
	graded: number;
	passed: number;
	failed: number;
	not_applicable: number;
	skipped: number;
	score_sum: number;
	score_count: number;
	input_tokens: number;
	output_tokens: number;
	cost_usd: number | null;
	categories: Map<string, number>;
	last_at: number;
	name: string | null;
}

/** A count the engine may give as text: DuckDB gives a sum as a HUGEINT's. */
const count = (value: unknown) => Number(value ?? 0);

/**
 * The summary's rows added up an evaluation (and interval) at a time: the
 * plan splits a categorical evaluation's graded results by the list of keys
 * they chose, so the keys are counted here, each once a result.
 */
function tallies(rows: readonly Row[]): Tally[] {
	const kept = new Map<string, Tally>();
	for (const row of rows) {
		const evaluationId = String(row.evaluation_id ?? "");
		const start = row.interval_start === undefined ? null : count(row.interval_start);
		const key = JSON.stringify([evaluationId, start]);
		let tally = kept.get(key);
		if (!tally) {
			tally = {
				evaluation_id: evaluationId,
				interval_start: start,
				runs: 0,
				graded: 0,
				passed: 0,
				failed: 0,
				not_applicable: 0,
				skipped: 0,
				score_sum: 0,
				score_count: 0,
				input_tokens: 0,
				output_tokens: 0,
				cost_usd: null,
				categories: new Map(),
				last_at: Number.NEGATIVE_INFINITY,
				name: null,
			};
			kept.set(key, tally);
		}
		const runs = count(row.runs);
		tally.runs += runs;
		tally.graded += count(row.graded_runs);
		tally.passed += count(row.passed_runs);
		tally.failed += count(row.failed_runs);
		tally.not_applicable += count(row.na_runs);
		tally.skipped += count(row.skipped_runs);
		tally.score_sum += numberOf(row.score_sum) ?? 0;
		tally.score_count += count(row.score_count);
		tally.input_tokens += numberOf(row.input_tokens) ?? 0;
		tally.output_tokens += numberOf(row.output_tokens) ?? 0;
		const cost = numberOf(row.cost_usd);
		if (cost !== null) tally.cost_usd = (tally.cost_usd ?? 0) + cost;
		const at = readTime(row.last_at) ?? Number.NEGATIVE_INFINITY;
		if (at >= tally.last_at) {
			tally.last_at = at;
			tally.name = text(row.evaluation_name) ?? tally.name;
		}
		if (row.chosen !== null && row.chosen !== undefined) {
			let chosen: unknown = null;
			try {
				chosen = JSON.parse(String(row.chosen)) as unknown;
			} catch {
				chosen = null;
			}
			if (Array.isArray(chosen)) {
				for (const category of new Set(chosen.filter((key) => typeof key === "string"))) {
					tally.categories.set(category, (tally.categories.get(category) ?? 0) + runs);
				}
			}
		}
	}
	return [...kept.values()].sort((a, b) =>
		a.evaluation_id === b.evaluation_id
			? (a.interval_start ?? 0) - (b.interval_start ?? 0)
			: a.evaluation_id < b.evaluation_id
				? -1
				: 1,
	);
}

export async function askAiEvaluationSummary(
	question: AiEvaluationSummaryQuestion,
	answering: Answering,
): Promise<unknown> {
	const setting = settingOf(question, answering);
	const build = buildOf(answering);
	const window = windowFor(question, setting, build);
	const docs = answering.evaluations ?? [];
	const scope = scopeOf(question, window, setting, docs);
	const interval: AiEvaluationIntervals | undefined = question.interval
		? { unit: question.interval, zone: setting.zone.name, week_start: setting.clock.weekStart }
		: undefined;
	if (interval) {
		// A row an evaluation an interval: say so before reading, where it could not be held.
		const periods =
			Math.ceil((window.to.getTime() - window.from.getTime()) / INTERVAL_MS[interval.unit]) + 1;
		const evaluations = Math.max(1, question.evaluation_ids?.length ?? docs.length);
		if (periods * evaluations > MAX_CELLS) {
			throw invalid(
				"invalid_value",
				`this summary could answer about ${periods * evaluations} rows, an evaluation an interval, and one answer holds at most ${MAX_CELLS}: ask for a shorter window, a longer interval, or fewer evaluations`,
				"interval",
			);
		}
	}
	const summaryOf = (given: BuildOptions) =>
		aiEvaluationSummaryQuery({ ...scope, ...(interval ? { interval } : {}) }, given);
	const plan = await lateBuilt(summaryOf, build, answering.late_index);
	const estimate = await priced(plan, question, setting, answering);
	if (question.dry_run) {
		return {
			kind: "ai_evaluation_summary",
			results: null,
			meta: aiMeta(setting.zone, window, estimate, [], [plan.sql]),
		};
	}
	const answered = await runCached(summaryOf, window, question.refresh === true, answering);
	const reads: Read[] = [answered.result];
	if (answered.result.rows.length >= MAX_LIMIT) {
		throw invalid(
			"invalid_value",
			`these results group into more than the ${MAX_LIMIT} rows one answer holds: ask for a shorter window, a longer interval, or fewer evaluations`,
			question.interval ? "interval" : "window",
		);
	}
	const names = namesOf(docs);
	return {
		kind: "ai_evaluation_summary",
		results: {
			evaluations: tallies(answered.result.rows).map((tally) => {
				const verdicts = tally.passed + tally.failed;
				return {
					evaluation_id: tally.evaluation_id,
					evaluation_name: names.get(tally.evaluation_id) ?? tally.name,
					...(tally.interval_start === null
						? {}
						: { interval_start: setting.zone.iso(tally.interval_start * 1000) }),
					runs: tally.runs,
					graded: tally.graded,
					passed: tally.passed,
					failed: tally.failed,
					not_applicable: tally.not_applicable,
					skipped: tally.skipped,
					pass_rate: verdicts > 0 ? (tally.passed / verdicts) * 100 : null,
					numeric_mean: tally.score_count > 0 ? tally.score_sum / tally.score_count : null,
					categories: Object.fromEntries(tally.categories),
					input_tokens: tally.input_tokens,
					output_tokens: tally.output_tokens,
					cost_usd: tally.cost_usd,
				};
			}),
		},
		meta: aiMeta(setting.zone, window, estimate, reads, [answered.plan.sql]),
	};
}
