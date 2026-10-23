/**
 * What error tracking says as exceptions arrive (`lifecycle.ts`): cymbal's
 * spike detection, held to its tests (PostHog `5593f28637`,
 * `rust/cymbal/src/modes/processing/stages/alerting/spike_detection.rs`);
 * the internal events, held to PostHog's
 * (`products/error_tracking/backend/temporal/lifecycle/test/test_side_effects.py`);
 * and the issues store making them as it links a batch.
 */

import { describe, expect, it } from "vitest";
import {
	bucketKey,
	bucketStart,
	charge,
	DEFAULT_SPIKE_DETECTION_CONFIG,
	ISSUE_CREATED,
	ISSUE_REOPENED,
	ISSUE_SPIKING,
	lifecycleInternalEvent,
	type LifecycleNotice,
	manualReopenEvent,
	MAX_LIFECYCLE_EVENT_BYTES,
	spikingIssues,
} from "./lifecycle.ts";
import type { LinkItem } from "./process.ts";
import { memoryIssueStore } from "./store.ts";

const at = (text: string) => Date.parse(text);

describe("buckets (`get_rounded_to_minutes`)", () => {
	it("test_get_rounded_to_minutes_floor_rounding", () => {
		expect(bucketKey(at("2025-12-16T12:34:56Z"), 5)).toBe("2025-12-16T12:30:00Z");
	});

	it("test_get_rounded_to_minutes_exact_boundary", () => {
		expect(bucketKey(at("2025-12-16T12:35:00Z"), 5)).toBe("2025-12-16T12:35:00Z");
	});

	it("test_get_rounded_to_minutes_12", () => {
		expect(bucketKey(at("2025-12-16T12:34:56Z"), 12)).toBe("2025-12-16T12:24:00Z");
	});

	it("starts a bucket at its first millisecond", () => {
		expect(bucketStart(at("2025-12-16T12:34:56.789Z"))).toBe(at("2025-12-16T12:30:00Z"));
	});
});

/** An issue's buckets, the current first, padded with none to the hour. */
const hour = (values: Array<number | null>) => [
	...values,
	...Array.from({ length: 12 - values.length }, () => null),
];

const project = (exceptions: Array<number | null>, issues: number[]) => ({
	exceptions: hour(exceptions),
	issues: [...issues, ...Array.from({ length: 12 - issues.length }, () => 0)],
});

const twelve = (value: number) => Array.from({ length: 12 }, () => value);

const spikes = (
	issue: Array<number | null>,
	team: { exceptions: Array<number | null>; issues: number[] },
) => spikingIssues([{ issueId: "i", values: hour(issue) }], team, DEFAULT_SPIKE_DETECTION_CONFIG);

describe("spike detection (cymbal's `get_spiking_issues`)", () => {
	it("test_full_history_spike", () => {
		const result = spikes([500, ...twelve(10).slice(1)], project(twelve(100), twelve(1)));
		expect(result).toEqual([{ issueId: "i", computed_baseline: 10, current_bucket_value: 500 }]);
	});

	it("test_full_history_no_spike", () => {
		expect(spikes(twelve(10), project(twelve(100), twelve(1)))).toEqual([]);
	});

	it("test_two_buckets_spike", () => {
		const result = spikes([600, 10], project(twelve(100), twelve(1)));
		expect(result).toEqual([{ issueId: "i", computed_baseline: 10, current_bucket_value: 600 }]);
	});

	it("test_two_buckets_no_spike", () => {
		expect(spikes([50, 10], project(twelve(10), twelve(1)))).toEqual([]);
	});

	it("test_one_bucket_spike_team_based", () => {
		const result = spikes([550], project(twelve(10), twelve(1)));
		expect(result).toEqual([{ issueId: "i", computed_baseline: 10, current_bucket_value: 550 }]);
	});

	it("test_one_bucket_no_spike_team_based", () => {
		expect(spikes([50], project(twelve(10), twelve(1)))).toEqual([]);
	});

	it("test_no_buckets_no_spike", () => {
		expect(spikes([], project(twelve(10), twelve(1)))).toEqual([]);
	});

	it("test_team_baseline_average_of_rates", () => {
		const result = spikes([600], project([20, 15, 12, 8], [2, 3, 4, 2]));
		expect(result).toHaveLength(1);
		expect(result[0]?.computed_baseline).toBe(4);
	});

	// cymbal's test runs two teams at once; here a project is one issues object, so one call each.
	it("test_multi_team_multi_issue", () => {
		const team1 = spikingIssues(
			[
				{ issueId: "a", values: hour([600]) },
				{ issueId: "b", values: hour([550, 20, 20]) },
			],
			project([100, 200, 300], [2, 4, 6]),
			DEFAULT_SPIKE_DETECTION_CONFIG,
		);
		expect(team1).toEqual([
			{ issueId: "a", computed_baseline: 50, current_bucket_value: 600 },
			{ issueId: "b", computed_baseline: 20, current_bucket_value: 550 },
		]);
		const team2 = spikingIssues(
			[
				{ issueId: "c", values: hour([600]) },
				{ issueId: "d", values: hour([700, 100]) },
				{ issueId: "e", values: hour([2500]) },
			],
			project([400, 600], [2, 3]),
			DEFAULT_SPIKE_DETECTION_CONFIG,
		);
		expect(team2).toEqual([{ issueId: "e", computed_baseline: 200, current_bucket_value: 2500 }]);
	});

	it("test_team_baseline_excludes_current_bucket", () => {
		const result = spikes([1000], project([1000, ...twelve(10).slice(1)], twelve(1)));
		expect(result).toEqual([{ issueId: "i", computed_baseline: 10, current_bucket_value: 1000 }]);
	});
});

