/**
 * PostHog's threshold detector (`posthog/tasks/alerts/detectors/threshold.py`
 * at `6e7cc9f`): a point below `lower_bound` or above `upper_bound`, after
 * preprocessing, is anomalous, scored 1; any other 0. One point is enough.
 */

import type { ThresholdDetectorConfig } from "../types.ts";
import { type DetectionResult, type Detector, noDetection } from "./base.ts";
import { preprocessData } from "./preprocessing.ts";

export function thresholdDetector(config: ThresholdDetectorConfig): Detector {
	const lower = config.lower_bound ?? null;
	const upper = config.upper_bound ?? null;
	const breaches = (value: number) =>
		(lower !== null && value < lower) || (upper !== null && value > upper);
	const values = (data: readonly number[]) => preprocessData(data, config.preprocessing ?? {});

	return {
		type: "threshold",
		detect(data): DetectionResult {
			if (data.length < 1) return noDetection();
			const series = values(data);
			const value = series[series.length - 1] as number;
			const isAnomaly = breaches(value);
			return {
				isAnomaly,
				score: isAnomaly ? 1 : 0,
				triggeredIndices: isAnomaly ? [series.length - 1] : [],
				allScores: [isAnomaly ? 1 : 0],
				metadata: { lower_bound: lower, upper_bound: upper, value },
			};
		},
		detectBatch(data): DetectionResult {
			if (data.length < 1) return noDetection();
			const scores = values(data).map((value) => (breaches(value) ? 1 : 0));
			const triggered = scores.flatMap((score, i) => (score === 1 ? [i] : []));
			return {
				isAnomaly: triggered.length > 0,
				score: scores.length > 0 ? (scores[scores.length - 1] ?? null) : null,
				triggeredIndices: triggered,
				allScores: scores,
				metadata: { lower_bound: lower, upper_bound: upper },
			};
		},
	};
}
