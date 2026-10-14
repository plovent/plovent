/**
 * PostHog's tests of the insight alert state machine
 * (`products/alerts/backend/test/test_insight_alert_state_machine.py` at
 * `6e7cc9f`): a repeated breach stays firing and notifies; a clear check
 * resolves silently; an error notifies once a streak; the transitions
 * outside checks. And the rows of the shared machine's decision table
 * (`products/alerts/backend/test/test_state_machine.py`) that hold under the
 * policy insight alerts run with — no cooldown, no broken state, a resolve
 * never announced. The rest are other products' policies: broken alerts,
 * transient errors, cooldowns, parking a breach under a snooze, mutes and
 * firing episodes, and inconclusive checks.
 */

import { describe, expect, it } from "vitest";
import {
	type AlertCheckInput,
	type AlertStateSnapshot,
	applyDisable,
	applyEnable,
	applySnooze,
	applyThresholdChange,
	applyUnsnooze,
	evaluateAlertCheck,
	type NotificationAction,
	shouldNotify,
} from "./state.ts";
import type { AlertState } from "./types.ts";

const MINUTE_MS = 60_000;

describe("test_insight_alert_state_machine", () => {
	const NOW = Date.UTC(2026, 6, 27, 12, 0);
	const alertWithState = (state: AlertState): AlertStateSnapshot => ({
		state,
		snoozed_until: null,
	});

	it("test_repeated_breach_stays_firing_and_notifies", () => {
		const outcome = evaluateAlertCheck(
			alertWithState("Firing"),
			{ thresholdBreached: true, errorMessage: null },
			NOW,
		);
		expect(outcome.state).toBe("Firing");
		expect(shouldNotify(outcome)).toBe(true);
	});

	it("test_clear_check_resolves_without_notification", () => {
		const outcome = evaluateAlertCheck(
			alertWithState("Firing"),
			{ thresholdBreached: false, errorMessage: null },
			NOW,
		);
		expect(outcome.state).toBe("Not firing");
		expect(shouldNotify(outcome)).toBe(false);
	});

	it("test_error_notifies_once_until_a_successful_check_resets_the_streak", () => {
		const failed = { thresholdBreached: false, errorMessage: "query failed" };
		const alert = alertWithState("Not firing");

		const firstFailure = evaluateAlertCheck(alert, failed, NOW);
		expect(firstFailure.state).toBe("Errored");
		expect(shouldNotify(firstFailure)).toBe(true);

		alert.state = "Errored";
		const repeatedFailure = evaluateAlertCheck(alert, failed, NOW);
		expect(repeatedFailure.state).toBe("Errored");
		expect(shouldNotify(repeatedFailure)).toBe(false);

		const recovery = evaluateAlertCheck(
			alert,
			{ thresholdBreached: false, errorMessage: null },
			NOW,
		);
		expect(recovery.state).toBe("Not firing");

		alert.state = "Not firing";
		expect(shouldNotify(evaluateAlertCheck(alert, failed, NOW))).toBe(true);
	});

	it("test_control_plane_transitions_use_shared_outcomes", () => {
		// PostHog's functions set the fields and name them; these answer the fields and their values.
		expect(applySnooze()).toEqual({ state: "Snoozed" });
		expect(applyThresholdChange()).toEqual({ state: "Not firing" });
		expect(applyUnsnooze()).toEqual({ state: "Not firing" });
		expect(applyDisable()).toEqual({ enabled: false, state: "Not firing" });
		expect(applyEnable()).toEqual({ enabled: true, state: "Not firing" });
	});
});

describe("TestPolicyDecisionTable", () => {
	const NOW = Date.UTC(2026, 2, 19, 12, 0);
	const SNOOZING = NOW + 60 * MINUTE_MS;
	const BREACH: AlertCheckInput = { thresholdBreached: true, errorMessage: null };
	const CLEAR: AlertCheckInput = { thresholdBreached: false, errorMessage: null };
	const ERROR: AlertCheckInput = { thresholdBreached: false, errorMessage: "query failed" };

	it.each([
		["resolve_without_notification", "Firing", null, CLEAR, "Not firing", "none"],
		// Insight alerts count one failure while errored.
		["repeat_error_quiet", "Errored", null, ERROR, "Errored", "none"],
		// PostHog's row notified within a cooldown; insight alerts have none.
		["initial_fire_ungated", "Not firing", null, BREACH, "Firing", "fire"],
		["resolve_gated", "Firing", null, CLEAR, "Not firing", "none"],
		["refire_notifies", "Firing", null, BREACH, "Firing", "fire"],
		["snoozed_stays_untouched", "Snoozed", SNOOZING, CLEAR, "Snoozed", "none"],
		["expired_snooze_refires", "Snoozed", NOW - MINUTE_MS, BREACH, "Firing", "fire"],
	] as const)(
		"test_decision %s",
		(
			_name,
			state: AlertState,
			snoozedUntil: number | null,
			check,
			expectedState: AlertState,
			expectedNotification: NotificationAction,
		) => {
			const outcome = evaluateAlertCheck({ state, snoozed_until: snoozedUntil }, check, NOW);
			expect(outcome.state).toBe(expectedState);
			expect(outcome.notification).toBe(expectedNotification);
		},
	);

	it("test_failure_can_enter_errored_state", () => {
		const outcome = evaluateAlertCheck({ state: "Not firing", snoozed_until: null }, ERROR, NOW);
		expect(outcome.state).toBe("Errored");
	});
});
