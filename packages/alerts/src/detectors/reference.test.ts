/**
 * The detectors' numbers, bit for bit, against what PostHog's own detector
 * modules (`posthog/tasks/alerts/detectors/` at `6e7cc9f`) compute for the
 * same data and configs, run under the versions PostHog pins: numpy 2.3.5,
 * SciPy 1.16.3, PyOD 2.0.7 and scikit-learn 1.7.2. The values are an x86-64
 * build's: there numpy's small-kernel convolution (smoothing) and Cephes'
 * polynomials (`erf`) multiply and add term by term, where an arm64 build
 * fuses them and differs in the last bits. A 168-point window takes numpy's
 * pairwise summation past its 128-element block.
 *
 * Not one of PostHog's tests: it holds this port to PostHog's arithmetic,
 * which PostHog's tests, asserting thresholds and ranges, do not.
 */

import { describe, expect, it } from "vitest";
import type { DetectorConfig } from "../types.ts";
import { getDetector } from "./registry.ts";
import { STABLE_HOURLY } from "./stable-hourly.fixture.ts";

const ANOMALY = [10, 11, 10, 9, 10, 11, 10, 9, 10, 11, 10, 100];
const BATCH = [10, 10, 10, 10, 10, 10, 100, 10, 10, 10, 10, 10, -50];
const IQR_BATCH = [10, 8, 12, 9, 11, 10, 8, 12, 9, 11, 100, 8, 12, 9];
const OFFSET_IQR = [9, 11, 10, 9, 11, 10, 30, 11, 20];

interface Case {
	data: readonly number[];
	config: DetectorConfig;
	/** The latest point's score and metadata. */
	detect?: { score: number | null; metadata: Record<string, unknown> };
	/** Every point's score. */
	batch?: (number | null)[];
}