describe("the issue-created budget (`token_bucket.rs`'s charge)", () => {
	it("starts full, spends a token a notice, and earns them back over the hour", () => {
		let state = charge(null, 2, 0);
		expect(state).toEqual({ admitted: true, budget: { tokens: 1, at: 0 } });
		state = charge(state.budget, 2, 0);
		expect(state.admitted).toBe(true);
		state = charge(state.budget, 2, 0);
		expect(state.admitted).toBe(false);
		// Two an hour: one back in half an hour.
		state = charge(state.budget, 2, 1_800_000);
		expect(state.admitted).toBe(true);
		expect(state.budget.tokens).toBeCloseTo(0, 9);
	});

	it("never refills from a time before the last charge, and never past full", () => {
		const late = charge({ tokens: 0, at: 10_000 }, 3600, 5_000);
		expect(late).toEqual({ admitted: false, budget: { tokens: 0, at: 10_000 } });
		const idle = charge({ tokens: 0, at: 0 }, 5, 86_400_000);
		expect(idle.budget.tokens).toBe(4);
	});
});

const ISSUE = {
	id: "01982721-5e00-7000-8000-000000000002",
	name: "TypeError",
	description: "Something failed",
	created_at: at("2026-07-21T12:00:00Z"),
	severity: "high" as const,
};

const notice = (overrides: Partial<LifecycleNotice>): LifecycleNotice => ({
	event: ISSUE_REOPENED,
	id: "01982721-5e00-7000-8000-000000000001",
	issue: { ...ISSUE, status: "active" },
	fingerprint: "fingerprint",
	at: at("2026-07-21T12:06:00Z"),
	...overrides,
});

