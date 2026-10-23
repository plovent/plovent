/**
 * PostHog's tests of a detector's config as its API checks it, at
 * `6e7cc9f`: from `products/alerts/backend/tests/api/test_alert.py`,
 * `TestLLMDetectorValidation.test_malformed_detector_containers_return_400`
 * (a config that is not one, at any depth, refused as invalid) and
 * `TestAlertSimulate`'s `test_simulate_invalid_detector_config_returns_400`
 * and `test_simulate_null_detector_config_returns_400`, here as the refusal
 * the API answers 400 with.
 *
 * Left out: the AI detector's own rules (`test_rejected_llm_configs` and the
 * rest of `TestLLMDetectorValidation`): the `llm` type is refused here
 * whatever its config, as every PyOD type is, naming the types there are.
 * PostHog has no test of the ranges' messages or of the config as kept;
 * Plovent's own below hold them to PostHog's code.
 */

import { describe, expect, it } from "vitest";
import { validateDetectorConfig } from "./detector-config.ts";
import { getDetector, UNSUPPORTED_DETECTOR_TYPES } from "./detectors/registry.ts";
import { AlertConfigError } from "./errors.ts";

const refused = (raw: unknown, message: string | RegExp) => {
	const run = () => validateDetectorConfig(raw);
	expect(run).toThrow(AlertConfigError);
	expect(run).toThrow(message);
};

describe("TestLLMDetectorValidation", () => {
	it.each([
		["scalar_config", "llm"],
		["scalar_detectors", { type: "ensemble", detectors: 1 }],
		["list_type", { type: [] }],
		[
			"object_sub_type",
			{ type: "ensemble", detectors: [{ type: { llm: true } }, { type: "mad" }] },
		],
	])("test_malformed_detector_containers_return_400 %s", (_name, config) => {
		refused(config, "Invalid detector configuration");
	});
});

describe("TestAlertSimulate", () => {
	it("test_simulate_null_detector_config_returns_400", () => {
		refused(null, "Invalid detector configuration.");
	});

	it("test_simulate_invalid_detector_config_returns_400", () => {
		refused({ type: "nonexistent_detector" }, "Invalid detector configuration.");
	});
});

