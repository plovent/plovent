// The issues object's lifecycle on Durable Object SQLite in workerd, held to
// what its Node tests hold it to in memory (`@plovent/error-tracking`'s
// lifecycle.test.ts and agentalerts.test.ts): issue-created notices within
// the project's hourly budget, reopenings, spikes found in five-minute
// buckets and kept, thresholds reached once a window, and each issue's
// counts as exceptions arrive; and ingest's exceptions processor handing
// back the internal events they set off (API.md §5.22).

import {
	exceptionProcessor,
	ISSUE_CREATED,
	ISSUE_REOPENED,
	ISSUE_SPIKING,
	ISSUE_THRESHOLD,
	type LinkItem,
	objectIssueStore,
	uuidV7,
} from "@plovent/error-tracking";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const project = () => `lifecycle${Math.random()}`;
const NOW = Date.parse("2026-10-09T12:00:00Z");

const item = (fingerprint: string, occurrence?: LinkItem["occurrence"]): LinkItem => ({
	fingerprint,
	newIssueId: uuidV7(NOW),
	name: `Error ${fingerprint}`,
	description: "boom",
	firstSeen: NOW,
	...(occurrence ? { occurrence } : {}),
});

const events = (outcomes: Array<{ notices?: Array<{ event: string }> }>) =>
	outcomes.map((one) => one.notices?.map((notice) => notice.event) ?? []);

describe("IssuesDO, as it links a batch", () => {
	it("says an issue was made once and reopened once, and nothing of a suppressed one", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		const made = await store.link([item("a"), item("a"), item("b")], NOW);
		expect(events(made)).toEqual([[ISSUE_CREATED], [], [ISSUE_CREATED]]);
		expect(events(await store.link([item("a")], NOW + 1000))).toEqual([[]]);
		const id = made[0]?.issueId as string;
		await store.setStatus([id], "resolved");
		const back = await store.link([item("a"), item("a")], NOW + 2000);
		expect(events(back)).toEqual([[ISSUE_REOPENED], []]);
		expect(back[0]?.notices?.[0]?.issue.status).toBe("active");
		await store.setStatus([id], "suppressed");
		expect(await store.link([item("a")], NOW + 3000)).toEqual([{ issueId: id, suppressed: true }]);
	});

	it("holds issue-created notices to the project's budget an hour, and never charges a reopen", async () => {
		const store = objectIssueStore(env.LIMITED_ISSUES, project());
		const first = await store.link([item("a"), item("b"), item("c")], NOW);
		expect(first.map((one) => one.created)).toEqual([true, true, true]);
		expect(events(first)).toEqual([[ISSUE_CREATED], [ISSUE_CREATED], []]);
		await store.setStatus([first[0]?.issueId as string], "resolved");
		expect(events(await store.link([item("a")], NOW + 1000))).toEqual([[ISSUE_REOPENED]]);
		// Half an hour on, one more.
		const later = await store.link([item("d"), item("e")], NOW + 1_800_000);
		expect(events(later)).toEqual([[ISSUE_CREATED], []]);
	});

	it("finds a spike in five-minute buckets, snoozes it, and keeps it", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		expect(await store.spikeConfig()).toEqual({
			multiplier: 10,
			threshold: 500,
			snooze_duration_minutes: 10,
		});
		await store.updateSpikeConfig({ threshold: 5, multiplier: 2 });
		// An hour of history: two exceptions every five minutes.
		for (let i = 11; i >= 1; i--) await store.link([item("a"), item("a")], NOW - i * 300_000);
		const batch = Array.from({ length: 6 }, () => item("a"));
		const spiking = await store.link(batch, NOW);
		expect(events(spiking)).toEqual([[ISSUE_SPIKING], [], [], [], [], []]);
		expect(spiking[0]?.notices?.[0]).toMatchObject({
			computed_baseline: 2,
			current_bucket_value: 6,
		});
		expect(events(await store.link(batch, NOW + 60_000))[0]).toEqual([]);
		const kept = await store.spikeEvents({ limit: 10, offset: 0 });
		expect(kept.count).toBe(1);
		expect(kept.results[0]).toMatchObject({
			issue_id: spiking[0]?.issueId,
			issue_name: "Error a",
			detected_at: NOW,
			computed_baseline: 2,
			current_bucket_value: 6,
		});
	});

	it("says an issue reached its threshold once a window, from enough visitors, kept as set", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		expect(await store.thresholdConfig()).toEqual({
			enabled: true,
			occurrences: 5,
			visitors: 3,
			window_minutes: 60,
		});
		const from = (visitor: string) =>
			item("a", { distinct_id: visitor, session_id: `s-${visitor}` });
		const threshold = (outcomes: Array<{ notices?: Array<{ event: string }> }>) =>
			outcomes.flatMap((one, index) =>
				(one.notices ?? []).some((notice) => notice.event === ISSUE_THRESHOLD) ? [index] : [],
			);
		// One visitor's twenty: nothing.
		expect(
			threshold(
				await store.link(
					Array.from({ length: 20 }, () => from("ada")),
					NOW,
				),
			),
		).toEqual([]);
		// Two more visitors: the third's reaches it.
		const reached = await store.link([from("bo"), from("cy"), from("dee")], NOW + 60_000);
		expect(threshold(reached)).toEqual([1]);
		expect(reached[1]?.notices?.find((notice) => notice.event === ISSUE_THRESHOLD)).toMatchObject({
			occurrences: 22,
			visitors: 3,
			window_minutes: 60,
			occurrence: { distinct_id: "cy", session_id: "s-cy" },
		});
		expect(threshold(await store.link([from("eve"), from("fay")], NOW + 120_000))).toEqual([]);
		// An hour after the window began, another, which reaches it again.
		const next = await store.link(["g1", "g2", "g3", "g4", "g5"].map(from), NOW + 3_600_000);
		expect(threshold(next)).toEqual([4]);
		// Set otherwise, and kept so in the object.
		await store.updateThresholdConfig({ enabled: false });
		expect(await objectIssueStore(env.ISSUES, "unused").thresholdConfig()).toMatchObject({
			enabled: true,
		});
		expect(
			threshold(await store.link(["h1", "h2", "h3", "h4", "h5"].map(from), NOW + 7_300_000)),
		).toEqual([]);
		expect((await store.thresholdConfig()).enabled).toBe(false);
	});

	it("counts each issue's last hour as exceptions arrive, past a bound statement's ids", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		const [made] = await store.link(
			[item("a", { session_id: "s1", distinct_id: "visitor" }), item("a")],
			NOW - 600_000,
		);
		await store.link([item("a", { session_id: "s2", ray_id: "8f2a3b4c5d6e7f80-AMS" })], NOW);
		const id = made?.issueId as string;
		// More ids than one statement binds.
		const others = Array.from({ length: 150 }, (_, n) => `no-such-issue-${n}`);
		const live = await store.live([...others, id], NOW);
		expect(live[id]).toMatchObject({
			last_5_minutes: 1,
			last_hour: 3,
			last_seen: NOW,
			activity: { session_id: "s2", distinct_id: null, ray_id: "8f2a3b4c5d6e7f80-AMS" },
		});
		expect(live["no-such-issue-149"]).toEqual({
			last_5_minutes: 0,
			last_hour: 0,
			last_seen: null,
			activity: null,
		});
		expect((await store.live([id], NOW + 3_600_000))[id]).toMatchObject({
			last_hour: 0,
			last_seen: NOW,
		});
	});
});

