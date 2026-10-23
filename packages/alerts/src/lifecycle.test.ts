/**
 * PostHog's tests of the alert lifecycle machine every kind of alert shares,
 * at `019dfc5109`:
 *
 * - `products/logs/backend/test/test_alert_state_machine.py`, through the
 *   logs adopter (`products/logs/backend/alert_state_machine.py`): N of M
 *   from not firing, firing and pending resolve; cooldown; errors kept out of
 *   the firing state and counted to broken at five; transient errors silent
 *   and uncounted; broken terminal; snoozes; the control-plane transitions;
 *   and the one writer of an alert's state and failure count.
 * - `products/alerts_platform/backend/tests/test_state_machine.py`, the
 *   machine itself: its decision table under the logs policy and each of its
 *   flags turned one at a time; a mute holding an announcement; inconclusive
 *   checks; failures that never break, or enter an errored state; disabling
 *   when broken; and which firing a check concerns.
 *
 * And three of Plovent's own, pinning what PostHog's leave open: the
 * cooldown's end, the window cut to M, and the insight policy as PostHog's
 * adopter writes it.
 */

import { describe, expect, it } from "vitest";
import {
	type AlertPolicy,
	alertPolicy,
	type ControlPlaneOutcome,
	controlPlane,
	decideFiringEpisode,
	evaluateLifecycleCheck,
	evaluateLogsAlertCheck,
	type FiringEpisode,
	INSIGHT_ALERT_POLICY,
	InvalidTransition,
	LIFECYCLE_STATES,
	type LifecycleCheck,
	type LifecycleNotification,
	type LifecycleOutcome,
	type LifecycleSnapshot,
	type LifecycleState,
	LOGS_ALERT_POLICY,
	type LogsAlertSnapshot,
	type LogsCheckResult,
	applyLogsOutcome,
} from "./lifecycle.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const NOW = Date.UTC(2026, 2, 19, 12, 0, 0);

