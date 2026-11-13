/**
 * The result cache, and the quantization without which it would never hit.
 *
 * The property that matters most is not that a repeat is fast — it is that a
 * repeat is *asked the same question*. A window carrying milliseconds makes
 * every ask unique, so the first group here is about keys, not speed.
 */

import { describe, expect, it, vi } from "vitest";
import { CachedEngine, epochCache, keyFor, MemoryQueryCache, ttlFor } from "./cache.ts";
import { QUANTIZE_MS, quantizeWindow } from "./catalog.ts";
import { funnelQuery } from "./funnels.ts";
import { type TrendQuery, trendQuery } from "./trends.ts";
import type { QueryEngine, QueryPlan, TimeWindow } from "./types.ts";

const RAW = { project: "test", source: "raw" } as const;

const trendOver = (window: TimeWindow): TrendQuery => ({
	window,
	interval: "day",
	zone: "UTC",
	week_start: "sunday",
	series: [{ event: null, math: "total" }],
});

function engine(rows: Array<Record<string, unknown>> = [{ n: 1 }]) {
	let calls = 0;
	const inner: QueryEngine = {
		run: async () => {
			calls++;
			return { rows, scanned_bytes: 2_890_000 };
		},
	};
	return { inner, calls: () => calls };
}

const plan = (sql: string): QueryPlan => ({ sql, reads: [], tables: [], source: "raw" });

describe("quantizing the window", () => {
	it("makes the same question twice produce the same SQL", () => {
		// Without this the cache can never hit: a window from `new Date()`
		// carries milliseconds, so every ask is a different query.
		const at = Date.parse("2026-09-22T20:13:56.528Z");
		const a = trendQuery(trendOver({ from: new Date(at - 7 * 864e5), to: new Date(at) }), RAW);
		const b = trendQuery(
			trendOver({ from: new Date(at - 7 * 864e5 + 4_000), to: new Date(at + 4_000) }),
			RAW,
		);
		expect(a.sql).toBe(b.sql);
	});

	it("rounds down, so a query never claims time it has not covered", () => {
		const window = {
			from: new Date("2026-09-22T10:07:30.000Z"),
			to: new Date("2026-09-22T20:13:56.528Z"),
		};
		const asked = quantizeWindow(window);
		expect(asked.from.toISOString()).toBe("2026-09-22T10:05:00.000Z");
		expect(asked.to.toISOString()).toBe("2026-09-22T20:10:00.000Z");
		expect(asked.from.getTime()).toBeLessThanOrEqual(window.from.getTime());
		expect(asked.to.getTime()).toBeLessThanOrEqual(window.to.getTime());
	});

	it("leaves an already-aligned window exactly alone", () => {
		const window = {
			from: new Date("2026-06-01T00:00:00Z"),
			to: new Date("2026-08-30T00:00:00Z"),
		};
		expect(quantizeWindow(window)).toEqual(window);
	});

	it("can be switched off, which is what the rollup job needs", () => {
		// The job's slices must tile the ingest timeline exactly; rounding them
		// would leave gaps that no run ever reads.
		const window = { from: new Date(1_000), to: new Date(2_000) };
		expect(quantizeWindow(window, { quantize_ms: 0 })).toEqual(window);
	});

	it("rounds to the roll interval, because nothing is fresher than that", () => {
		expect(QUANTIZE_MS).toBe(5 * 60_000);
	});
});

describe("keyFor", () => {
	it("is the same for the same query and different for a different one", async () => {
		expect(await keyFor(plan("SELECT 1"))).toBe(await keyFor(plan("SELECT 1")));
		expect(await keyFor(plan("SELECT 1"))).not.toBe(await keyFor(plan("SELECT 2")));
	});

	it("separates the same SQL asked of different tables", async () => {
		const raw: QueryPlan = { ...plan("SELECT 1"), source: "raw" };
		const rolled: QueryPlan = { ...plan("SELECT 1"), source: "rollup" };
		expect(await keyFor(raw)).not.toBe(await keyFor(rolled));
	});
});