const CASES: Case[] = [
	{
		data: ANOMALY,
		config: { type: "zscore", threshold: 0.9, window: 10, preprocessing: { diffs_n: 0 } },
		detect: {
			score: 1.0,
			metadata: {
				mean: 10.1,
				std: 0.7000000000000001,
				value: 100.0,
				raw_zscore: 128.42857142857142,
			},
		},
		batch: [null, null, null, null, null, null, null, null, null, null, 0.0, 1.0],
	},
	{
		data: ANOMALY,
		config: { type: "mad", threshold: 0.9, window: 10, preprocessing: { diffs_n: 0 } },
		detect: {
			score: 1.0,
			metadata: { median: 10.0, median_abs_deviation: 0.5, value: 100.0, raw_score: 121.41 },
		},
		batch: [null, null, null, null, null, null, null, null, null, null, 0.0, 1.0],
	},
	{
		data: ANOMALY,
		config: { type: "iqr", threshold: 0.9, window: 10, preprocessing: { diffs_n: 0 } },
		detect: {
			score: 1.0,
			metadata: {
				q1: 10.0,
				q3: 10.75,
				iqr: 0.75,
				lower_fence: 8.875,
				upper_fence: 11.875,
				value: 100.0,
				raw_distance: 117.5,
			},
		},
		batch: [null, null, null, null, null, null, null, null, null, null, 0.0, 1.0],
	},
	{
		data: BATCH,
		config: { type: "zscore", threshold: 0.9, window: 5, preprocessing: { diffs_n: 1 } },
		batch: [null, null, null, null, null, null, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.4444444444444445],
	},
	{
		data: BATCH,
		config: { type: "mad", threshold: 0.9, window: 5, preprocessing: { diffs_n: 1 } },
		batch: [
			null,
			null,
			null,
			null,
			null,
			null,
			1.0,
			0.9999999999999999,
			0.0,
			0.0,
			0.0,
			0.0,
			0.9999999999999999,
		],
	},
	{
		data: IQR_BATCH,
		config: { type: "iqr", threshold: 0.9, window: 5, preprocessing: { diffs_n: 1 } },
		batch: [
			null,
			null,
			null,
			null,
			null,
			null,
			0.0,
			0.0,
			0.0,
			0.0,
			1.0,
			0.9695719858702486,
			0.0,
			0.0,
		],
	},
	{
		data: OFFSET_IQR,
		config: { type: "iqr", threshold: 0.9, window: 5, preprocessing: { diffs_n: 0 } },
		detect: {
			score: 0.4322908338026474,
			metadata: {
				q1: 10.0,
				q3: 11.0,
				iqr: 1.0,
				lower_fence: 8.5,
				upper_fence: 12.5,
				value: 20.0,
				raw_distance: 7.5,
			},
		},
	},
	{
		data: IQR_BATCH,
		config: { type: "iqr", threshold: 0.9, window: 10, preprocessing: { smooth_n: 3, diffs_n: 1 } },
		detect: {
			score: 0.9985620141329971,
			metadata: {
				q1: -0.3333333333333339,
				q3: 0.8333333333333339,
				iqr: 1.1666666666666679,
				lower_fence: -2.0833333333333357,
				upper_fence: 2.5833333333333357,
				value: -30.33333333333333,
				raw_distance: 24.214285714285683,
			},
		},
	},
	{
		data: STABLE_HOURLY,
		config: { type: "zscore", threshold: 0.9, window: 168, preprocessing: { diffs_n: 0 } },
		detect: {
			score: 0.943957843098174,
			metadata: {
				mean: 300.33359777524555,
				std: 142.4322723075734,
				value: 94.64923324837541,
				raw_zscore: 1.4440853971823735,
			},
		},
	},
	{
		data: STABLE_HOURLY,
		config: { type: "zscore", threshold: 0.9, window: 168, preprocessing: { diffs_n: 1 } },
		detect: {
			score: 0.3941970483198113,
			metadata: {
				mean: -0.05349945952368004,
				std: 39.52746056911562,
				value: -32.47350692350098,
				raw_zscore: 0.8201894833919168,
			},
		},
	},
	{
		data: STABLE_HOURLY,
		config: { type: "mad", threshold: 0.9, window: 168, preprocessing: { diffs_n: 1 } },
		detect: {
			score: 0.3892966338118689,
			metadata: {
				median: -0.25060829771888393,
				median_abs_deviation: 34.86142672344866,
				value: -32.47350692350098,
				raw_score: 0.623449673919139,
			},
		},
	},
	{
		data: STABLE_HOURLY,
		config: { type: "iqr", threshold: 0.9, window: 168, preprocessing: { diffs_n: 0 } },
		detect: {
			score: 0.0,
			metadata: {
				q1: 155.83931020378645,
				q3: 441.31918647450686,
				iqr: 285.4798762707204,
				lower_fence: -272.38050420229416,
				upper_fence: 869.5390008805875,
				value: 94.64923324837541,
				raw_distance: 0.0,
			},
		},
	},
	{
		data: STABLE_HOURLY,
		config: {
			type: "zscore",
			threshold: 0.9,
			window: 10,
			preprocessing: { smooth_n: 3, diffs_n: 1 },
		},
		detect: {
			score: 0.0,
			metadata: {
				mean: -34.50809874762598,
				std: 17.351385459981437,
				value: -32.787154155279254,
				raw_zscore: 0.09918197001131959,
			},
		},
	},
	{
		data: ANOMALY,
		config: {
			type: "ensemble",
			operator: "and",
			detectors: [
				{ type: "zscore", threshold: 0.9, window: 10 },
				{ type: "mad", threshold: 0.9, window: 10 },
			],
		},
		detect: {
			score: 1.0,
			metadata: {
				operator: "and",
				sub_results: [
					{ type: "zscore", is_anomaly: true, score: 1.0 },
					{ type: "mad", is_anomaly: true, score: 1.0 },
				],
			},
		},
	},
];

describe("numerically as PostHog's detectors", () => {
	it.each(
		CASES.map((given) => [`${given.config.type} ${JSON.stringify(given.config)}`, given] as const),
	)("%s", (_name, given) => {
		const detector = getDetector(given.config);
		if (given.detect) {
			const result = detector.detect(given.data);
			expect(result.score).toBe(given.detect.score);
			expect(result.metadata).toEqual(given.detect.metadata);
		}
		if (given.batch) expect(detector.detectBatch(given.data).allScores).toEqual(given.batch);
	});
});
