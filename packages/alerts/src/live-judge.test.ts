/**
 * How a live alert is judged (API.md §5.29, "Live alerts"): a count's
 * window, its visitors, cymbal's spike rule as ported (PostHog's
 * `rules/spike.rs` and `spike_detection.rs` at `91bf421`, by behaviour), the
 * lifecycle under a live alert's policy, quiet hours and weekends, the
 * project's budget of notices, and the words. Plovent's own.
 */

import { describe, expect, it } from "vitest";
import { evaluateLifecycleCheck } from "./lifecycle.ts";
import {
	chargeNotice,
	conditionText,
	countIn,
	firstSeenText,
	type LiveBucket,
	type LiveLifecycle,
	livePolicy,
	liveSnapshot,
	MINUTE_MS,
	nextTellable,
	quietAt,
	spikeOf,
	visitorsIn,
} from "./live-judge.ts";

const NOW = Date.parse("2026-12-15T12:00:30Z");
const minute = (ago: number) => Math.floor(NOW / MINUTE_MS) * MINUTE_MS - ago * MINUTE_MS;

describe("a count's window", () => {
	const buckets: LiveBucket[] = [
		{ minute: minute(0), count: 3, visitors: ["a", "b"] },
		{ minute: minute(4), count: 5, visitors: ["b", "c"] },
		{ minute: minute(5), count: 100, visitors: ["d"] },
	];

	it("sums the minute now is in and those before it, no further", () => {
		expect(countIn(buckets, NOW, 1)).toBe(3);
		expect(countIn(buckets, NOW, 5)).toBe(8);
		expect(countIn(buckets, NOW, 6)).toBe(108);
	});

	it("counts each visitor once across its minutes", () => {
		expect(visitorsIn(buckets, NOW, 5)).toBe(3);
		expect(visitorsIn(buckets, NOW, 6)).toBe(4);
	});
});

describe("a spike, as cymbal judges one", () => {
	const fiveMinutes = 5 * MINUTE_MS;
	const current = Math.floor(NOW / fiveMinutes) * fiveMinutes;
	/** A bucket of `count` events in the five minutes that began `spans` spans ago. */
	const span = (spans: number, count: number): LiveBucket => ({
		minute: current - spans * fiveMinutes,
		count,
	});
	const condition = { min_count: 50, multiplier: 5 };

	it("is the current bucket at the minimum and over the mean of the eleven before times the multiplier", () => {
		const quiet = Array.from({ length: 11 }, (_, i) => span(i + 1, 10));
		expect(spikeOf([...quiet, span(0, 51)], NOW, 0, condition)).toEqual({
			current: 51,
			baseline: 10,
			breached: true,
		});
		// At the multiple exactly, not over it.
		expect(spikeOf([...quiet, span(0, 50)], NOW, 0, condition)?.breached).toBe(false);
	});

	it("never fires under its minimum, however quiet the hour", () => {
		expect(spikeOf([span(0, 49)], NOW, 0, condition)).toEqual({
			current: 49,
			baseline: 0,
			breached: false,
		});
	});

	it("reads a quiet bucket as 0 only from the one it began watching in, and has no verdict before one", () => {
		// Watched since a minute into the span two before: those two spans' mean, not the hour's.
		const since = current - 2 * fiveMinutes + MINUTE_MS;
		expect(spikeOf([span(1, 20), span(2, 0), span(0, 60)], NOW, since, condition)).toEqual({
			current: 60,
			baseline: 10,
			breached: true,
		});
		expect(spikeOf([span(0, 500)], NOW, current, condition)).toBeNull();
	});
});