describe("ttlFor", () => {
	const now = Date.parse("2026-09-22T20:00:00Z");
	const ending = (iso: string) => plan(`WHERE ts < TIMESTAMP '${iso}'`);

	it("keeps a settled window for a long time", () => {
		// Nothing will ever be added to a range the table has finished with.
		expect(ttlFor(ending("2026-09-01 00:00:00.000"), now)).toBe(3600);
	});

	it("keeps a window running up to now only until the next roll", () => {
		expect(ttlFor(ending("2026-09-22 20:00:00.000"), now)).toBe(300);
	});

	it("treats a window inside the settling period as live", () => {
		// Half an hour ago is still gaining rows: the partition predicate is
		// widened by an hour of lag, so late arrivals still land there.
		expect(ttlFor(ending("2026-09-22 19:30:00.000"), now)).toBe(300);
	});

	it("is cautious when it cannot find a window at all", () => {
		expect(ttlFor(plan("SELECT count(*) FROM events"), now)).toBe(300);
	});
});

describe("CachedEngine", () => {
	it("runs the query once and serves the repeat from cache", async () => {
		const { inner, calls } = engine();
		const cached = new CachedEngine(inner, new MemoryQueryCache());
		const p = funnelQuery(
			{
				window: { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-08-30T00:00:00Z") },
				steps: [{ event: "a" }, { event: "b" }],
				conversion_window_s: 14 * 86_400,
			},
			RAW,
		);

		const first = await cached.run(p);
		const second = await cached.run(p);

		expect(calls()).toBe(1);
		expect(first.cached).toBe(false);
		expect(second.cached).toBe(true);
		expect(second.rows).toEqual(first.rows);
		expect(cached.hits).toBe(1);
		expect(cached.misses).toBe(1);
	});

	it("says when the engine computed an answer, and serves that time with the cached copy", async () => {
		const { inner } = engine();
		let now = Date.parse("2026-09-24T10:00:00Z");
		const cached = new CachedEngine(inner, new MemoryQueryCache(), { now: () => now });
		const p = plan("SELECT 1 FROM t WHERE ts < TIMESTAMP '2026-06-01 00:00:00'");

		const first = await cached.run(p);
		now += 60_000;
		const second = await cached.run(p);

		expect(first.computed_at).toBe(Date.parse("2026-09-24T10:00:00Z"));
		expect(second.cached).toBe(true);
		expect(second.computed_at).toBe(first.computed_at);
	});

	it("asks again for a different question", async () => {
		const { inner, calls } = engine();
		const cached = new CachedEngine(inner, new MemoryQueryCache());
		await cached.run(plan("SELECT 1"));
		await cached.run(plan("SELECT 2"));
		expect(calls()).toBe(2);
	});

	it("asks again once the answer has expired", async () => {
		let now = 1_000_000;
		const { inner, calls } = engine();
		const cached = new CachedEngine(inner, new MemoryQueryCache(() => now), { now: () => now });
		const p = plan("WHERE ts < TIMESTAMP '2030-01-01 00:00:00.000'"); // live window

		await cached.run(p);
		now += 299_000;
		await cached.run(p);
		expect(calls()).toBe(1);
		now += 2_000; // past the 300 s live TTL
		await cached.run(p);
		expect(calls()).toBe(2);
	});

	it("answers even when the cache cannot be read", async () => {
		// A cache that is down should cost latency and nothing else.
		const { inner, calls } = engine();
		const broken = {
			get: async () => {
				throw new Error("cache down");
			},
			put: async () => {},
		};
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const cached = new CachedEngine(inner, broken);

		const result = await cached.run(plan("SELECT 1"));
		expect(result.rows).toEqual([{ n: 1 }]);
		expect(calls()).toBe(1);
		error.mockRestore();
	});

	it("answers even when the cache cannot be written", async () => {
		const { inner } = engine();
		const broken = {
			get: async () => null,
			put: async () => {
				throw new Error("cache full");
			},
		};
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const cached = new CachedEngine(inner, broken);
		await expect(cached.run(plan("SELECT 1"))).resolves.toMatchObject({ rows: [{ n: 1 }] });
		error.mockRestore();
	});

	it("does not make the caller wait for the write when given a waitUntil", async () => {
		const { inner } = engine();
		const pending: Array<Promise<unknown>> = [];
		let settled = false;
		const slow = {
			get: async () => null,
			put: async () => {
				await new Promise((r) => setTimeout(r, 30));
				settled = true;
			},
		};
		const cached = new CachedEngine(inner, slow, { waitUntil: (p) => pending.push(p) });

		await cached.run(plan("SELECT 1"));
		expect(settled).toBe(false);
		await Promise.all(pending);
		expect(settled).toBe(true);
	});

	it("keeps the scan size on the answer it serves back", async () => {
		const { inner } = engine();
		const cached = new CachedEngine(inner, new MemoryQueryCache());
		await cached.run(plan("SELECT 1"));
		const hit = await cached.run(plan("SELECT 1"));
		// So a budget report still knows what the query cost when it did run.
		expect(hit.scanned_bytes).toBe(2_890_000);
	});
});

describe("not trusting the cache", () => {
	it("bypasses the cache when asked, and refreshes what is there", async () => {
		// The escape hatch for "this number looks wrong": asking again must be
		// able to mean asking the engine, not re-reading the same answer.
		const { inner, calls } = engine();
		const store = new MemoryQueryCache();
		const warm = new CachedEngine(inner, store);
		await warm.run(plan("SELECT 1"));
		expect(calls()).toBe(1);

		const bypassing = new CachedEngine(inner, store, { bypass: true });
		const fresh = await bypassing.run(plan("SELECT 1"));
		expect(calls()).toBe(2);
		expect(fresh.cached).toBe(false);
	});

	// Verification samples only settled windows, so these ask for one that ended
	// long before the clock they are given.
	const NOW = Date.parse("2026-09-22T20:00:00Z");
	const settled = plan("SELECT 1 WHERE ts < TIMESTAMP '2026-09-01 00:00:00.000'");
	const sampling = { verify_fraction: 1, random: () => 0, now: () => NOW };

	it("checks a sampled hit against the engine and says nothing when they agree", async () => {
		const { inner, calls } = engine();
		const cached = new CachedEngine(inner, new MemoryQueryCache(), sampling);
		await cached.run(settled);
		const hit = await cached.run(settled);
		// One for the miss, one for the verification of the hit.
		expect(calls()).toBe(2);
		expect(cached.mismatches).toBe(0);
		expect(hit.cached).toBe(true);
	});

	it("shouts when a sampled hit disagrees with the engine", async () => {
		// A cache that serves something the engine would not is not a
		// performance problem, it is a correctness one.
		let answer = [{ n: 1 }];
		const inner: QueryEngine = { run: async () => ({ rows: answer }) };
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const cached = new CachedEngine(inner, new MemoryQueryCache(), sampling);

		await cached.run(settled);
		answer = [{ n: 999 }]; // the cache's copy is now wrong
		await cached.run(settled);

		expect(cached.mismatches).toBe(1);
		expect(error).toHaveBeenCalledWith(
			"query cache served an answer the engine disagrees with",
			expect.stringContaining("999"),
		);
		error.mockRestore();
	});

	it("serves the engine's answer when they disagree, and keeps it in place of the wrong one", async () => {
		// Detecting a wrong answer and serving it anyway would make the check
		// decoration. The engine has just been asked; its answer is the one to give.
		let answer = [{ n: 1 }];
		const inner: QueryEngine = { run: async () => ({ rows: answer }) };
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const store = new MemoryQueryCache(() => NOW);
		const cached = new CachedEngine(inner, store, sampling);

		await cached.run(settled);
		answer = [{ n: 999 }];
		const checked = await cached.run(settled);

		expect(checked.rows).toEqual([{ n: 999 }]);
		expect(checked.cached).toBe(false);
		// And the next asker, sampled or not, gets the corrected answer.
		const unsampled = new CachedEngine(inner, store, { now: () => NOW });
		expect((await unsampled.run(settled)).rows).toEqual([{ n: 999 }]);
		error.mockRestore();
	});

	it("does not check a live window, whose answer is allowed to trail by a roll", async () => {
		// Up to five minutes behind is the documented freshness. A difference
		// there is the cache doing its job, and sampling it would raise a false
		// alarm on every dashboard that shows today.
		let answer = [{ n: 1 }];
		let calls = 0;
		const inner: QueryEngine = {
			run: async () => {
				calls++;
				return { rows: answer };
			},
		};
		const live = plan("SELECT 1 WHERE ts < TIMESTAMP '2026-09-22 20:00:00.000'");
		const cached = new CachedEngine(inner, new MemoryQueryCache(() => NOW), sampling);

		await cached.run(live);
		answer = [{ n: 2 }]; // a roll landed
		const hit = await cached.run(live);

		expect(calls).toBe(1);
		expect(hit.rows).toEqual([{ n: 1 }]);
		expect(cached.mismatches).toBe(0);
	});

	it("never verifies when the fraction is zero, which is the default", async () => {
		const { inner, calls } = engine();
		const cached = new CachedEngine(inner, new MemoryQueryCache(), { random: () => 0 });
		await cached.run(plan("SELECT 1"));
		await cached.run(plan("SELECT 1"));
		expect(calls()).toBe(1);
	});

	it("still answers when verification itself fails", async () => {
		let first = true;
		const inner: QueryEngine = {
			run: async () => {
				if (first) {
					first = false;
					return { rows: [{ n: 1 }] };
				}
				throw new Error("engine down");
			},
		};
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const cached = new CachedEngine(inner, new MemoryQueryCache(() => NOW), sampling);
		await cached.run(settled);
		const hit = await cached.run(settled);
		expect(hit.rows).toEqual([{ n: 1 }]);
		expect(hit.cached).toBe(true);
		expect(cached.mismatches).toBe(0);
		expect(error).toHaveBeenCalledWith("query cache verification could not run", expect.anything());
		error.mockRestore();
	});
});

describe("an epoch in the key", () => {
	// What an erasure moves: an answer kept before it must not be read after,
	// though its SQL, and so its own key, is the same.
	const epochs = (start: string) => {
		let at = start;
		return {
			read: async () => at,
			move: (to: string) => {
				at = to;
			},
		};
	};

	it("serves a repeat under the same epoch, and nothing kept before it moved", async () => {
		const { inner, calls } = engine();
		const epoch = epochs("1");
		const cached = new CachedEngine(inner, epochCache(new MemoryQueryCache(), epoch.read));
		const p = plan("SELECT count(*) FROM events WHERE ts < TIMESTAMP '2026-06-01 00:00:00.000'");

		expect((await cached.run(p)).cached).toBe(false);
		expect((await cached.run(p)).cached).toBe(true);
		expect(calls()).toBe(1);

		// A person in that count is erased: the same SQL, asked again of the engine.
		epoch.move("2");
		expect((await cached.run(p)).cached).toBe(false);
		expect(calls()).toBe(2);
		expect((await cached.run(p)).cached).toBe(true);
		expect(calls()).toBe(2);
	});

	it("keys two projects' epochs apart in one cache", async () => {
		const { inner, calls } = engine();
		const store = new MemoryQueryCache();
		const ours = epochs("1");
		const theirs = epochs("1");
		const p = plan("SELECT 1");
		await new CachedEngine(inner, epochCache(store, ours.read)).run(p);
		// The other project's erasure moves its own epoch, not ours.
		theirs.move("2");
		expect((await new CachedEngine(inner, epochCache(store, ours.read)).run(p)).cached).toBe(true);
		expect((await new CachedEngine(inner, epochCache(store, theirs.read)).run(p)).cached).toBe(
			false,
		);
		expect(calls()).toBe(2);
	});

	it("keeps an answer under the epoch read before the engine was asked", async () => {
		// The epoch moves while the engine is answering: what it answers may hold
		// the erased person, so it is kept where nobody reads after the move.
		const epoch = epochs("1");
		let calls = 0;
		const inner: QueryEngine = {
			run: async () => {
				calls++;
				if (calls === 1) epoch.move("2");
				return { rows: [{ n: calls }] };
			},
		};
		const store = new MemoryQueryCache();
		const p = plan("SELECT 1");
		await new CachedEngine(inner, epochCache(store, epoch.read)).run(p);
		const after = await new CachedEngine(inner, epochCache(store, epoch.read)).run(p);
		expect(after.cached).toBe(false);
		expect(after.rows).toEqual([{ n: 2 }]);
	});

	it("does so for a refresh too, which reads nothing but still keeps its answer", async () => {
		const epoch = epochs("1");
		let calls = 0;
		const inner: QueryEngine = {
			run: async () => {
				calls++;
				if (calls === 1) epoch.move("2");
				return { rows: [{ n: calls }] };
			},
		};
		const store = new MemoryQueryCache();
		const p = plan("SELECT 1");
		await new CachedEngine(inner, epochCache(store, epoch.read), { bypass: true }).run(p);
		const after = await new CachedEngine(inner, epochCache(store, epoch.read)).run(p);
		expect(after.cached).toBe(false);
		expect(calls).toBe(2);
	});

	it("neither reads nor keeps an answer where the epoch cannot be read", async () => {
		const { inner, calls } = engine();
		const store = new MemoryQueryCache();
		const put = vi.spyOn(store, "put");
		const get = vi.spyOn(store, "get");
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const unknown = new CachedEngine(
			inner,
			epochCache(store, async () => null),
		);
		const failing = new CachedEngine(
			inner,
			epochCache(store, async () => {
				throw new Error("the object is away");
			}),
		);
		const p = plan("SELECT 1");

		for (const cached of [unknown, unknown, failing, failing]) {
			const answer = await cached.run(p);
			expect(answer.cached).toBe(false);
			expect(answer.rows).toEqual([{ n: 1 }]);
			expect(typeof answer.computed_at).toBe("number");
		}
		expect(calls()).toBe(4);
		expect(put).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalled();
		error.mockRestore();
	});

	it("reads and writes only keys it made, so nothing goes around the epoch", async () => {
		const store = new MemoryQueryCache();
		const epoch = epochs("1");
		const scoped = epochCache(store, epoch.read);
		const own = await keyFor(plan("SELECT 1"));
		// The question's own key, as a caller that skipped `keyed` would use it.
		await scoped.put(own, { rows: [{ n: 1 }] }, 60);
		expect(await store.get(own)).toBeNull();
		await store.put(own, { rows: [{ n: 1 }] }, 60);
		expect(await scoped.get(own)).toBeNull();

		const keyed = (await scoped.keyed?.(own)) as string;
		expect(keyed).not.toBe(own);
		await scoped.put(keyed, { rows: [{ n: 2 }] }, 60);
		expect(await scoped.get(keyed)).toEqual({ rows: [{ n: 2 }] });
	});

	it("asks the epoch once for questions asked at once, and again for the next", async () => {
		const { inner } = engine();
		let reads = 0;
		// Slow enough that the four are all waiting on it together.
		const slow = async () => {
			reads++;
			await new Promise((resolve) => setTimeout(resolve, 25));
			return "1";
		};
		const cached = new CachedEngine(inner, epochCache(new MemoryQueryCache(), slow));
		await Promise.all([1, 2, 3, 4].map((n) => cached.run(plan(`SELECT ${n}`))));
		expect(reads).toBe(1);
		await cached.run(plan("SELECT 5"));
		expect(reads).toBe(2);
	});
});
