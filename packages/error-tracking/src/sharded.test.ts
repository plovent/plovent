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
import { isPastLimit, kindItem, REST_FINGERPRINT, REST_NAME } from "./overlimit.ts";
import type { LinkItem, LinkOutcome } from "./process.ts";
import { exceptionProcessor } from "./processor.ts";
import {
	memoryShardedIssueStore,
	UNSETTLED_CREATED_AN_HOUR,
	UNSETTLED_THRESHOLD_AN_HOUR,
} from "./sharded.ts";
import {
	ISSUE_SHARDS,
	issueIdIn,
	shardName,
	shardOf,
	slotOfFingerprint,
	slotOfIssue,
} from "./shards.ts";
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

/** `count` fingerprints that live in shard `slot`, of `SHARDS`. */
function inSlot(slot: number, count: number, prefix = "in"): string[] {
	const found: string[] = [];
	for (let n = 0; found.length < count; n++) {
		const fingerprint = `${prefix}-${slot}-${n}`;
		if (slotOfFingerprint(fingerprint, SHARDS) === slot) found.push(fingerprint);
	}
	return found;
}

describe("a project's hour of threshold notices, across shards", () => {
	const reaching = (fingerprint: string) => item(fingerprint, { distinct_id: `v-${fingerprint}` });

	it("is held in the project's object, in the batch's order, a bucket apart from issue-created ones", async () => {
		const store = memoryShardedIssueStore({ thresholdPerHour: 2, createdPerHour: 2 }, SHARDS);
		await store.updateThresholdConfig({ occurrences: 1, visitors: 1, window_minutes: 60 });
		const [a, b, c, d] = apart(4) as [string, string, string, string];
		const first = await store.link([reaching(c), reaching(a), reaching(b)], NOW);
		expect(events(first)).toEqual([
			[ISSUE_CREATED, ISSUE_THRESHOLD],
			[ISSUE_CREATED, ISSUE_THRESHOLD],
			[],
		]);
		// Those refused are let go of their shard's outbox: nothing says them late.
		const kept = store.shards.flatMap((shard) => [...shard.outbox.rows.values()]);
		expect(kept.map((row) => row.notice.event).toSorted()).toEqual([
			ISSUE_CREATED,
			ISSUE_CREATED,
			ISSUE_THRESHOLD,
			ISSUE_THRESHOLD,
		]);
		// A bucket of its own: where issue-created notices are held to none, thresholds are to theirs.
		const apartFrom = memoryShardedIssueStore({ thresholdPerHour: 1, createdPerHour: 0 }, SHARDS);
		await apartFrom.updateThresholdConfig({ occurrences: 1, visitors: 1, window_minutes: 60 });
		expect(events(await apartFrom.link([reaching(a), reaching(b)], NOW))).toEqual([
			[ISSUE_CREATED, ISSUE_THRESHOLD],
			[ISSUE_CREATED],
		]);
		// Both spent now: the isolate asks the project's object nothing more of them before the next token.
		const asked = vi.spyOn(store.project.lifecycle, "putSetting");
		expect(events(await store.link([reaching(d)], NOW + 1000))).toEqual([[]]);
		expect(asked).not.toHaveBeenCalled();
		asked.mockRestore();
		// Half an hour on each has earned one.
		expect(events(await store.link([reaching(`${d}-later`)], NOW + 1_800_000))).toEqual([
			[ISSUE_CREATED, ISSUE_THRESHOLD],
		]);
	});

	it("is said at once where the project's object could not be asked, with its exception, a tenth of the hour an isolate", async () => {
		const store = memoryShardedIssueStore({ createdPerHour: 0 }, SHARDS, undefined, (project) => ({
			...project,
			settleNotices: async () => {
				throw new Error("the project's object did not answer");
			},
		}));
		await store.updateThresholdConfig({ occurrences: 1, visitors: 1, window_minutes: 60 });
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		const many = Array.from({ length: UNSETTLED_THRESHOLD_AN_HOUR + 20 }, (_, n) =>
			reaching(`storm-${n}`),
		);
		const linked = await store.link(many, NOW);
		quiet.mockRestore();
		// A hundred are said now, as they were before thresholds had a budget: said late by their
		// shards they would go without their exceptions, the site's own code to no one, and it is
		// a threshold that may start a coding agent. The rest are let go.
		const said = events(linked).flat();
		expect(said.filter((event) => event === ISSUE_THRESHOLD)).toHaveLength(
			UNSETTLED_THRESHOLD_AN_HOUR,
		);
		// No issue-created one is: its budget was not charged. A hundred of those wait in their
		// shards' outboxes, to be said a minute on.
		expect(said.filter((event) => event === ISSUE_CREATED)).toEqual([]);
		const kept = store.shards.flatMap((shard) => [...shard.outbox.rows.values()]);
		expect(kept.filter((row) => row.notice.event === ISSUE_CREATED)).toHaveLength(
			UNSETTLED_CREATED_AN_HOUR,
		);
		// Those said are kept until the Worker says them sent, as any said is; those let go are not.
		expect(kept.filter((row) => row.notice.event === ISSUE_THRESHOLD)).toHaveLength(
			UNSETTLED_THRESHOLD_AN_HOUR,
		);
		const first = linked.find((one) => one.notices?.some((n) => n.event === ISSUE_THRESHOLD));
		expect(first?.notices?.[0]).toMatchObject({ event: ISSUE_THRESHOLD, occurrences: 1 });
	});
});