describe("the lifecycle under a live alert's policy", () => {
	const base: LiveLifecycle = {
		state: "not_firing",
		notify_resolve: true,
		renotify_minutes: 60,
		last_notified_at: null,
		snoozed_until: null,
		consecutive_failures: 0,
		firing_started_at: null,
	};
	const check = (alert: LiveLifecycle, breached: boolean, at = NOW, muted = false) =>
		evaluateLifecycleCheck(
			liveSnapshot(alert),
			{ threshold_breached: breached, muted },
			at,
			livePolicy(alert),
		);

	it("fires, says so again once its renotify wait has passed, and tells its end", () => {
		expect(check(base, true)).toMatchObject({ new_state: "firing", notification: "fire" });
		const firing = {
			...base,
			state: "firing" as const,
			last_notified_at: NOW,
			firing_started_at: NOW,
		};
		expect(check(firing, true, NOW + 30 * MINUTE_MS).notification).toBe("none");
		expect(check(firing, true, NOW + 60 * MINUTE_MS).notification).toBe("fire");
		expect(check(firing, false, NOW + MINUTE_MS)).toMatchObject({
			new_state: "not_firing",
			notification: "resolve",
		});
	});

	it("never says so again without a renotify wait, nor its end where it was asked not to", () => {
		const firing = {
			...base,
			state: "firing" as const,
			renotify_minutes: null,
			notify_resolve: false,
			last_notified_at: NOW,
			firing_started_at: NOW,
		};
		expect(check(firing, true, NOW + 600 * MINUTE_MS).notification).toBe("none");
		expect(check(firing, false, NOW + MINUTE_MS)).toMatchObject({
			new_state: "not_firing",
			notification: "none",
		});
	});

	it("holds back what quiet hours or a snooze would tell, and tells a firing that outlasts them", () => {
		const muted = check(base, true, NOW, true);
		expect(muted).toMatchObject({
			new_state: "firing",
			notification: "none",
			muted_notification: "fire",
		});
		const held = { ...base, state: "firing" as const, firing_started_at: NOW };
		expect(check(held, true, NOW + MINUTE_MS).notification).toBe("fire");
		const snoozed = { ...base, snoozed_until: NOW + 10 * MINUTE_MS };
		expect(check(snoozed, true)).toMatchObject({ new_state: "firing", notification: "none" });
	});
});

describe("quiet hours and weekends", () => {
	const quiet = {
		id: "a",
		schedule_restriction: { blocked_windows: [{ start: "11:00", end: "13:00" }] },
		skip_weekend: false,
		timezone: "UTC",
	};

	it("hold a notice to their end", () => {
		expect(quietAt(quiet, NOW)).toBe(true);
		expect(nextTellable(quiet, NOW)).toBe(Date.parse("2026-12-15T13:00:00Z"));
		expect(quietAt({ ...quiet, schedule_restriction: null }, NOW)).toBe(false);
	});

	it("hold one on a weekend to Monday, where it skips them", () => {
		const saturday = Date.parse("2026-12-19T10:07:00Z");
		const weekends = { ...quiet, schedule_restriction: null, skip_weekend: true };
		expect(quietAt(weekends, saturday)).toBe(true);
		expect(nextTellable(weekends, saturday)).toBe(Date.parse("2026-12-21T00:00:00Z"));
	});
});

describe("the project's budget of notices", () => {
	it("admits 60 an hour, then one a minute as it refills", () => {
		let budget = null;
		for (let i = 0; i < 60; i++) {
			const charged = chargeNotice(budget, NOW);
			expect(charged.admitted).toBe(true);
			budget = charged.budget;
		}
		const over = chargeNotice(budget, NOW);
		expect(over.admitted).toBe(false);
		expect(chargeNotice(over.budget, NOW + MINUTE_MS).admitted).toBe(true);
	});
});

describe("what it says", () => {
	it("puts each condition in words", () => {
		expect(
			conditionText("checkout", { kind: "count", window_minutes: 5, above: 20, of: "events" }),
		).toBe("at least 20 checkout events in 5 minutes");
		expect(
			conditionText("checkout", { kind: "count", window_minutes: 1, above: 1, of: "visitors" }),
		).toBe("at least 1 visitor in a minute");
		expect(conditionText("signup", { kind: "stopped", window_minutes: 30 })).toBe(
			"no signup events in 30 minutes",
		);
	});

	it("names ten new values, then how many more", () => {
		const values = Array.from({ length: 12 }, (_, i) => `v${i}`);
		expect(firstSeenText("utm_source", values)).toBe(
			"New `utm_source` values: v0, v1, v2, v3, v4, v5, v6, v7, v8, v9, and 2 more",
		);
		expect(firstSeenText("utm_source", ["x".repeat(300)])).toMatch(
			/^New `utm_source` value: x+\.\.\.$/,
		);
	});
});
