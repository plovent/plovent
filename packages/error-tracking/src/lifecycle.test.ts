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
	CREATED_NOTICES_PER_HOUR,
	DEFAULT_SPIKE_DETECTION_CONFIG,
	ISSUE_CREATED,
	ISSUE_REOPENED,
	ISSUE_SPIKING,
	ISSUE_THRESHOLD,
	lifecycleInternalEvent,
	type LifecycleNotice,
	manualReopenEvent,
	MAX_LIFECYCLE_EVENT_BYTES,
	NEW_ISSUES_PER_HOUR,
	spikingIssues,
	THRESHOLD_NOTICES_PER_HOUR,
} from "./lifecycle.ts";
import { REST_DESCRIPTION, REST_FINGERPRINT, REST_NAME } from "./overlimit.ts";
import type { LinkItem } from "./process.ts";
import { lifecycleOptionsOf, memoryIssueStore } from "./store.ts";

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

/** A new issue's id of its own, as each exception's is. */
const idOf = (n: number) => `0198272a-5e00-7000-8000-${String(n).padStart(12, "0")}`;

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

	it("holds threshold notices to a budget of their own an hour, a refused window not said again", async () => {
		const store = memoryIssueStore({ thresholdPerHour: 2 });
		await store.updateThresholdConfig({ occurrences: 2, visitors: 1, window_minutes: 60 });
		const twice = (fingerprint: string, n: number) => [
			item(fingerprint, n, { distinct_id: "v" }),
			item(fingerprint, n, { distinct_id: "v" }),
		];
		const said = (outcomes: Awaited<ReturnType<typeof store.link>>) =>
			outcomes.map((o) => o.notices?.map((n) => n.event) ?? []);
		// Three issues reach their threshold in one batch: the first two are said.
		expect(
			said(await store.link([...twice("a", 1), ...twice("b", 2), ...twice("c", 3)], NOW)),
		).toEqual([
			[ISSUE_CREATED],
			[ISSUE_THRESHOLD],
			[ISSUE_CREATED],
			[ISSUE_THRESHOLD],
			[ISSUE_CREATED],
			[],
		]);
		// The window the budget refused is not said later, as an issue-created notice it refuses is not.
		expect(said(await store.link(twice("c", 3), NOW + 1_800_000))).toEqual([[], []]);
		// Half an hour on the bucket has earned one: the next issue to reach its threshold says so.
		expect(said(await store.link([...twice("d", 4), ...twice("e", 5)], NOW + 1_800_000))).toEqual([
			[ISSUE_CREATED],
			[ISSUE_THRESHOLD],
			[ISSUE_CREATED],
			[],
		]);
		// Its own bucket: the issue-created notices above were never held by it, nor it by theirs.
		const both = memoryIssueStore({ createdPerHour: 1, thresholdPerHour: 1 });
		await both.updateThresholdConfig({ occurrences: 2, visitors: 1, window_minutes: 60 });
		expect(said(await both.link([...twice("a", 1), ...twice("b", 2)], NOW))).toEqual([
			[ISSUE_CREATED],
			[ISSUE_THRESHOLD],
			[],
			[],
		]);
		// And none counted at 0 or less.
		const unheld = memoryIssueStore({ thresholdPerHour: 0 });
		await unheld.updateThresholdConfig({ occurrences: 2, visitors: 1, window_minutes: 60 });
		const all = await unheld.link(
			Array.from({ length: 6 }, (_, n) => twice(`f${n}`, n)).flat(),
			NOW,
		);
		expect(said(all).filter((events) => events.includes(ISSUE_THRESHOLD))).toHaveLength(6);
	});

	it("holds new issues to the project's hour: past it an exception takes its kind's issue, then the rest's", async () => {
		// Four an hour: three of fingerprints' own, and a kind; three issue-created notices an hour.
		const store = memoryIssueStore({ issuesPerHour: 4, createdPerHour: 3 });
		const order = (fingerprint: string, n: number, message: string): LinkItem => ({
			...item(fingerprint, n),
			name: "Error",
			description: message,
			eventId: `event-${fingerprint}`,
		});
		const batch = [
			item("a", 1),
			item("b", 2),
			item("c", 3),
			order("d", 4, "Order ab3xK9 failed"),
			order("e", 5, "Order zQ81mT failed"),
			order("f", 6, "Payment qw8Zx declined"),
			item("a", 1),
		];
		const outcomes = await store.link(batch, NOW);
		// Three issues of their own; the fourth fingerprint's kind takes the kinds' one token,
		// the fifth is of that kind, and the sixth, another kind with none left, is the rest's.
		expect(outcomes.map((o) => o.created ?? false)).toEqual([
			true,
			true,
			true,
			true,
			false,
			true,
			false,
		]);
		const [a, , , kind, same, rest, again] = outcomes.map((o) => o.issueId);
		expect(same).toBe(kind);
		expect(again).toBe(a);
		expect(new Set(outcomes.map((o) => o.issueId)).size).toBe(5);
		expect(await store.getIssue(kind as string)).toMatchObject({
			name: "Error",
			description: "Order * failed",
			severity: null,
		});
		expect(await store.getIssue(rest as string)).toMatchObject({
			name: REST_NAME,
			description: REST_DESCRIPTION,
		});
		// No fingerprint of theirs is kept: each is asked for again once the hour has a token.
		expect(await store.issueOfFingerprint("d")).toBeNull();
		expect(await store.issueOfFingerprint("f")).toBeNull();
		expect(await store.issueOfFingerprint(REST_FINGERPRINT)).toBe(rest);
		// The budget of issue-created notices is spent on the first three: the kind's is refused
		// as any is, and the rest's is said all the same, which is how the project hears.
		expect(outcomes.map((o) => o.notices?.map((n) => n.event) ?? [])).toEqual([
			[ISSUE_CREATED],
			[ISSUE_CREATED],
			[ISSUE_CREATED],
			[],
			[],
			[ISSUE_CREATED],
			[],
		]);
		expect(outcomes[5]?.notices?.[0]?.issue.name).toBe(REST_NAME);

		// Later in the hour: a known fingerprint is linked as ever, a new one of a known kind
		// goes to its kind, and any other to the rest, which is made once.
		const later = await store.link(
			[item("b", 2), order("g", 7, "Order mN4pQ2 failed"), order("h", 8, "Refund x7Yz late")],
			NOW + 60_000,
		);
		expect(later.map((o) => [o.issueId, o.created ?? false])).toEqual([
			[outcomes[1]?.issueId, false],
			[kind, false],
			[rest, false],
		]);
		expect((await store.listIssues()).length).toBe(5);

		// Suppressed, the rest's issue still drops nothing: an exception past the limit is stored.
		await store.setStatus([rest as string], "suppressed");
		expect(await store.link([order("i", 9, "Refund k2Lm late")], NOW + 120_000)).toEqual([
			{ issueId: rest, suppressed: false },
		]);
		await store.setStatus([rest as string], "active");

		// An hour on its bucket is full again: a fingerprint past it before has its own issue now.
		const [own] = await store.link(
			[{ ...order("d", 4, "Order ab3xK9 failed"), newIssueId: idOf(40) }],
			NOW + 3_600_000,
		);
		expect(own?.created).toBe(true);
		expect(own?.issueId).not.toBe(kind);
		expect(await store.issueOfFingerprint("d")).toBe(own?.issueId);

		// None counted at 0 or less.
		const unheld = memoryIssueStore({ issuesPerHour: 0 });
		const many = await unheld.link(
			Array.from({ length: 1_200 }, (_, n) => ({ ...item(`n${n}`), newIssueId: idOf(n) })),
			NOW,
		);
		expect(many.every((o) => o.created === true)).toBe(true);
	});

	it("is a rate and no more: an issue of each token as it is earned, for as long as new fingerprints come", async () => {
		// Two a minute: 105 an hour of fingerprints' own, one and three quarters a minute; 15 of kinds.
		const store = memoryIssueStore({ issuesPerHour: 120, createdPerHour: 0 });
		const order = (n: number): LinkItem => ({
			...item(`order-${n}`),
			newIssueId: idOf(n),
			name: "Error",
			description: `Order ab${n}xK failed`,
		});
		const minutes = (n: number) => NOW + n * 60_000;
		const first = await store.link(
			Array.from({ length: 106 }, (_, n) => order(n)),
			NOW,
		);
		// A hundred and five of their own, and the last one's kind.
		expect(first.filter((o) => o.created).length).toBe(106);
		const kind = first[105]?.issueId as string;
		expect(await store.getIssue(kind)).toMatchObject({ description: "Order * failed" });

		// Five minutes on the bucket has earned eight and three quarters: a new fingerprint has its
		// issue, and so has the one refused, seen again.
		const eased = await store.link([order(200), order(105)], minutes(5));
		expect(eased.map((o) => o.created)).toEqual([true, true]);
		expect(await store.issueOfFingerprint("order-105")).toBe(eased[1]?.issueId);

		// A storm: ten new fingerprints a minute, two hours long. Nothing holds it but the bucket:
		// what it held and earns in its first hour, eight and a half and 105, and 105 in its second,
		// an issue each; every other exception is its kind's.
		const made = [0, 0];
		let joined = 0;
		for (let n = 0; n < 1_200; n++) {
			const [outcome] = await store.link([order(1_000 + n)], minutes(6) + n * 6_000);
			if (outcome?.created) made[n < 600 ? 0 : 1] = (made[n < 600 ? 0 : 1] ?? 0) + 1;
			else if (outcome?.issueId === kind) joined++;
		}
		expect(made[0]).toBeGreaterThanOrEqual(112);
		expect(made[0]).toBeLessThanOrEqual(114);
		expect(made[1]).toBeGreaterThanOrEqual(104);
		expect(made[1]).toBeLessThanOrEqual(106);
		expect(joined).toBe(1_200 - (made[0] ?? 0) - (made[1] ?? 0));
		// And a minute after its last a new fingerprint has its issue: the bucket has earned one.
		const [after] = await store.link([order(5_000)], minutes(6 + 120 + 1));
		expect(after?.created).toBe(true);
	});

	it("makes kinds of a bucket of their own, an eighth of the hour: neither they nor fingerprints' own issues spend the other's", async () => {
		// A hundred and five an hour of fingerprints' own, fifteen of kinds.
		const store = memoryIssueStore({ issuesPerHour: 120, createdPerHour: 0 });
		const minutes = (n: number) => NOW + n * 60_000;
		// Ids that read as words: each message is a kind of its own.
		const word = (n: number) =>
			Array.from(String(n), (digit) => "abcdefghij"[Number(digit)]).join("");
		const each = (n: number): LinkItem => ({
			...item(`each-${n}`),
			newIssueId: idOf(n),
			name: "Error",
			description: `Tenant ${word(n)} over quota`,
		});
		const first = await store.link(
			Array.from({ length: 300 }, (_, n) => each(n)),
			NOW,
		);
		// A hundred and five of their own, fifteen kinds, and the rest's one, which takes the other
		// hundred and eighty.
		expect(first.filter((o) => o.created).length).toBe(121);
		const rest = await store.issueOfFingerprint(REST_FINGERPRINT);
		expect(first.filter((o) => o.issueId === rest).length).toBe(180);
		// Ten minutes on each bucket has earned its own: seventeen issues, two kinds, the rest's
		// eleven.
		const later = await store.link(
			Array.from({ length: 30 }, (_, n) => each(1_000 + n)),
			minutes(10),
		);
		expect(later.filter((o) => o.created).length).toBe(19);
		expect(later.filter((o) => o.issueId === rest).length).toBe(11);

		// A little past the limit, six hours long, every refused fingerprint a kind of its own: 132
		// new an hour. Fingerprints' own issues are made of every token of theirs, 105 an hour,
		// whatever kinds are made beside them, fifteen an hour of theirs.
		const steady = { own: 0, kinds: 0, rest: 0 };
		for (let n = 0; n < 792; n++) {
			const at = minutes(10) + Math.floor(((n + 1) * 3_600_000) / 132);
			const [outcome] = await store.link([each(2_000 + n)], at);
			if (outcome?.issueId === rest) steady.rest++;
			else if ((await store.issueOfFingerprint(`each-${2_000 + n}`)) === outcome?.issueId) {
				steady.own++;
			} else steady.kinds++;
		}
		expect(steady.own).toBeGreaterThanOrEqual(629);
		expect(steady.own).toBeLessThanOrEqual(631);
		expect(steady.kinds).toBeGreaterThanOrEqual(89);
		expect(steady.kinds).toBeLessThanOrEqual(91);
		expect(steady.rest).toBe(792 - steady.own - steady.kinds);
	});

	it("makes a thousand new issues an hour unless told, an eighth of them kinds", async () => {
		expect([CREATED_NOTICES_PER_HOUR, THRESHOLD_NOTICES_PER_HOUR, NEW_ISSUES_PER_HOUR]).toEqual([
			1000, 1000, 1000,
		]);
		const store = memoryIssueStore({ createdPerHour: 0 });
		const outcomes = await store.link(
			Array.from({ length: 1_100 }, (_, n) => ({
				...item(`n${n}`),
				newIssueId: idOf(n),
				name: "Error",
				description: `Order ab${n}xK failed`,
			})),
			NOW,
		);
		// 875 of their own; the next is their kind's, which every one after it joins.
		expect(outcomes.filter((o) => o.created).length).toBe(876);
		expect(new Set(outcomes.slice(875).map((o) => o.issueId)).size).toBe(1);
		expect((await store.listIssues()).length).toBe(876);
		// What the deployment sets, each by its own variable; anything else is the default.
		expect(
			lifecycleOptionsOf({
				ERROR_TRACKING_NOTIFICATIONS_PER_HOUR: "50",
				ERROR_TRACKING_THRESHOLD_NOTIFICATIONS_PER_HOUR: "60",
				ERROR_TRACKING_NEW_ISSUES_PER_HOUR: "0",
			}),
		).toEqual({ createdPerHour: 50, thresholdPerHour: 60, issuesPerHour: 0 });
		expect(lifecycleOptionsOf({ ERROR_TRACKING_NEW_ISSUES_PER_HOUR: " " })).toEqual({});
		expect(lifecycleOptionsOf(undefined)).toEqual({});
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
