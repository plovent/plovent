/**
 * A project's issues across its shards (`sharded.ts`), in memory: a batch's
 * links reach the shards their fingerprints live in; merges, splits, rules,
 * suppression and the issue-created budget hold across shards; and the
 * same batches, linked across shards and in one object (`memoryIssueStore`),
 * say the same things of the same issues.
 */

import type { FilterNode } from "@plovent/query";
import { describe, expect, it, vi } from "vitest";
import type { Diagnosis } from "./diagnosis.ts";
import { uuidV7 } from "./exceptions.ts";
import {
	ISSUE_CREATED,
	ISSUE_REOPENED,
	ISSUE_SPIKING,
	ISSUE_THRESHOLD,
	type LifecycleInternalEvent,
	type LifecycleNotice,
	lifecycleInternalEvent,
} from "./lifecycle.ts";
import { drainOutbox, NOTICE_GRACE_MS, NOTICE_KEPT_MS } from "./outbox.ts";
import type { LinkItem, LinkOutcome } from "./process.ts";
import { exceptionProcessor } from "./processor.ts";
import { memoryShardedIssueStore, UNSETTLED_CREATED_AN_HOUR } from "./sharded.ts";
import { issueIdIn, shardName, shardOf, slotOfFingerprint, slotOfIssue } from "./shards.ts";
import { type IssueStore, memoryIssueStore } from "./store.ts";

const NOW = Date.parse("2026-11-01T12:00:00Z");
const SHARDS = 4;

const item = (fingerprint: string, occurrence?: LinkItem["occurrence"]): LinkItem => ({
	fingerprint,
	newIssueId: uuidV7(NOW),
	name: `Error ${fingerprint}`,
	description: "boom",
	firstSeen: NOW,
	...(occurrence ? { occurrence } : {}),
});

const events = (outcomes: LinkOutcome[]) =>
	outcomes.map((one) => one.notices?.map((notice) => notice.event) ?? []);

/** Fingerprints each in a shard of its own, of `SHARDS`. */
function apart(count: number): string[] {
	const found = new Map<number, string>();
	for (let n = 0; found.size < count; n++) {
		const fingerprint = `fp-${n}`;
		const slot = slotOfFingerprint(fingerprint, SHARDS);
		if (!found.has(slot)) found.set(slot, fingerprint);
	}
	return [...found.values()];
}

describe("where an issue lives", () => {
	it("names its shard in its id, which stays a UUIDv7 in the order it was made", () => {
		const id = uuidV7(NOW);
		for (let slot = 0; slot < 32; slot++) {
			const named = issueIdIn(id, slot, 32, () => uuidV7(NOW));
			expect(slotOfIssue(named, 32)).toBe(slot);
			expect(named.slice(0, 34)).toBe(id.slice(0, 34));
		}
		expect(slotOfIssue("not-an-issue", 32)).toBeNull();
		expect(
			slotOfIssue(
				issueIdIn("issue-1", 3, 32, () => id),
				32,
			),
		).toBe(3);
	});

	it("reads a shard's name back, and the project's object's as none", () => {
		expect(shardOf(shardName("p:1", 7, 32))).toEqual({ project: "p:1", shards: 32, slot: 7 });
		expect(shardOf("issues:p")).toBeNull();
		expect(shardOf("issue-shard:32:32:p")).toBeNull();
		expect(shardOf("issue-shard:3:1:p")).toBeNull();
	});
});

