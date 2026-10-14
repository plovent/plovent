/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/capture-summary.ts.
 */

import { defineErrorName } from "./named-error.ts";
import type { CaptureSummary } from "./types.ts";

export const EMPTY_CAPTURE_SUMMARY: CaptureSummary = Object.freeze({
	submitted: 0,
	notPersisted: 0,
	allPersisted: true,
	results: Object.freeze({}),
});

export const captureFailure = (
	cause: unknown,
	summary: CaptureSummary = EMPTY_CAPTURE_SUMMARY,
): CaptureSummary => {
	const error = new Error("Immediate capture failed", { cause });
	defineErrorName(error, "PostHogCaptureError");
	try {
		if (cause instanceof Error) {
			error.message = String(cause.message);
		}
	} catch {
		// Error inspection must not prevent returning the failure summary.
	}
	return Object.freeze({ ...summary, allPersisted: false, error });
};
