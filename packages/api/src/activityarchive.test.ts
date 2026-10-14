// The activity record past its budget (API.md §5.45): moved to R2 rather
// than dropped, as the user decided ("as long as Cloudflare allows"). In
// workerd, a flags object archiving past a small budget to a bucket; beside
// it, the in-memory store the API's tests stand on. Pages run on into the
// archive, an archived entry reads whole, and one is put back by the same
// rule as any: only where its object has not changed since.

import { env } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import {
	type ActivityNote,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

const PERSON: ActivityNote = {
	principal: { id: "tok_a", label: "a person" },
	template: "editor",
	limited: false,
	via: "api",
};

const oneRule = (rollout: number) => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "percentage_rollout",
			targeting: { properties: [] },
			rollout_percentage: rollout,
			on_rollout_miss: "return_default",
			value: true,
		},
	],
});

/**
 * A flag that stays as it was made, then many changes to another: the first
 * entries are its. `settle` runs between every ten changes, as the object's
 * alarm runs a second after the record passes its budget, well before it
 * could pass twice its budget, where the oldest go even with an archive.
 */
async function fill(
	store: FlagStore,
	changes: number,
	settle: () => Promise<unknown> = async () => {},
): Promise<void> {
	await store.create("early", { filters: oneRule(5) }, "tok_a", 1_000, { note: PERSON });
	await store.create("filler", { filters: oneRule(0) }, "tok_a", 1_001, { note: PERSON });
	for (let i = 0; i < changes; i++) {
		await store.update("filler", { name: `filler ${i} ${"x".repeat(200)}` }, 2_000 + i, {
			note: PERSON,
		});
		if (i % 10 === 9) await settle();
	}
	await settle();
}

/** Every entry, a page at a time, newest first. */
async function everything(store: FlagStore, limit: number): Promise<number[]> {
	const ids: number[] = [];
	let before: number | undefined;
	for (let pages = 0; pages < 100; pages++) {
		const page = await store.activity({
			op: "list",
			query: { limit, ...(before === undefined ? {} : { before_id: before }) },
		});
		ids.push(...page.entries.map((entry) => entry.id));
		if (page.next === null) break;
		before = page.next;
	}
	return ids;
}

const descending = (n: number) => Array.from({ length: n }, (_, i) => n - i);

describe("in memory", () => {
	it("moves the oldest past the budget, and reads on into them", async () => {
		const store = new MemoryFlagStore(undefined, { activityBudget: 40_000, archiveActivity: true });
		await fill(store, 60);
		expect(store.archivedActivity).toBeGreaterThan(0);
		expect(await everything(store, 7)).toEqual(descending(62));
		const first = await store.activity({ op: "get", id: 1 });
		expect(first).toMatchObject({ activity: "created", item_key: "early" });
		expect(first?.after).toBeTruthy();
	});

	it("drops them where there is no archive, as before", async () => {
		const store = new MemoryFlagStore(undefined, { activityBudget: 40_000 });
		await fill(store, 60);
		const ids = await everything(store, 100);
		expect(ids[0]).toBe(62);
		expect(ids.length).toBeLessThan(62);
		expect(await store.activity({ op: "get", id: 1 })).toBeNull();
	});
});

describe("on the flags object, to R2", () => {
	it("moves the oldest on an alarm, never dropping one, and pages on into them", async () => {
		const project = `archive${Math.random().toString(36).slice(2)}`;
		const store = objectFlagStore(env.ARCHIVING_FLAGS as never, project);
		const stub = env.ARCHIVING_FLAGS.getByName(`flags:${project}`);
		// Past its budget, the record sets an alarm: the alarm moves the oldest.
		let alarms = 0;
		await fill(store, 60, async () => {
			if (await runDurableObjectAlarm(stub)) alarms++;
		});
		expect(alarms).toBeGreaterThan(0);
		const listed = await env.ARCHIVE.list({ prefix: `activity/flags:${project}/` });
		expect(listed.objects.length).toBeGreaterThan(0);
		// Every entry is still read, a page at a time, across where the archive starts.
		expect(await everything(store, 7)).toEqual(descending(62));
		expect(await everything(store, 100)).toEqual(descending(62));
		// An archived entry reads whole.
		const first = await store.activity({ op: "get", id: 1 });
		expect(first).toMatchObject({ activity: "created", item_key: "early", after_version: 1 });
		expect((first?.after as { key?: string } | null)?.key).toBe("early");
		// Filters hold in the archive as in the object.
		const early = await store.activity({
			op: "list",
			query: { limit: 10, item_id: String(first?.item_id) },
		});
		expect(early.entries.map((entry) => entry.id)).toEqual([1]);
	});

	it("puts an archived entry back where its flag is unchanged since, marking it so", async () => {
		const project = `archive${Math.random().toString(36).slice(2)}`;
		const flags = objectFlagStore(env.ARCHIVING_FLAGS as never, project);
		const stub = env.ARCHIVING_FLAGS.getByName(`flags:${project}`);
		await fill(flags, 60, () => runDurableObjectAlarm(stub));
		const apiEnv: ApiEnv = { ADMIN_TOKEN: "admin", PROJECT_ID: project };
		const call = async (method: string, path: string) => {
			const response = await handleApi(
				new Request(`https://example.com${path}`, {
					method,
					headers: { authorization: "Bearer admin", "content-type": "application/json" },
				}),
				apiEnv,
				{ tokens: new MemoryTokenStore(), flags, now: () => 10_000 },
			);
			return {
				status: response?.status,
				body: (await response?.json()) as Record<string, unknown>,
			};
		};
		// Its whole entry, from the archive, and whether it can be put back now.
		const read = await call("GET", "/v0/activity/1");
		expect(read.status).toBe(200);
		expect(read.body).toMatchObject({ activity: "created", revertible: { now: true } });
		const reverted = await call("POST", "/v0/activity/1/revert");
		expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
		expect((await call("GET", "/v0/flags/early")).body.active).toBe(false);
		expect((await call("GET", "/v0/activity/1")).body).toMatchObject({
			reverted_by: reverted.body.activity_id,
		});
		// The filler changed after its first entry: that one is refused, as any would be.
		expect((await call("POST", "/v0/activity/2/revert")).status).toBe(409);
	});
});