describe("a batch's links across shards", () => {
	it("reach the shard each fingerprint lives in, in one call a shard", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		const fingerprints = Array.from({ length: 40 }, (_, n) => `fingerprint-${n}`);
		const batch = [...fingerprints, ...fingerprints].map((one) => item(one));
		const outcomes = await store.link(batch, NOW);
		// Each fingerprint's first item made its issue, the second found it.
		expect(outcomes.slice(0, 40).every((one) => one.created)).toBe(true);
		expect(outcomes.slice(40).map((one) => one.issueId)).toEqual(
			outcomes.slice(0, 40).map((one) => one.issueId),
		);
		for (const [n, fingerprint] of fingerprints.entries()) {
			const slot = slotOfFingerprint(fingerprint, SHARDS);
			const issueId = outcomes[n]?.issueId as string;
			expect(slotOfIssue(issueId, SHARDS)).toBe(slot);
			for (const [other, shard] of store.shards.entries()) {
				expect(shard.issues.fingerprint(fingerprint)?.issue_id ?? null).toBe(
					other === slot ? issueId : null,
				);
			}
		}
		const used = new Set(fingerprints.map((one) => slotOfFingerprint(one, SHARDS)));
		expect(used.size).toBe(SHARDS);
		expect((await store.listIssues()).map((issue) => issue.id)).toEqual(
			outcomes
				.slice(0, 40)
				.map((one) => one.issueId)
				.sort()
				.reverse(),
		);
	});

	it("make one issue of a new fingerprint sent twice at once, and suppress and reopen it", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		const [first, second] = await Promise.all([
			store.link([item("a")], NOW),
			store.link([item("a")], NOW),
		]);
		expect(first?.[0]?.issueId).toBe(second?.[0]?.issueId);
		const id = first?.[0]?.issueId as string;
		await store.setStatus([id], "resolved");
		expect(events(await store.link([item("a"), item("a")], NOW + 1000))).toEqual([
			[ISSUE_REOPENED],
			[],
		]);
		await store.setStatus([id], "suppressed");
		expect(await store.link([item("a")], NOW + 2000)).toEqual([{ issueId: id, suppressed: true }]);
	});

	it("count an event once, however often a retry links it, for two hours", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		const sent = (eventId: string) => ({ ...item("retried"), eventId });
		const first = await store.link([sent("e1"), sent("e2")], NOW);
		expect(events(first)).toEqual([[ISSUE_CREATED], []]);
		const id = first[0]?.issueId as string;
		// The sink failed, dedupe let the events go, and the queue sent them again with a third.
		const again = await store.link([sent("e1"), sent("e2"), sent("e3")], NOW + 1000);
		expect(again.map((one) => one.issueId)).toEqual([id, id, id]);
		expect(events(again)).toEqual([[], [], []]);
		expect((await store.live([id], NOW + 1000))[id]).toMatchObject({ last_5_minutes: 3 });
		// Suppressed since: a retry's event is dropped as the issue is now.
		await store.setStatus([id], "suppressed");
		expect(await store.link([sent("e1")], NOW + 2000)).toEqual([{ issueId: id, suppressed: true }]);
		await store.setStatus([id], "active");
		// Two hours on, an id is forgotten: counted as any event sent then.
		await store.link([sent("e1")], NOW + 2 * 3_600_000 + 1000);
		expect((await store.live([id], NOW + 2 * 3_600_000 + 1000))[id]).toMatchObject({
			last_5_minutes: 1,
		});
	});

	it("leave a lost answer's retry to the runtime, a later link counting nothing twice", async () => {
		let lost = 0;
		const store = memoryShardedIssueStore({}, SHARDS, (calls) => ({
			...calls,
			// The link lands, and its answer is lost on the way back, once: past the runtime's own
			// retries, the batch fails, and the same event linked later counts once.
			link: async (items, now) => {
				const answer = await calls.link(items, now);
				if (lost++ === 0)
					throw Object.assign(new Error("Network connection lost."), { retryable: true });
				return answer;
			},
		}));
		const sent = (eventId: string) => ({ ...item("lost"), eventId });
		await expect(store.link([sent("e1")], NOW)).rejects.toThrow("Network connection lost.");
		expect(lost).toBe(1);
		const [outcome] = await store.link([sent("e1")], NOW);
		const id = outcome?.issueId as string;
		expect((await store.live([id], NOW))[id]).toMatchObject({ last_5_minutes: 1 });
	});

	it("hold issue-created notices to the project's budget, in the batch's order, across shards", async () => {
		const store = memoryShardedIssueStore({ createdPerHour: 2 }, SHARDS);
		const [a, b, c, d] = apart(4) as [string, string, string, string];
		const first = await store.link([item(c), item(a), item(b)], NOW);
		expect(first.map((one) => one.created)).toEqual([true, true, true]);
		expect(events(first)).toEqual([[ISSUE_CREATED], [ISSUE_CREATED], []]);
		// Spent: the isolate does not ask again before the next token, and says nothing of it.
		expect(events(await store.link([item(d)], NOW + 1000))).toEqual([[]]);
		// Half an hour on, one more.
		expect(events(await store.link([item(`${d}-later`)], NOW + 1_800_000))).toEqual([
			[ISSUE_CREATED],
		]);
	});
});

