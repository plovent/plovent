/**
 * The alert lifecycle every kind of alert shares, as PostHog decides it
 * (`products/alerts_platform/backend/facade/lifecycle.py` at `019dfc5109`):
 * what a check found is each kind's own to work out; whether it fires,
 * resolves, errs or breaks the alert, under its snooze and cooldown, is this
 * machine's. Where products differ they differ by a policy, so each is a
 * configuration of one decision table:
 *
 * - **Logs alerts** run under `LOGS_ALERT_POLICY`, the defaults
 *   (`products/logs/backend/alert_state_machine.py`): N of the newest M
 *   checks breached fires; the first clear check resolves, announced; a
 *   cooldown holds back a fire or a resolve; a failure is counted and
 *   announced once a streak, and five break the alert until it is reset; a
 *   transient failure is neither.
 * - **Insight alerts** run under `INSIGHT_ALERT_POLICY`
 *   (`products/alerts/backend/insight_alert_state_machine.py`; `state.ts`
 *   adopts it): never broken, every breached check announced again, a
 *   recovery never announced, a failure errored and announced once a streak.
 *
 * PostHog's billing policy and its alerts platform's policy have no adopter
 * here and are not kept; every flag they set is, as part of the table.
 *
 * Fields keep PostHog's names, which are a logs alert's stored ones. Times
 * are epoch ms. Every outcome is frozen.
 */

/** A lifecycle state, as a logs alert stores it (`LogsAlertConfiguration.State`). */
export const LIFECYCLE_STATES = [
	"not_firing",
	"firing",
	// Accepted from what is stored, never decided here.
	"pending_resolve",
	"errored",
	"snoozed",
	"broken",
] as const;
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

/** What a check announces. */
export type LifecycleNotification = "none" | "fire" | "resolve" | "error" | "broken";

/** The failures in a row that break an alert, by default. */
export const MAX_CONSECUTIVE_FAILURES = 5;

/** A control-plane transition asked of an alert in a state it cannot start from. */
export class InvalidTransition extends Error {
	override name = "InvalidTransition";
}

/**
 * How a product's alerts live (`AlertPolicy`). Every flag is a difference
 * PostHog observed between products; the defaults are logs alerts'.
 */
export interface AlertPolicy {
	/** The failures in a row that break the alert; null for a product that never breaks one. */
	readonly max_consecutive_failures: number | null;
	/** Broken until its owner resets it; otherwise a successful check evaluates it from scratch. */
	readonly broken_is_terminal: boolean;
	/** Whether a transient failure (a timeout, a busy cluster) counts toward breaking. */
	readonly transient_errors_count_toward_broken: boolean;
	/** Whether every failure announces an error, rather than a streak's first. */
	readonly notify_error_on_every_failure: boolean;
	/** Whether a cooldown holds back a first fire too, not only a fire again while firing. */
	readonly cooldown_gates_initial_fire: boolean;
	readonly cooldown_gates_resolve: boolean;
	/** Whether an alert still breached announces again, once a cooldown. */
	readonly renotify_while_firing: boolean;
	/** Whether a recovery is announced. */
	readonly notify_resolve: boolean;
	/** Whether a failure shows as an errored state. */
	readonly errors_set_errored_state: boolean;
	/**
	 * A snooze that only mutes while breached: a clear check resolves and
	 * ends it, a breached one parks the alert snoozed without announcing.
	 * Otherwise a snoozed alert stays as it is until its snooze is over.
	 */
	readonly clear_check_ends_snooze: boolean;
	/** Whether breaking also disables the alert (`disable` on the outcome). */
	readonly disable_when_broken: boolean;
	/**
	 * A mute that holds back only the announcement: the check still runs and
	 * decides, so being disabled or broken is all that stops one.
	 */
	readonly mute_gates_notification_only: boolean;
}

const DEFAULT_POLICY: AlertPolicy = {
	max_consecutive_failures: MAX_CONSECUTIVE_FAILURES,
	broken_is_terminal: true,
	transient_errors_count_toward_broken: false,
	notify_error_on_every_failure: false,
	cooldown_gates_initial_fire: true,
	cooldown_gates_resolve: true,
	renotify_while_firing: false,
	notify_resolve: true,
	errors_set_errored_state: false,
	clear_check_ends_snooze: false,
	disable_when_broken: false,
	mute_gates_notification_only: false,
};

/** A policy: the defaults, which are logs alerts', with these flags changed (`AlertPolicy(…)`). */
export const alertPolicy = (flags: Partial<AlertPolicy> = {}): AlertPolicy =>
	Object.freeze({ ...DEFAULT_POLICY, ...flags });

