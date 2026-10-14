/**
 * The ways an alert's evaluation stops, as PostHog's raise them, so whatever
 * runs a check can tell them apart (`products/alerts/backend/evaluation/
 * contract.py` and `delay.py` at `6e7cc9f`).
 */

/**
 * What PostHog refuses with a `ValueError`: a delay, a schedule, a detector
 * or an interval it cannot use, or a simulation with nothing to score.
 * Asked through the API, it is a 400 with this message; met at a check, the
 * alert cannot run as configured.
 */
export class AlertConfigError extends Error {
	override name = "AlertConfigError";
}

/**
 * The alert cannot be evaluated as configured (wrong query shape, bad
 * config): PostHog disables it and tells its owner why, distinct from "no
 * data this interval", which is a point with no value.
 */
export class AlertExtractionError extends Error {
	override name = "AlertExtractionError";
}

/** This check lacks usable data: the check errs, and the alert stays enabled for the next. */
export class AlertDataUnavailableError extends AlertExtractionError {
	override name = "AlertDataUnavailableError";
}

/**
 * Too few completed intervals, or a missing value among them, after an
 * evaluation delay: the check is skipped with this reason and the alert's
 * state kept, which is not an error.
 */
export class DelayedEvaluationUnavailable extends Error {
	override name = "DelayedEvaluationUnavailable";
}
