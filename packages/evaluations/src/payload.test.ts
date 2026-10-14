/**
 * The payload budget, held to PostHog's tests of it at `019dfc5109`
 * (`posthog/temporal/ai_observability/test_evaluation_payload.py`): 5 of
 * its 6 cases here. The sixth,
 * `test_expression_covers_every_column_the_fetch_materializes`, asserts what
 * PostHog's SQL sums; plovent's sum is a read, so it is held where the read
 * is, to what the fetch reads (`packages/api/src/evaluationunits.node.test.ts`).
 * PostHog's metric of each outcome has no counterpart: plovent records none.
 * Then plovent's own: the budget's size, and its bound.
 */

import { describe, expect, it } from "vitest";
import { payloadBudgetBytes, shouldSkipForPayload } from "./payload.ts";

describe("TestPayloadBudget", () => {
	it("test_budget_tracks_the_targets_judge_budget", () => {
		expect(payloadBudgetBytes(500_000)).toBeGreaterThan(payloadBudgetBytes(150_000));
	});

	it.each([
		// A session over budget is skipped: this is the case the event count cannot catch,
		// since few-but-enormous events sit far under any row cap.
		["session", 5_000_000, 4_000_000, true],
		["session", 1_000, 4_000_000, false],
		// Trace is measured but never skipped. Trace evaluations already run in production, so
		// enforcing a new dimension on them would silently drop units that grade fine today.
		["trace", 5_000_000, 1_200_000, false],
		["trace", 1_000, 1_200_000, false],
	] as const)(
		"test_session_enforces_and_trace_only_records[%s-%s-%s-%s]",
		(target, payloadBytes, budgetBytes, expectedSkip) => {
			expect(shouldSkipForPayload({ target, payloadBytes, budgetBytes })).toBe(expectedSkip);
		},
	);
});

describe("the payload budget (plovent's own)", () => {
	it("is eight bytes a character of the judge's transcript, and a session at it is read", () => {
		expect(payloadBudgetBytes(500_000)).toBe(4_000_000);
		expect(payloadBudgetBytes(150_000)).toBe(1_200_000);
		const budgetBytes = payloadBudgetBytes(500_000);
		expect(
			shouldSkipForPayload({ target: "session", payloadBytes: budgetBytes, budgetBytes }),
		).toBe(false);
		expect(
			shouldSkipForPayload({ target: "session", payloadBytes: budgetBytes + 1, budgetBytes }),
		).toBe(true);
	});
});
