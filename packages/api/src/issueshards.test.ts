// A project's issues across its shards on Durable Object SQLite in workerd
// (`@plovent/error-tracking`'s sharded.ts and shards.ts): a batch's links
// reach the shard each fingerprint lives in; a merge moves fingerprints to
// the target's shard, whose own shards then send links on; an issue new to
// the hour is judged on the project's baseline summed across shards; rules
// are the project's object's and apply in every shard; and each object
// refuses the other's calls.

import {
	exceptionProcessor,
	ISSUE_CREATED,
	ISSUE_SHARDS,
	NOTICE_GRACE_MS,
	ISSUE_SPIKING,
	type LifecycleNotice,
	lifecycleInternalEvent,
	type LinkItem,
	objectIssueStore,
	projectObjectName,
	shardName,
	slotOfFingerprint,
	slotOfIssue,
	uuidV7,
} from "@plovent/error-tracking";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { OutboxIssuesDO } from "../test/worker.ts";

const project = () => `shards${Math.random()}`;
const NOW = Date.parse("2026-11-01T12:00:00Z");

const item = (fingerprint: string): LinkItem => ({
	fingerprint,
	newIssueId: uuidV7(NOW),
	name: `Error ${fingerprint}`,
	description: "boom",
	firstSeen: NOW,
});

const shardOf = (name: string, slot: number) => env.ISSUES.getByName(shardName(name, slot));

/** Fingerprints each in a shard of its own. */
function apart(count: number): string[] {
	const found = new Map<number, string>();
	for (let n = 0; found.size < count; n++) {
		const fingerprint = `fp-${n}`;
		const slot = slotOfFingerprint(fingerprint);
		if (!found.has(slot)) found.set(slot, fingerprint);
	}
	return [...found.values()];
}

