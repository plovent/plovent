/**
 * PostHog's tests of its anomaly detectors (`posthog/tasks/alerts/
 * detectors/test/test_detectors.py` at `6e7cc9f`), less every PyOD row: the
 * registry; z-score, MAD and IQR detecting, their probabilities normalized
 * and high on spikes, in batch, with their metadata, refusing data that
 * covers only the undifferenced window, a batch's indexes lined up with the
 * series when differencing, the training offset, an explicit null
 * preprocessing, and scoring exactly the samples a check fetches; the
 * trailing moving average; the threshold detector; the ensemble, `and` and
 * `or`; the minimum samples; and realistic hourly data.
 *
 * The PyOD types are refused here, so their rows of `test_get_detector` are
 * a refusal naming the types there are, `ensemble_picks_max` takes a
 * z-score sub-detector of the same samples as its isolation forest, and
 * `TestPyODDetectors` and the isolation-forest cases of
 * `TestRealisticScoreBehavior` are left out, as are the AI detector's
 * minimum samples. `test_custom_values` builds a dataclass; a result here is
 * a plain object.
 */

import { describe, expect, it } from "vitest";
import { computeMinSamplesForDetector } from "../detection.ts";
import type { DetectorConfig, EnsembleDetectorConfig, SingleDetectorConfig } from "../types.ts";
import { type DetectionResult, type Detector, noDetection } from "./base.ts";
import { ensembleDetector } from "./ensemble.ts";
import { movingAverage } from "./preprocessing.ts";
import { getAvailableDetectors, getDetector, UNSUPPORTED_DETECTOR_TYPES } from "./registry.ts";
import { STABLE_HOURLY } from "./stable-hourly.fixture.ts";
import { iqrDetector, madDetector, zscoreDetector } from "./statistical.ts";
import { thresholdDetector } from "./threshold.ts";

const ANOMALY_DATA = [10, 11, 10, 9, 10, 11, 10, 9, 10, 11, 10, 100];
const NORMAL_DATA = [10, 11, 10, 9, 10, 11, 10, 9, 10, 11, 10];
const BATCH_DATA = [10, 10, 10, 10, 10, 10, 100, 10, 10, 10, 10, 10, -50];

const STABLE_HOURLY_WITH_SPIKE = [...STABLE_HOURLY.slice(0, -1), 2000];

/** An ensemble of these, its operator as given: PostHog's tests give a bad one too. */
const ensemble = (operator: string, detectors: SingleDetectorConfig[]): Detector =>
	ensembleDetector(
		{ type: "ensemble", operator, detectors } as EnsembleDetectorConfig,
		getDetector,
	);

const ZSCORE_10: SingleDetectorConfig = { type: "zscore", threshold: 0.9, window: 10 };
const MAD_10: SingleDetectorConfig = { type: "mad", threshold: 0.9, window: 10 };
const ZSCORE_5: SingleDetectorConfig = { type: "zscore", threshold: 0.9, window: 5 };
const MAD_5: SingleDetectorConfig = { type: "mad", threshold: 0.9, window: 5 };

const subResults = (result: DetectionResult) =>
	result.metadata.sub_results as { type: string; is_anomaly: boolean; score: number | null }[];

describe("TestDetectorRegistry", () => {
	it.each([
		["zscore", { type: "zscore", threshold: 0.9, window: 30 }],
		["threshold", { type: "threshold", upper_bound: 100, lower_bound: 0 }],
		["mad", { type: "mad", threshold: 0.9, window: 30 }],
		["iqr", { type: "iqr", multiplier: 1.5, window: 30 }],
	] as const)("test_get_detector %s", (type, config) => {
		expect(getDetector(config).type).toBe(type);
	});

	it.each(UNSUPPORTED_DETECTOR_TYPES.map((type) => [type]))(
		"test_get_detector %s, refused",
		(type) => {
			expect(() => getDetector({ type, threshold: 0.9 } as unknown as DetectorConfig)).toThrow(
				`The '${type}' detector is not supported here: only 'zscore', 'mad', 'iqr', 'threshold' and 'ensemble' are.`,
			);
		},
	);

	it("test_unknown_detector_raises", () => {
		expect(() => getDetector({ type: "unknown" } as unknown as DetectorConfig)).toThrow(
			/Unknown detector type/,
		);
	});

	it("test_missing_type_raises", () => {
		expect(() => getDetector({ threshold: 0.9 } as unknown as DetectorConfig)).toThrow(
			/must have a 'type' field/,
		);
	});

	it("test_get_available_detectors", () => {
		const detectors = getAvailableDetectors();
		for (const expected of ["zscore", "mad", "iqr", "threshold", "ensemble"]) {
			expect(detectors, `${expected} not in available detectors`).toContain(expected);
		}
	});
});