export const LOGS_ALERT_POLICY: AlertPolicy = alertPolicy();

export const INSIGHT_ALERT_POLICY: AlertPolicy = alertPolicy({
	max_consecutive_failures: null,
	notify_error_on_every_failure: false,
	renotify_while_firing: true,
	notify_resolve: false,
	errors_set_errored_state: true,
});

/** One evaluation, all the machine needs of it (`CheckInput`). */
export interface LifecycleCheck {
	threshold_breached: boolean;
	/** The evaluation reached no verdict (its data not settled yet): nothing changes, nothing is announced. */
	is_inconclusive?: boolean;
	/** Set when the evaluation failed. */
	error_message?: string | null;
	is_transient_error?: boolean;
	/**
	 * A mute the machine cannot see for itself, such as quiet hours. Read only
	 * under `mute_gates_notification_only`.
	 */
	muted?: boolean;
}

/** What the machine reads of an alert to decide (`AlertSnapshot`). */
export interface LifecycleSnapshot {
	state: LifecycleState;
	/** How long after a notification the next is held back, in ms; 0 for none. */
	cooldown_ms: number;
	last_notified_at: number | null;
	snooze_until: number | null;
	consecutive_failures: number;
	/** M of N of M: how many of the newest checks count, this one among them. 1 unless given. */
	evaluation_periods?: number;
	/** N: how many of them must be breached. 1 unless given. */
	datapoints_to_alarm?: number;
	/** The checks before this one, newest first: whether each was breached. */
	recent_events_breached?: readonly boolean[];
	/** When the firing it is in began, where that is recorded. */
	firing_started_at?: number | null;
}

/** What control-plane transitions read of an alert. */
export interface StatefulSnapshot {
	state: LifecycleState;
	consecutive_failures: number;
}

/** A check's decision (`AlertCheckOutcome`). */
export interface LifecycleOutcome {
	readonly new_state: LifecycleState;
	readonly notification: LifecycleNotification;
	readonly consecutive_failures: number;
	/** Whether the notification, once sent, moves `last_notified_at`. */
	readonly update_last_notified_at: boolean;
	readonly error_message: string | null;
	/** Set where breaking disables the alert: the alert is to be kept disabled. */
	readonly disable: boolean;
	/** What a mute held back, so a muted fire differs from a check that said nothing. */
	readonly muted_notification: LifecycleNotification;
}

/** A transition its owner asked for, or a write made (`ControlPlaneOutcome`). */
export interface ControlPlaneOutcome {
	readonly new_state: LifecycleState;
	readonly consecutive_failures: number;
}

/** The firing a check concerns, and whether it ended it; `started_at` null for one begun unrecorded. */
export interface FiringEpisode {
	readonly started_at: number | null;
	readonly ended: boolean;
}

/** The states inside a firing: pending resolve has cleared, but its resolution is not announced. */
export const FIRING_STATES: readonly LifecycleState[] = ["firing", "pending_resolve"];

const isFiring = (state: LifecycleState): boolean => FIRING_STATES.includes(state);

function decided(
	fields: Partial<LifecycleOutcome> & Omit<LifecycleOutcome, "disable" | "muted_notification">,
): LifecycleOutcome {
	return Object.freeze({ disable: false, muted_notification: "none", ...fields });
}

/** Nothing changes and nothing is announced. */
const stay = (snapshot: LifecycleSnapshot): LifecycleOutcome =>
	decided({
		new_state: snapshot.state,
		notification: "none",
		consecutive_failures: snapshot.consecutive_failures,
		update_last_notified_at: false,
		error_message: null,
	});

/** A mute is about the alert's condition, not its health: an error or breaking is still announced. */
const MUTABLE: ReadonlySet<LifecycleNotification> = new Set(["fire", "resolve"]);

/**
 * The announcement held back, the decision kept. `last_notified_at` does not
 * move with it, so a cooldown measures only notifications that went.
 */
function muted(outcome: LifecycleOutcome): LifecycleOutcome {
	if (!MUTABLE.has(outcome.notification)) return outcome;
	return Object.freeze({
		...outcome,
		notification: "none",
		update_last_notified_at: false,
		muted_notification: outcome.notification,
	});
}

/**
 * Whether the firing the alert is in was never announced, so one is owed:
 * an announced firing has a notification at or after its start. A firing
 * with no recorded start reads as announced; the other reading would fire it
 * again at every later check.
 */
