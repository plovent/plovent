/**
 * A detector over an insight's history, every point scored and nothing
 * recorded, as PostHog's `simulate_detector_on_insight` runs it
 * (`products/alerts/backend/evaluation/detector.py`, with its trends
 * extractor's `simulate`, at `6e7cc9f`): the insight's question asked over
 * whichever reaches further back, `date_from` or the detector's own
 * history, each series scored point by point. A breakdown's lines are each
 * simulated, 25 at most. An SQL insight's value column is scored over its
 * rows (`HogQLDetectorExtractor.simulate` at `019dfc5109`), `config` picking
 * the column and its direction, `series_index` and `date_from` unread, no
 * interval; a metrics insight has no detector, as in PostHog.
 *
 * Refusals are `AlertConfigError`s, PostHog's `ValueError`s; a question the
 * API refuses throws as the API refused it.
 */

import { type InstantClock, instantAt } from "@plovent/query";
import { validateEvaluationDelay } from "./delay.ts";
import { type DetectorSimulation, detectorWindow, simulateDetector } from "./detection.ts";
import { AlertConfigError } from "./errors.ts";
import type { AskQuestion, AskSql, EvaluatedInsight, SqlProbeRead } from "./evaluate.ts";
import { isNonTimeSeriesTrend } from "./insight.ts";
import { ALERTS_NOT_SUPPORTED, checkQuestion, insightFacts } from "./question.ts";
import {
	hogqlConfigOrDefault,
	type SqlResults,
	sqlDetectorExtraction,
	sqlDetectorGuard,
} from "./sql.ts";
import { trendsDetectorExtraction } from "./trends.ts";
import type { DetectorConfig } from "./types.ts";

/** The detector a simulation runs where none is given: a daily z-score of first differences. */
export const DEFAULT_SIMULATION_DETECTOR: DetectorConfig = {
	type: "zscore",
	threshold: 0.95,
	window: 90,
	preprocessing: { diffs_n: 1 },
};

export interface SimulationInput {
	insight: EvaluatedInsight;
	detectorConfig: DetectorConfig;
	/** Which series, where the insight has no breakdown. */
	seriesIndex: number;
	/** How far back to simulate, a relative date or any instant; the detector's own history where that reaches further. */
	dateFrom: string | null;
	/** The evaluation delay, in intervals. */
	delay: number;
	/** An SQL insight's `HogQLAlertConfig`: the column scored and the rows' direction. Last-row unless given. */
	config?: unknown;
	/** Now, the project's zone and its week's first day: what relative dates are read with. */
	clock: Required<InstantClock>;
}

/** The window a simulation asks for: `date_from`, or the detector's history where that reaches further. */
function simulationWindow(
	dateFrom: string | null,
	least: { from: string },
	clock: Required<InstantClock>,
): { from: string } {
	if (dateFrom === null) return least;
	const given = instantAt(dateFrom, "from", clock);
	const needed = instantAt(least.from, "from", clock);
	if (given === null) {
		throw new AlertConfigError(
			"date_from must be a relative date such as -30d, or an instant (API.md §3.4).",
		);
	}
	return needed !== null && needed < given ? least : { from: dateFrom };
}

export async function simulateDetectorOnInsight(
	input: SimulationInput,
	ask: AskQuestion,
	askSql?: AskSql,
): Promise<DetectorSimulation> {
	const facts = insightFacts(input.insight.question);
	if (!facts) throw new AlertConfigError(ALERTS_NOT_SUPPORTED);
	if (facts.kind === "HogQLQuery") return simulateOnSql(input, askSql);
	if (facts.kind !== "TrendsQuery") {
		throw new AlertConfigError(
			`Anomaly detection simulation isn't supported for ${facts.kind} insights`,
		);
	}
	validateEvaluationDelay(facts, null, input.delay);
	const timezone = input.clock.zone.name;
	const window = isNonTimeSeriesTrend(facts)
		? null
		: simulationWindow(
				input.dateFrom,
				detectorWindow(facts.interval ?? "day", input.detectorConfig, input.delay),
				input.clock,
			);
	const answer = await ask(checkQuestion(input.insight.question, window));
	const results =
		typeof answer === "object" && answer !== null
			? ((answer as { results?: unknown }).results ?? null)
			: null;
	const extraction = trendsDetectorExtraction(results, {
		alertId: String(input.insight.id),
		config: { type: "TrendsAlertConfig", series_index: input.seriesIndex },
		detectorConfig: input.detectorConfig,
		insight: facts,
		delay: input.delay,
		timezone,
	});
	return simulateDetector(extraction, input.detectorConfig, facts.interval ?? null);
}

/**
 * An SQL insight simulated: any-row refused, a `LIMIT` below the detector's
 * minimum refused once the probe reads it, then every row of the value
 * column, oldest first, scored; its rows are its own series, so no interval.
 * Too few rows are refused in the extractor's words.
 */
async function simulateOnSql(
	input: SimulationInput,
	askSql: AskSql | undefined,
): Promise<DetectorSimulation> {
	validateEvaluationDelay({ kind: "HogQLQuery" }, input.config ?? null, input.delay);
	if (!askSql) {
		throw new AlertConfigError("SQL needs its parser, which this deployment has not been given");
	}
	const config = hogqlConfigOrDefault(input.config);
	sqlDetectorGuard(config, input.detectorConfig);
	let explicitLimit: number | null = null;
	const answer = await askSql(input.insight.question, {
		probed: (probe: SqlProbeRead) => {
			explicitLimit = probe.explicit;
			sqlDetectorGuard(config, input.detectorConfig, probe.explicit);
		},
	});
	const results =
		typeof answer === "object" && answer !== null
			? ((answer as { results?: SqlResults | null }).results ?? null)
			: null;
	const extraction = sqlDetectorExtraction(results, {
		config,
		detectorConfig: input.detectorConfig,
		explicitLimit,
		insightId: input.insight.id,
	});
	return simulateDetector(extraction, input.detectorConfig, null);
}