describe("TestStatisticalDetectors", () => {
	it.each([
		[
			"zscore_anomaly",
			zscoreDetector({ type: "zscore", threshold: 0.9, window: 10 }),
			ANOMALY_DATA,
			true,
		],
		[
			"zscore_normal",
			zscoreDetector({ type: "zscore", threshold: 0.9, window: 10 }),
			NORMAL_DATA,
			false,
		],
		[
			"zscore_insufficient",
			zscoreDetector({ type: "zscore", threshold: 0.9, window: 30 }),
			[10, 11, 10, 10],
			false,
		],
		["mad_anomaly", madDetector({ type: "mad", threshold: 0.9, window: 10 }), ANOMALY_DATA, true],
		["mad_normal", madDetector({ type: "mad", threshold: 0.9, window: 10 }), NORMAL_DATA, false],
		[
			"mad_insufficient",
			madDetector({ type: "mad", threshold: 0.9, window: 30 }),
			[10, 11, 10, 10],
			false,
		],
		[
			"mad_robust",
			madDetector({ type: "mad", threshold: 0.9, window: 10 }),
			[10, 12, 100, 9, 11, 8, 13, 10, 11, 9, 10, 12],
			false,
		],
		[
			"iqr_anomaly",
			iqrDetector({ type: "iqr", threshold: 0.9, multiplier: 1.5, window: 10 }),
			ANOMALY_DATA,
			true,
		],
		[
			"iqr_normal",
			iqrDetector({ type: "iqr", threshold: 0.9, multiplier: 1.5, window: 10 }),
			NORMAL_DATA,
			false,
		],
	] as const)("test_detect %s", (_name, detector, data, expected) => {
		expect(detector.detect(data).isAnomaly).toBe(expected);
	});

	it("test_scores_are_normalized_probabilities", () => {
		for (const detector of [
			zscoreDetector({ type: "zscore", threshold: 0.9, window: 10 }),
			madDetector({ type: "mad", threshold: 0.9, window: 10 }),
			iqrDetector({ type: "iqr", threshold: 0.9, window: 10 }),
		]) {
			const { score } = detector.detect(ANOMALY_DATA);
			expect(score).not.toBeNull();
			expect(score, `${detector.type} score ${score} not in [0, 1]`).toBeGreaterThanOrEqual(0);
			expect(score).toBeLessThanOrEqual(1);
		}
	});

	it("test_anomaly_scores_are_high", () => {
		for (const detector of [
			zscoreDetector({ type: "zscore", threshold: 0.5, window: 10 }),
			madDetector({ type: "mad", threshold: 0.5, window: 10 }),
			iqrDetector({ type: "iqr", threshold: 0.5, window: 10 }),
		]) {
			const { score } = detector.detect(ANOMALY_DATA);
			expect(
				score,
				`${detector.type} score ${score} should be > 0.9 for an obvious anomaly`,
			).toBeGreaterThan(0.9);
		}
	});

	it.each([
		["zscore_batch", zscoreDetector({ type: "zscore", threshold: 0.9, window: 5 })],
		["mad_batch", madDetector({ type: "mad", threshold: 0.9, window: 5 })],
	] as const)("test_detect_batch %s", (_name, detector) => {
		const result = detector.detectBatch(BATCH_DATA);
		expect(result.isAnomaly).toBe(true);
		expect(result.triggeredIndices.length).toBeGreaterThanOrEqual(2);
	});

	it("test_zscore_metadata", () => {
		const result = zscoreDetector({ type: "zscore", threshold: 0.9, window: 10 }).detect(
			NORMAL_DATA,
		);
		for (const key of ["mean", "std", "value", "raw_zscore"])
			expect(result.metadata).toHaveProperty(key);
	});

	it("test_mad_metadata", () => {
		const result = madDetector({ type: "mad", threshold: 0.9, window: 10 }).detect(NORMAL_DATA);
		for (const key of ["median", "median_abs_deviation", "value", "raw_score"]) {
			expect(result.metadata).toHaveProperty(key);
		}
	});

	it("test_iqr_metadata", () => {
		const result = iqrDetector({ type: "iqr", threshold: 0.9, multiplier: 1.5, window: 10 }).detect(
			NORMAL_DATA,
		);
		for (const key of ["q1", "q3", "iqr", "raw_distance"])
			expect(result.metadata).toHaveProperty(key);
	});

	it.each([
		["zscore", zscoreDetector],
		["iqr", iqrDetector],
		["mad", madDetector],
	] as const)("test_rejects_data_that_only_covers_the_undiffed_window %s", (type, make) => {
		// With differencing, the window needs one raw point past window + 1, or the synthetic
		// leading 0 would sit in it: window + 1 points are refused, not scored.
		const detector = make({
			type,
			threshold: 0.9,
			window: 5,
			preprocessing: { diffs_n: 1 },
		} as never);
		const result = detector.detect([10, 10, 10, 10, 10, 10]);
		expect(result.isAnomaly).toBe(false);
		expect(result.score).toBeNull();
		expect(result.metadata).toEqual({});
	});

	it.each([
		// z-score's mean and std and MAD's median take the flat baseline BATCH_DATA has; IQR's
		// fences close up on a flat window, so it takes one with some spread.
		["zscore", zscoreDetector, BATCH_DATA, 6],
		["iqr", iqrDetector, [10, 8, 12, 9, 11, 10, 8, 12, 9, 11, 100, 8, 12, 9], 10],
		["mad", madDetector, BATCH_DATA, 6],
	] as const)(
		"test_batch_triggered_indices_align_with_raw_series_when_diffing %s",
		(type, make, data, spike) => {
			// The batch drops the synthetic leading point itself, so the first point scored is
			// window + diffs + offset − 1, and every index is the raw series'.
			const detector = make({
				type,
				threshold: 0.9,
				window: 5,
				preprocessing: { diffs_n: 1 },
			} as never);
			const result = detector.detectBatch(data);
			expect(result.allScores).toHaveLength(data.length);
			expect(result.allScores.slice(0, 6)).toEqual([null, null, null, null, null, null]);
			expect(result.allScores[6]).not.toBeNull();
			expect(result.triggeredIndices.every((i) => i >= 0 && i < data.length)).toBe(true);
			// A differenced detector may flag the return after the spike too, never past the series.
			expect(result.triggeredIndices).toContain(spike);
		},
	);

	it.each([
		["zscore", zscoreDetector, [9, 11, 10, 9, 11, 10, 30, 11, 14]],
		["iqr", iqrDetector, [9, 11, 10, 9, 11, 10, 30, 11, 20]],
		["mad", madDetector, [9, 11, 10, 9, 11, 10, 30, 11, 14]],
	] as const)("test_detect_honors_training_offset_n %s", (type, make, data) => {
		// A spike inside the offset-1 window but outside the offset-4 one flips the same point.
		const offset1 = make({ type, threshold: 0.9, window: 5, training_offset_n: 1 } as never);
		const offset4 = make({ type, threshold: 0.9, window: 5, training_offset_n: 4 } as never);
		expect(offset1.detect(data).isAnomaly).toBe(false);
		expect(offset4.detect(data).isAnomaly).toBe(true);
	});

	it.each([
		["zscore", zscoreDetector],
		["iqr", iqrDetector],
		["mad", madDetector],
	] as const)("test_handles_explicit_none_preprocessing %s", (type, make) => {
		// A stored config keeps "preprocessing": null when none was set.
		const detector = make({ type, threshold: 0.9, window: 5, preprocessing: null } as never);
		const data = Array.from({ length: 20 }, (_, i) => i);
		expect(() => detector.detect(data)).not.toThrow();
		expect(() => detector.detectBatch(data)).not.toThrow();
	});

	it.each(
		(["zscore", "iqr", "mad"] as const).flatMap((type) =>
			[0, 1, 2].map((diffs) => [`${type}_diffs_${diffs}`, type, diffs] as const),
		),
	)("test_detect_scores_the_sample_count_the_check_fetches %s", (_name, type, diffs) => {
		// A check fetches exactly the minimum samples: a detector wanting more never scores.
		const config = { type, window: 30, preprocessing: { diffs_n: diffs } } as const;
		const data = [
			...Array.from({ length: computeMinSamplesForDetector(config) - 1 }, () => 10),
			500,
		];
		const result = getDetector({ ...config, threshold: 0.9 }).detect(data);
		expect(result.score).not.toBeNull();
	});
});