describe("an issue's notices, kept in its shard's outbox", () => {
	const kept = (store: ReturnType<typeof memoryShardedIssueStore>) =>
		store.shards.flatMap((shard, slot) =>
			[...shard.outbox.rows.values()].map((row) => ({ slot, row })),
		);

	it("until the Worker says them sent, and let go where the budget refuses them", async () => {
		const store = memoryShardedIssueStore({ createdPerHour: 1 }, SHARDS);
		const [a, b] = apart(2) as [string, string];
		const linked = await store.link([item(a), item(b)], NOW);
		expect(events(linked)).toEqual([[ISSUE_CREATED], []]);
		const notice = linked[0]?.notices?.[0] as LifecycleNotice;
		// The one said is kept where its id says, due a minute on; the refused one is let go.
		expect(kept(store)).toEqual([
			{
				slot: slotOfIssue(notice.id, SHARDS),
				row: expect.objectContaining({
					id: notice.id,
					attempts: 0,
					next_at: NOW + NOTICE_GRACE_MS,
				}),
			},
		]);
		await store.noticesDone([notice.id]);
		expect(kept(store)).toEqual([]);
	});

	it("said late by their shards where the project's budget could not be asked, never dropped", async () => {
		// The project's object does not answer: a deploy, a reset, an overload.
		let down = true;
		const store = memoryShardedIssueStore({}, SHARDS, undefined, (project) => ({
			...project,
			settleNotices: async (asks, now) => {
				if (down) throw new Error("the project's object did not answer");
				return project.settleNotices(asks, now);
			},
		}));
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		const [a, b] = apart(2) as [string, string];
		const linked = await store.link([item(a), item(b)], NOW);
		// Not said now: its budget was not charged.
		expect(linked.map((one) => one.created)).toEqual([true, true]);
		expect(events(linked)).toEqual([[], []]);
		// Nor let go: each waits in its shard's outbox, and is said a minute on.
		expect(kept(store)).toHaveLength(2);
		const sent: Array<{ event: string; properties: Record<string, unknown> }> = [];
		for (const shard of store.shards) {
			await drainOutbox(
				shard.outbox,
				async (event) => void sent.push(event),
				NOW + NOTICE_GRACE_MS,
			);
		}
		expect(sent.map((event) => event.event)).toEqual([ISSUE_CREATED, ISSUE_CREATED]);
		expect(sent[0]?.properties).toMatchObject({ delivered_late: true });
		expect(kept(store)).toEqual([]);

		// A storm of new issues met meanwhile is still held: so many an hour, the rest let go.
		const storm = Array.from({ length: UNSETTLED_CREATED_AN_HOUR + 20 }, (_, n) =>
			item(`storm-${n}`),
		);
		await store.link(storm, NOW + 1000);
		expect(kept(store)).toHaveLength(UNSETTLED_CREATED_AN_HOUR - 2);
		quiet.mockRestore();

		// Answering again, the budget is asked and charged as before.
		down = false;
		expect(events(await store.link([item("after")], NOW + 2000))).toEqual([[ISSUE_CREATED]]);
	});

	it("sent by their shard where no word came: as the notice says, or as the Worker made it", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		const [a, b] = apart(2) as [string, string];
		const linked = await store.link([item(a), item(b)], NOW);
		const [said, given] = linked.map((one) => one.notices?.[0] as LifecycleNotice) as [
			LifecycleNotice,
			LifecycleNotice,
		];
		// The Worker could not send the second: it gives back the event it made, exception and all.
		const made = lifecycleInternalEvent(given, {
			properties: { $exception_types: ["TypeError"] },
			occurredAt: NOW,
		});
		await store.noticesUnsent([made], NOW + 1000);
		const sent: Array<{ uuid: string; properties: Record<string, unknown> }> = [];
		const drain = async (now: number) => {
			for (const shard of store.shards) {
				await drainOutbox(shard.outbox, async (event) => void sent.push(event), now);
			}
		};
		await drain(NOW + 1000);
		expect(sent).toEqual([]);
		// Half a minute on, the one given back; a minute on, the one no word came of.
		await drain(NOW + 31_000);
		expect(sent.map((event) => event.uuid)).toEqual([given.id]);
		expect(sent[0]?.properties).toMatchObject({
			exception_props: { $exception_types: ["TypeError"] },
			delivered_late: true,
		});
		await drain(NOW + NOTICE_GRACE_MS);
		expect(sent.map((event) => event.uuid)).toEqual([given.id, said.id]);
		expect(sent[1]?.properties).toMatchObject({
			issue_id: said.issue.id,
			exception_props_lost: true,
			delivered_late: true,
		});
		expect(sent[1]?.properties).not.toHaveProperty("exception_props");
		expect(kept(store)).toEqual([]);
	});

	it("held for an exception the sink did not take: its retry answered with them again, else sent a minute on", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		const [a, b] = apart(2) as [string, string];
		const first = await store.link(
			[
				{ ...item(a), eventId: "exception-a" },
				{ ...item(b), eventId: "exception-b" },
			],
			NOW,
		);
		const made = first.map((one) =>
			lifecycleInternalEvent(one.notices?.[0] as LifecycleNotice, {
				properties: { $exception_types: ["TypeError"] },
				occurredAt: NOW,
			}),
		) as [LifecycleInternalEvent, LifecycleInternalEvent];
		// The sink took neither: the Worker holds what each set off for its retry.
		await store.noticesHeld(
			[
				{ exception: "exception-a", event: made[0] },
				{ exception: "exception-b", event: made[1] },
			],
			NOW + 1000,
		);
		// The first's retry comes: seen, so nothing is counted or said anew, but what it set off is given back.
		const retried = await store.link([{ ...item(a), eventId: "exception-a" }], NOW + 3000);
		expect(retried[0]).toMatchObject({ issueId: first[0]?.issueId, held: [made[0]] });
		expect(retried[0]?.notices).toBeUndefined();
		await store.noticesDone([made[0].uuid]);
		// The second's never does: its shard sends it as the Worker made it, a minute after it was held.
		const sent: LifecycleInternalEvent[] = [];
		for (const shard of store.shards) {
			await drainOutbox(
				shard.outbox,
				async (event) => void sent.push(event),
				NOW + 1000 + NOTICE_GRACE_MS,
			);
		}
		expect(sent.map((event) => event.uuid)).toEqual([made[1].uuid]);
		expect(sent[0]?.properties).toMatchObject({
			exception_props: { $exception_types: ["TypeError"] },
			delivered_late: true,
		});
		expect(kept(store)).toEqual([]);
	});

	it("tried again later where the queue refuses, and forgotten after a week", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		const [outcome] = await store.link([item("refused")], NOW);
		const notice = outcome?.notices?.[0] as LifecycleNotice;
		const { outbox } = store.shards[
			slotOfIssue(notice.id, SHARDS) as number
		] as (typeof store.shards)[number];
		const refuse = async () => {
			throw new Error("Queue send failed");
		};
		const first = await drainOutbox(outbox, refuse, NOW + NOTICE_GRACE_MS);
		expect(first).toMatchObject({ sent: 0, failed: 1 });
		expect(first.left).toMatchObject({ waiting: 1, next_at: NOW + NOTICE_GRACE_MS + 30_000 });
		const second = await drainOutbox(outbox, refuse, NOW + NOTICE_GRACE_MS + 30_000);
		expect(second.left).toMatchObject({ next_at: NOW + NOTICE_GRACE_MS + 90_000 });
		const gone = await drainOutbox(outbox, refuse, NOW + NOTICE_KEPT_MS + 1);
		expect(gone).toMatchObject({ expired: 1, failed: 0, left: null });
	});

	it("so the notice a retried link's lost answer took is still sent", async () => {
		let lost = 0;
		const store = memoryShardedIssueStore({}, SHARDS, (calls) => ({
			...calls,
			link: async (items, now) => {
				const answer = await calls.link(items, now);
				if (lost++ === 0)
					throw Object.assign(new Error("Network connection lost."), { retryable: true });
				return answer;
			},
		}));
		const again = { ...item("lost"), eventId: "e1" };
		await expect(store.link([again], NOW)).rejects.toThrow("Network connection lost.");
		const [outcome] = await store.link([again], NOW);
		// A later link saw the event, and said nothing: what the first set off is in its outbox.
		expect(outcome?.notices).toBeUndefined();
		expect(kept(store).map(({ row }) => row.notice.event)).toEqual([ISSUE_CREATED]);
	});
});

