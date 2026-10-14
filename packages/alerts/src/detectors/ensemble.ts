/**
 * PostHog's ensemble detector (`posthog/tasks/alerts/detectors/ensemble.py`
 * at `6e7cc9f`): two or more detectors, `and` (all must fire; the least
 * score; the indexes they agree on) or `or` (any; the greatest; all their
 * indexes). Point by point, scores combine the same way. Checking the latest
 * point, sub-detectors that flagged nothing are left out of the indexes'
 * intersection or union, as PostHog leaves them out; a batch takes them all.
 */

import { AlertConfigError } from "../errors.ts";
import type { EnsembleDetectorConfig, SingleDetectorConfig } from "../types.ts";
import type { DetectionResult, Detector } from "./base.ts";

/** Python's `min` or `max` of floats: the first of equals wins, as its comparisons keep it. */
function pick(values: readonly number[], least: boolean): number | null {
	let best: number | null = null;
	for (const value of values) {
		if (best === null || (least ? value < best : value > best)) best = value;
	}
	return best;
}

function combine(sets: ReadonlySet<number>[], and: boolean): number[] {
	if (sets.length === 0) return [];
	const [first, ...rest] = sets as [ReadonlySet<number>, ...ReadonlySet<number>[]];
	const merged = and
		? [...first].filter((index) => rest.every((set) => set.has(index)))
		: [...new Set(sets.flatMap((set) => [...set]))];
	return merged.sort((a, b) => a - b);
}

/** Scores point by point: the least (and) or greatest (or) of those present, null where none is. */
function combineScores(lists: (number | null)[][], and: boolean): (number | null)[] {
	const present = lists.filter((list) => list.length > 0);
	if (present.length === 0) return [];
	const length = Math.max(...present.map((list) => list.length));
	return Array.from({ length }, (_, i) =>
		pick(
			present.flatMap((list) => {
				const score = list[i];
				return score == null ? [] : [score];
			}),
			and,
		),
	);
}

/** An ensemble of the detectors `make` builds from its sub-configs. */
export function ensembleDetector(
	config: EnsembleDetectorConfig,
	make: (config: SingleDetectorConfig) => Detector,
): Detector {
	const operator: string = config.operator ?? "and";
	if (operator !== "and" && operator !== "or") {
		throw new AlertConfigError(`Invalid ensemble operator: ${operator}. Must be 'and' or 'or'.`);
	}
	const configs = config.detectors ?? [];
	if (configs.length < 2) {
		throw new AlertConfigError("Ensemble detector requires at least 2 sub-detectors.");
	}
	const detectors = configs.map(make);
	const and = operator === "and";

	return {
		type: "ensemble",
		detect(data): DetectionResult {
			const results = detectors.map((detector) => detector.detect(data));
			const scores = results.flatMap((result) => (result.score === null ? [] : [result.score]));
			return {
				isAnomaly: and
					? results.every((result) => result.isAnomaly)
					: results.some((result) => result.isAnomaly),
				score: pick(scores, and),
				triggeredIndices: combine(
					results
						.filter((result) => result.triggeredIndices.length > 0)
						.map((result) => new Set(result.triggeredIndices)),
					and,
				),
				allScores: combineScores(
					results.map((result) => result.allScores),
					and,
				),
				metadata: {
					operator,
					sub_results: results.map((result, i) => ({
						type: configs[i]?.type,
						is_anomaly: result.isAnomaly,
						score: result.score,
					})),
				},
			};
		},
		detectBatch(data): DetectionResult {
			const results = detectors.map((detector) => detector.detectBatch(data));
			const triggered = combine(
				results.map((result) => new Set(result.triggeredIndices)),
				and,
			);
			const scores = combineScores(
				results.map((result) => result.allScores),
				and,
			);
			return {
				isAnomaly: triggered.length > 0,
				score: scores.length > 0 ? (scores[scores.length - 1] ?? null) : null,
				triggeredIndices: triggered,
				allScores: scores,
				metadata: {
					operator,
					sub_results: results.map((result, i) => ({
						type: configs[i]?.type,
						triggered_count: result.triggeredIndices.length,
						all_scores: result.allScores,
					})),
				},
			};
		},
	};
}