describe("test_alert_state_machine", () => {
	const snapshotOf = (fields: Partial<LogsAlertSnapshot> = {}): LogsAlertSnapshot => ({
		state: "not_firing",
		evaluation_periods: 1,
		datapoints_to_alarm: 1,
		cooldown_minutes: 0,
		last_notified_at: null,
		snooze_until: null,
		consecutive_failures: 0,
		recent_events_breached: [],
		...fields,
	});

	const checkOf = (breached = false, error: string | null = null): LogsCheckResult => ({
		result_count: breached ? 100 : 0,
		threshold_breached: breached,
		error_message: error,
	});

	describe("TestNotFiringTransitions", () => {
		it.each([
			["1_of_1_breach", 1, 1, [], true, "firing", "fire"],
			["1_of_1_no_breach", 1, 1, [], false, "not_firing", "none"],
			["2_of_3_breach_met", 2, 3, [true, false], true, "firing", "fire"],
			["2_of_3_breach_not_met", 2, 3, [false, false], true, "not_firing", "none"],
			["3_of_5_breach_met", 3, 5, [true, true, false, true], true, "firing", "fire"],
			["3_of_5_breach_not_met", 3, 5, [false, false, false, false], true, "not_firing", "none"],
			["first_ever_check_breach", 1, 1, [], true, "firing", "fire"],
			["first_ever_check_no_breach", 1, 1, [], false, "not_firing", "none"],
			["first_check_2_of_3_insufficient", 2, 3, [], true, "not_firing", "none"],
		] as const)(
			"test_not_firing_transitions %s",
			(
				_name,
				n,
				m,
				recent: readonly boolean[],
				breached,
				expectedState: LifecycleState,
				expectedAction: LifecycleNotification,
			) => {
				const snapshot = snapshotOf({
					state: "not_firing",
					datapoints_to_alarm: n,
					evaluation_periods: m,
					recent_events_breached: recent,
				});
				const outcome = evaluateLogsAlertCheck(snapshot, checkOf(breached), NOW);
				expect(outcome.new_state).toBe(expectedState);
				expect(outcome.notification).toBe(expectedAction);
			},
		);
	});

	describe("TestFiringTransitions", () => {
		it.each([
			["still_breaching_1_of_1", 1, 1, [], true, "firing", "none"],
			["still_breaching_2_of_3", 2, 3, [true, true], true, "firing", "none"],
			["clears_1_of_1", 1, 1, [], false, "not_firing", "resolve"],
			// (F, T, T): 2 breaches, at least N = 2, so it stays firing.
			["stays_firing_count_still_meets_n", 2, 3, [true, true], false, "firing", "none"],
			// (F, F, T): 1 breach, under N = 2, so it resolves.
			["resolves_when_count_drops_below_n", 2, 3, [false, true], false, "not_firing", "resolve"],
		] as const)(
			"test_firing_transitions %s",
			(
				_name,
				n,
				m,
				recent: readonly boolean[],
				breached,
				expectedState: LifecycleState,
				expectedAction: LifecycleNotification,
			) => {
				const snapshot = snapshotOf({
					state: "firing",
					datapoints_to_alarm: n,
					evaluation_periods: m,
					recent_events_breached: recent,
				});
				const outcome = evaluateLogsAlertCheck(snapshot, checkOf(breached), NOW);
				expect(outcome.new_state).toBe(expectedState);
				expect(outcome.notification).toBe(expectedAction);
			},
		);
	});

	describe("TestPendingResolveTransitions", () => {
		it.each([
			// (F, F, T): 1 breach, under N = 2, so it resolves.
			["clears_fully", 2, 3, [false, true], false, "not_firing", "resolve"],
			// (T, F, T): 2 breaches, so it fires again.
			["re_breaches", 2, 3, [false, true], true, "firing", "none"],
			// (F, T, T): 2 breaches, so it stays firing.
			["stays_firing_when_recent_still_breaches", 2, 3, [true, true], false, "firing", "none"],
		] as const)(
			"test_pending_resolve_transitions %s",
			(
				_name,
				n,
				m,
				recent: readonly boolean[],
				breached,
				expectedState: LifecycleState,
				expectedAction: LifecycleNotification,
			) => {
				const snapshot = snapshotOf({
					state: "pending_resolve",
					datapoints_to_alarm: n,
					evaluation_periods: m,
					recent_events_breached: recent,
				});
				const outcome = evaluateLogsAlertCheck(snapshot, checkOf(breached), NOW);
				expect(outcome.new_state).toBe(expectedState);
				expect(outcome.notification).toBe(expectedAction);
			},
		);
	});

	describe("TestCooldownSuppression", () => {
		it("test_suppresses_fire_notification", () => {
			const snapshot = snapshotOf({
				state: "not_firing",
				cooldown_minutes: 10,
				last_notified_at: NOW - 5 * MINUTE_MS,
			});
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(true), NOW);
			expect(outcome.new_state).toBe("firing");
			expect(outcome.notification).toBe("none");
			expect(outcome.update_last_notified_at).toBe(false);
		});

		it("test_suppresses_resolve_notification", () => {
			const snapshot = snapshotOf({
				state: "firing",
				cooldown_minutes: 10,
				last_notified_at: NOW - 5 * MINUTE_MS,
			});
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(false), NOW);
			expect(outcome.new_state).toBe("not_firing");
			expect(outcome.notification).toBe("none");
		});

		it("test_expired_cooldown_allows_notification", () => {
			const snapshot = snapshotOf({
				state: "not_firing",
				cooldown_minutes: 10,
				last_notified_at: NOW - 15 * MINUTE_MS,
			});
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(true), NOW);
			expect(outcome.new_state).toBe("firing");
			expect(outcome.notification).toBe("fire");
			expect(outcome.update_last_notified_at).toBe(true);
		});

		it("test_zero_cooldown_never_suppresses", () => {
			const snapshot = snapshotOf({
				state: "not_firing",
				cooldown_minutes: 0,
				last_notified_at: NOW - 1000,
			});
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(true), NOW);
			expect(outcome.notification).toBe("fire");
		});

		it("test_no_prior_notification_never_suppresses", () => {
			const snapshot = snapshotOf({
				state: "not_firing",
				cooldown_minutes: 10,
				last_notified_at: null,
			});
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(true), NOW);
			expect(outcome.notification).toBe("fire");
		});

		// Plovent's own: the cooldown is half open, so at its very end a notification goes.
		it("the cooldown ends at last_notified_at plus its minutes", () => {
			const at = (minutesAgo: number) =>
				evaluateLogsAlertCheck(
					snapshotOf({ cooldown_minutes: 10, last_notified_at: NOW - minutesAgo * MINUTE_MS }),
					checkOf(true),
					NOW,
				);
			expect(at(10).notification).toBe("fire");
			expect(at(10).update_last_notified_at).toBe(true);
			const justBefore = evaluateLogsAlertCheck(
				snapshotOf({ cooldown_minutes: 10, last_notified_at: NOW - 10 * MINUTE_MS + 1 }),
				checkOf(true),
				NOW,
			);
			expect(justBefore.notification).toBe("none");
		});
	});

	describe("TestErrorHandling", () => {
		it.each([
			["from_not_firing", "not_firing"],
			["from_firing", "firing"],
			["from_pending_resolve", "pending_resolve"],
		] as const)("test_error_keeps_prior_state %s", (_name, prior: LifecycleState) => {
			const outcome = evaluateLogsAlertCheck(
				snapshotOf({ state: prior }),
				checkOf(false, "ClickHouse timeout"),
				NOW,
			);
			expect(outcome.new_state).toBe(prior);
			expect(outcome.notification).toBe("error");
			expect(outcome.error_message).toBe("ClickHouse timeout");
		});

		it("test_error_increments_consecutive_failures", () => {
			const snapshot = snapshotOf({ state: "not_firing", consecutive_failures: 2 });
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(false, "timeout"), NOW);
			expect(outcome.consecutive_failures).toBe(3);
		});

		it("test_success_resets_consecutive_failures", () => {
			const snapshot = snapshotOf({ state: "not_firing", consecutive_failures: 3 });
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(false), NOW);
			expect(outcome.consecutive_failures).toBe(0);
		});

		it("test_firing_survives_error_then_recovery_emits_no_duplicate_fire", () => {
			// The firing rides through a failed check: an error while firing keeps it firing,
			// and the next check, still breached, continues it rather than firing again.
			const afterError = evaluateLogsAlertCheck(
				snapshotOf({ state: "firing" }),
				checkOf(false, "timeout"),
				NOW,
			);
			expect(afterError.new_state).toBe("firing");

			const recovered = snapshotOf({
				state: afterError.new_state,
				consecutive_failures: afterError.consecutive_failures,
			});
			const outcome = evaluateLogsAlertCheck(recovered, checkOf(true), NOW);
			expect(outcome.new_state).toBe("firing");
			expect(outcome.notification).toBe("none");
		});

		it("test_second_consecutive_error_does_not_renotify", () => {
			const snapshot = snapshotOf({ state: "not_firing", consecutive_failures: 1 });
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(false, "timeout"), NOW);
			expect(outcome.notification).toBe("none");
			expect(outcome.consecutive_failures).toBe(2);
		});

		it("test_error_after_expired_snooze_stays_snoozed", () => {
			// An error keeps the snoozed label (only a successful check moves it on), but counts
			// as a failure and notifies once, on the streak's first. The scheduler takes an
			// alert snoozed into the past, so it never stalls in this label.
			const snapshot = snapshotOf({ state: "snoozed", snooze_until: NOW - MINUTE_MS });
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(false, "timeout"), NOW);
			expect(outcome.new_state).toBe("snoozed");
			expect(outcome.notification).toBe("error");
			expect(outcome.consecutive_failures).toBe(1);
		});

		// Alerts kept as errored before errors stopped moving the state.
		it("test_errored_recovery_with_breach", () => {
			const outcome = evaluateLogsAlertCheck(snapshotOf({ state: "errored" }), checkOf(true), NOW);
			expect(outcome.new_state).toBe("firing");
			expect(outcome.notification).toBe("fire");
		});

		it("test_errored_recovery_without_breach", () => {
			const outcome = evaluateLogsAlertCheck(snapshotOf({ state: "errored" }), checkOf(false), NOW);
			expect(outcome.new_state).toBe("not_firing");
			expect(outcome.notification).toBe("none");
		});
	});

	describe("TestTransientErrors", () => {
		const transient = (message: string): LogsCheckResult => ({
			result_count: null,
			threshold_breached: false,
			error_message: message,
			is_transient_error: true,
		});

		it("test_transient_error_does_not_increment_consecutive_failures", () => {
			const snapshot = snapshotOf({ state: "not_firing", consecutive_failures: 2 });
			const outcome = evaluateLogsAlertCheck(snapshot, transient("cluster busy"), NOW);
			expect(outcome.consecutive_failures).toBe(2);
		});

		it.each([
			["from_not_firing", "not_firing"],
			["from_firing", "firing"],
		] as const)("test_transient_error_is_silent_and_keeps_state %s", (_name, prior) => {
			// A transient error reaches every alert of a cohort at once: announcing it would be
			// noise at every destination.
			const outcome = evaluateLogsAlertCheck(
				snapshotOf({ state: prior }),
				transient("cluster busy"),
				NOW,
			);
			expect(outcome.new_state).toBe(prior);
			expect(outcome.notification).toBe("none");
			expect(outcome.error_message).toBe("cluster busy");
		});

		it("test_transient_error_does_not_push_counter_past_threshold", () => {
			// Four failures counted: a transient error must not make it five, and broken.
			const snapshot = snapshotOf({ state: "errored", consecutive_failures: 4 });
			const outcome = evaluateLogsAlertCheck(snapshot, transient("cancelled"), NOW);
			expect(outcome.new_state).toBe("errored");
			expect(outcome.consecutive_failures).toBe(4);
		});

		it("test_non_transient_error_still_increments_failures", () => {
			const snapshot = snapshotOf({ state: "not_firing", consecutive_failures: 2 });
			const outcome = evaluateLogsAlertCheck(
				snapshot,
				{
					result_count: null,
					threshold_breached: false,
					error_message: "invalid query",
					is_transient_error: false,
				},
				NOW,
			);
			expect(outcome.consecutive_failures).toBe(3);
		});
	});

	describe("TestBrokenTransition", () => {
		it.each([
			["below_threshold", 3, "not_firing", 4],
			["one_below_threshold", 4, "broken", 5],
			["at_threshold", 5, "broken", 6],
		] as const)(
			"test_error_trips_broken_at_max_consecutive_failures %s",
			(_name, priorFailures, expectedState: LifecycleState, expectedFailures) => {
				const snapshot = snapshotOf({ state: "not_firing", consecutive_failures: priorFailures });
				const outcome = evaluateLogsAlertCheck(snapshot, checkOf(false, "ClickHouse timeout"), NOW);
				expect(outcome.new_state).toBe(expectedState);
				expect(outcome.consecutive_failures).toBe(expectedFailures);
				expect(outcome.error_message).toBe("ClickHouse timeout");
			},
		);

		it("test_broken_overrides_kept_firing_state", () => {
			const snapshot = snapshotOf({ state: "firing", consecutive_failures: 4 });
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(false, "ClickHouse timeout"), NOW);
			expect(outcome.new_state).toBe("broken");
			expect(outcome.notification).toBe("broken");
		});

		// The scheduler leaves broken alerts out, but should one be checked it must not heal
		// itself, and its failure count stays as it is until it is reset.
		it.each([
			["on_error", checkOf(false, "still down")],
			["on_success", checkOf(false)],
		] as const)("test_broken_stays_broken %s", (_name, check) => {
			const snapshot = snapshotOf({ state: "broken", consecutive_failures: 5 });
			const outcome = evaluateLogsAlertCheck(snapshot, check, NOW);
			expect(outcome.new_state).toBe("broken");
			expect(outcome.notification).toBe("none");
			expect(outcome.consecutive_failures).toBe(5);
		});
	});

	describe("TestSnooze", () => {
		it("test_active_snooze_stays_snoozed", () => {
			const snapshot = snapshotOf({ state: "snoozed", snooze_until: NOW + HOUR_MS });
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(true), NOW);
			expect(outcome.new_state).toBe("snoozed");
			expect(outcome.notification).toBe("none");
		});

		it("test_expired_snooze_resumes_as_not_firing", () => {
			const snapshot = snapshotOf({ state: "snoozed", snooze_until: NOW - MINUTE_MS });
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(false), NOW);
			expect(outcome.new_state).toBe("not_firing");
		});

		it("test_expired_snooze_with_breach_fires", () => {
			const snapshot = snapshotOf({ state: "snoozed", snooze_until: NOW - MINUTE_MS });
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(true), NOW);
			expect(outcome.new_state).toBe("firing");
			expect(outcome.notification).toBe("fire");
		});

		it("test_snooze_with_none_expiry_resumes_not_firing", () => {
			// A snooze with no end is not one in time: it reads as over.
			const snapshot = snapshotOf({ state: "snoozed", snooze_until: null });
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(false), NOW);
			expect(outcome.new_state).toBe("not_firing");
		});
	});

	describe("TestEdgeCases", () => {
		it("test_non_breaching_check_resolves_immediately", () => {
			const snapshot = snapshotOf({
				state: "firing",
				datapoints_to_alarm: 1,
				evaluation_periods: 1,
			});
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(false), NOW);
			expect(outcome.new_state).toBe("not_firing");
			expect(outcome.notification).toBe("resolve");
		});

		it("test_window_truncated_to_m", () => {
			const snapshot = snapshotOf({
				state: "not_firing",
				datapoints_to_alarm: 2,
				evaluation_periods: 3,
				recent_events_breached: [true, true, true, true, true],
			});
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(true), NOW);
			// The window is the newest three, all breached: at least N = 2.
			expect(outcome.new_state).toBe("firing");
		});

		// Plovent's own: breaches older than the newest M are not counted.
		it("breaches past the window do not count toward N", () => {
			const snapshot = snapshotOf({
				state: "not_firing",
				datapoints_to_alarm: 2,
				evaluation_periods: 2,
				recent_events_breached: [false, true, true],
			});
			const outcome = evaluateLogsAlertCheck(snapshot, checkOf(false), NOW);
			expect(outcome.new_state).toBe("not_firing");
			expect(outcome.notification).toBe("none");
		});

		it("test_update_last_notified_at_on_fire", () => {
			const outcome = evaluateLogsAlertCheck(
				snapshotOf({ state: "not_firing" }),
				checkOf(true),
				NOW,
			);
			expect(outcome.update_last_notified_at).toBe(true);
		});

		it("test_no_update_last_notified_at_on_suppress", () => {
			const outcome = evaluateLogsAlertCheck(snapshotOf({ state: "firing" }), checkOf(true), NOW);
			expect(outcome.update_last_notified_at).toBe(false);
		});

		it("test_outcome_is_frozen_dataclass", () => {
			const outcome = evaluateLogsAlertCheck(snapshotOf(), checkOf(), NOW);
			expect(Object.isFrozen(outcome)).toBe(true);
		});

		it("test_alert_state_matches_model_state", () => {
			// `LogsAlertConfiguration.State`'s values (`products/logs/backend/models.py`): what a
			// logs alert stores is what the machine decides.
			expect(new Set(LIFECYCLE_STATES)).toEqual(
				new Set(["not_firing", "firing", "pending_resolve", "errored", "snoozed", "broken"]),
			);
		});
	});

	describe("TestApplyUserReset", () => {
		it("test_broken_to_not_firing_resets_failures", () => {
			const outcome = controlPlane.userReset(
				snapshotOf({ state: "broken", consecutive_failures: 5 }),
			);
			expect(outcome).toEqual({ new_state: "not_firing", consecutive_failures: 0 });
		});

		it.each([
			["not_firing", "not_firing"],
			["firing", "firing"],
			["pending_resolve", "pending_resolve"],
			["errored", "errored"],
			["snoozed", "snoozed"],
		] as const)("test_rejects_non_broken_state %s", (_name, state) => {
			const reset = () => controlPlane.userReset(snapshotOf({ state }));
			expect(reset).toThrow(InvalidTransition);
			expect(reset).toThrow(/Only broken alerts/);
		});
	});

	describe("TestApplyDisable", () => {
		it.each([
			["not_firing", "not_firing"],
			["firing", "firing"],
			["errored", "errored"],
			["snoozed", "snoozed"],
			// Disabling a broken alert is allowed: it is parked without a reset first.
			["broken", "broken"],
		] as const)("test_any_state_transitions_to_not_firing %s", (_name, state) => {
			const outcome = controlPlane.disable(snapshotOf({ state, consecutive_failures: 3 }));
			expect(outcome.new_state).toBe("not_firing");
			// Kept, so enabling it again without a reset does not wipe what happened.
			expect(outcome.consecutive_failures).toBe(3);
		});
	});

	describe("TestApplyEnable", () => {
		it.each([
			["not_firing", "not_firing"],
			["firing", "firing"],
			["errored", "errored"],
			["snoozed", "snoozed"],
			["broken", "broken"],
		] as const)(
			"test_any_state_transitions_to_not_firing_with_clean_counter %s",
			(_name, state) => {
				const outcome = controlPlane.enable(snapshotOf({ state, consecutive_failures: 4 }));
				expect(outcome).toEqual({ new_state: "not_firing", consecutive_failures: 0 });
			},
		);
	});

	describe("TestApplySnooze", () => {
		it.each([
			["not_firing", "not_firing"],
			["firing", "firing"],
			["errored", "errored"],
			["broken", "broken"],
			["pending_resolve", "pending_resolve"],
		] as const)("test_preserves_failures_and_sets_snoozed %s", (_name, state) => {
			const outcome = controlPlane.snooze(snapshotOf({ state, consecutive_failures: 2 }));
			expect(outcome).toEqual({ new_state: "snoozed", consecutive_failures: 2 });
		});
	});

	describe("TestApplyUnsnooze", () => {
		it.each([
			["snoozed", "snoozed"],
			["not_firing", "not_firing"],
			["firing", "firing"],
		] as const)(
			"test_any_state_transitions_to_not_firing_with_clean_counter %s",
			(_name, state) => {
				const outcome = controlPlane.unsnooze(snapshotOf({ state, consecutive_failures: 1 }));
				expect(outcome).toEqual({ new_state: "not_firing", consecutive_failures: 0 });
			},
		);
	});

	describe("TestApplyThresholdChange", () => {
		it("test_snoozed_alert_stays_snoozed", () => {
			// A snoozed alert's threshold changed must not wake it: its owner asked for quiet.
			const outcome = controlPlane.thresholdChange(
				snapshotOf({ state: "snoozed", consecutive_failures: 1 }),
			);
			expect(outcome).toEqual({ new_state: "snoozed", consecutive_failures: 1 });
		});

		it.each([
			["not_firing", "not_firing"],
			["firing", "firing"],
			["errored", "errored"],
			["broken", "broken"],
			["pending_resolve", "pending_resolve"],
		] as const)("test_non_snoozed_state_resets_to_not_firing %s", (_name, state) => {
			const outcome = controlPlane.thresholdChange(snapshotOf({ state, consecutive_failures: 4 }));
			expect(outcome).toEqual({ new_state: "not_firing", consecutive_failures: 0 });
		});
	});

	// `apply_outcome` is the only writer of a logs alert's state and failure count.
	describe("TestApplyOutcome", () => {
		it("test_applies_control_plane_outcome", () => {
			const alert = { state: "firing" as LifecycleState, consecutive_failures: 2 };
			const outcome: ControlPlaneOutcome = { new_state: "not_firing", consecutive_failures: 0 };
			const applied = applyLogsOutcome(alert, outcome);
			expect(applied.fields.state).toBe("not_firing");
			expect(applied.fields.consecutive_failures).toBe(0);
			expect(Object.keys(applied.fields)).toEqual(["state", "consecutive_failures"]);
		});

		it("test_applies_check_outcome", () => {
			const alert = { state: "not_firing" as LifecycleState, consecutive_failures: 0 };
			const outcome: LifecycleOutcome = {
				new_state: "firing",
				notification: "fire",
				consecutive_failures: 0,
				update_last_notified_at: true,
				error_message: null,
				disable: false,
				muted_notification: "none",
			};
			const applied = applyLogsOutcome(alert, outcome);
			expect(applied.fields.state).toBe("firing");
			expect(applied.fields.consecutive_failures).toBe(0);
			expect(Object.keys(applied.fields)).toEqual(["state", "consecutive_failures"]);
		});
	});
});