describe("merges and splits across shards", () => {
	it("move a source's fingerprints to the target's shard, where every link then goes", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		const [a, b, c] = apart(3) as [string, string, string];
		const made = await store.link([item(a), item(b), item(c)], NOW);
		const [into, from, other] = made.map((one) => one.issueId) as [string, string, string];
		expect(await store.mergeIssues(into, [from, "not-an-issue", into])).toBe("merged");
		expect(await store.getIssue(from)).toBeNull();
		expect((await store.fingerprints(into)).map((row) => [row.fingerprint, row.version])).toEqual(
			[
				[a, 0],
				[b, 1],
			].sort(([one], [other]) => (String(one) < String(other) ? -1 : 1)),
		);
		expect(await store.overrides()).toEqual([{ fingerprint: b, issue_id: into }]);
		// The fingerprint's own shard keeps where it went, and no issue of its own.
		const own = store.shards[slotOfFingerprint(b, SHARDS)];
		expect(own?.issues.fingerprint(b)).toBeNull();
		expect(own?.issues.route(b)).toBe(slotOfFingerprint(a, SHARDS));

		// This isolate learned where it went; another asks its own shard, which sends it on.
		for (const asking of [store, store.another()]) {
			const linked = await asking.link([item(b), item(c)], NOW + 1000);
			expect(linked.map((one) => [one.issueId, one.created ?? false])).toEqual([
				[into, false],
				[other, false],
			]);
			expect(await asking.issueOfFingerprint(b)).toBe(into);
		}
		expect(await store.mergeIssues(into, [from])).toBe("no_source_issues");
		expect(await store.mergeIssues(from, [into])).toBeNull();

		// Split out again: an issue of its own in the target's shard, which the fingerprint keeps.
		const [split] = (await store.splitIssue(into, [{ fingerprint: b, name: "B" }], NOW)) ?? [];
		expect(slotOfIssue(split as string, SHARDS)).toBe(slotOfFingerprint(a, SHARDS));
		expect((await store.link([item(b)], NOW + 2000))[0]?.issueId).toBe(split);
		expect((await store.overrides()).map((row) => row.issue_id)).toEqual([split]);

		// Merged on into a third shard, from an isolate that still thinks it is in the second.
		const stale = store.another();
		await stale.link([item(b)], NOW + 3000);
		expect(await store.mergeIssues(other, [into, split as string])).toBe("merged");
		const after = await stale.link([item(a), item(b), item(c)], NOW + 4000);
		expect(after.map((one) => one.issueId)).toEqual([other, other, other]);
		expect(after.some((one) => one.created)).toBe(false);
		expect((await store.listIssues()).map((issue) => issue.id)).toEqual([other]);
		expect((await store.fingerprints()).map((row) => row.issue_id)).toEqual([other, other, other]);
	});

	it("count a merged fingerprint's exceptions in its target, where its spikes are judged", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		await store.updateSpikeConfig({ threshold: 4, multiplier: 2 });
		const [a, b] = apart(2) as [string, string];
		const made = await store.link([item(a), item(b)], NOW - 600_000);
		await store.mergeIssues(made[0]?.issueId as string, [made[1]?.issueId as string]);
		const spiking = await store.link([item(a), item(a), item(b), item(b)], NOW);
		expect(events(spiking)).toEqual([[ISSUE_SPIKING], [], [], []]);
		expect(spiking[0]?.notices?.[0]).toMatchObject({ current_bucket_value: 4 });
		const live = await store.live([made[0]?.issueId as string], NOW);
		expect(live[made[0]?.issueId as string]).toMatchObject({ last_5_minutes: 4, last_hour: 5 });
	});
});