describe("the internal events (PostHog's `produce_issue_lifecycle_internal_event`)", () => {
	const exception = {
		properties: { $exception_list: [{ type: "TypeError", value: "boom" }] },
		occurredAt: at("2026-07-21T12:05:00Z"),
	};

	it("test_created_internal_event_preserves_raw_status", () => {
		const event = lifecycleInternalEvent(
			notice({ event: ISSUE_CREATED, issue: { ...ISSUE, status: "active", severity: "critical" } }),
			exception,
		);
		expect(event.event).toBe("$error_tracking_issue_created");
		expect(event.properties.status).toBe("active");
		expect(event.properties.severity).toBe("critical");
	});

	it("a reopened issue: its fields, its labelled status, and the exception's properties (test_oversized_…'s first event)", () => {
		const event = lifecycleInternalEvent(notice({}), exception);
		// Plovent's own, beside PostHog's: for alerts an agent may act on (API.md §5.22).
		const {
			issue_id,
			first_party,
			top_frames,
			release,
			occurrence,
			server_occurrences,
			...posthogs
		} = event.properties;
		expect({ ...event, properties: posthogs }).toEqual({
			event: "$error_tracking_issue_reopened",
			uuid: "01982721-5e00-7000-8000-000000000001",
			distinct_id: ISSUE.id,
			timestamp: "2026-07-21T12:06:00.000Z",
			properties: {
				name: "TypeError",
				description: "Something failed",
				issue_description: "Something failed",
				first_seen: "2026-07-21T12:00:00.000Z",
				severity: "high",
				fingerprint: "fingerprint",
				exception_timestamp: "2026-07-21T12:05:00.000Z",
				exception_props: exception.properties,
				status: "Active",
			},
		});
		expect({ issue_id, first_party, top_frames, release, occurrence, server_occurrences }).toEqual({
			issue_id: ISSUE.id,
			first_party: false,
			top_frames: [],
			release: null,
			occurrence: { session_id: null, distinct_id: null, ray_id: null, trace_id: null },
			server_occurrences: [],
		});
	});

	it("test_oversized_internal_event_retries_without_exception_properties: past what a Queue message holds, the exception's properties go", () => {
		const big = { ...exception, properties: { blob: "x".repeat(MAX_LIFECYCLE_EVENT_BYTES) } };
		const event = lifecycleInternalEvent(notice({}), big);
		expect(event.properties).not.toHaveProperty("exception_props");
		expect(event.properties.message_was_too_large).toBe(true);
		expect(event.properties.name).toBe("TypeError");
	});

	it("test_internal_event_reraises_non_size_kafka_errors' spike: no status, and the time it was seen", () => {
		const event = lifecycleInternalEvent(
			notice({
				event: ISSUE_SPIKING,
				detected_at: at("2026-07-21T12:30:00Z"),
				computed_baseline: 2,
				current_bucket_value: 40,
			}),
			exception,
		);
		expect(event.event).toBe("$error_tracking_issue_spiking");
		expect(event.properties).not.toHaveProperty("status");
		expect(event.properties.severity).toBe("high");
		expect(event.properties.exception_timestamp).toBe("2026-07-21T12:30:00.000Z");
		expect(event.properties.computed_baseline).toBe(2);
		expect(event.properties.current_bucket_value).toBe(40);
	});

	it("a reopen a person made: the issue's fields and a fingerprint, no exception", () => {
		const event = manualReopenEvent(
			{ ...ISSUE, status: "active" },
			"fingerprint",
			"01982721-5e00-7000-8000-000000000009",
			at("2026-07-22T09:00:00Z"),
		);
		expect(event.event).toBe("$error_tracking_issue_reopened");
		expect(event.distinct_id).toBe(ISSUE.id);
		const { issue_id, first_party, reopened_by, ...posthogs } = event.properties;
		expect(posthogs).toEqual({
			name: "TypeError",
			description: "Something failed",
			issue_description: "Something failed",
			first_seen: "2026-07-21T12:00:00.000Z",
			severity: "high",
			status: "Active",
			fingerprint: "fingerprint",
		});
		// Plovent's: no exception to judge, and a person's reopening is no agent's to act on.
		expect({ issue_id, first_party, reopened_by }).toEqual({
			issue_id: ISSUE.id,
			first_party: false,
			reopened_by: "person",
		});
	});
});

const item = (fingerprint: string, n = 0, occurrence?: LinkItem["occurrence"]): LinkItem => ({
	fingerprint,
	newIssueId: `0198272${n}-5e00-7000-8000-00000000000${n}`,
	name: `Error ${fingerprint}`,
	description: "boom",
	firstSeen: at("2026-07-21T12:00:00Z"),
	...(occurrence ? { occurrence } : {}),
});

const NOW = at("2026-07-21T12:02:00Z");