describe("IssuesDO, as a project's shards", () => {
	it("links a batch's fingerprints in the shard each lives in", async () => {
		const name = project();
		const store = objectIssueStore(env.ISSUES, name);
		const fingerprints = Array.from({ length: 64 }, (_, n) => `fingerprint-${n}`);
		const outcomes = await store.link(
			fingerprints.map((one) => item(one)),
			NOW,
		);
		expect(outcomes.every((one) => one.created)).toBe(true);
		const slots = new Set<number>();
		for (const [n, fingerprint] of fingerprints.entries()) {
			const slot = slotOfFingerprint(fingerprint);
			slots.add(slot);
			const issueId = outcomes[n]?.issueId as string;
			expect(slotOfIssue(issueId)).toBe(slot);
			const kept = await shardOf(name, slot).fingerprints(issueId);
			expect(kept.map((row) => row.fingerprint)).toEqual([fingerprint]);
		}
		expect(slots.size).toBeGreaterThan(ISSUE_SHARDS / 2);
		expect(await store.listIssues()).toHaveLength(64);
		expect((await store.link([item("fingerprint-7")], NOW + 1000))[0]?.issueId).toBe(
			outcomes[7]?.issueId,
		);
	});

	it("keeps an issue's incidents in its shard's SQLite, its latest found among them", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		const [made] = await store.link(
			[
				{
					...item("incident"),
					eventId: uuidV7(NOW),
					release: "2.0.0",
					occurrence: { distinct_id: "d1" },
				},
			],
			NOW,
		);
		const issue = made?.issueId as string;
		await store.link([{ ...item("incident"), occurrence: { distinct_id: "d2" } }], NOW + 60_000);
		const later = NOW + 3_600_000;
		await store.link([item("incident")], later);
		const kept = await store.incidents(10, issue);
		expect(kept.map((one) => [one.opened_at, one.count])).toEqual([
			[later, 1],
			[NOW, 2],
		]);
		expect(kept[1]).toMatchObject({ visitors: ["d1", "d2"], releases: ["2.0.0"] });
		expect(await store.incidents(1)).toHaveLength(1);
	});

	it("counts each issue's links an hour in its shard, and keeps the project's drift", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		const hour = NOW - (NOW % 3_600_000);
		const [made] = await store.link([item("hourly"), item("hourly")], NOW);
		await store.link([item("hourly")], NOW + 60_000);
		const issue = made?.issueId as string;
		expect(await store.issueHour(hour)).toEqual({ [issue]: 3 });
		expect(await store.issueHour(hour - 3_600_000)).toEqual({});
		await store.recordDrift(hour, [{ hour, issue_id: issue, linked: 3, stored: 1 }], NOW);
		await store.recordDrift(hour, [{ hour, issue_id: issue, linked: 3, stored: 2 }], NOW);
		expect(await store.drift(10)).toEqual([{ hour, issue_id: issue, linked: 3, stored: 2 }]);
	});

	it("counts an event a retry links again once, in SQLite, for two hours", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		const sent = (eventId: string) => ({ ...item("retried"), eventId });
		const first = await store.link([sent("e1"), sent("e2")], NOW);
		const id = first[0]?.issueId as string;
		const again = await store.link([sent("e1"), sent("e2"), sent("e3")], NOW + 1000);
		expect(again.map((one) => one.issueId)).toEqual([id, id, id]);
		expect(again.every((one) => !one.notices && !one.created)).toBe(true);
		expect((await store.live([id], NOW + 1000))[id]).toMatchObject({ last_5_minutes: 3 });
		const later = NOW + 2 * 3_600_000 + 1000;
		await store.link([sent("e1")], later);
		expect((await store.live([id], later))[id]).toMatchObject({ last_5_minutes: 1 });
	});

	it("merges across shards, its fingerprints then linked in the target's", async () => {
		const name = project();
		const store = objectIssueStore(env.ISSUES, name);
		const [a, b] = apart(2) as [string, string];
		const made = await store.link([item(a), item(b)], NOW);
		const [into, from] = made.map((one) => one.issueId) as [string, string];
		expect(await store.mergeIssues(into, [from])).toBe("merged");
		expect(await store.getIssue(from)).toBeNull();
		expect(await store.overrides()).toEqual([{ fingerprint: b, issue_id: into }]);
		// Its own shard keeps where it went, and sends a link on there.
		expect(await shardOf(name, slotOfFingerprint(b)).issueOfFingerprint(b)).toEqual({
			moved: slotOfFingerprint(a),
		});
		const linked = await store.link([item(b), item(b)], NOW + 1000);
		expect(linked.map((one) => [one.issueId, one.created ?? false])).toEqual([
			[into, false],
			[into, false],
		]);
		// The target's own one and the two since: the source's counts stay its own, as in one object.
		const live = await store.live([into], NOW + 1000);
		expect(live[into]).toMatchObject({ last_5_minutes: 3, last_hour: 3 });
		const [split] = (await store.splitIssue(into, [{ fingerprint: b }], NOW)) ?? [];
		expect(slotOfIssue(split as string)).toBe(slotOfFingerprint(a));
		expect(await store.issueOfFingerprint(b)).toBe(split);
	});

	it("judges an issue new to the hour on the project's baseline, summed across shards", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		await store.updateSpikeConfig({ threshold: 5, multiplier: 2 });
		const [a, b, c] = apart(3) as [string, string, string];
		// An hour of history in two other shards: five exceptions of two issues a bucket.
		for (let i = 11; i >= 1; i--) {
			await store.link([item(a), item(a), item(b), item(b), item(b)], NOW - i * 300_000);
		}
		const spiking = await store.link(
			Array.from({ length: 6 }, () => item(c)),
			NOW,
		);
		expect(spiking[0]?.notices?.map((notice) => notice.event)).toEqual([
			"$error_tracking_issue_created",
			ISSUE_SPIKING,
		]);
		expect(spiking[0]?.notices?.[1]).toMatchObject({
			computed_baseline: 2.5,
			current_bucket_value: 6,
		});
		// Below the baseline's tenfold, nothing: the same issue in a project with a busier hour.
		const busier = objectIssueStore(env.ISSUES, project());
		await busier.updateSpikeConfig({ threshold: 5, multiplier: 10 });
		for (let i = 11; i >= 1; i--) {
			await busier.link(
				Array.from({ length: 4 }, () => item(a)),
				NOW - i * 300_000,
			);
		}
		const quiet = await busier.link(
			Array.from({ length: 6 }, () => item(c)),
			NOW,
		);
		expect(quiet.flatMap((one) => one.notices ?? []).map((notice) => notice.event)).toEqual([
			"$error_tracking_issue_created",
		]);
	});

	it("applies the project's rules to fingerprints in every shard", async () => {
		const name = project();
		const store = objectIssueStore(env.ISSUES, name);
		const tree = [{ type: "event", key: "drop", operator: "exact", value: ["yes"] }] as never;
		await store.createRule("suppression", { filters: tree, tree }, NOW);
		const processor = exceptionProcessor({
			issues: (to) => objectIssueStore(env.ISSUES, to),
			now: () => NOW,
		});
		const exception = (type: string, extra: Record<string, unknown> = {}) => ({
			uuid: crypto.randomUUID(),
			timestamp: NOW,
			properties: { $exception_list: [{ type, value: "boom" }], ...extra },
		});
		const types = Array.from({ length: 10 }, (_, n) => `Error${n}`);
		const outcomes = await processor.process(name, [
			...types.map((type) => exception(type)),
			...types.map((type) => exception(type, { drop: "yes" })),
		]);
		expect(outcomes.slice(10).every((one) => one.kind === "dropped")).toBe(true);
		const issues = outcomes
			.slice(0, 10)
			.map((one) => (one.kind === "dropped" ? null : one.properties.$exception_issue_id));
		expect(new Set(issues).size).toBe(10);
		expect(await store.listIssues()).toHaveLength(10);
	});

	it("keeps a link's notices in its shard's outbox, sent by its alarm where no word came", async () => {
		const name = project();
		const store = objectIssueStore(env.OUTBOX_ISSUES, name);
		const kept = (stub: DurableObjectStub<OutboxIssuesDO>) =>
			runInDurableObject(stub, (_, state) =>
				state.storage.sql
					.exec<{ id: string; attempts: number }>("SELECT id, attempts FROM outbox")
					.toArray(),
			);
		// Said sent by the Worker: forgotten, and the alarm sends nothing.
		const now = Date.now();
		const [said] = await store.link([item("said")], now);
		const saidId = said?.notices?.[0]?.id as string;
		const saidShard = env.OUTBOX_ISSUES.getByName(shardName(name, slotOfIssue(saidId) as number));
		expect(await kept(saidShard)).toEqual([{ id: saidId, attempts: 0 }]);
		expect(await runInDurableObject(saidShard, (_, state) => state.storage.getAlarm())).toBe(
			now + NOTICE_GRACE_MS,
		);
		await store.noticesDone([saidId]);
		expect(await kept(saidShard)).toEqual([]);
		// No word, a minute ago: the queue refuses, then takes it.
		const shard = env.OUTBOX_ISSUES.getByName(shardName(name, slotOfFingerprint("lost")));
		await runInDurableObject(shard, (instance) => {
			instance.refusing = true;
		});
		const [lost] = await store.link([item("lost")], now - 2 * NOTICE_GRACE_MS);
		const notice = lost?.notices?.[0];
		expect(slotOfIssue(notice?.id ?? "")).toBe(slotOfFingerprint("lost"));
		await runDurableObjectAlarm(shard);
		expect(await kept(shard)).toEqual([{ id: notice?.id, attempts: 1 }]);
		await runInDurableObject(shard, (_, state) => {
			state.storage.sql.exec("UPDATE outbox SET next_at = 0");
		});
		await runInDurableObject(shard, (instance) => {
			instance.refusing = false;
		});
		await runDurableObjectAlarm(shard);
		expect(await kept(shard)).toEqual([]);
		const sent = await runInDurableObject(shard, (instance) => instance.sentNotices);
		expect(sent).toEqual([
			{
				kind: "issue_notice",
				project: name,
				event: expect.objectContaining({
					event: ISSUE_CREATED,
					uuid: notice?.id,
					properties: expect.objectContaining({ delivered_late: true, exception_props_lost: true }),
				}),
			},
		]);
	});

	it("holds a notice for its exception's retry on SQLite, its outbox gaining the column it lacked", async () => {
		const name = project();
		const store = objectIssueStore(env.OUTBOX_ISSUES, name);
		const shard = env.OUTBOX_ISSUES.getByName(shardName(name, slotOfFingerprint("held")));
		// An outbox made before held notices were, as the deployed shards' are.
		await runInDurableObject(shard, (_, state) => {
			state.storage.sql.exec(`CREATE TABLE outbox (
				id TEXT PRIMARY KEY, notice TEXT NOT NULL, event TEXT,
				at INTEGER NOT NULL, attempts INTEGER NOT NULL, next_at INTEGER NOT NULL)`);
		});
		const now = Date.now();
		const [first] = await store.link([{ ...item("held"), eventId: "exception-1" }], now);
		const notice = first?.notices?.[0] as LifecycleNotice;
		const made = lifecycleInternalEvent(notice, { properties: {}, occurredAt: now });
		await store.noticesHeld([{ exception: "exception-1", event: made }], now);
		const [retried] = await store.link([{ ...item("held"), eventId: "exception-1" }], now + 2000);
		expect(retried).toMatchObject({ issueId: first?.issueId, held: [made] });
		expect(retried?.notices).toBeUndefined();
		await store.noticesDone([made.uuid]);
		expect(
			await runInDurableObject(shard, (_, state) =>
				state.storage.sql.exec("SELECT id FROM outbox").toArray(),
			),
		).toEqual([]);
	});

	it("keeps each object to its own calls", async () => {
		const name = project();
		const refused = async (call: () => Promise<unknown>) => {
			try {
				await call();
				return null;
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		};
		expect(await refused(() => env.ISSUES.getByName(projectObjectName(name)).listIssues())).toMatch(
			/kept in a shard/,
		);
		expect(await refused(() => shardOf(name, 0).rules())).toMatch(/not the project's own/);
	});
});
