export {
	BOT_REASONS,
	type BotReason,
	BROWSER_LIBS,
	type CloudflareBotVerdict,
	cloudflareVerdictOf,
	isDatacenterNetwork,
	userAgentReason,
} from "./bots.ts";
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
export { SERVED_PATH, type ServedCounter, type ServedPage } from "./served.ts";
/** The most events one request may carry (API.md §3.10). */
export { MAX_BATCH_EVENTS } from "@plovent/wire-posthog";
export type {
	BotOptions,
	CapturedBatch,
	CookielessOptions,
	EdgeOptions,
	LabArm,
} from "./router.ts";
export {
	DEFAULT_BOT_FILTER,
	handleRequest,
	ingestCaptured,
	invalidProxySecret,
	POSTHOG_PREFIX,
} from "./router.ts";
