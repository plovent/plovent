/**
 * An anomaly detector's config checked as PostHog's API checks it, at save
 * and before a simulation (`_validate_detector_config` and
 * `_validate_detector_params`, `products/alerts/backend/presentation/views/alert.py`
 * at `6e7cc9f`), and kept as PostHog keeps it: its schema's dump, every
 * field of its type present, null where not given.
 *
 * In PostHog's order: a type not run here first — the eight PyOD detectors,
 * which fit a model on every check, and the AI detector — refused naming
 * the types there are; then each number's range, on the config and on each
 * of an ensemble's detectors, in PostHog's words; then the schema, which
 * forbids a field its type does not name, so a training offset in range is
 * refused there, as PostHog's is; then an ensemble of fewer than two.
 *
 * The schema reads JSON as it is: a number is a number, an integer one
 * without a fraction, and a boolean or a string neither, where pydantic's
 * lax mode would turn `"30"` into a window and then let it past the range
 * it was not checked against.
 */

import { isUnsupportedDetectorType, unsupportedDetectorMessage } from "./detectors/registry.ts";
import { AlertConfigError } from "./errors.ts";
import type {
	DetectorConfig,
	EnsembleDetectorConfig,
	PreprocessingConfig,
	SingleDetectorConfig,
} from "./types.ts";

const INVALID = "Invalid detector configuration.";

/** Each number's range and how its refusal names it, in PostHog's order; Python writes the bounds as given. */
const RANGES: readonly (readonly [field: string, min: number, max: number, message: string])[] = [
	["threshold", 0, 1, "Sensitivity threshold must be between 0.0 and 1.0."],
	["window", 5, 1000, "Window size must be between 5 and 1000."],
	["multiplier", 0.5, 10, "IQR multiplier must be between 0.5 and 10.0."],
	["training_offset_n", 1, 500, "Training offset must be between 1 and 500."],
];

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A JSON number, which a boolean is not: PostHog's `_as_number`. */
const asNumber = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;

/** Every type a config names that is a string: its own, and its ensemble detectors'. */
function typesNamed(config: unknown): string[] {
	if (!isObject(config)) return [];
	const named = [config.type];
	if (Array.isArray(config.detectors)) {
		for (const sub of config.detectors) if (isObject(sub)) named.push(sub.type);
	}
	return named.filter((type): type is string => typeof type === "string" && type !== "");
}

/** Each number in its range, before the schema, so the refusal can name it. A number of the wrong type is the schema's. */
function checkRanges(config: Record<string, unknown>): void {
	for (const [field, min, max, message] of RANGES) {
		const value = asNumber(config[field]);
		if (value !== null && (value < min || value > max)) throw new AlertConfigError(message);
	}
	const preprocessing = config.preprocessing;
	if (isObject(preprocessing)) {
		const smooth = asNumber(preprocessing.smooth_n);
		if (smooth !== null && (smooth < 0 || smooth > 30)) {
			throw new AlertConfigError("Smoothing window must be between 0 and 30.");
		}
		const lags = asNumber(preprocessing.lags_n);
		if (lags !== null && (lags < 0 || lags > 10)) {
			throw new AlertConfigError("Lag features must be between 0 and 10.");
		}
	}
}

/** Whether an object names no field but these: the schemas' `extra="forbid"`. */
const only = (value: Record<string, unknown>, fields: readonly string[]): boolean =>
	Object.keys(value).every((key) => fields.includes(key));

/** A float field: a number, or none. */
function float(value: unknown): number | null | undefined {
	if (value === undefined || value === null) return null;
	return asNumber(value) ?? undefined;
}

/** An integer field: a whole number, or none. */
function integer(value: unknown): number | null | undefined {
	if (value === undefined || value === null) return null;
	return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/** `PreprocessingConfig` dumped, or undefined where it would not validate. */
function preprocessingOf(raw: unknown): PreprocessingConfig | null | undefined {
	if (raw === undefined || raw === null) return null;
	if (!isObject(raw) || !only(raw, ["diffs_n", "smooth_n", "lags_n"])) return undefined;
	const diffs = integer(raw.diffs_n);
	const smooth = integer(raw.smooth_n);
	const lags = integer(raw.lags_n);
	if (diffs === undefined || smooth === undefined || lags === undefined) return undefined;
	return { diffs_n: diffs, smooth_n: smooth, lags_n: lags };
}

/** One detector's config dumped, or undefined where its schema would refuse it. */
function singleOf(raw: unknown): SingleDetectorConfig | undefined {
	if (!isObject(raw)) return undefined;
	const preprocessing = preprocessingOf(raw.preprocessing);
	if (preprocessing === undefined) return undefined;
	switch (raw.type) {
		case "zscore":
		case "mad": {
			if (!only(raw, ["type", "threshold", "window", "preprocessing"])) return undefined;
			const threshold = float(raw.threshold);
			const window = integer(raw.window);
			if (threshold === undefined || window === undefined) return undefined;
			return { type: raw.type, threshold, window, preprocessing };
		}
		case "iqr": {
			if (!only(raw, ["type", "multiplier", "window", "preprocessing"])) return undefined;
			const multiplier = float(raw.multiplier);
			const window = integer(raw.window);
			if (multiplier === undefined || window === undefined) return undefined;
			return { type: "iqr", multiplier, window, preprocessing };
		}
		case "threshold": {
			if (!only(raw, ["type", "lower_bound", "upper_bound", "preprocessing"])) return undefined;
			const lower = float(raw.lower_bound);
			const upper = float(raw.upper_bound);
			if (lower === undefined || upper === undefined) return undefined;
			return { type: "threshold", lower_bound: lower, upper_bound: upper, preprocessing };
		}
		default:
			return undefined;
	}
}

/** The whole config dumped, an ensemble's detectors each too; undefined where the schema would refuse it. */
function configOf(raw: unknown): DetectorConfig | undefined {
	if (!isObject(raw) || raw.type !== "ensemble") return singleOf(raw);
	if (!only(raw, ["type", "operator", "detectors"])) return undefined;
	if (raw.operator !== "and" && raw.operator !== "or") return undefined;
	if (!Array.isArray(raw.detectors)) return undefined;
	const detectors = raw.detectors.map(singleOf);
	if (detectors.some((detector) => detector === undefined)) return undefined;
	const ensemble: EnsembleDetectorConfig = {
		type: "ensemble",
		operator: raw.operator,
		detectors: detectors as SingleDetectorConfig[],
	};
	return ensemble;
}

/**
 * A detector config as kept, or the refusal saying what is wrong with it,
 * as an `AlertConfigError`.
 */
export function validateDetectorConfig(raw: unknown): DetectorConfig {
	const refused = typesNamed(raw).find(isUnsupportedDetectorType);
	if (refused !== undefined) throw new AlertConfigError(unsupportedDetectorMessage(refused));
	if (isObject(raw)) {
		const subs = Array.isArray(raw.detectors) ? raw.detectors : [];
		for (const config of [raw, ...subs]) if (isObject(config)) checkRanges(config);
	}
	const config = configOf(raw);
	if (config === undefined) throw new AlertConfigError(INVALID);
	if (config.type === "ensemble" && config.detectors.length < 2) {
		throw new AlertConfigError("Ensemble detector requires at least 2 sub-detectors.");
	}
	return config;
}
