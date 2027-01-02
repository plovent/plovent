import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MEMORY_MS } from "./object.ts";

const SAVED = 3 * 24 * 3_600_000;
let n = 0;
const fresh = () => env.DEDUPE.getByName(`object-test-${n++}`);
const one = (key: string, keepMs = MEMORY_MS) => ({ key, keepMs });

describe("DedupeDO", () => {
	it("takes an event once, and calls the same one again a copy", async () => {
		const object = fresh();
		expect(await object.claim([one("a"), one("b")])).toEqual(["new", "new"]);
		await object.settle(["a", "b"], []);
		expect(await object.claim([one("a"), one("c")])).toEqual(["copy", "new"]);
	});

	it("holds a copy while its first is being stored, then calls it a copy", async () => {
		const object = fresh();
		await object.claim([one("a")]);
		const second = object.claim([one("a"), one("b")]);
		await object.settle(["a"], []);
		expect(await second).toEqual(["copy", "new"]);
	});

	it("takes a held copy as new where its first was let go, so nothing is lost", async () => {
		const object = fresh();
		await object.claim([one("a")]);
		const second = object.claim([one("a")]);
		await object.settle([], ["a"]);
		expect(await second).toEqual(["new"]);
		// And this request now holds it.
		const third = object.claim([one("a")]);
		await object.settle(["a"], []);
		expect(await third).toEqual(["copy"]);
	});

	it("takes a copy held past the wait as new: a slow sink costs at worst a copy", async () => {
		const object = fresh();
		await object.claim([one("a")]);
		expect(await object.claim([one("a")], Date.now(), 50)).toEqual(["new"]);
	});

	it("holds a copy past the wait, for a caller that will ask again, then calls it a copy", async () => {
		const object = fresh();
		await object.claim([one("a")]);
		expect(await object.claim([one("a"), one("b")], Date.now(), 50, "held")).toEqual([
			"held",
			"new",
		]);
		await object.settle(["a"], []);
		expect(await object.claim([one("a")], Date.now(), 50, "held")).toEqual(["copy"]);
	});

	it("takes a held copy as new once its first's claim has lapsed unanswered", async () => {
		const object = fresh();
		await object.claim([one("a")], Date.now() - 60_000);
		// Its claim lapsed, the first's Worker gone: new, and claimed by this request.
		expect(await object.claim([one("a")], Date.now(), 50, "held")).toEqual(["new"]);
		expect(await object.claim([one("a")], Date.now(), 50, "held")).toEqual(["held"]);
	});

	it("calls the same id twice in one batch a copy, without waiting on itself", async () => {
		const object = fresh();
		expect(await object.claim([one("a"), one("a")])).toEqual(["new", "copy"]);
	});

	it("lets go of a claim never answered, after its time", async () => {
		const object = fresh();
		await object.claim([one("a")], Date.now() - 60_000);
		expect(await object.claim([one("a")])).toEqual(["new"]);
	});

	it("stores nothing for events remembered only in memory", async () => {
		const object = fresh();
		await object.claim([one("a")]);
		await object.settle(["a"], []);
		await runInDurableObject(object, (_, state) => {
			expect(
				state.storage.sql
					.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'taken'")
					.toArray(),
			).toEqual([]);
		});
	});

	it("writes down a saved queue's events, remembered past an eviction", async () => {
		const object = fresh();
		await object.claim([one("a", SAVED), one("b", SAVED)]);
		await object.settle(["a", "b"], []);
		await runInDurableObject(object, (instance) => {
			// As Cloudflare evicting it would leave it: memory gone, storage kept.
			const forgetting = instance as unknown as { seen: Map<string, unknown>; loaded: boolean };
			forgetting.seen.clear();
			forgetting.loaded = false;
		});
		expect(await object.claim([one("a"), one("c")])).toEqual(["copy", "new"]);
	});

	it("deletes what it wrote down once it has lapsed, and then everything", async () => {
		const object = fresh();
		const now = Date.now();
		await object.claim([one("a", SAVED)], now);
		await object.settle(["a"], [], now);
		// Expire the row without racing the runtime by scheduling an alarm in the past.
		await runInDurableObject(object, async (_, state) => {
			expect(await state.storage.getAlarm()).toBe(now + SAVED);
			expect(state.storage.sql.exec("UPDATE taken SET until = ?", now - 1).rowsWritten).toBe(1);
		});
		expect(await runDurableObjectAlarm(object)).toBe(true);
		await runInDurableObject(object, async (_, state) => {
			expect(state.storage.sql.exec("SELECT name FROM sqlite_master").toArray()).toEqual([]);
			expect(await state.storage.getAlarm()).toBeNull();
		});
	});
});
