/**
 * How a live alert is judged (API.md §5.29, "Live alerts"): what its
 * minute buckets say of its condition, the lifecycle policy it lives under,
 * when what it tells is held back, the project's budget of notices, and the
 * words its internal events carry. Pure: the library object keeps the
 * buckets and the state, and calls these in the transaction that counted.
 *
 * - **A count** sums its window's minutes: the minute `now` is in and the
 *   `window_minutes - 1` before it, by when each event was stored.
 * - **A spike** is cymbal's rule (PostHog's error tracking,
 *   `rust/cymbal/src/modes/processing/stages/alerting/spike_detection.rs`
 *   and `rules/spike.rs`, read 2026-12-15 at `91bf421`, ported by
 *   behaviour): five-minute buckets aligned to the clock, the current one
 *   against the mean of the eleven before it, spiking at `min_count` or more
 *   and more than `multiplier` times that mean. A bucket counts in the mean
 *   from the one the alert began watching in, so a quiet bucket reads 0 and
 *   one before it is left out, as cymbal tells "quiet" from "lost"; with none
 *   watched there is no verdict yet, where cymbal falls back to the team's
 *   average, which a live alert has no like of.
 * - **The lifecycle** is insight alerts' machine (`lifecycle.ts`, PostHog's
 *   `lifecycle.py`) under a policy of its own: never broken; a firing told
 *   again once `renotify_minutes` has passed where set; its end told where
 *   `notify_resolve` is on; a failure errored and told once a streak; a
 *   snooze, quiet hours and weekends holding back what it tells, never what
 *   it decides, so a firing that outlasts them is told when they end.
 * - **The budget** is a token bucket a project, 60 notices an hour, error
 *   tracking's `charge` ported: a notice past it is held and counted, and
 *   told as one summary once the bucket has a token again, never dropped.
 */

import {
	type AlertPolicy,
	alertPolicy,
	type LifecycleSnapshot,
	type LifecycleState,
} from "./lifecycle.ts";
import type { LiveCondition } from "./live.ts";
import { isBlockedAt, isWeekend, nextUnblocked, type ScheduleRestriction } from "./schedule.ts";

export const MINUTE_MS = 60_000;

/** The minute an instant is in, epoch ms. */
export const minuteOf = (at: number): number => Math.floor(at / MINUTE_MS) * MINUTE_MS;

/** cymbal's bucket: five minutes, aligned to the clock. */
export const SPIKE_BUCKET_MINUTES = 5;
/** cymbal's buckets: the current one and the eleven before it, an hour. */
export const SPIKE_BUCKETS = 12;
const SPIKE_BUCKET_MS = SPIKE_BUCKET_MINUTES * MINUTE_MS;

/** A minute an alert counted: its start, its events, and the visitors' hashes where it counts them. */
export interface LiveBucket {
	minute: number;
	count: number;
	visitors?: readonly string[];
}

/** The first minute a window of `minutes` ending in the minute `now` is in starts at. */
export const windowStart = (now: number, minutes: number): number =>
	minuteOf(now) - (minutes - 1) * MINUTE_MS;

/** The events counted in the window: the minute `now` is in and the `minutes - 1` before it. */
export function countIn(buckets: readonly LiveBucket[], now: number, minutes: number): number {
	const from = windowStart(now, minutes);
	const to = minuteOf(now);
	let sum = 0;
	for (const bucket of buckets)
		if (bucket.minute >= from && bucket.minute <= to) sum += bucket.count;
	return sum;
}

/** The visitors counted in the window, each once. */
export function visitorsIn(buckets: readonly LiveBucket[], now: number, minutes: number): number {
	const from = windowStart(now, minutes);
	const to = minuteOf(now);
	const seen = new Set<string>();
	for (const bucket of buckets) {
		if (bucket.minute < from || bucket.minute > to) continue;
		for (const visitor of bucket.visitors ?? []) seen.add(visitor);
	}
	return seen.size;
}

