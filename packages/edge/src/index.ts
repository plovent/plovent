export {
	clientAddress,
	DEFAULT_CLIENT_RATE_LIMIT,
	DEFAULT_RATE_LIMIT,
	EVENTS_PER_UNIT,
	type IngestLimits,
	RATE_PERIOD_SECONDS,
	RATE_UNIT,
	type RateLimitBinding,
	type RateLimited,
	rateLimits,
	type RateLimitsOptions,
	shareLimiter,
} from "./limits.ts";
export { RECORDING_LIMITS, type RecordingsPort } from "./recordings.ts";
/** The most events one request may carry (API.md §3.10). */
export { MAX_BATCH_EVENTS } from "@plovent/wire-posthog";
export type {
	CapturedBatch,
	CookielessOptions,
	EdgeOptions,
	LabArm,
	LogsRulesPort,
} from "./router.ts";
export { handleRequest, ingestCaptured, POSTHOG_PREFIX } from "./router.ts";
