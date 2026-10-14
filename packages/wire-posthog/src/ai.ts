/**
 * LLM analytics events, as PostHog tells them apart: any event whose name
 * starts with `$ai_`, case-sensitive.
 *
 * PostHog sends an AI event down a lane of its own, whichever endpoint it
 * arrived at, and that lane only ever reads persons. Its ingestion admits and
 * enriches every `$ai_*` event (PR #103253, nodejs/src/ingestion/common/
 * ai-event-types.ts), its billing meters every one as an AI event (PR #103256),
 * its Django app routes on the prefix (posthog/api/capture.py), and its capture
 * does too under `CAPTURE_AI_LANE_PREDICATE=prefix` (PR #103267,
 * rust/capture/src/v0_request.rs), keeping its list of names only "until every
 * environment runs Prefix". All MIT, (c) PostHog Inc., read at commit
 * 32e0679b710122a757add9471be29002d32b993c.
 *
 * So a custom `$ai_*` event sent with `capture()` is an AI event here too, as
 * in PostHog's prefix mode: it only reads its person, and the AI endpoint takes
 * it. Which AI events are priced stays an exact list, as it does in PostHog:
 * `COSTED_AI_EVENTS` in packages/ai-costs.
 */

import type { WireEvent } from "./types.ts";

export const AI_EVENT_PREFIX = "$ai_";

export function isAiEventName(name: string): boolean {
	return name.startsWith(AI_EVENT_PREFIX);
}

export function isAiEvent(wire: WireEvent): boolean {
	return typeof wire.event === "string" && isAiEventName(wire.event);
}