describe("test_state_machine", () => {
	const BREACH: LifecycleCheck = { threshold_breached: true };
	const CLEAR: LifecycleCheck = { threshold_breached: false };
	const ERROR: LifecycleCheck = { threshold_breached: false, error_message: "query failed" };
	const TRANSIENT_ERROR: LifecycleCheck = {
		threshold_breached: false,
		error_message: "timeout",
		is_transient_error: true,
	};
	const INCONCLUSIVE: LifecycleCheck = { threshold_breached: false, is_inconclusive: true };

	// The flags other than the defaults, one at a time, so a broken branch fails its own row.
	const UNBREAKABLE = alertPolicy({ broken_is_terminal: false });
	const TRANSIENT_BREAKS = alertPolicy({ transient_errors_count_toward_broken: true });
	const NOISY_ERRORS = alertPolicy({ notify_error_on_every_failure: true });
	const UNGATED_FIRST_FIRE = alertPolicy({ cooldown_gates_initial_fire: false });
	const UNGATED_RESOLVE = alertPolicy({ cooldown_gates_resolve: false });
	const RENOTIFY = alertPolicy({ renotify_while_firing: true });
	const SNOOZE_UNTIL_CLEAR = alertPolicy({ clear_check_ends_snooze: true });
	const DISABLE_ON_BROKEN = alertPolicy({ disable_when_broken: true });
	const BREAKS_EARLY = alertPolicy({ max_consecutive_failures: 2 });
	const NO_FAILURE_ESCALATION = alertPolicy({
		max_consecutive_failures: null,
		notify_error_on_every_failure: true,
	});
	const NO_RESOLVE_NOTIFICATION = alertPolicy({ notify_resolve: false });
	const VISIBLE_ERROR_STATE = alertPolicy({ errors_set_errored_state: true });
	// PostHog's `PLATFORM_LOGS_ALERT_POLICY`: the logs policy, a mute holding only announcements.
	const PLATFORM_LOGS_ALERT_POLICY = alertPolicy({ mute_gates_notification_only: true });

	const snapshot = (overrides: Partial<LifecycleSnapshot> = {}): LifecycleSnapshot => ({
		state: "not_firing",
		cooldown_ms: 30 * MINUTE_MS,
		last_notified_at: null,
		snooze_until: null,
		consecutive_failures: 0,
		...overrides,
	});

	const IN_COOLDOWN = NOW - 5 * MINUTE_MS;
	const SNOOZING = NOW + HOUR_MS;

	describe("TestPolicyDecisionTable", () => {
		it.each([
			// broken_is_terminal false: a check on a broken alert evaluates it from scratch.
			["unbreak_clear", UNBREAKABLE, snapshot({ state: "broken" }), CLEAR, "not_firing", "none"],
			["unbreak_breach", UNBREAKABLE, snapshot({ state: "broken" }), BREACH, "firing", "fire"],
			[
				"terminal_broken_ignores_breach",
				LOGS_ALERT_POLICY,
				snapshot({ state: "broken" }),
				BREACH,
				"broken",
				"none",
			],
			[
				"resolve_without_notification",
				NO_RESOLVE_NOTIFICATION,
				snapshot({ state: "firing" }),
				CLEAR,
				"not_firing",
				"none",
			],
			// transient_errors_count_toward_broken
			[
				"transient_error_spared",
				LOGS_ALERT_POLICY,
				snapshot({ state: "errored", consecutive_failures: 4 }),
				TRANSIENT_ERROR,
				"errored",
				"none",
			],
			[
				"transient_error_breaks",
				TRANSIENT_BREAKS,
				snapshot({ state: "errored", consecutive_failures: 4 }),
				TRANSIENT_ERROR,
				"broken",
				"broken",
			],
			// max_consecutive_failures: broken at the policy's count, not the default.
			[
				"custom_failure_threshold_breaks",
				BREAKS_EARLY,
				snapshot({ state: "errored", consecutive_failures: 1 }),
				ERROR,
				"broken",
				"broken",
			],
			// notify_error_on_every_failure
			[
				"repeat_error_quiet",
				LOGS_ALERT_POLICY,
				snapshot({ state: "errored", consecutive_failures: 1 }),
				ERROR,
				"errored",
				"none",
			],
			[
				"repeat_error_notifies",
				NOISY_ERRORS,
				snapshot({ state: "errored", consecutive_failures: 1 }),
				ERROR,
				"errored",
				"error",
			],
			// cooldown_gates_initial_fire
			[
				"initial_fire_gated",
				LOGS_ALERT_POLICY,
				snapshot({ last_notified_at: IN_COOLDOWN }),
				BREACH,
				"firing",
				"none",
			],
			[
				"initial_fire_ungated",
				UNGATED_FIRST_FIRE,
				snapshot({ last_notified_at: IN_COOLDOWN }),
				BREACH,
				"firing",
				"fire",
			],
			// A cooldown always holds back firing again while firing, ungated or not.
			[
				"refire_still_gated",
				alertPolicy({ cooldown_gates_initial_fire: false, renotify_while_firing: true }),
				snapshot({ state: "firing", last_notified_at: IN_COOLDOWN }),
				BREACH,
				"firing",
				"none",
			],
			// cooldown_gates_resolve
			[
				"resolve_gated",
				LOGS_ALERT_POLICY,
				snapshot({ state: "firing", last_notified_at: IN_COOLDOWN }),
				CLEAR,
				"not_firing",
				"none",
			],
			[
				"resolve_ungated",
				UNGATED_RESOLVE,
				snapshot({ state: "firing", last_notified_at: IN_COOLDOWN }),
				CLEAR,
				"not_firing",
				"resolve",
			],
			// renotify_while_firing
			["refire_quiet", LOGS_ALERT_POLICY, snapshot({ state: "firing" }), BREACH, "firing", "none"],
			["refire_notifies", RENOTIFY, snapshot({ state: "firing" }), BREACH, "firing", "fire"],
			// clear_check_ends_snooze
			[
				"snoozed_stays_untouched",
				LOGS_ALERT_POLICY,
				snapshot({ state: "snoozed", snooze_until: SNOOZING }),
				CLEAR,
				"snoozed",
				"none",
			],
			[
				"breach_parks_in_snooze",
				SNOOZE_UNTIL_CLEAR,
				snapshot({ state: "firing", snooze_until: SNOOZING }),
				BREACH,
				"snoozed",
				"none",
			],
			[
				"clear_ends_snooze_and_resolves",
				SNOOZE_UNTIL_CLEAR,
				snapshot({ state: "snoozed", snooze_until: SNOOZING, cooldown_ms: 0 }),
				CLEAR,
				"not_firing",
				"resolve",
			],
			// A snooze over, under the defaults: evaluated from scratch, a breach a first fire.
			[
				"expired_snooze_refires",
				LOGS_ALERT_POLICY,
				snapshot({ state: "snoozed", snooze_until: NOW - MINUTE_MS }),
				BREACH,
				"firing",
				"fire",
			],
			// Inconclusive: the state and failure count as they were.
			[
				"inconclusive_preserves_state",
				LOGS_ALERT_POLICY,
				snapshot({ state: "errored", consecutive_failures: 3 }),
				INCONCLUSIVE,
				"errored",
				"none",
			],
		] as const)(
			"test_decision %s",
			(
				_name,
				policy: AlertPolicy,
				snap: LifecycleSnapshot,
				check: LifecycleCheck,
				expectedState: LifecycleState,
				expectedNotification: LifecycleNotification,
			) => {
				const outcome = evaluateLifecycleCheck(snap, check, NOW, policy);
				expect(outcome.new_state).toBe(expectedState);
				expect(outcome.notification).toBe(expectedNotification);
			},
		);

		it.each([
			[
				"snooze_mutes_a_fire",
				snapshot({ snooze_until: SNOOZING }),
				BREACH,
				"firing",
				"none",
				"fire",
			],
			[
				"quiet_hours_mutes_a_fire",
				snapshot(),
				{ threshold_breached: true, muted: true },
				"firing",
				"none",
				"fire",
			],
			[
				"snooze_mutes_a_resolve",
				snapshot({ state: "firing", snooze_until: SNOOZING, cooldown_ms: 0 }),
				CLEAR,
				"not_firing",
				"none",
				"resolve",
			],
			[
				"a_mute_does_not_hold_an_error",
				snapshot({ snooze_until: SNOOZING }),
				ERROR,
				"not_firing",
				"error",
				"none",
			],
			[
				"unmute_announces_a_held_fire",
				snapshot({ state: "firing", firing_started_at: NOW, last_notified_at: null }),
				BREACH,
				"firing",
				"fire",
				"none",
			],
			[
				"unmute_stays_quiet_when_the_condition_cleared",
				snapshot({ state: "firing", firing_started_at: NOW, last_notified_at: null }),
				CLEAR,
				"not_firing",
				"none",
				"none",
			],
			// Without the mute's guard this would start over from not firing, and report a held
			// fire at every check for as long as the mute lasts.
			[
				"a_steady_muted_fire_is_not_held_again",
				snapshot({
					state: "firing",
					firing_started_at: NOW,
					last_notified_at: null,
					snooze_until: SNOOZING,
				}),
				BREACH,
				"firing",
				"none",
				"none",
			],
			[
				"a_firing_announced_at_its_start_does_not_refire",
				snapshot({ state: "firing", firing_started_at: NOW, last_notified_at: NOW }),
				BREACH,
				"firing",
				"none",
				"none",
			],
			// No start to compare, so the firing reads as announced: the other reading fires it
			// again at every later check.
			[
				"a_firing_with_no_recorded_start_does_not_refire",
				snapshot({ state: "firing", firing_started_at: null, last_notified_at: NOW - HOUR_MS }),
				BREACH,
				"firing",
				"none",
				"none",
			],
			// A cooldown leaves the same two times a mute does: the fire it held back is owed once
			// the cooldown is over.
			[
				"a_cooldown_suppressed_fire_is_still_owed",
				snapshot({
					state: "firing",
					firing_started_at: NOW,
					last_notified_at: NOW - 20 * MINUTE_MS,
					cooldown_ms: 0,
				}),
				BREACH,
				"firing",
				"fire",
				"none",
			],
			["an_unmuted_check_still_announces", snapshot(), BREACH, "firing", "fire", "none"],
		] as const)(
			"test_a_mute_holds_the_announcement_without_changing_the_transition %s",
			(
				_name,
				snap: LifecycleSnapshot,
				check: LifecycleCheck,
				expectedState: LifecycleState,
				expectedNotification: LifecycleNotification,
				expectedMuted: LifecycleNotification,
			) => {
				const outcome = evaluateLifecycleCheck(snap, check, NOW, PLATFORM_LOGS_ALERT_POLICY);
				expect(outcome.new_state).toBe(expectedState);
				expect(outcome.notification).toBe(expectedNotification);
				expect(outcome.muted_notification).toBe(expectedMuted);
				if (expectedMuted !== "none") expect(outcome.update_last_notified_at).toBe(false);
			},
		);

		it("test_inconclusive_preserves_failure_counter", () => {
			const outcome = evaluateLifecycleCheck(
				snapshot({ state: "errored", consecutive_failures: 3 }),
				INCONCLUSIVE,
				NOW,
				LOGS_ALERT_POLICY,
			);
			expect(outcome.consecutive_failures).toBe(3);
		});

		it("test_failures_can_skip_broken_escalation", () => {
			const outcome = evaluateLifecycleCheck(
				snapshot({ state: "errored", consecutive_failures: 10 }),
				ERROR,
				NOW,
				NO_FAILURE_ESCALATION,
			);
			expect(outcome.new_state).toBe("errored");
			expect(outcome.notification).toBe("error");
		});

		it("test_failure_can_enter_errored_state", () => {
			const outcome = evaluateLifecycleCheck(snapshot(), ERROR, NOW, VISIBLE_ERROR_STATE);
			expect(outcome.new_state).toBe("errored");
		});

		it.each([
			["default_keeps_enabled", LOGS_ALERT_POLICY, false],
			["policy_disables", DISABLE_ON_BROKEN, true],
		] as const)("test_disable_when_broken %s", (_name, policy: AlertPolicy, expectedDisable) => {
			const outcome = evaluateLifecycleCheck(
				snapshot({ state: "errored", consecutive_failures: 4 }),
				ERROR,
				NOW,
				policy,
			);
			expect(outcome).toEqual({
				new_state: "broken",
				notification: "broken",
				consecutive_failures: 5,
				update_last_notified_at: false,
				error_message: "query failed",
				disable: expectedDisable,
				muted_notification: "none",
			});
		});
	});

	describe("TestFiringEpisode", () => {
		const STARTED = NOW - 2 * HOUR_MS;

		const outcomeOf = (state: LifecycleState): LifecycleOutcome => ({
			new_state: state,
			notification: "none",
			consecutive_failures: 0,
			update_last_notified_at: false,
			error_message: null,
			disable: false,
			muted_notification: "none",
		});

		const episode = (startedAt: number | null, ended = false): FiringEpisode => ({
			started_at: startedAt,
			ended,
		});

		it.each([
			["first_fire", LOGS_ALERT_POLICY, "not_firing", null, "firing", episode(NOW)],
			["same_firing", LOGS_ALERT_POLICY, "firing", STARTED, "firing", episode(STARTED)],
			// A resolve keeps the firing it ended, which is what a history row names.
			["resolved", LOGS_ALERT_POLICY, "firing", STARTED, "not_firing", episode(STARTED, true)],
			["errored", LOGS_ALERT_POLICY, "firing", STARTED, "errored", episode(STARTED, true)],
			["never_fired", LOGS_ALERT_POLICY, "not_firing", null, "not_firing", null],
			["firing_without_a_start", LOGS_ALERT_POLICY, "firing", null, "firing", episode(null)],
			// Parking a breach under a snooze keeps the firing going under the mute, to resume
			// as the same one.
			["parked", SNOOZE_UNTIL_CLEAR, "firing", STARTED, "snoozed", episode(STARTED)],
			["resumed", SNOOZE_UNTIL_CLEAR, "snoozed", STARTED, "firing", episode(STARTED)],
			["snoozed_at_rest", LOGS_ALERT_POLICY, "firing", STARTED, "snoozed", null],
			["snoozed_while_clear", SNOOZE_UNTIL_CLEAR, "not_firing", null, "snoozed", null],
			// Pending resolve is inside the firing: the condition cleared, the resolution not
			// announced yet, so neither leaving nor entering it starts another.
			[
				"awaiting_resolve",
				LOGS_ALERT_POLICY,
				"firing",
				STARTED,
				"pending_resolve",
				episode(STARTED),
			],
			[
				"refired_while_awaiting",
				LOGS_ALERT_POLICY,
				"pending_resolve",
				STARTED,
				"firing",
				episode(STARTED),
			],
		] as const)(
			"test_which_firing_a_check_concerns %s",
			(
				_name,
				policy: AlertPolicy,
				state: LifecycleState,
				startedAt: number | null,
				newState: LifecycleState,
				expected: FiringEpisode | null,
			) => {
				expect(
					decideFiringEpisode(
						snapshot({ state, firing_started_at: startedAt }),
						outcomeOf(newState),
						NOW,
						policy,
					),
				).toEqual(expected);
			},
		);
	});
});

// Plovent's own: the insight policy is PostHog's adopter's (`insight_alert_state_machine.py`),
// every other flag the default.
describe("INSIGHT_ALERT_POLICY", () => {
	it("is PostHog's insight policy over the defaults", () => {
		expect(INSIGHT_ALERT_POLICY).toEqual(
			alertPolicy({
				max_consecutive_failures: null,
				notify_error_on_every_failure: false,
				renotify_while_firing: true,
				notify_resolve: false,
				errors_set_errored_state: true,
			}),
		);
		expect(INSIGHT_ALERT_POLICY).not.toEqual(LOGS_ALERT_POLICY);
	});
});