describe("a project's hour of new issues, across shards", () => {
	/** An exception of a type and a message, under a fingerprint of its own. */
	const thrown = (fingerprint: string, name: string, description: string): LinkItem => ({
		...item(fingerprint),
		name,
		description,
		eventId: `event-${fingerprint}`,
	});
	/** A type whose kind, with these words, lives in shard `slot`. */
	const typeIn = (slot: number, message: string) => {
		const letters = "abcdefghijklmnopqrstuvwxyz";
		for (let n = 0; n < 26 * 26; n++) {
			// No digits: a kind's name is masked as a message is, and a number in it would be one name.
			const name = `Error${letters[n % 26]}${letters[Math.floor(n / 26)]}`;
			const kind = kindItem(thrown("x", name, message)).fingerprint;
			if (slotOfFingerprint(kind, SHARDS) === slot) return name;
		}
		throw new Error("no such type");
	};

	it("is held shard by shard: past a shard's share an exception takes its kind's issue, then the rest's", async () => {
		// Four an hour over four shards: a shard makes one issue of a fingerprint's own, and one kind.
		// One issue-created notice an hour.
		const store = memoryShardedIssueStore({ issuesPerHour: 4, createdPerHour: 1 }, SHARDS);
		const [first, second, third, fourth] = inSlot(0, 4) as [string, string, string, string];
		const [other] = inSlot(1, 1) as [string];
		// Two kinds that live in shard 1.
		const order = typeIn(1, "Order ab3xK9 failed");
		const refund = typeIn(1, "Refund x7Yz late");
		const said = vi.spyOn(console, "warn").mockImplementation(() => {});

		const [own] = await store.link([thrown(first, order, "Order aa1bB2 failed")], NOW);
		expect(own?.created).toBe(true);
		// Shard 0 has made its one: the next new fingerprint there goes to its kind, made in shard 1.
		const [kind] = await store.link([thrown(second, order, "Order ab3xK9 failed")], NOW + 1);
		expect(kind?.created).toBe(true);
		expect(slotOfIssue(kind?.issueId as string, SHARDS)).toBe(1);
		expect(await store.getIssue(kind?.issueId as string)).toMatchObject({
			name: order,
			description: "Order * failed",
		});
		// Its issue-created notice is charged as any is, and the hour's one was the first issue's.
		expect(events([own as LinkOutcome, kind as LinkOutcome])).toEqual([[ISSUE_CREATED], []]);
		// Another of that kind joins it, making nothing. One of another kind that lives in shard 1,
		// which has made its one kind, is the rest's. And a new fingerprint in shard 1 has an issue
		// of its own all the same: the kind made there took nothing of what those are made of.
		const batch = await store.link(
			[
				thrown(third, order, "Order zQ81mT failed"),
				thrown(fourth, refund, "Refund x7Yz late"),
				thrown(other, refund, "Refund k2Lm late"),
				thrown(first, order, "Order aa1bB2 failed"),
			],
			NOW + 2,
		);
		expect(batch.map((one) => [one.issueId === kind?.issueId, one.created ?? false])).toEqual([
			[true, false],
			[false, true],
			[false, true],
			[false, false],
		]);
		const rest = batch[1]?.issueId as string;
		expect(await store.getIssue(rest)).toMatchObject({ name: REST_NAME });
		expect(await store.issueOfFingerprint(REST_FINGERPRINT)).toBe(rest);
		const others = batch[2]?.issueId as string;
		expect(await store.issueOfFingerprint(other)).toBe(others);
		expect(slotOfIssue(others, SHARDS)).toBe(1);
		expect(batch[3]?.issueId).toBe(own?.issueId);
		// The rest's issue says it was made whatever the budget: it is how the project hears.
		expect(events(batch)).toEqual([[], [ISSUE_CREATED], [], []]);
		// Four issues in all, and no fingerprint kept of what went past the limit.
		expect(new Set((await store.listIssues()).map((issue) => issue.id))).toEqual(
			new Set([own?.issueId, kind?.issueId, rest, others]),
		);
		expect(await store.issueOfFingerprint(second)).toBeNull();
		expect(await store.issueOfFingerprint(fourth)).toBeNull();
		// Said in the Worker's log once an hour an isolate.
		expect(said).toHaveBeenCalledTimes(1);
		expect(said.mock.calls[0]?.[1]).toBe(1);
		said.mockRestore();

		// A retry of an event that went past the limit is answered as it was, and counted once.
		const counted = async (id: string) => (await store.live([id], NOW + 3))[id]?.last_hour ?? 0;
		expect(await counted(kind?.issueId as string)).toBe(2);
		expect(await counted(rest)).toBe(1);
		const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
		const retried = await store.link(
			[thrown(second, order, "Order ab3xK9 failed"), thrown(fourth, refund, "Refund x7Yz late")],
			NOW + 3,
		);
		expect(retried.map((one) => one.issueId)).toEqual([kind?.issueId, rest]);
		expect(await counted(kind?.issueId as string)).toBe(2);
		expect(await counted(rest)).toBe(1);

		// An hour and a half on, shard 0 has earned its one, seven eighths of one an hour: a
		// fingerprint past it before has its own issue.
		const [later] = await store.link(
			[{ ...thrown(second, order, "Order ab3xK9 failed"), eventId: "event-later" }],
			NOW + 5_400_000,
		);
		quiet.mockRestore();
		expect(later?.created).toBe(true);
		expect(slotOfIssue(later?.issueId as string, SHARDS)).toBe(0);
		expect(await store.issueOfFingerprint(second)).toBe(later?.issueId);
	});

	it("holds a project to its hour whatever its shards are asked at once, a share each", async () => {
		const store = memoryShardedIssueStore({ issuesPerHour: 40, createdPerHour: 0 }, SHARDS);
		const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
		// Three hundred fingerprints of one type and a hundred kinds, in one batch.
		const outcomes = await store.link(
			Array.from({ length: 300 }, (_, n) =>
				thrown(`flood-${n}`, "Error", `gone ${"z".repeat(1 + (n % 100))} failed`),
			),
			NOW,
		);
		quiet.mockRestore();
		// Ten a shard: of fingerprints' own eight and three quarters, eight at once; of kinds one and
		// a quarter, one at once. Thirty-two and four in all, and the rest's one.
		expect(outcomes.filter((one) => one.created).length).toBe(37);
		expect((await store.listIssues()).length).toBe(37);
		const made = await store.fingerprints();
		expect(made.filter((row) => row.fingerprint.includes(":kind:")).length).toBe(4);
		const rest = await store.issueOfFingerprint(REST_FINGERPRINT);
		expect(outcomes.filter((one) => one.issueId === rest).length).toBeGreaterThan(200);
		// Every one of them linked, and none dropped.
		expect(outcomes.every((one) => typeof one.issueId === "string" && !one.suppressed)).toBe(true);
	});

	it("refuses to merge a kind's issue or the rest's away, or to split one: its exceptions would not follow", async () => {
		const store = memoryShardedIssueStore({ issuesPerHour: 4, createdPerHour: 0 }, SHARDS);
		const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
		const [first, second, third] = inSlot(0, 3) as [string, string, string];
		// Two kinds that live in shard 1, which makes one: the second is the rest's.
		const order = typeIn(1, "Order ab3xK9 failed");
		const refund = typeIn(1, "Refund x7Yz late");
		const [own] = await store.link([thrown(first, order, "Order aa1bB2 failed")], NOW);
		const [kind] = await store.link([thrown(second, order, "Order ab3xK9 failed")], NOW + 1);
		const [rest] = await store.link([thrown(third, refund, "Refund x7Yz late")], NOW + 2);
		quiet.mockRestore();
		const target = own?.issueId as string;
		const kindId = kind?.issueId as string;
		const restId = rest?.issueId as string;
		expect(await store.issueOfFingerprint(REST_FINGERPRINT)).toBe(restId);
		// The exceptions linked to them carry their own fingerprints and these issues' ids: a merge
		// moves an issue's fingerprints, which none of them has, and deletes the issue.
		expect(await store.mergeIssues(target, [kindId])).toBe("past_limit");
		expect(await store.mergeIssues(target, [restId])).toBe("past_limit");
		expect(await store.getIssue(kindId)).not.toBeNull();
		expect(await store.getIssue(restId)).not.toBeNull();
		expect(await store.overrides()).toEqual([]);
		const kindFingerprint = kindItem(thrown("x", order, "Order ab3xK9 failed")).fingerprint;
		expect(await store.splitIssue(kindId, [{ fingerprint: kindFingerprint }], NOW + 3)).toBe(
			"past_limit",
		);
		expect(await store.splitIssue(restId, [{ fingerprint: REST_FINGERPRINT }], NOW + 3)).toBe(
			"past_limit",
		);
		// Another issue is merged into a kind's as into any: its fingerprint is its exceptions' own.
		expect(await store.mergeIssues(kindId, [target])).toBe("merged");
		expect(await store.issueOfFingerprint(first)).toBe(kindId);
		// And in one object as across shards: an issue, a kind's, and the rest's.
		const one = memoryIssueStore({ issuesPerHour: 1, createdPerHour: 0 });
		const [made, kindOf, past] = await one.link(
			[
				item("a"),
				{ ...item("b"), description: "one thing" },
				{ ...item("c"), description: "another thing" },
			],
			NOW,
		);
		expect(await one.issueOfFingerprint(REST_FINGERPRINT)).toBe(past?.issueId);
		expect(await one.mergeIssues(made?.issueId as string, [kindOf?.issueId as string])).toBe(
			"past_limit",
		);
		expect(await one.mergeIssues(made?.issueId as string, [past?.issueId as string])).toBe(
			"past_limit",
		);
		expect(
			await one.splitIssue(past?.issueId as string, [{ fingerprint: REST_FINGERPRINT }], NOW),
		).toBe("past_limit");
	});

	// Where the exception's own fingerprint lives, where its kind's issue does, and the rest's:
	// each in another shard, or two of them, or all three, in one.
	const restSlot = slotOfFingerprint(REST_FINGERPRINT, SHARDS);
	const away = (restSlot + 1) % SHARDS;
	const far = (restSlot + 2) % SHARDS;
	it.each([
		["each in a shard of its own", away, far],
		["the exception's own shard the kind's too", away, away],
		["the exception's own shard the rest's too", restSlot, away],
		["all three in one shard", restSlot, restSlot],
	])(
		"drops nothing past the limit, a kind's as the rest's, though its issue is suppressed: stored, counted once, and nothing said (%s)",
		async (_, ownSlot, kindSlot) => {
			const store = memoryShardedIssueStore({ issuesPerHour: 4, createdPerHour: 0 }, SHARDS);
			await store.updateThresholdConfig({ occurrences: 2, visitors: 1, window_minutes: 60 });
			const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
			const [first, second, third, fourth, fifth, sixth, seventh] = inSlot(ownSlot, 7) as [
				string,
				string,
				string,
				string,
				string,
				string,
				string,
			];
			// Two kinds that live in one shard, which makes one: the second is the rest's.
			const order = typeIn(kindSlot, "Order ab3xK9 failed");
			const refund = typeIn(kindSlot, "Refund x7Yz late");
			const seen = (fingerprint: string, name: string, description: string): LinkItem => ({
				...thrown(fingerprint, name, description),
				occurrence: { distinct_id: "visitor" },
			});
			await store.link([seen(first, order, "Order aa1bB2 failed")], NOW);
			const [kind] = await store.link([seen(second, order, "Order ab3xK9 failed")], NOW + 1);
			const [rest] = await store.link([seen(third, refund, "Refund x7Yz late")], NOW + 2);
			const kindId = kind?.issueId as string;
			const restId = rest?.issueId as string;
			expect(slotOfIssue(kindId, SHARDS)).toBe(kindSlot);
			expect(await store.issueOfFingerprint(REST_FINGERPRINT)).toBe(restId);
			expect(await store.setStatus([kindId, restId], "suppressed")).toHaveLength(2);
			const counted = async (id: string) => (await store.live([id], NOW + 10))[id]?.last_hour ?? 0;
			expect([await counted(kindId), await counted(restId)]).toEqual([1, 1]);

			// More of that kind, and more past its kind's shard: neither dropped, each counted once.
			const more = [
				seen(fourth, order, "Order zQ81mT failed"),
				seen(fifth, refund, "Refund k2Lm late"),
			];
			const linked = await store.link(more, NOW + 3);
			expect(linked).toEqual([
				{ issueId: kindId, suppressed: false },
				{ issueId: restId, suppressed: false },
			]);
			expect([await counted(kindId), await counted(restId)]).toEqual([2, 2]);
			// Delivered again, under its own fingerprint as it was sent, each is answered as it was and
			// counted no more: though the shard that remembers it is the one its own fingerprint lives in.
			expect(await store.link(more, NOW + 4)).toEqual(linked);
			expect([await counted(kindId), await counted(restId)]).toEqual([2, 2]);
			// A suppressed issue says nothing: each has passed its threshold of two, and no notice is made.
			expect(events(linked)).toEqual([[], []]);
			// An issue not past the limit drops what it always did, delivered again too.
			const [plain] = await store.link([seen(first, order, "Order aa1bB2 failed")], NOW + 5);
			await store.setStatus([plain?.issueId as string], "suppressed");
			const dropped = { ...seen(first, order, "Order aa1bB2 failed"), eventId: "event-dropped" };
			expect(await store.link([dropped], NOW + 6)).toEqual([
				{ issueId: plain?.issueId, suppressed: true },
			]);
			expect(await store.link([dropped], NOW + 7)).toEqual([
				{ issueId: plain?.issueId, suppressed: true },
			]);
			// Active again, the kind's issue says what it reaches: its second counted in this window.
			await store.setStatus([kindId], "active");
			const said = await store.link(
				[seen(sixth, order, "Order mN4pQ2 failed"), seen(seventh, order, "Order rS5tU6 failed")],
				NOW + 8,
			);
			quiet.mockRestore();
			expect(events(said)).toEqual([[ISSUE_THRESHOLD], []]);
		},
	);

	it("is not held for a caller that does not ask to be: a Worker deployed before it was", async () => {
		const store = memoryShardedIssueStore({ issuesPerHour: 4 }, SHARDS, (calls) => ({
			...calls,
			link: (items, now) => calls.link(items, now),
		}));
		const linked = await store.link(
			inSlot(0, 5, "old").map((fingerprint) => item(fingerprint)),
			NOW,
		);
		expect(linked.map((one) => one.created)).toEqual([true, true, true, true, true]);
	});
});