describe("TestMovingAverageSmoothing", () => {
	it("test_smoothed_value_is_stable_once_computed", () => {
		// Trailing smoothing gives a point the same value however much data follows it.
		const data = [20, 19, 21, 2, 21, 20, 19, 21];
		expect(movingAverage(data.slice(0, 4), 3).at(-1)).toBe(movingAverage(data, 3)[3]);
	});

	it("test_anomaly_attributed_to_the_drop_not_the_rebound", () => {
		// A one-point cliff is flagged where it happened, not two buckets on at the rebound.
		const data = Array.from({ length: 33 }, (_, i) => [20, 19, 21][i % 3] as number);
		const cliff = data.length - 6;
		data[cliff] = 2;
		data[cliff + 1] = 21;
		const result = zscoreDetector({
			type: "zscore",
			threshold: 0.9,
			window: 10,
			preprocessing: { smooth_n: 3, diffs_n: 1 },
		}).detectBatch(data);
		expect(result.triggeredIndices).toContain(cliff);
		expect(result.triggeredIndices).not.toContain(cliff + 2);
	});
});

describe("TestThresholdDetector", () => {
	it.each([
		["upper_breach", { upper_bound: 50, lower_bound: 0 }, [10, 20, 30, 60], true],
		["lower_breach", { upper_bound: 50, lower_bound: 0 }, [10, 20, 30, -10], true],
		["no_breach", { upper_bound: 50, lower_bound: 0 }, [10, 20, 30, 40], false],
		["only_upper_breach", { upper_bound: 50 }, [10, 20, -100, 60], true],
		["only_upper_no_breach", { upper_bound: 50 }, [10, 20, -100, 40], false],
	] as const)("test_detect %s", (_name, bounds, data, expected) => {
		expect(thresholdDetector({ type: "threshold", ...bounds }).detect(data).isAnomaly).toBe(
			expected,
		);
	});

	it("test_detect_batch_finds_all_breaches", () => {
		const result = thresholdDetector({
			type: "threshold",
			upper_bound: 50,
			lower_bound: 0,
		}).detectBatch([10, 60, 20, -10, 30]);
		expect(result.isAnomaly).toBe(true);
		expect(result.triggeredIndices).toHaveLength(2);
	});
});