// Plovent's own.
describe("a detector's config, checked and kept", () => {
	it.each(UNSUPPORTED_DETECTOR_TYPES.map((type) => [type]))(
		"refuses the %s detector, naming the types there are",
		(type) => {
			refused(
				{ type, threshold: 0.9, window: 30 },
				`The '${type}' detector is not supported here: only 'zscore', 'mad', 'iqr', 'threshold' and 'ensemble' are.`,
			);
		},
	);

	it("refuses an ensemble with a detector not run here, before anything else", () => {
		refused(
			{
				type: "ensemble",
				operator: "and",
				detectors: [{ type: "zscore", window: 2 }, { type: "isolation_forest" }],
			},
			"The 'isolation_forest' detector is not supported here",
		);
		refused(
			{ type: "ensemble", operator: "or", detectors: [{ type: "mad" }, { type: "llm" }] },
			"The 'llm' detector",
		);
	});

	it.each([
		[{ type: "zscore", threshold: 1.5 }, "Sensitivity threshold must be between 0.0 and 1.0."],
		[{ type: "mad", threshold: -0.1 }, "Sensitivity threshold must be between 0.0 and 1.0."],
		[{ type: "zscore", window: 4 }, "Window size must be between 5 and 1000."],
		[{ type: "iqr", window: 1001 }, "Window size must be between 5 and 1000."],
		[{ type: "iqr", multiplier: 0.4 }, "IQR multiplier must be between 0.5 and 10.0."],
		[{ type: "iqr", multiplier: 11 }, "IQR multiplier must be between 0.5 and 10.0."],
		[{ type: "zscore", training_offset_n: 0 }, "Training offset must be between 1 and 500."],
		[
			{ type: "zscore", preprocessing: { smooth_n: 31 } },
			"Smoothing window must be between 0 and 30.",
		],
		[{ type: "mad", preprocessing: { lags_n: 11 } }, "Lag features must be between 0 and 10."],
		[
			{
				type: "ensemble",
				operator: "and",
				detectors: [{ type: "zscore" }, { type: "mad", window: 2 }],
			},
			"Window size must be between 5 and 1000.",
		],
	])("refuses a number out of its range in PostHog's words: %j", (config, message) => {
		refused(config, message);
	});

	it("checks the range first, so the field is named, and the schema after", () => {
		// The window is a threshold detector's to refuse, but its range is read first.
		refused({ type: "threshold", window: 2 }, "Window size must be between 5 and 1000.");
		refused({ type: "threshold", window: 30 }, "Invalid detector configuration.");
		// A training offset in range has no schema to be kept in.
		refused({ type: "zscore", training_offset_n: 1 }, "Invalid detector configuration.");
	});

	it.each([
		[{ type: "zscore", window: "30" }],
		[{ type: "zscore", window: 30.5 }],
		[{ type: "zscore", threshold: true }],
		[{ type: "mad", preprocessing: { diffs_n: "1" } }],
		[{ type: "mad", preprocessing: 1 }],
		[{ type: "zscore", unknown: 1 }],
		[{ window: 30 }],
		[{ type: "ensemble", operator: "xor", detectors: [{ type: "zscore" }, { type: "mad" }] }],
		[{ type: "ensemble", detectors: [{ type: "zscore" }, { type: "mad" }] }],
		[
			{
				type: "ensemble",
				operator: "and",
				detectors: [{ type: "zscore" }, { type: "ensemble", operator: "or", detectors: [] }],
			},
		],
	])("refuses what its schema does not take, as JSON: %j", (config) => {
		refused(config, "Invalid detector configuration.");
	});

	it("refuses an ensemble of fewer than two detectors", () => {
		refused(
			{ type: "ensemble", operator: "and", detectors: [{ type: "zscore" }] },
			"Ensemble detector requires at least 2 sub-detectors.",
		);
		refused(
			{ type: "ensemble", operator: "or", detectors: [] },
			"Ensemble detector requires at least 2 sub-detectors.",
		);
	});

	it("keeps every field of its type, null where none was given", () => {
		expect(validateDetectorConfig({ type: "zscore" })).toEqual({
			type: "zscore",
			threshold: null,
			window: null,
			preprocessing: null,
		});
		expect(
			validateDetectorConfig({
				type: "mad",
				threshold: 0.9,
				window: 30,
				preprocessing: { diffs_n: 1 },
			}),
		).toEqual({
			type: "mad",
			threshold: 0.9,
			window: 30,
			preprocessing: { diffs_n: 1, smooth_n: null, lags_n: null },
		});
		expect(validateDetectorConfig({ type: "iqr", multiplier: 3 })).toEqual({
			type: "iqr",
			multiplier: 3,
			window: null,
			preprocessing: null,
		});
		expect(validateDetectorConfig({ type: "threshold", upper_bound: 100 })).toEqual({
			type: "threshold",
			lower_bound: null,
			upper_bound: 100,
			preprocessing: null,
		});
		expect(
			validateDetectorConfig({
				type: "ensemble",
				operator: "or",
				detectors: [{ type: "zscore", threshold: 0.95 }, { type: "iqr" }],
			}),
		).toEqual({
			type: "ensemble",
			operator: "or",
			detectors: [
				{ type: "zscore", threshold: 0.95, window: null, preprocessing: null },
				{ type: "iqr", multiplier: null, window: null, preprocessing: null },
			],
		});
	});

	it("keeps a config a detector runs as given", () => {
		const config = validateDetectorConfig({
			type: "zscore",
			threshold: 0.9,
			window: 10,
			preprocessing: { diffs_n: 0 },
		});
		const detection = getDetector(config).detect([10, 11, 10, 9, 10, 11, 10, 9, 10, 11, 10, 100]);
		expect(detection.isAnomaly).toBe(true);
	});
});
