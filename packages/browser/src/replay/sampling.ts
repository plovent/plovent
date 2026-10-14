/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * - posthog-js packages/browser/src/extensions/sampling.ts (`simpleHash`, `sampleOnProperty`);
 * - posthog-js packages/browser/src/extensions/replay/external/recording-strategies.ts
 *   (`encodeSamplingDecision`, `decodeSamplingDecision`).
 */

import { clampToRange } from "../common/bucketed-rate-limiter.ts";

const SILENT = { warn: () => {} };

export function simpleHash(str: string): number {
	let hash = 0;
	for (let i = 0; i < str.length; i++) {
		hash = (hash << 5) - hash + str.charCodeAt(i); // (hash * 31) + char code
		hash |= 0; // Convert to 32bit integer
	}
	return Math.abs(hash);
}

/*
 * receives percent as a number between 0 and 1
 */
export function sampleOnProperty(prop: string, percent: number): boolean {
	return simpleHash(prop) % 100 < clampToRange(percent * 100, 0, 100, SILENT);
}

/**
 * Decisions are stored as `sessionId` (sampled in) or `'!' + sessionId` (sampled out), so another
 * session can never inherit them. Anything else (another session's decision) decodes to null and
 * is re-decided — safe, since `sampleOnProperty` is deterministic per session id.
 */
const NOT_SAMPLED_PREFIX = "!";

export function encodeSamplingDecision(sessionId: string, isSampled: boolean): string {
	return isSampled ? sessionId : NOT_SAMPLED_PREFIX + sessionId;
}

export function decodeSamplingDecision(storedValue: unknown, sessionId: string): boolean | null {
	if (storedValue === sessionId) {
		return true;
	}
	if (storedValue === NOT_SAMPLED_PREFIX + sessionId) {
		return false;
	}
	return null;
}

/** posthog-js's `isValidSampleRate`: a sample rate in the inclusive range [0, 1]. */
export function isValidSampleRate(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}