describe("TestDetectionResult", () => {
	it("test_default_values", () => {
		const result = noDetection();
		expect(result.isAnomaly).toBe(false);
		expect(result.score).toBeNull();
		expect(result.triggeredIndices).toEqual([]);
		expect(result.allScores).toEqual([]);
		expect(result.metadata).toEqual({});
	});
});

describe("TestEnsembleDetector", () => {
	const MILD_ANOMALY = [10, 11, 10, 9, 10, 11, 10, 9, 10, 11, 10, 15];

	it.each([
		["and_anomaly", "and", ANOMALY_DATA, true],
		["and_normal", "and", NORMAL_DATA, false],
		["or_anomaly", "or", ANOMALY_DATA, true],
		["or_normal", "or", NORMAL_DATA, false],
	] as const)("test_detect %s", (_name, operator, data, expected) => {
		expect(ensemble(operator, [ZSCORE_10, MAD_10]).detect(data).isAnomaly).toBe(expected);
	});

	it("test_and_requires_all_detectors_to_agree", () => {
		const result = ensemble("and", [
			{ type: "zscore", threshold: 0.5, window: 10 },
			{ type: "mad", threshold: 0.99, window: 10 },
		]).detect(MILD_ANOMALY);
		const [first, second] = subResults(result);
		if (first?.is_anomaly !== second?.is_anomaly) expect(result.isAnomaly).toBe(false);
	});

	it("test_or_flags_if_any_detector_flags", () => {
		const result = ensemble("or", [
			{ type: "zscore", threshold: 0.5, window: 10 },
			{ type: "mad", threshold: 0.99, window: 10 },
		]).detect(MILD_ANOMALY);
		if (subResults(result).some((sub) => sub.is_anomaly)) expect(result.isAnomaly).toBe(true);
	});

	it("test_metadata_contains_sub_results", () => {
		const result = ensemble("and", [ZSCORE_10, MAD_10]).detect(ANOMALY_DATA);
		const subs = subResults(result);
		expect(subs).toHaveLength(2);
		expect(subs[0]?.type).toBe("zscore");
		expect(subs[1]?.type).toBe("mad");
	});

	it("test_score_is_min_for_and", () => {
		const result = ensemble("and", [ZSCORE_10, MAD_10]).detect(ANOMALY_DATA);
		const scores = subResults(result).flatMap((sub) => (sub.score === null ? [] : [sub.score]));
		expect(result.score).not.toBeNull();
		expect(result.score).toBe(Math.min(...scores));
	});

	it("test_score_is_max_for_or", () => {
		const result = ensemble("or", [ZSCORE_10, MAD_10]).detect(ANOMALY_DATA);
		const scores = subResults(result).flatMap((sub) => (sub.score === null ? [] : [sub.score]));
		expect(result.score).not.toBeNull();
		expect(result.score).toBe(Math.max(...scores));
	});

	it("test_batch_and_intersects_triggered", () => {
		const result = ensemble("and", [ZSCORE_5, MAD_5]).detectBatch(BATCH_DATA);
		expect(result.isAnomaly).toBe(true);
		expect(result.triggeredIndices.length).toBeGreaterThanOrEqual(1);
	});

	it("test_registry_creates_ensemble", () => {
		const detector = getDetector({
			type: "ensemble",
			operator: "or",
			detectors: [ZSCORE_10, MAD_10],
		});
		expect(detector.type).toBe("ensemble");
	});

	it("test_fewer_than_two_detectors_raises", () => {
		expect(() => ensemble("and", [ZSCORE_10])).toThrow(/at least 2/);
	});

	it("test_detect_or_triggered_indices_uses_union", () => {
		const result = ensemble("or", [ZSCORE_10, MAD_10]).detect(ANOMALY_DATA);
		expect(result.isAnomaly).toBe(true);
		expect(result.triggeredIndices.length).toBeGreaterThanOrEqual(1);
		// The spike, the last point.
		expect(result.triggeredIndices).toContain(11);
	});

	it("test_detect_and_triggered_indices_uses_intersection", () => {
		const result = ensemble("and", [ZSCORE_10, MAD_10]).detect(ANOMALY_DATA);
		expect(result.isAnomaly).toBe(true);
		// Only the points both agree on.
		expect(result.triggeredIndices.length).toBeGreaterThanOrEqual(1);
	});

	it("test_detect_or_all_scores_uses_element_wise_max", () => {
		const result = ensemble("or", [ZSCORE_10, MAD_10]).detect(ANOMALY_DATA);
		expect(result.allScores.length).toBeGreaterThan(0);
		expect(result.allScores.at(-1)).toBeGreaterThan(0.9);
	});

	it("test_detect_and_all_scores_uses_element_wise_min", () => {
		const result = ensemble("and", [ZSCORE_10, MAD_10]).detect(ANOMALY_DATA);
		expect(result.allScores.length).toBeGreaterThan(0);
		// The least of two high scores is still high for a clear anomaly.
		expect(result.allScores.at(-1)).toBeGreaterThan(0.9);
	});

	it("test_detect_no_anomaly_has_empty_triggered_indices", () => {
		const result = ensemble("or", [ZSCORE_10, MAD_10]).detect(NORMAL_DATA);
		expect(result.isAnomaly).toBe(false);
		expect(result.triggeredIndices).toEqual([]);
	});

	it("test_batch_or_unions_triggered", () => {
		const result = ensemble("or", [ZSCORE_5, MAD_5]).detectBatch(BATCH_DATA);
		expect(result.isAnomaly).toBe(true);
		expect(result.triggeredIndices.length).toBeGreaterThanOrEqual(1);
	});

	it("test_invalid_operator_raises", () => {
		expect(() => ensemble("xor", [ZSCORE_10, MAD_10])).toThrow(/Invalid ensemble operator/);
	});
});

