/**
 * An insight alert's state and whether a check notifies, as PostHog decides
 * them: `products/alerts/backend/insight_alert_state_machine.py` at
 * `019dfc5109`, the shared machine (`lifecycle.ts`) under the policy it
 * gives insight alerts, `INSIGHT_ALERT_POLICY` — never broken, an error
 * notifying once a streak, every breached check notifying again, recovery
 * silent, no cooldown. So a snooze not yet over leaves everything as it is;
 * an error errs; a breach fires; anything else is not firing. Only these
 * functions decide `state`: whatever stores an alert writes what they return.
 */

import {
	controlPlane,
	evaluateLifecycleCheck,
	INSIGHT_ALERT_POLICY,
	type LifecycleNotification,
	type LifecycleState,
	type StatefulSnapshot,
} from "./lifecycle.ts";
import type { AlertState } from "./types.ts";

/** An insight alert's state as the machine names it (`AlertState[…name]`). */
const LIFECYCLE_STATE: Record<AlertState, LifecycleState> = {
	Firing: "firing",
	"Not firing": "not_firing",
	Errored: "errored",
	Snoozed: "snoozed",
};

/** The machine's state as an insight alert's; one it has none for is PostHog's `KeyError`. */
function insightState(state: LifecycleState): AlertState {
	const found = (Object.keys(LIFECYCLE_STATE) as AlertState[]).find(
		(insight) => LIFECYCLE_STATE[insight] === state,
	);
	if (found === undefined) throw new Error(`an insight alert has no state ${state}`);
	return found;
}

function insightNotification(action: LifecycleNotification): NotificationAction {
	if (action === "none" || action === "fire" || action === "error") return action;
	throw new Error(`an insight alert never announces ${action}`);
}

/**
 * Whom the transitions outside checks are asked of: the insight policy's
 * read no alert's own state, and its threshold change is asked not to keep
 * a snooze, so any alert gives what each gives.
 */
const ANY_ALERT: StatefulSnapshot = { state: "not_firing", consecutive_failures: 0 };

/** What a check announces. Insight alerts never announce a recovery. */
export type NotificationAction = "none" | "fire" | "error";

/** What the machine reads of an alert. Times are epoch ms. */
export interface AlertStateSnapshot {
	state: AlertState;
	snoozed_until: number | null;
}

/** One evaluation, as the machine needs it. */
export interface AlertCheckInput {
	thresholdBreached: boolean;
	/** Set when the evaluation failed. */
	errorMessage: string | null;
}

export interface AlertCheckOutcome {
	state: AlertState;
	notification: NotificationAction;
	/** Failed checks in a row, as PostHog counts them for insight alerts: one while errored. */
	consecutiveFailures: number;
	/** Whether a notification sent now moves `last_notified_at`. */
	updateLastNotifiedAt: boolean;
	errorMessage: string | null;
}

/** Decide the transition for one check (`evaluate_alert_check`). */
export function evaluateAlertCheck(
	alert: AlertStateSnapshot,
	check: AlertCheckInput,
	now: number,
): AlertCheckOutcome {
	// PostHog's `snapshot_from_alert`: one failure while errored, and no cooldown, so when it
	// last notified is never read.
	const outcome = evaluateLifecycleCheck(
		{
			state: LIFECYCLE_STATE[alert.state],
			cooldown_ms: 0,
			last_notified_at: null,
			snooze_until: alert.snoozed_until,
			consecutive_failures: alert.state === "Errored" ? 1 : 0,
		},
		{ threshold_breached: check.thresholdBreached, error_message: check.errorMessage },
		now,
		INSIGHT_ALERT_POLICY,
	);
	return {
		state: insightState(outcome.new_state),
		notification: insightNotification(outcome.notification),
		consecutiveFailures: outcome.consecutive_failures,
		updateLastNotifiedAt: outcome.update_last_notified_at,
		errorMessage: outcome.error_message,
	};
}

export const shouldNotify = (outcome: AlertCheckOutcome): boolean =>
	outcome.notification !== "none";

// Outside checks: what changes on the alert, PostHog's `apply_*` functions'
// fields with their values.

/** Enabled again, from scratch. */
export const applyEnable = (): { enabled: true; state: AlertState } => ({
	enabled: true,
	state: insightState(controlPlane.enable(ANY_ALERT).new_state),
});

/** Disabled: never left snoozed. */
export const applyDisable = (): { enabled: false; state: AlertState } => ({
	enabled: false,
	state: insightState(controlPlane.disable(ANY_ALERT).new_state),
});

export const applySnooze = (): { state: AlertState } => ({
	state: insightState(controlPlane.snooze(ANY_ALERT).new_state),
});

export const applyUnsnooze = (): { state: AlertState } => ({
	state: insightState(controlPlane.unsnooze(ANY_ALERT).new_state),
});

/** A change to what it evaluates (threshold, condition, config, weekends, detector, delay) starts over, unsnoozed. */
export const applyThresholdChange = (): { state: AlertState } => ({
	state: insightState(
		controlPlane.thresholdChange(ANY_ALERT, { preserve_snoozed_state: false }).new_state,
	),
});

/** A configuration that cannot be evaluated: errored and disabled. */
export const applyInvalidConfiguration = (): { enabled: false; state: AlertState } => ({
	enabled: false,
	state: "Errored",
});