describe("rules across shards", () => {
	const TEST_VALUE: FilterNode[] = [
		{ type: "event", key: "test_value", operator: "exact", value: ["drop"] } as FilterNode,
	];
	const GROUPED: FilterNode[] = [
		{ type: "event", key: "test_value", operator: "exact", value: ["group"] } as FilterNode,
	];
	const exception = (type: string, extra: Record<string, unknown> = {}) => ({
		uuid: crypto.randomUUID(),
		timestamp: NOW,
		properties: { $exception_list: [{ type, value: "boom" }], ...extra },
	});

	it("are the project's, read once, and apply to fingerprints in every shard", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		await store.createRule("suppression", { filters: TEST_VALUE, tree: TEST_VALUE }, NOW);
		const grouping = await store.createRule("grouping", { filters: GROUPED, tree: GROUPED }, NOW);
		await store.createRule("severity", { filters: [], tree: [], severity: "critical" }, NOW);
		const processor = exceptionProcessor({ issues: () => store, now: () => NOW });
		const types = Array.from({ length: 12 }, (_, n) => `Error${n}`);
		const outcomes = await processor.process("p", [
			...types.map((type) => exception(type)),
			exception("Dropped", { test_value: "drop" }),
			...types.map((type) => exception(type, { test_value: "group" })),
		]);
		expect(outcomes[12]).toEqual({ kind: "dropped" });
		const issues = outcomes.map((one) =>
			one.kind === "dropped" ? null : (one.properties.$exception_issue_id as string),
		);
		// Twelve issues across the shards, and one for the grouping rule's twelve.
		expect(new Set(issues.slice(0, 12)).size).toBe(12);
		expect(new Set(issues.slice(0, 12).map((id) => slotOfIssue(id as string, SHARDS))).size).toBe(
			SHARDS,
		);
		expect(new Set(issues.slice(13)).size).toBe(1);
		expect(slotOfIssue(issues[13] as string, SHARDS)).toBe(
			slotOfFingerprint(`custom-rule:${grouping.id}`, SHARDS),
		);
		expect((await store.listIssues()).every((issue) => issue.severity === "critical")).toBe(true);
		expect(await store.listIssues()).toHaveLength(13);
	});
});

