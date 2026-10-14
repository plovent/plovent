/**
 * What a detector answers, and what the statistical ones share, as PostHog's
 * (`posthog/tasks/alerts/detectors/base.py` and `statistical/` at `6e7cc9f`).
 * A statistical detector measures a point against the `window` points
 * before it, the `training_offset_n` points nearest it held out so it is not
 * in its own baseline; differencing prepends a synthetic point, which is
 * dropped. Without `window + offset` points after that, nothing is scored.
 */

import type {
	IQRDetectorConfig,
	MADDetectorConfig,
	PreprocessingConfig,
	ZScoreDetectorConfig,
} from "../types.ts";
import { preprocessData } from "./preprocessing.ts";

export interface DetectionResult {
	isAnomaly: boolean;
	/** The latest point's score, an anomaly probability; a batch's last; null when nothing was scored. */
	score: number | null;
	/** The anomalous points, as indexes into the series given. */
	triggeredIndices: number[];
	/** A score per point scored: a batch's points before the first full window have null. */
	allScores: (number | null)[];
	/** What the detector measured, in PostHog's keys. */
	metadata: Record<string, unknown>;
}

export interface Detector {
	/** The config's type: which detector this is. */
	readonly type: string;
	/** Score the latest point: a check's. */
	detect(data: readonly number[]): DetectionResult;
	/** Score every point with a full window before it: a simulation's. */
	detectBatch(data: readonly number[]): DetectionResult;
}

/** The anomaly probability a point must exceed, unless configured. */
export const DEFAULT_THRESHOLD = 0.95;
/** The recent points held out of the window, unless configured. */
export const DEFAULT_TRAINING_OFFSET = 1;
/** The window, unless configured. */
export const DEFAULT_WINDOW = 30;

export const noDetection = (): DetectionResult => ({
	isAnomaly: false,
	score: null,
	triggeredIndices: [],
	allScores: [],
	metadata: {},
});

type StatisticalConfig = ZScoreDetectorConfig | MADDetectorConfig | IQRDetectorConfig;

/** A point scored against its window. */
export interface Scored {
	score: number;
	isAnomaly: boolean;
	metadata: Record<string, unknown>;
}

/**
 * A statistical detector from how it scores one point against its window.
 * `batchMetadata` is what its batch reports, which is not a point's.
 */
export function statisticalDetector(
	config: StatisticalConfig,
	score: (window: number[], value: number, threshold: number) => Scored,
	batchMetadata: (threshold: number, window: number) => Record<string, unknown>,
): Detector {
	const threshold = config.threshold ?? DEFAULT_THRESHOLD;
	const window = config.window ?? DEFAULT_WINDOW;
	const preprocessing: PreprocessingConfig = config.preprocessing ?? {};
	// One differencing pass whatever `diffs_n` says, so one synthetic leading point.
	const diffs = preprocessing.diffs_n ? 1 : 0;
	const offset = Math.max(config.training_offset_n ?? DEFAULT_TRAINING_OFFSET, 1);
	const values = (data: readonly number[]) => preprocessData(data, preprocessing).slice(diffs);

	return {
		type: config.type,
		detect(data) {
			if (data.length < window + offset + diffs) return noDetection();
			const series = values(data);
			const scored = score(
				series.slice(series.length - window - offset, series.length - offset),
				series[series.length - 1] as number,
				threshold,
			);
			return {
				isAnomaly: scored.isAnomaly,
				score: scored.score,
				triggeredIndices: scored.isAnomaly ? [data.length - 1] : [],
				allScores: [scored.score],
				metadata: scored.metadata,
			};
		},
		detectBatch(data) {
			if (data.length < window + offset + diffs) return noDetection();
			const series = values(data);
			// Scores and indexes line up with the series given, the synthetic point included.
			const scores: (number | null)[] = Array.from(
				{ length: diffs + window + offset - 1 },
				() => null,
			);
			const triggered: number[] = [];
			for (let i = window + offset - 1; i < series.length; i++) {
				const scored = score(
					series.slice(i - window - offset + 1, i - offset + 1),
					series[i] as number,
					threshold,
				);
				scores.push(scored.score);
				if (scored.isAnomaly) triggered.push(i + diffs);
			}
			return {
				isAnomaly: triggered.length > 0,
				score: scores.length > 0 ? (scores[scores.length - 1] ?? null) : null,
				triggeredIndices: triggered,
				allScores: scores,
				metadata: batchMetadata(threshold, window),
			};
		},
	};
}