function firingIsUnannounced(snapshot: LifecycleSnapshot): boolean {
	const started = snapshot.firing_started_at ?? null;
	if (started === null) return false;
	return snapshot.last_notified_at === null || snapshot.last_notified_at < started;
}

/** Whether `now` is within the cooldown that began at the last notification. */
function withinCooldown(lastNotifiedAt: number | null, cooldownMs: number, now: number): boolean {
	if (cooldownMs <= 0 || lastNotifiedAt === null) return false;
	return now < lastNotifiedAt + cooldownMs;
}

/**
 * The firing a check concerns (`decide_firing_episode`), or null where no
 * firing is involved. A check that leaves the state as it found it keeps
 * the firing: an alert rides through a failed or inconclusive check without
 * starting another. A breach parked under a snooze keeps its firing going.
 */
export function decideFiringEpisode(
	snapshot: LifecycleSnapshot,
	outcome: LifecycleOutcome | ControlPlaneOutcome,
	now: number,
	policy: AlertPolicy,
): FiringEpisode | null {
	const started = snapshot.firing_started_at ?? null;
	const wasFiring =
		isFiring(snapshot.state) || (policy.clear_check_ends_snooze && snapshot.state === "snoozed");
	if (outcome.new_state === "snoozed") {
		if (!(policy.clear_check_ends_snooze && wasFiring)) return null;
		return Object.freeze({ started_at: started, ended: false });
	}
	if (isFiring(outcome.new_state)) {
		// A firing begun before starts were recorded keeps an unknown one: `now` would read
		// later than its announcement, and so as never announced.
		return Object.freeze({ started_at: wasFiring ? started : now, ended: false });
	}
	if (!wasFiring) return null;
	return Object.freeze({ started_at: started, ended: true });
}

/**
 * One check's transition (`evaluate_alert_check`): N of the newest M checks
 * breached fires; the first check under N resolves; a cooldown holds back an
 * announcement as the policy says; a failure goes to
 * `evaluateLifecycleFailure`. A snooze not yet over leaves a snoozed alert
 * as it is, unless the policy's mute only holds announcements; a snooze that
 * is over, or an errored alert, is evaluated from scratch.
 */
export function evaluateLifecycleCheck(
	snapshot: LifecycleSnapshot,
	check: LifecycleCheck,
	now: number,
	policy: AlertPolicy,
): LifecycleOutcome {
	// Terminal until reset. The schedule leaves broken alerts out; this is against a race.
	if (snapshot.state === "broken" && policy.broken_is_terminal) return stay(snapshot);

	const snoozing = snapshot.snooze_until !== null && snapshot.snooze_until > now;

	let mute = false;
	if (policy.mute_gates_notification_only) {
		mute = snoozing || check.muted === true;
	} else if (snapshot.state === "snoozed" && snoozing && !policy.clear_check_ends_snooze) {
		return stay(snapshot);
	}

	const errorMessage = check.error_message ?? null;
	if (errorMessage !== null) {
		// Never muted: an error or breaking is about the alert's health, and breaking stops its
		// checks, so a held announcement would never be let go.
		return evaluateLifecycleFailure(
			snapshot,
			{ error_message: errorMessage, is_transient_error: check.is_transient_error === true },
			policy,
		);
	}

	if (check.is_inconclusive === true) {
		return decided({
			new_state: snapshot.state,
			notification: "none",
			consecutive_failures: snapshot.consecutive_failures,
			update_last_notified_at: false,
			error_message: null,
		});
	}

	if (snoozing && check.threshold_breached && policy.clear_check_ends_snooze) {
		// Breached under the snooze: parked, unannounced, whatever it was.
		return decided({
			new_state: "snoozed",
			notification: "none",
			consecutive_failures: 0,
			update_last_notified_at: false,
			error_message: null,
		});
	}

	let effective: LifecycleState;
	if (snapshot.state === "snoozed") {
		// Parked breached, a clear check resolves it; otherwise the snooze is over, and the
		// alert is evaluated from scratch.
		effective = policy.clear_check_ends_snooze ? "firing" : "not_firing";
	} else if (snapshot.state === "errored" || snapshot.state === "broken") {
		// Broken only reaches here where checks may mend it.
		effective = "not_firing";
	} else if (policy.mute_gates_notification_only && !mute && firingIsUnannounced(snapshot)) {
		// From scratch, so a condition that outlasted its mute announces itself.
		effective = "not_firing";
	} else {
		effective = snapshot.state;
	}

	const window = [check.threshold_breached, ...(snapshot.recent_events_breached ?? [])].slice(
		0,
		snapshot.evaluation_periods ?? 1,
	);
	const breaches = window.filter(Boolean).length;
	const breached = breaches >= (snapshot.datapoints_to_alarm ?? 1);

	let newState: LifecycleState;
	let notification: LifecycleNotification = "none";
	if (effective === "not_firing") {
		newState = breached ? "firing" : "not_firing";
		if (breached) notification = "fire";
	} else if (isFiring(effective)) {
		if (breached) {
			newState = "firing";
			if (policy.renotify_while_firing) notification = "fire";
		} else {
			newState = "not_firing";
			if (policy.notify_resolve) notification = "resolve";
		}
	} else {
		newState = "not_firing";
	}

	let updateLastNotifiedAt = false;
	if (notification !== "none") {
		// The state as stored, not as evaluated: a fire after a snooze is a first fire, held
		// back only where first fires are.
		const gated =
			notification === "fire"
				? policy.cooldown_gates_initial_fire || snapshot.state === "firing"
				: policy.cooldown_gates_resolve;
		if (gated && withinCooldown(snapshot.last_notified_at, snapshot.cooldown_ms, now)) {
			notification = "none";
		} else {
			updateLastNotifiedAt = true;
		}
	}

	const outcome = decided({
		new_state: newState,
		notification,
		consecutive_failures: 0,
		update_last_notified_at: updateLastNotifiedAt,
		error_message: null,
	});
	return mute ? muted(outcome) : outcome;
}

