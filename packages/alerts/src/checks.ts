/**
 * Recording a check and its notification, as PostHog records them
 * (`add_alert_check`, `record_alert_delivery`, `trigger_alert_hog_functions`
 * in `posthog/tasks/alerts/utils.py` at `6e7cc9f`), as values for whatever
 * stores alerts to write: the check, what changes on the alert, whether to
 * notify; the firing event's properties; a receipt per destination that
 * took it. Plovent sends no email, so receipts are destinations' only, and
 * `targets_notified` holds no legacy `users` list.
 */

import type { AlertEvaluationResult } from "./contract.ts";
import { pythonIsoformat } from "./python.ts";
import { type AlertSchedule, nextCheckTime } from "./schedule.ts";
import {
	type AlertCheckOutcome,
	type AlertStateSnapshot,
	evaluateAlertCheck,
	shouldNotify,
} from "./state.ts";
import type { AlertCondition, AlertState } from "./types.ts";

/** The event an insight alert's destinations hear when it fires. */
export const INSIGHT_ALERT_FIRING_EVENT = "$insight_alert_firing";

/** How long checks are kept. */
export const ALERT_CHECK_RETENTION_DAYS = 14;

/** A failed evaluation, as a check stores it. */
export interface CheckError {
	message: string;
	code?: string;
	traceback?: string;
}

/** A receipt for one destination that accepted a firing. `target` is its name, which never holds a webhook's URL. */
export interface AlertDelivery {
	channel: "hog_function";
	target: string;
	target_id: string | null;
	/** The destination's kind: `webhook`, `slack`, `discord`, `teams`. */
	template: string | null;
	status: "accepted";
	/** ISO 8601, as Python writes it. */
	at: string;
}

/** Who was notified: `{}` until a delivery is recorded. */
export type TargetsNotified = Record<string, never> | { destinations: AlertDelivery[] };

/** A check as stored, less its id, its alert and when it was made. */
export interface AlertCheckRecord {
	calculated_value: number | null;
	/** The condition at the time of the check. */
	condition: AlertCondition;
	/** The alert's state after it. */
	state: AlertState;
	error: CheckError | null;
	targets_notified: TargetsNotified;
	anomaly_scores: (number | null)[] | null;
	triggered_points: number[] | null;
	triggered_dates: string[] | null;
	interval: string | null;
	triggered_metadata: Record<string, unknown> | null;
	notification_sent_at?: number | null;
}

/** What `add_alert_check` reads of an alert. */
export interface CheckedAlert extends AlertSchedule, AlertStateSnapshot {
	condition: AlertCondition;
}

export interface AddedCheck {
	check: AlertCheckRecord;
	/** What changes on the alert: its state, unless the check was skipped, and when it is next due. */
	alert: { state?: AlertState; last_checked_at: number; next_check_at: number };
	/** Whether to notify: a fire, or the first error of a streak. */
	notify: boolean;
	/** The machine's decision; null for a skipped check, which is not its to make. */
	outcome: AlertCheckOutcome | null;
}

/**
 * Record one check. A check a delay skipped keeps the alert's state and
 * notifies nobody, its reason kept in `triggered_metadata`; any other goes
 * through the state machine, a breach being any breach message and an
 * evaluation that never ran an error. Either way the alert was checked now
 * and is next due on its schedule. `targets_notified` starts empty: a
 * notification fills it, and its being filled is what keeps a retried
 * notification from going twice.
 */
