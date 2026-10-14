/**
 * `CacheApiQueryCache` against the real Cache API.
 *
 * This runs in workerd rather than Node because the thing under test is the
 * Cache API itself. A `Map` standing in for it would pass every assertion here
 * and tell us nothing: the questions are whether a synthetic, unresolvable URL
 * is an acceptable key, whether `max-age` is honoured, and whether a JSON body
 * survives the round trip — all of them workerd's behaviour, not ours.
 */

import { CacheApiQueryCache } from "@plovent/adapters";
import { CachedEngine } from "@plovent/query";
import type { QueryEngine, QueryPlan, QueryResult } from "@plovent/query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const RESULT: QueryResult = {
	rows: [
		{ day: "2026-09-01", event: "$pageview", n: 4821 },
		{ day: "2026-09-02", event: "$pageview", n: 5104 },
	],
	scanned_bytes: 2_890_000,
};

let cache: Cache;
let n = 0;
// A fresh key per test: `caches.default` is one colo-wide store, so tests
// sharing a key would leak into each other.
const key = () => `test-${Date.now()}-${n++}`;

beforeEach(() => {
	cache = caches.default;
});

describe("CacheApiQueryCache", () => {
	it("stores and returns a result through the real Cache API", async () => {
		const store = new CacheApiQueryCache({ cache });
		const k = key();

		expect(await store.get(k)).toBeNull();
		await store.put(k, RESULT, 300);

		expect(await store.get(k)).toEqual(RESULT);
	});

	it("keeps numbers as numbers, not strings", async () => {
		// The round trip is JSON, so this is where a silent coercion would show.
		const store = new CacheApiQueryCache({ cache });
		const k = key();
		await store.put(k, RESULT, 300);

		const back = await store.get(k);
		expect(back?.scanned_bytes).toBe(2_890_000);
		expect(back?.rows[0]?.n).toBe(4821);
		expect(typeof back?.rows[0]?.n).toBe("number");
	});

	it("misses for a key never written", async () => {
		expect(await new CacheApiQueryCache({ cache }).get(key())).toBeNull();
	});

	it("keeps prefixes apart, so a schema change cannot serve stale shapes", async () => {
		const k = key();
		await new CacheApiQueryCache({ cache, prefix: "v1" }).put(k, RESULT, 300);

		expect(await new CacheApiQueryCache({ cache, prefix: "v2" }).get(k)).toBeNull();
		expect(await new CacheApiQueryCache({ cache, prefix: "v1" }).get(k)).toEqual(RESULT);
	});

	it("defaults to the v1 prefix", async () => {
		const k = key();
		await new CacheApiQueryCache({ cache }).put(k, RESULT, 300);
		expect(await new CacheApiQueryCache({ cache, prefix: "v1" }).get(k)).toEqual(RESULT);
	});

	it("survives a body that is not JSON, because a half-written entry is a miss", async () => {
		const store = new CacheApiQueryCache({ cache });
		const k = key();
		// Write past the adapter, the way a truncated or foreign entry would look.
		await cache.put(
			new Request(`https://query-cache.plovent.internal/v1/${k}`),
			new Response('{"rows":[{"n":1', {
				headers: { "content-type": "application/json", "cache-control": "max-age=300" },
			}),
		);

		await expect(store.get(k)).resolves.toBeNull();
	});

	it("stores an empty result as an answer rather than as a miss", async () => {
		// "This funnel has no completions" is a real answer and worth caching;
		// serving it as a miss would run the full scan on every reload.
		const store = new CacheApiQueryCache({ cache });
		const k = key();
		await store.put(k, { rows: [], scanned_bytes: 10_000_000 }, 300);

		const back = await store.get(k);
		expect(back).not.toBeNull();
		expect(back?.rows).toEqual([]);
	});

	it("writes a cache-control the Cache API will act on", async () => {
		const store = new CacheApiQueryCache({ cache });
		const k = key();
		await store.put(k, RESULT, 3600);

		const raw = await cache.match(new Request(`https://query-cache.plovent.internal/v1/${k}`));
		expect(raw?.headers.get("cache-control")).toBe("max-age=3600");
	});

	it("never writes a max-age of zero, which would not be stored at all", async () => {
		const store = new CacheApiQueryCache({ cache });
		const k = key();
		await store.put(k, RESULT, 0.4);

		const raw = await cache.match(new Request(`https://query-cache.plovent.internal/v1/${k}`));
		expect(raw?.headers.get("cache-control")).toBe("max-age=1");
	});
});

describe("the TTL the Cache API actually applies", () => {
	it("stops serving an answer once its max-age has passed", async () => {
		// The claim in README and COMPATIBILITY — that a number is "up to about
		// five minutes behind" — is only true if this expires. If workerd
		// ignored `max-age`, a live window's answer would be served forever and
		// the documented freshness would be a fiction. So it is asserted here
		// against the real implementation rather than assumed.
		const store = new CacheApiQueryCache({ cache: caches.default });
		const k = key();

		await store.put(k, RESULT, 1);
		expect(await store.get(k)).toEqual(RESULT);

		await new Promise((r) => setTimeout(r, 2_500));
		expect(await store.get(k)).toBeNull();
	}, 20_000);
});

describe("CachedEngine on the real Cache API", () => {
	/** The deployed shape: the engine, the adapter, and workerd's own cache. */
	function wire(rows: Array<Record<string, unknown>>) {
		let calls = 0;
		const inner: QueryEngine = {
			run: async () => {
				calls++;
				return { rows, scanned_bytes: 2_890_000 };
			},
		};
		const engine = new CachedEngine(inner, new CacheApiQueryCache({ cache: caches.default }));
		return { engine, calls: () => calls };
	}

	const plan = (sql: string): QueryPlan => ({ sql, reads: [], tables: [], source: "raw" });

	it("runs a query once and serves the reload from the colo cache", async () => {
		const { engine, calls } = wire(RESULT.rows);
		// A settled window, so the entry keeps for the hour rather than the roll.
		const p = plan(`SELECT 1 WHERE ts < TIMESTAMP '2026-08-30 00:00:00.000' -- ${key()}`);

		const first = await engine.run(p);
		const second = await engine.run(p);

		expect(calls()).toBe(1);
		expect(first.cached).toBe(false);
		expect(second.cached).toBe(true);
		expect(second.rows).toEqual(RESULT.rows);
		expect(second.scanned_bytes).toBe(2_890_000);
		expect(engine.hits).toBe(1);
	});

	it("shares one answer between two engines, as two colo requests would", async () => {
		// Each dashboard load constructs its own engine; the cache is what they
		// have in common. A per-instance cache would pass every other test here.
		const sql = `SELECT 1 WHERE ts < TIMESTAMP '2026-08-30 00:00:00.000' -- ${key()}`;
		const a = wire(RESULT.rows);
		const b = wire([{ n: 999 }]);

		await a.engine.run(plan(sql));
		const second = await b.engine.run(plan(sql));

		expect(b.calls()).toBe(0);
		expect(second.rows).toEqual(RESULT.rows);
	});

	it("still answers when the cache throws", async () => {
		const broken = {
			match: async () => {
				throw new Error("cache down");
			},
			put: async () => {},
		} as unknown as Cache;
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const engine = new CachedEngine(
			{ run: async () => ({ rows: [{ n: 1 }] }) },
			new CacheApiQueryCache({ cache: broken }),
		);

		await expect(engine.run(plan("SELECT 1"))).resolves.toMatchObject({ rows: [{ n: 1 }] });
		error.mockRestore();
	});
});