/** A spike's judgment: the current bucket, the mean it is held against, and whether it spikes. */
export interface SpikeReading {
	current: number;
	baseline: number;
	breached: boolean;
}

/**
 * cymbal's spike, judged at `now`: null where no bucket before the current
 * one was watched since `observingSince`'s.
 */
export function spikeOf(
	buckets: readonly LiveBucket[],
	now: number,
	observingSince: number,
	condition: { min_count: number; multiplier: number },
): SpikeReading | null {
	const current = Math.floor(now / SPIKE_BUCKET_MS) * SPIKE_BUCKET_MS;
	const sums = new Map<number, number>();
	for (const bucket of buckets) {
		const start = Math.floor(bucket.minute / SPIKE_BUCKET_MS) * SPIKE_BUCKET_MS;
		sums.set(start, (sums.get(start) ?? 0) + bucket.count);
	}
	// From the bucket the alert began watching in, as cymbal counts an issue's from the one it
	// was made in: one before that is not known to be quiet.
	const first = Math.floor(observingSince / SPIKE_BUCKET_MS) * SPIKE_BUCKET_MS;
	const history: number[] = [];
	for (let i = 1; i < SPIKE_BUCKETS; i++) {
		const start = current - i * SPIKE_BUCKET_MS;
		if (start < first) continue;
		history.push(sums.get(start) ?? 0);
	}
	if (history.length === 0) return null;
	const baseline = history.reduce((sum, value) => sum + value, 0) / history.length;
	const value = sums.get(current) ?? 0;
	return {
		current: value,
		baseline,
		breached: value >= condition.min_count && value > baseline * condition.multiplier,
	};
}

/** What the lifecycle reads of a live alert. */
export interface LiveLifecycle {
	state: LifecycleState;
	notify_resolve: boolean;
	renotify_minutes: number | null;
	last_notified_at: number | null;
	snoozed_until: number | null;
	consecutive_failures: number;
	firing_started_at: number | null;
}

/** A live alert's policy: insight alerts' machine, as the class comment says. */
export function livePolicy(
	alert: Pick<LiveLifecycle, "notify_resolve" | "renotify_minutes">,
): AlertPolicy {
	return alertPolicy({
		max_consecutive_failures: null,
		renotify_while_firing: alert.renotify_minutes !== null,
		notify_resolve: alert.notify_resolve,
		errors_set_errored_state: true,
		mute_gates_notification_only: true,
		cooldown_gates_initial_fire: false,
		cooldown_gates_resolve: false,
	});
}

/** The machine's snapshot of a live alert. */
export function liveSnapshot(alert: LiveLifecycle): LifecycleSnapshot {
	return {
		state: alert.state,
		cooldown_ms: (alert.renotify_minutes ?? 0) * MINUTE_MS,
		last_notified_at: alert.last_notified_at,
		snooze_until: alert.snoozed_until,
		consecutive_failures: alert.consecutive_failures,
		firing_started_at: alert.firing_started_at,
	};
}

/** When a live alert's notices may go: outside its quiet hours, and its weekends where it skips them. */
export interface LiveQuiet {
	id: string;
	schedule_restriction: ScheduleRestriction | null;
	skip_weekend: boolean;
	timezone: string;
}

/** Whether what it tells at `at` is held back: quiet hours, or a weekend it skips. */
export function quietAt(alert: LiveQuiet, at: number): boolean {
	if (alert.skip_weekend && isWeekend(at, alert.timezone)) return true;
	return alert.schedule_restriction !== null && isBlockedAt(alert, at);
}

const QUARTER_MS = 15 * MINUTE_MS;

/** The first minute at or after `from` that is neither: when a held notice goes. */
export function nextTellable(alert: LiveQuiet, from: number): number {
	let at = from;
	// A weekend ends within two days and quiet hours within one: a week of steps is plenty.
	for (let step = 0; step < 7 * 24 * 4; step++) {
		if (alert.schedule_restriction !== null && isBlockedAt(alert, at))
			at = nextUnblocked(alert, at);
		if (!(alert.skip_weekend && isWeekend(at, alert.timezone))) return at;
		// The next quarter hour: a local midnight is one in every zone.
		at = Math.floor(at / QUARTER_MS) * QUARTER_MS + QUARTER_MS;
	}
	return at;
}