/**
 * A failed evaluation's transition (`evaluate_alert_failure`). A failure
 * never moves the firing state: a firing alert rides through it, so a
 * recovery continues its firing rather than firing again. A transient
 * failure, where the policy spares it, changes nothing and is not announced;
 * any other is counted, breaks the alert at the policy's count, and is
 * announced on a streak's first, or every one where the policy says.
 */
export function evaluateLifecycleFailure(
	snapshot: StatefulSnapshot,
	failure: { error_message: string; is_transient_error?: boolean },
	policy: AlertPolicy,
): LifecycleOutcome {
	const errorMessage = failure.error_message;
	if (failure.is_transient_error === true && !policy.transient_errors_count_toward_broken) {
		// A cluster blip reaches a whole cohort at once: announcing it would be noise at every
		// destination. The next check tries again.
		return decided({
			new_state: snapshot.state,
			notification: "none",
			consecutive_failures: snapshot.consecutive_failures,
			update_last_notified_at: false,
			error_message: errorMessage,
		});
	}
	const failures = snapshot.consecutive_failures + 1;
	if (policy.max_consecutive_failures !== null && failures >= policy.max_consecutive_failures) {
		return decided({
			new_state: "broken",
			notification: "broken",
			consecutive_failures: failures,
			update_last_notified_at: false,
			error_message: errorMessage,
			disable: policy.disable_when_broken,
		});
	}
	// Once a streak, by the count rather than the state, so a snooze running out cannot
	// announce it again.
	const notification: LifecycleNotification =
		policy.notify_error_on_every_failure || snapshot.consecutive_failures === 0 ? "error" : "none";
	return decided({
		new_state: policy.errors_set_errored_state ? "errored" : snapshot.state,
		notification,
		consecutive_failures: failures,
		update_last_notified_at: false,
		error_message: errorMessage,
	});
}

const controlled = (newState: LifecycleState, failures: number): ControlPlaneOutcome =>
	Object.freeze({ new_state: newState, consecutive_failures: failures });

/**
 * The transitions an owner or a write makes outside checks (`apply_*`).
 * Disabling and snoozing keep the failure count, so enabling again without a
 * reset does not wipe what happened; the rest start it over.
 */