describe("the issues store, as it links a batch", () => {
	it("says an issue was made once, by the item that made it", async () => {
		const store = memoryIssueStore();
		const outcomes = await store.link([item("a", 1), item("a", 1), item("b", 2)], NOW);
		expect(outcomes.map((o) => o.notices?.map((n) => n.event) ?? [])).toEqual([
			[ISSUE_CREATED],
			[],
			[ISSUE_CREATED],
		]);
		expect(outcomes[0]?.created).toBe(true);
		expect(outcomes[1]?.created).toBeUndefined();
		const again = await store.link([item("a", 1)], NOW + 1000);
		expect(again[0]?.notices).toBeUndefined();
	});

	it("says a resolved issue was reopened, once, and nothing of a suppressed one", async () => {
		const store = memoryIssueStore();
		const [made] = await store.link([item("a", 1), item("b", 2)], NOW);
		await store.setStatus([made?.issueId as string], "resolved");
		const [, second] = await store.link([item("b", 2), item("b", 2)], NOW);
		expect(second?.notices).toBeUndefined();
		const outcomes = await store.link([item("a", 1), item("a", 1)], NOW + 1000);
		expect(outcomes[0]?.reopened).toBe(true);
		expect(outcomes[0]?.notices?.map((n) => [n.event, n.issue.status])).toEqual([
			[ISSUE_REOPENED, "active"],
		]);
		expect(outcomes[1]?.notices).toBeUndefined();
		await store.setStatus([made?.issueId as string], "suppressed");
		const [suppressed] = await store.link([item("a", 1)], NOW + 2000);
		expect(suppressed).toEqual({ issueId: made?.issueId, suppressed: true });
	});

	it("holds issue-created notices to the project's budget an hour", async () => {
		const store = memoryIssueStore({ createdPerHour: 2 });
		const outcomes = await store.link([item("a", 1), item("b", 2), item("c", 3)], NOW);
		expect(outcomes.map((o) => o.created)).toEqual([true, true, true]);
		expect(outcomes.map((o) => o.notices?.length ?? 0)).toEqual([1, 1, 0]);
		// Half an hour on, one more.
		const later = await store.link([item("d", 4), item("e", 5)], NOW + 1_800_000);
		expect(later.map((o) => o.notices?.length ?? 0)).toEqual([1, 0]);
		// And reopens are never charged.
		const reopening = memoryIssueStore({ createdPerHour: 1 });
		const [first] = await reopening.link([item("a", 1)], NOW);
		await reopening.setStatus([first?.issueId as string], "resolved");
		const [back] = await reopening.link([item("a", 1)], NOW);
		expect(back?.notices?.map((n) => n.event)).toEqual([ISSUE_REOPENED]);
	});

	it("says an issue is spiking, on its first item, once in its snooze, and keeps the spike", async () => {
		const store = memoryIssueStore();
		await store.updateSpikeConfig({ threshold: 5, multiplier: 2, snooze_duration_minutes: 10 });
		// An hour of history: two exceptions every five minutes.
		for (let i = 11; i >= 1; i--) {
			await store.link([item("a", 1), item("a", 1)], NOW - i * 300_000);
		}
		const batch = Array.from({ length: 6 }, () => item("a", 1));
		const outcomes = await store.link(batch, NOW);
		expect(outcomes[0]?.notices?.map((n) => n.event)).toEqual([ISSUE_SPIKING]);
		const spike = outcomes[0]?.notices?.[0];
		expect(spike?.computed_baseline).toBe(2);
		expect(spike?.current_bucket_value).toBe(6);
		expect(outcomes.slice(1).every((o) => o.notices === undefined)).toBe(true);
		// Still spiking a minute on: snoozed.
		const snoozed = await store.link(batch, NOW + 60_000);
		expect(snoozed[0]?.notices).toBeUndefined();
		const kept = await store.spikeEvents({ limit: 10, offset: 0 });
		expect(kept.count).toBe(1);
		expect(kept.results[0]).toMatchObject({
			issue_id: outcomes[0]?.issueId,
			detected_at: NOW,
			computed_baseline: 2,
			current_bucket_value: 6,
		});
	});

	it("says nothing of a spike below the threshold, PostHog's 500 by default", async () => {
		const store = memoryIssueStore();
		const outcomes = await store.link(
			Array.from({ length: 50 }, () => item("a", 1)),
			NOW,
		);
		expect(outcomes.flatMap((o) => o.notices ?? []).map((n) => n.event)).toEqual([ISSUE_CREATED]);
		expect(await store.spikeConfig()).toEqual({
			multiplier: 10,
			threshold: 500,
			snooze_duration_minutes: 10,
		});
	});

	it("counts each issue's last hour as exceptions arrive, and keeps its latest occurrence", async () => {
		const store = memoryIssueStore();
		const [made] = await store.link(
			[item("a", 1, { session_id: "s1", distinct_id: "visitor" }), item("a", 1)],
			NOW - 600_000,
		);
		await store.link([item("a", 1, { session_id: "s2", ray_id: "8f2a" })], NOW);
		const id = made?.issueId as string;
		const live = await store.live([id, "no-such-issue"], NOW);
		expect(live[id]).toMatchObject({
			last_5_minutes: 1,
			last_hour: 3,
			last_seen: NOW,
			activity: { session_id: "s2", distinct_id: null, ray_id: "8f2a" },
		});
		expect(live["no-such-issue"]).toEqual({
			last_5_minutes: 0,
			last_hour: 0,
			last_seen: null,
			activity: null,
		});
		// An hour on, the buckets have gone, and the occurrence stays.
		const later = await store.live([id], NOW + 3_600_000);
		expect(later[id]).toMatchObject({ last_hour: 0, last_seen: NOW });
	});
});