export function addAlertCheck(
	alert: CheckedAlert,
	result: AlertEvaluationResult | null,
	error: CheckError | null,
	now: number,
): AddedCheck {
	const evaluated: AlertEvaluationResult = result ?? { value: null, breaches: null };
	if (evaluated.skippedReason != null) {
		return {
			check: {
				calculated_value: null,
				condition: alert.condition,
				state: alert.state,
				error: null,
				targets_notified: {},
				anomaly_scores: null,
				triggered_points: null,
				triggered_dates: null,
				interval: null,
				triggered_metadata: {
					...evaluated.triggeredMetadata,
					skipped_reason: evaluated.skippedReason,
				},
			},
			alert: { last_checked_at: now, next_check_at: nextCheckTime(alert, now) },
			notify: false,
			outcome: null,
		};
	}
	const outcome = evaluateAlertCheck(
		alert,
		{
			thresholdBreached: (evaluated.breaches?.length ?? 0) > 0,
			errorMessage: error?.message ?? null,
		},
		now,
	);
	return {
		check: {
			calculated_value: evaluated.value,
			condition: alert.condition,
			state: outcome.state,
			error,
			targets_notified: {},
			anomaly_scores: evaluated.anomalyScores ?? null,
			triggered_points: evaluated.triggeredPoints ?? null,
			triggered_dates: evaluated.triggeredDates ?? null,
			interval: evaluated.interval ?? null,
			triggered_metadata: evaluated.triggeredMetadata ?? null,
		},
		alert: { state: outcome.state, last_checked_at: now, next_check_at: nextCheckTime(alert, now) },
		notify: shouldNotify(outcome),
		outcome,
	};
}

/**
 * What a notification's receipts change: the check's `targets_notified` and
 * `notification_sent_at`, the alert's `last_notified_at`. Null when no
 * destination took it, so a check never claims a delivery that did not
 * happen; the caller says so in its log.
 */
export function recordAlertDelivery(
	deliveries: readonly AlertDelivery[] | null,
	now: number,
): {
	check: { targets_notified: TargetsNotified; notification_sent_at: number };
	alert: { last_notified_at: number };
} | null {
	if (!deliveries || deliveries.length === 0) return null;
	return {
		check: { targets_notified: { destinations: [...deliveries] }, notification_sent_at: now },
		alert: { last_notified_at: now },
	};
}

/** An alert-owned destination that is running, as a receipt names it. */
export interface ActiveAlertDestination {
	id: string;
	name: string;
	destination_type: string | null;
}

/**
 * A receipt per destination, stamped when the event was handed over; none
 * when handing it over failed, so nothing is recorded. An alert with no
 * destinations has no receipts either: the empty list does not tell the two
 * apart.
 */
export function deliveryReceipts(
	destinations: readonly ActiveAlertDestination[],
	handedOver: { at: number; accepted: boolean },
): AlertDelivery[] {
	if (!handedOver.accepted) return [];
	const at = pythonIsoformat(handedOver.at);
	return destinations.map((destination) => ({
		channel: "hog_function",
		target: destination.name,
		target_id: destination.id,
		template: destination.destination_type,
		status: "accepted",
		at,
	}));
}

/** The fields of a detector config the firing event reads. */
export interface DetectorConfigFields {
	type?: string | null;
	operator?: string | null;
}

/** Whether a firing came from a threshold or a detector, and which (`derive_detector_event_fields`). */
export function detectorEventFields(detectorConfig: DetectorConfigFields | null): {
	alert_mode: "detector" | "threshold";
	detector_type: string | null;
	ensemble_operator: string | null;
} {
	const type = detectorConfig?.type ?? null;
	return {
		alert_mode: type ? "detector" : "threshold",
		detector_type: type,
		ensemble_operator: type === "ensemble" ? (detectorConfig?.operator ?? null) : null,
	};
}

/** What the firing event says about the alert, its project and insight. */
export interface FiringEventContext {
	alert: {
		id: string;
		name: string;
		state: AlertState;
		last_checked_at: number | null;
		detector_config: DetectorConfigFields | null;
	};
	projectName: string;
	insight: { name: string | null; short_id: string | null };
}

/**
 * The `$insight_alert_firing` event's properties: the alert, its project and
 * insight (by short id), its state and when it was last checked, how it
 * detects, and the properties given — `breaches`, its messages joined by
 * newlines, above all.
 */
export function firingEventProperties(
	context: FiringEventContext,
	properties: Record<string, unknown>,
): Record<string, unknown> {
	const { alert } = context;
	return {
		alert_id: alert.id,
		alert_name: alert.name,
		project_name: context.projectName,
		insight_name: context.insight.name,
		insight_id: context.insight.short_id,
		state: alert.state,
		last_checked_at: alert.last_checked_at === null ? null : pythonIsoformat(alert.last_checked_at),
		...detectorEventFields(alert.detector_config),
		...properties,
	};
}