export const controlPlane = {
	/** Only a broken alert is reset (`apply_user_reset`). */
	userReset: (snapshot: StatefulSnapshot): ControlPlaneOutcome => {
		if (snapshot.state !== "broken") {
			throw new InvalidTransition(
				`Only broken alerts can be reset. Current state is ${snapshot.state}.`,
			);
		}
		return controlled("not_firing", 0);
	},
	/**
	 * A configuration that cannot be evaluated whatever the data say
	 * (`apply_broken_config`): its failures, checks that ran and failed, kept.
	 */
	brokenConfig: (snapshot: StatefulSnapshot): ControlPlaneOutcome =>
		controlled("broken", snapshot.consecutive_failures),
	disable: (snapshot: StatefulSnapshot): ControlPlaneOutcome =>
		controlled("not_firing", snapshot.consecutive_failures),
	enable: (_snapshot: StatefulSnapshot): ControlPlaneOutcome => controlled("not_firing", 0),
	snooze: (snapshot: StatefulSnapshot): ControlPlaneOutcome =>
		controlled("snoozed", snapshot.consecutive_failures),
	unsnooze: (_snapshot: StatefulSnapshot): ControlPlaneOutcome => controlled("not_firing", 0),
	/**
	 * What it evaluates changed (`apply_threshold_change`): from scratch,
	 * except that a snooze is kept unless asked otherwise, as its owner asked
	 * for quiet.
	 */
	thresholdChange: (
		snapshot: StatefulSnapshot,
		options: { preserve_snoozed_state?: boolean } = {},
	): ControlPlaneOutcome => {
		if ((options.preserve_snoozed_state ?? true) && snapshot.state === "snoozed") {
			return controlled("snoozed", snapshot.consecutive_failures);
		}
		return controlled("not_firing", 0);
	},
};

// ---------------------------------------------------------------------------
// Logs alerts' adoption of the machine (`products/logs/backend/alert_state_machine.py`).

/** A logs alert's event kinds (`LogsAlertEvent.Kind`): a check's, and each control-plane transition's. */
export const LOGS_ALERT_EVENT_KINDS = [
	"check",
	"reset",
	"enable",
	"disable",
	"snooze",
	"unsnooze",
	"threshold_change",
	"broken_config",
] as const;
export type LogsAlertEventKind = (typeof LOGS_ALERT_EVENT_KINDS)[number];

/** One logs check's result (`CheckResult`). */
export interface LogsCheckResult {
	/** The matching records counted in the newest window; null where the check failed. */
	result_count: number | null;
	threshold_breached: boolean;
	error_message?: string | null;
	query_duration_ms?: number | null;
	is_transient_error?: boolean;
}

/** What the machine reads of a logs alert, by its stored fields (`AlertSnapshot`). */
export interface LogsAlertSnapshot {
	state: LifecycleState;
	evaluation_periods: number;
	datapoints_to_alarm: number;
	cooldown_minutes: number;
	last_notified_at: number | null;
	snooze_until: number | null;
	consecutive_failures: number;
	/** The checks before this one, newest first: whether each was breached. */
	recent_events_breached: readonly boolean[];
}

/** A logs alert's check, through the machine under `LOGS_ALERT_POLICY`. */
export function evaluateLogsAlertCheck(
	snapshot: LogsAlertSnapshot,
	check: LogsCheckResult,
	now: number,
): LifecycleOutcome {
	return evaluateLifecycleCheck(
		{
			state: snapshot.state,
			cooldown_ms: snapshot.cooldown_minutes * 60_000,
			last_notified_at: snapshot.last_notified_at,
			snooze_until: snapshot.snooze_until,
			consecutive_failures: snapshot.consecutive_failures,
			evaluation_periods: snapshot.evaluation_periods,
			datapoints_to_alarm: snapshot.datapoints_to_alarm,
			recent_events_breached: snapshot.recent_events_breached,
		},
		{
			threshold_breached: check.threshold_breached,
			error_message: check.error_message ?? null,
			is_transient_error: check.is_transient_error === true,
		},
		now,
		LOGS_ALERT_POLICY,
	);
}

/** An outcome applied to a logs alert: what it writes, and the audit row a transition leaves. */
export interface LogsOutcomeApplied {
	/** Its state and failure count: written here only (`apply_outcome`). */
	fields: { state: LifecycleState; consecutive_failures: number };
	/**
	 * The event row a control-plane transition writes, even where the state
	 * is unchanged, as the caller decided the transition is worth recording;
	 * null without a kind. A check's own rows are its runner's to write.
	 */
	event: {
		kind: LogsAlertEventKind;
		threshold_breached: false;
		state_before: LifecycleState;
		state_after: LifecycleState;
	} | null;
}

/**
 * An outcome applied to a logs alert (`apply_outcome`): the only writer of
 * its state and failure count, as PostHog's semgrep rule keeps it.
 */
export function applyLogsOutcome(
	alert: { state: LifecycleState },
	outcome: LifecycleOutcome | ControlPlaneOutcome,
	kind?: LogsAlertEventKind,
): LogsOutcomeApplied {
	return {
		fields: { state: outcome.new_state, consecutive_failures: outcome.consecutive_failures },
		event:
			kind === undefined
				? null
				: {
						kind,
						threshold_breached: false,
						state_before: alert.state,
						state_after: outcome.new_state,
					},
	};
}