describe("TestComputeMinSamplesForDetector", () => {
	it.each([
		["zscore_default", { type: "zscore", window: 30 }, 31],
		["zscore_custom_window", { type: "zscore", window: 168 }, 169],
		["threshold", { type: "threshold" }, 1],
		[
			"ensemble_picks_max",
			{
				type: "ensemble",
				operator: "or",
				detectors: [
					{ type: "zscore", window: 30 },
					// PostHog's row has an isolation forest here; this needs the same samples.
					{ type: "zscore", window: 168, preprocessing: { diffs_n: 1, lags_n: 3 } },
				],
			},
			173,
		],
		["ensemble_empty", { type: "ensemble", operator: "or", detectors: [] }, 31],
	] as const)("test_compute_min_samples %s", (_name, config: DetectorConfig, expected) => {
		expect(computeMinSamplesForDetector(config)).toBe(expected);
	});
});

describe("TestRealisticScoreBehavior", () => {
	// Hourly data with a day-and-night cycle, as real hourly metrics look.
	const detectors = () =>
		[
			["zscore", zscoreDetector({ type: "zscore", threshold: 0.95, window: 168 })],
			["iqr", iqrDetector({ type: "iqr", threshold: 0.95, multiplier: 1.5, window: 168 })],
			["mad", madDetector({ type: "mad", threshold: 0.95, window: 168 })],
		] as const;

	it.each(detectors())("test_stable_data_does_not_fire %s", (name, detector) => {
		const result = detector.detect(STABLE_HOURLY);
		expect(result.isAnomaly, `${name} fired on stable data (score=${result.score})`).toBe(false);
	});

	it.each(detectors())("test_obvious_spike_does_fire %s", (name, detector) => {
		const result = detector.detect(STABLE_HOURLY_WITH_SPIKE);
		expect(
			result.isAnomaly,
			`${name} missed a 2000 spike on ~300-mean data (score=${result.score})`,
		).toBe(true);
	});

	const sensitive = () =>
		[
			[
				"zscore",
				zscoreDetector({
					type: "zscore",
					threshold: 0.95,
					window: 168,
					preprocessing: { diffs_n: 1 },
				}),
			],
			["iqr", iqrDetector({ type: "iqr", threshold: 0.95, multiplier: 1.5, window: 168 })],
		] as const;

	it.each(sensitive())("test_stable_score_well_below_threshold %s", (name, detector) => {
		const { score } = detector.detect(STABLE_HOURLY);
		expect(score).not.toBeNull();
		expect(
			score,
			`${name} score ${score} on stable data is too close to the 0.95 threshold`,
		).toBeLessThan(0.8);
	});

	it.each(sensitive())("test_batch_false_positive_rate_below_2_percent %s", (name, detector) => {
		const result = detector.detectBatch(STABLE_HOURLY);
		const scorable = STABLE_HOURLY.length - 168;
		const rate = result.triggeredIndices.length / scorable;
		expect(
			rate,
			`${name} triggered ${result.triggeredIndices.length}/${scorable} points`,
		).toBeLessThan(0.02);
	});
});
