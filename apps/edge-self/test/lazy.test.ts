/**
 * An object whose class loads when one is first used (src/lazy.ts), as the
 * Worker exports most of its own (src/index.ts): the module imported by
 * `import()` inside the constructor's `blockConcurrencyWhile`, in workerd,
 * then each RPC method and the alarm handed to the real class, as a stub and
 * the runtime call them, its storage the object's own.
 */

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Beat } from "../src/health.ts";

const NOW = Date.UTC(2026, 11, 14, 9);

describe("an object loaded when first used", () => {
	it("hands its RPC methods to the class it loaded, as the class answers them", async () => {
		const lazy = env.LAZY_HEALTH.getByName("lazy-rpc");
		const eager = env.HEALTH.getByName("eager-rpc");
		for (const health of [lazy, eager]) {
			await health.expect("daily", NOW + 3_600_000, NOW);
			await health.beat("rollup", { ok: true }, NOW);
		}
		const names = (beats: Beat[]) => beats.map((beat) => beat.name).sort();
		const lazyBeats = await lazy.heartbeats();
		expect(names(lazyBeats)).toEqual(names(await eager.heartbeats()));
		expect(names(lazyBeats)).toContain("daily");
		expect(lazyBeats.find((beat) => beat.name === "rollup")?.ok_at).toBe(NOW);
	});

	it("keeps what it wrote in the object's own storage, read again by a new instance", async () => {
		const lazy = env.LAZY_HEALTH.getByName("lazy-storage");
		await lazy.expect("weekly", NOW + 7_200_000, NOW);
		await runInDurableObject(lazy, async (_instance, state) => {
			expect([...(await state.storage.list({ prefix: "beat:" })).keys()].length).toBeGreaterThan(0);
		});
		expect((await lazy.heartbeats()).some((beat) => beat.name === "weekly")).toBe(true);
	});

	it("hands the runtime's alarm to the class it loaded", async () => {
		const lazy = env.LAZY_HEALTH.getByName("lazy-alarm");
		// Now, not a fixed time: a watch due in the past would fire before the test ran it.
		await lazy.arm(Date.now());
		expect(await runDurableObjectAlarm(lazy)).toBe(true);
		// The watch set itself again an hour on, as the class's own alarm does.
		await runInDurableObject(lazy, async (_instance, state) => {
			expect(await state.storage.getAlarm()).not.toBeNull();
		});
	});
});
