/**
 * The detector types run here, and the one way to make a detector from its
 * config, as PostHog's registry makes one
 * (`posthog/tasks/alerts/detectors/registry.py` at `6e7cc9f`). PostHog's
 * PyOD detectors fit a model on every check, an isolation forest at random,
 * and its `llm` detector is an AI judge: those types are refused, naming the
 * ones there are.
 */

import { AlertConfigError } from "../errors.ts";
import { pythonRepr } from "../python.ts";
import type { DetectorConfig } from "../types.ts";
import type { Detector } from "./base.ts";
import { ensembleDetector } from "./ensemble.ts";
import { iqrDetector, madDetector, zscoreDetector } from "./statistical.ts";
import { thresholdDetector } from "./threshold.ts";

/** The types run here, in PostHog's registration order. */
export const DETECTOR_TYPES = ["ensemble", "threshold", "iqr", "mad", "zscore"] as const;
export type DetectorType = (typeof DETECTOR_TYPES)[number];

/** PostHog's types refused here. */
export const UNSUPPORTED_DETECTOR_TYPES = [
	"copod",
	"ecod",
	"hbos",
	"isolation_forest",
	"knn",
	"lof",
	"ocsvm",
	"pca",
	"llm",
] as const;

export const isUnsupportedDetectorType = (type: unknown): boolean =>
	typeof type === "string" && (UNSUPPORTED_DETECTOR_TYPES as readonly string[]).includes(type);

/** The refusal of a PyOD or `llm` detector. */
export const unsupportedDetectorMessage = (type: string): string =>
	`The '${type}' detector is not supported here: only 'zscore', 'mad', 'iqr', 'threshold' and 'ensemble' are.`;

export const getAvailableDetectors = (): string[] => [...DETECTOR_TYPES];

/** The detector a config describes; a config naming no type, an unknown one or a refused one throws. */
export function getDetector(config: DetectorConfig): Detector {
	const type: unknown = config.type;
	if (!type) throw new AlertConfigError("Detector config must have a 'type' field");
	switch (config.type) {
		case "zscore":
			return zscoreDetector(config);
		case "mad":
			return madDetector(config);
		case "iqr":
			return iqrDetector(config);
		case "threshold":
			return thresholdDetector(config);
		case "ensemble":
			return ensembleDetector(config, getDetector);
		default:
			break;
	}
	const name = typeof type === "string" ? type : JSON.stringify(type);
	if (isUnsupportedDetectorType(type)) throw new AlertConfigError(unsupportedDetectorMessage(name));
	throw new AlertConfigError(
		`Unknown detector type: ${name}. Available: [${DETECTOR_TYPES.map((known) => pythonRepr(known)).join(", ")}]`,
	);
}