describe("the hour of new issues at a deployment's numbers: a thousand over 32 shards, 31 a shard", () => {
	const HOUR = 3_600_000;
	const MINUTE = 60_000;
	/**
	 * A generator of numbers from 0 to 1, the same every run: mulberry32, whose
	 * draws say nothing of the next, so a time and a fingerprint may be drawn
	 * one after the other.
	 */
	const seeded = (state: number) => () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
	/**
	 * A fingerprint as cymbal makes one, a hash, so its shard is as good as
	 * random. Names that count up (`error-1`, `error-2`) spread over the shards
	 * far more evenly than hashes do, and no shard of theirs is ever asked for
	 * more than its share at once.
	 */
	const hashed = (random: () => number) =>
		Array.from({ length: 4 }, () =>
			Math.floor(random() * 0x1_0000_0000)
				.toString(16)
				.padStart(8, "0"),
		).join("");
	const fresh = (fingerprint: string, description = "boom"): LinkItem => ({
		...item(fingerprint),
		name: "Error",
		description,
		eventId: `event-${fingerprint}`,
	});
	const deployed = async () => {
		const store = memoryShardedIssueStore({}, ISSUE_SHARDS);
		await store.updateThresholdConfig({ enabled: false });
		return store;
	};
	const pastLimit = async (store: IssueStore) =>
		(await store.fingerprints()).filter((row) => isPastLimit(row.fingerprint)).length;

	it("gives every new error its issue where they come steadily at 500 an hour, and at 700: fingerprints' own issues earn 868", async () => {
		const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
		const refused = async (rate: number) => {
			const store = await deployed();
			const random = seeded(20261113 + rate);
			let asked = 0;
			for (let at = NOW; ;) {
				at += (-Math.log(1 - random()) / rate) * HOUR;
				if (at >= NOW + 24 * HOUR) break;
				await store.link([fresh(hashed(random))], Math.floor(at));
				asked++;
			}
			const own = (await store.fingerprints()).filter((row) => !isPastLimit(row.fingerprint));
			return { asked, refused: asked - own.length };
		};
		// A day long, from idle: none is refused at either. Of 300 such days with other seeds, none
		// at 500 had a refusal, and six at 700 had a handful, of 16,800 new errors each.
		expect(await refused(500)).toMatchObject({ refused: 0 });
		const near = await refused(700);
		expect(near.asked).toBeGreaterThan(16_000);
		expect(near.refused).toBe(0);
		quiet.mockRestore();
	});

	it("gives each of a burst of 300 new errors at once its issue", async () => {
		const store = await deployed();
		const random = seeded(300);
		// Twenty-seven at once a shard, and the shard that draws the most of 300 draws under that.
		const burst = await store.link(
			Array.from({ length: 300 }, () => fresh(hashed(random))),
			NOW,
		);
		expect(burst.filter((one) => one.created).length).toBe(300);
		expect(await pastLimit(store)).toBe(0);
	});

	it("gives a refused fingerprint its issue when it comes again, by the next token its shard earns", async () => {
		const store = await deployed();
		const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
		const release = inSlot32(0, 28, "release");
		const part = (n: number) => `${"abcdefghijklmnopqrstuvwxyz"[n % 26]}${n < 26 ? "" : "z"}`;
		await store.link(
			release.map((fingerprint, n) => fresh(fingerprint, `went wrong in part ${part(n)}`)),
			NOW,
		);
		// Twenty-seven of their own in that shard, what its bucket of them holds; the last its kind's.
		const own = await Promise.all(release.map((one) => store.issueOfFingerprint(one)));
		expect(own.filter((id) => id !== null).length).toBe(27);
		const last = release[27] as string;
		expect(await store.issueOfFingerprint(last)).toBeNull();
		// It comes again three minutes on: the shard has earned one, and it has its issue.
		const [again] = await store.link(
			[{ ...fresh(last, `went wrong in part ${part(27)}`), eventId: "event-again" }],
			NOW + 3 * MINUTE,
		);
		expect(again?.created).toBe(true);
		expect(await store.issueOfFingerprint(last)).toBe(again?.issueId);
		// And a new error in that shard three minutes later has the next.
		const [next] = inSlot32(0, 1, "next");
		const [made] = await store.link([fresh(next as string)], NOW + 6 * MINUTE);
		quiet.mockRestore();
		expect(made?.created).toBe(true);
		expect(await pastLimit(store)).toBe(1);
	});

	it("makes its limit of new issues an hour for as long as a storm lasts, its kind's issue taking the remainder", async () => {
		const store = await deployed();
		const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
		// A site whose every message carries an id: five thousand new fingerprints an hour, two hours long.
		const made = [0, 0];
		for (let n = 0; n < 10_000; n++) {
			const at = NOW + Math.floor((n * HOUR) / 5_000);
			const [outcome] = await store.link([fresh(`storm-${n}`, `Order ab${n}xK failed`)], at);
			if (outcome?.created) made[n < 5_000 ? 0 : 1] = (made[n < 5_000 ? 0 : 1] ?? 0) + 1;
		}
		// Its first hour: what the buckets of fingerprints' own issues held and what they earned,
		// 27 and 27 a shard, and its kind's one, but for a token a shard earned too late in the hour
		// to be asked for. Its second: what they earned again, 868 an hour. Nothing stops it: the
		// hour's number is made every hour it lasts.
		expect(made[0]).toBeGreaterThanOrEqual(1_700);
		expect(made[0]).toBeLessThanOrEqual(1_729);
		expect(made[1]).toBeGreaterThanOrEqual(855);
		expect(made[1]).toBeLessThanOrEqual(885);
		expect((made[0] ?? 0) + (made[1] ?? 0)).toBeLessThanOrEqual(2_593);
		expect(await pastLimit(store)).toBe(1);
		const kind = await store.issueOfFingerprint(
			kindItem(fresh("x", "Order ab1xK failed")).fingerprint,
		);
		// Every other of its second hour's exceptions is counted of its kind's issue.
		const live = (await store.live([kind as string], NOW + 2 * HOUR - 1))[kind as string];
		expect(live?.last_hour).toBe(5_000 - (made[1] ?? 0));
		// Three minutes after its last, a new error has its issue: a token takes a little over two.
		const [after] = await store.link(
			[fresh("after", "Something else broke")],
			NOW + 2 * HOUR + 3 * MINUTE,
		);
		quiet.mockRestore();
		expect(after?.created).toBe(true);
	});

	it("drains a backlog: thousands of errors that go on occurring, all new at once, each have an issue of their own within the hours the buckets need", async () => {
		const store = await deployed();
		const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
		const random = seeded(8_000);
		// A site's first day, or a release that changes every fingerprint: four thousand distinct
		// errors, each occurring again twice an hour on average, each in words of its own.
		const errors = 4_000;
		const word = (n: number) =>
			Array.from(String(n), (digit) => "abcdefghij"[Number(digit)]).join("");
		const fingerprints = Array.from({ length: errors }, () => hashed(random));
		const has = new Uint8Array(errors);
		const after: number[] = [];
		let made = 0;
		let occurrences = 0;
		let at = NOW;
		for (let hour = 1; made < errors && hour <= 24; hour++) {
			for (;;) {
				at += (-Math.log(1 - random()) / (2 * errors)) * HOUR;
				if (at >= NOW + hour * HOUR) break;
				const n = Math.floor(random() * errors);
				// One that has its issue is linked to it as ever and asks nothing of the hour: not sent here.
				if (has[n]) continue;
				const fingerprint = fingerprints[n] as string;
				const [outcome] = await store.link(
					[
						{
							...fresh(fingerprint, `Widget ${word(n)} could not load`),
							eventId: `event-${occurrences++}`,
						},
					],
					Math.floor(at),
				);
				if (outcome?.created && (await store.issueOfFingerprint(fingerprint)) === outcome.issueId) {
					has[n] = 1;
					made++;
				}
			}
			after.push(made);
		}
		quiet.mockRestore();
		// What the buckets of fingerprints' own issues hold and earn, 27 and 27.125 an hour a shard:
		// 1,728 in the first hour at most and 868 an hour after it while every shard has errors
		// left, so nearly all of them in four hours; and the last, in the shards that drew the most
		// and once they have occurred again, by the seventh.
		expect(after[0]).toBeGreaterThanOrEqual(1_680);
		expect(after[0]).toBeLessThanOrEqual(1_728);
		expect(after[2]).toBeGreaterThanOrEqual(3_350);
		expect(after[2]).toBeLessThanOrEqual(3_456);
		expect(after[3]).toBeGreaterThanOrEqual(3_800);
		expect(made).toBe(errors);
		expect(after.length).toBeLessThanOrEqual(9);
	});
});

/** `count` fingerprints that live in shard `slot`, of a deployment's 32. */
function inSlot32(slot: number, count: number, prefix: string): string[] {
	const found: string[] = [];
	for (let n = 0; found.length < count; n++) {
		const fingerprint = `${prefix}-${n}`;
		if (slotOfFingerprint(fingerprint, ISSUE_SHARDS) === slot) found.push(fingerprint);
	}
	return found;
}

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