/** A project's notices an hour: its bucket's size, and the tokens it earns back an hour. */
export const LIVE_NOTICES_PER_HOUR = 60;

/** A token bucket: tokens left, and when it was last charged. */
export interface LiveBudget {
	tokens: number;
	at: number;
}

/**
 * One token spent where there is one, the bucket refilled at `perHour` an
 * hour up to an hour's worth: error tracking's `charge` (`lifecycle.ts`,
 * PostHog's `CHARGE_SCRIPT`). Whether it paid, and the bucket after.
 */
export function chargeNotice(
	budget: LiveBudget | null,
	now: number,
	perHour = LIVE_NOTICES_PER_HOUR,
): { admitted: boolean; budget: LiveBudget } {
	const most = Math.max(1, perHour);
	let tokens: number;
	let at: number;
	if (!budget) {
		tokens = most;
		at = now;
	} else {
		const elapsed = Math.max(0, now - budget.at) / 1000;
		tokens = Math.min(most, budget.tokens + elapsed * (perHour / 3600));
		at = Math.max(now, budget.at);
	}
	const admitted = tokens >= 1;
	return { admitted, budget: { tokens: admitted ? tokens - 1 : tokens, at } };
}

// ---------------------------------------------------------------------------
// What it says.

/** The internal events a live alert tells through, after PostHog's `…_alert_(firing|resolved|errored)`. */
export const LIVE_ALERT_FIRING = "$live_alert_firing";
export const LIVE_ALERT_RESOLVED = "$live_alert_resolved";
export const LIVE_ALERT_ERRORED = "$live_alert_errored";

const plural = (n: number, one: string, many = `${one}s`) =>
	`${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

const minutes = (n: number) => (n === 1 ? "minute" : `${n} minutes`);

/** A condition in words: "at least 20 checkout events in 5 minutes". */
export function conditionText(event: string, condition: LiveCondition): string {
	switch (condition.kind) {
		case "count":
			return `at least ${plural(condition.above, condition.of === "visitors" ? "visitor" : `${event} event`)} in ${condition.window_minutes === 1 ? "a minute" : minutes(condition.window_minutes)}`;
		case "stopped":
			return `no ${event} events in ${minutes(condition.window_minutes)}`;
		case "spike":
			return `${event} at least ${condition.min_count.toLocaleString("en-US")} in 5 minutes and over ${condition.multiplier} times the hour before`;
		case "first_seen":
			return `a ${condition.property_type === "person" ? "person" : event} \`${condition.property}\` value seen for the first time`;
	}
}

/** What a count found, in words: "34 checkout events in the last 5 minutes". */
export function countText(
	event: string,
	condition: Extract<LiveCondition, { kind: "count" }>,
	value: number,
): string {
	const what = plural(value, condition.of === "visitors" ? "visitor" : `${event} event`);
	return `${what} in the last ${condition.window_minutes === 1 ? "minute" : minutes(condition.window_minutes)}`;
}

/** At most this many new values named in one notice; the rest counted. */
export const FIRST_SEEN_NAMED = 10;

/** The longest a value is told: past it, cut and marked. */
const MAX_VALUE_TOLD = 200;

const told = (value: string) =>
	value.length > MAX_VALUE_TOLD ? `${value.slice(0, MAX_VALUE_TOLD - 3)}...` : value;

/** New values in words: the first ten, then how many more. */
export function firstSeenText(property: string, values: readonly string[]): string {
	const named = values.slice(0, FIRST_SEEN_NAMED).map(told).join(", ");
	const more = values.length - FIRST_SEEN_NAMED;
	return `New \`${property}\` ${values.length === 1 ? "value" : "values"}: ${named}${more > 0 ? `, and ${more.toLocaleString("en-US")} more` : ""}`;
}