describe("ingest's exceptions processor", () => {
	const exception = (type: string) => ({
		$exception_list: [{ type, value: "boom", mechanism: { handled: false } }],
		$session_id: "0199a1b2-0000-7000-8000-0000000000aa",
		$cf_ray: "8f2a3b4c5d6e7f80-AMS",
	});

	it("hands back each issue made as `$error_tracking_issue_created`, within the budget", async () => {
		const name = project();
		const processor = exceptionProcessor({
			issues: (to) => objectIssueStore(env.LIMITED_ISSUES, to),
			now: () => NOW,
		});
		const outcomes = await processor.process(
			name,
			["TypeError", "RangeError", "SyntaxError"].map((type) => ({
				uuid: crypto.randomUUID(),
				timestamp: NOW,
				properties: exception(type),
				distinct_id: "visitor-1",
			})),
		);
		const told = outcomes.flatMap((one) => (one.kind === "dropped" ? [] : (one.lifecycle ?? [])));
		expect(told.map((one) => one.event)).toEqual([ISSUE_CREATED, ISSUE_CREATED]);
		const [first] = told;
		expect(first).toMatchObject({
			timestamp: new Date(NOW).toISOString(),
			properties: {
				name: "TypeError",
				description: "boom",
				status: "active",
				exception_props: { $cf_ray: "8f2a3b4c5d6e7f80-AMS" },
			},
		});
		const issue = await objectIssueStore(env.LIMITED_ISSUES, name).getIssue(
			first?.distinct_id as string,
		);
		expect(issue?.name).toBe("TypeError");
		const live = await objectIssueStore(env.LIMITED_ISSUES, name).live([issue?.id as string], NOW);
		expect(live[issue?.id as string]?.activity).toMatchObject({
			session_id: "0199a1b2-0000-7000-8000-0000000000aa",
			distinct_id: "visitor-1",
			ray_id: "8f2a3b4c5d6e7f80-AMS",
		});
	});
});
