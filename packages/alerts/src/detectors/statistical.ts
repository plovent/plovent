/**
 * PostHog's statistical detectors (`posthog/tasks/alerts/detectors/
 * statistical/` at `6e7cc9f`), each scoring a point against its window and
 * flagging it when the probability exceeds the threshold:
 * - z-score: `|x − mean| / std` (the population std), min-max scaled
 *   against the window's own z-scores, as PyOD's default `linear` method
 *   scales; a flat window flags any point off its mean, outright;
 * - MAD: PyOD 2.0.7's `MAD`, `0.6745 · |x − median| / median(|w − median|)`,
 *   made finite, scaled by scikit-learn's `MinMaxScaler` against the
 *   window's own scores (PostHog's docstring's "erf-based" is not what runs);
 * - IQR: the distance outside Tukey's fences (numpy's linear quartiles,
 *   `multiplier` interquartile ranges out, 1.5 by default) in interquartile
 *   ranges, standardized against the window's own distances and put through
 *   `erf`, as PyOD's `unify` does; a zero range is no distance.
 */

import type { IQRDetectorConfig, MADDetectorConfig, ZScoreDetectorConfig } from "../types.ts";
import { type Detector, type Scored, statisticalDetector } from "./base.ts";
import {
	erf,
	minMaxProbability,
	nanToNum,
	npClip,
	npMean,
	npMedian,
	npPercentile,
	npStd,
} from "./numeric.ts";

const thresholdAndWindow = (threshold: number, window: number) => ({ threshold, window });

/** Where a z-score falls between the window's least and greatest, clipped to [0, 1]. */
function zscoreToProbability(z: number, windowZscores: readonly number[]): number {
	const min = Math.min(...windowZscores);
	const max = Math.max(...windowZscores);
	if (max === min) return z > max ? 1 : 0;
	return npClip((z - min) / (max - min), 0, 1);
}

export function zscoreDetector(config: ZScoreDetectorConfig): Detector {
	return statisticalDetector(
		config,
		(window, value, threshold): Scored => {
			const mean = npMean(window);
			const std = npStd(window);
			if (std === 0) {
				// No spread to measure against: anything off the mean is anomalous.
				const isAnomaly = Math.abs(value - mean) > 0;
				return {
					score: isAnomaly ? 1 : 0,
					isAnomaly,
					metadata: { mean, std: 0, value, raw_zscore: null },
				};
			}
			const z = Math.abs((value - mean) / std);
			const probability = zscoreToProbability(
				z,
				window.map((point) => Math.abs((point - mean) / std)),
			);
			return {
				score: probability,
				isAnomaly: probability > threshold,
				metadata: { mean, std, value, raw_zscore: z },
			};
		},
		thresholdAndWindow,
	);
}

/** PyOD's MAD scaling constant: makes the median absolute deviation estimate a normal's std. */
const MAD_SCALE = 0.6745;

export function madDetector(config: MADDetectorConfig): Detector {
	return statisticalDetector(
		config,
		(window, value, threshold): Scored => {
			// PyOD's `fit` on the window: its median, the median distance from it, and its own scores.
			const median = npMedian(window);
			const distances = window.map((point) => Math.abs(point - median));
			const medianDistance = npMedian(distances);
			const train = distances.map((distance) => nanToNum((MAD_SCALE * distance) / medianDistance));
			const rawScore = nanToNum((MAD_SCALE * Math.abs(value - median)) / medianDistance);
			const probability = minMaxProbability(rawScore, train);
			return {
				score: probability,
				isAnomaly: probability > threshold,
				metadata: { median, median_abs_deviation: medianDistance, value, raw_score: rawScore },
			};
		},
		thresholdAndWindow,
	);
}

/** How far each point lies outside the fences, in interquartile ranges: 0 inside them, and when the range is 0. */
const fenceDistance = (point: number, lower: number, upper: number, iqr: number): number => {
	if (point < lower) return iqr > 0 ? (lower - point) / iqr : 0;
	if (point > upper) return iqr > 0 ? (point - upper) / iqr : 0;
	return 0;
};

/** A distance standardized against the window's own, through `erf`, clipped: 1 or 0 against a flat window. */
function distanceToProbability(distance: number, windowDistances: readonly number[]): number {
	const mean = npMean(windowDistances);
	const std = npStd(windowDistances);
	if (std === 0) return distance > mean ? 1 : 0;
	return npClip(erf((distance - mean) / std / Math.SQRT2), 0, 1);
}

export function iqrDetector(config: IQRDetectorConfig): Detector {
	const multiplier = config.multiplier ?? 1.5;
	return statisticalDetector(
		config,
		(window, value, threshold): Scored => {
			const q1 = npPercentile(window, 25);
			const q3 = npPercentile(window, 75);
			const iqr = q3 - q1;
			const lowerFence = q1 - multiplier * iqr;
			const upperFence = q3 + multiplier * iqr;
			const rawDistance = iqr === 0 ? 0 : fenceDistance(value, lowerFence, upperFence, iqr);
			const probability = distanceToProbability(
				rawDistance,
				window.map((point) => fenceDistance(point, lowerFence, upperFence, iqr)),
			);
			return {
				score: probability,
				isAnomaly: probability > threshold,
				metadata: {
					q1,
					q3,
					iqr,
					lower_fence: lowerFence,
					upper_fence: upperFence,
					value,
					raw_distance: rawDistance,
				},
			};
		},
		() => ({}),
	);
}