/** An outcome with its issue named by the fingerprint that made it, so two stores' compare. */
function named(outcomes: LinkOutcome[], names: Map<string, string>, items: LinkItem[]) {
	return outcomes.map((one, index) => {
		if (one.created) names.set(one.issueId, (items[index] as LinkItem).fingerprint);
		const notice = (said: LifecycleNotice) => ({
			event: said.event,
			fingerprint: said.fingerprint,
			issue: names.get(said.issue.id),
			computed_baseline: said.computed_baseline,
			current_bucket_value: said.current_bucket_value,
			occurrences: said.occurrences,
			visitors: said.visitors,
		});
		return {
			issue: names.get(one.issueId),
			suppressed: one.suppressed,
			created: one.created ?? false,
			reopened: one.reopened ?? false,
			notices: (one.notices ?? []).map(notice),
		};
	});
}

describe("across shards and in one object", () => {
	it("the same batches say the same things of the same issues", async () => {
		const one = memoryIssueStore({ createdPerHour: 3 });
		const sharded = memoryShardedIssueStore({ createdPerHour: 3 }, SHARDS);
		const stores: Array<[IssueStore, Map<string, string>]> = [
			[one, new Map()],
			[sharded, new Map()],
		];
		const said: unknown[][] = [[], []];
		const both = async (items: LinkItem[], now: number) => {
			for (const [k, [store, names]] of stores.entries()) {
				said[k]?.push(named(await store.link(structuredClone(items), now), names, items));
			}
		};
		const idOf = async (store: IssueStore, fingerprint: string) =>
			(await store.issueOfFingerprint(fingerprint)) as string;
		for (const [store] of stores) {
			await store.updateSpikeConfig({ threshold: 5, multiplier: 2, snooze_duration_minutes: 10 });
			await store.updateThresholdConfig({ occurrences: 4, visitors: 2, window_minutes: 30 });
		}
		const [a, b, c, d] = apart(4) as [string, string, string, string];
		const from = (fingerprint: string, visitor: string) =>
			item(fingerprint, { distinct_id: visitor, session_id: `s-${visitor}` });
		// An hour of history: a twice and b three times every five minutes.
		for (let i = 11; i >= 1; i--) {
			await both([item(a), item(a), from(b, "v1"), item(b), item(b)], NOW - i * 300_000);
		}
		// c is new, past the threshold on the project's baseline (2.5); a past its own (2); d below it.
		await both(
			[
				...Array.from({ length: 6 }, (_, n) => from(c, `v${n % 3}`)),
				...Array.from({ length: 6 }, () => item(a)),
				item(d),
				item(d),
			],
			NOW,
		);
		// Merged, resolved and suppressed alike in both, then linked again.
		for (const [store] of stores) {
			await store.mergeIssues(await idOf(store, a), [await idOf(store, b)]);
			await store.setStatus([await idOf(store, c)], "resolved");
			await store.setStatus([await idOf(store, d)], "suppressed");
		}
		await both(
			[item(b), from(c, "v9"), item(d), item("e"), item("f"), item(a), from(b, "v2")],
			NOW + 60_000,
		);
		await both(
			Array.from({ length: 12 }, () => item(b)),
			NOW + 300_000,
		);
		expect(said[1]).toEqual(said[0]);
		const told = (said[0] as ReturnType<typeof named>[]).flat().flatMap((one) => one.notices);
		for (const event of [ISSUE_CREATED, ISSUE_REOPENED, ISSUE_SPIKING, ISSUE_THRESHOLD]) {
			expect(told.some((one) => one.event === event)).toBe(true);
		}
		const spikes = told.filter((one) => one.event === ISSUE_SPIKING);
		expect(spikes.find((one) => one.fingerprint === c)).toMatchObject({ computed_baseline: 2.5 });
		// The same spikes kept; two seen in one millisecond order by their random ids.
		const kept = await Promise.all(
			stores.map(([store]) => store.spikeEvents({ limit: 10, offset: 0 })),
		);
		const seen = kept.map((page) =>
			page.results.map((one) => `${one.detected_at} ${one.issue_name}`).sort(),
		);
		expect(seen[1]).toEqual(seen[0]);
		expect(kept[0]?.count).toBe(2);
		const page = await sharded.spikeEvents({ limit: 1, offset: 1, orderBy: "detected_at" });
		expect(page.count).toBe(2);
		// Tied, the higher id first whichever way: the second is the lower.
		expect(page.results).toEqual([kept[1]?.results[1]]);
	});
});

describe("a person's ids forgotten", () => {
	it("in every shard, and in the project's object", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		const [a, b] = apart(2) as [string, string];
		await store.link(
			[
				item(a, { distinct_id: "ada", session_id: "s1" }),
				item(b, { distinct_id: "ada", session_id: "s2" }),
			],
			NOW,
		);
		// A diagnosis kept in the project's object, written from their session.
		await store.claimDiagnosis({ issue_id: "issue-a", incident_id: null, by: "asked" }, NOW);
		const running = (await store.diagnosis("issue-a")) as Diagnosis;
		await store.finishDiagnosis({
			...running,
			state: "ready",
			finished_at: NOW,
			visitors: ["s1"],
		});
		expect(await store.eraseVisitors(["ada"])).toEqual({
			cloudflare_occurrences: 0,
			activity: 2,
			thresholds: 2,
			incidents: 2,
			diagnoses: 1,
		});
		expect(await store.diagnosis("issue-a")).toBeNull();
		const ids = (await store.listIssues()).map((issue) => issue.id);
		const live = await store.live(ids, NOW);
		expect(Object.values(live).map((one) => one.activity?.distinct_id)).toEqual([null, null]);
	});
});
