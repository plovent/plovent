/**
 * Remembering what a query answered.
 *
 * Measured against a real deployment: the four dashboard shapes took 1–6
 * seconds each, and **the time did not track the bytes** — the same funnel
 * scanning the same 2.89 MB took 14.8 s once and 1.8 s later, while retention
 * scanned nearly twice as much and was consistently faster. That is fixed
 * per-query overhead, planning and fan-out, not reading. Nothing in front of
 * R2 SQL caches, so every reload of a dashboard pays it again, and every
 * identical query scans identically.
 *
 * So the cheapest second available is not a smaller scan; it is not running
 * the query.
 *
 * ## Why this needed `quantizeWindow` first
 *
 * The cache key is the SQL, and the SQL carries the window as literal
 * timestamps. A window built from `new Date()` has milliseconds in it, so
 * "the last seven days" asked twice a second apart is two different queries
 * and the hit rate is zero. Builders round the window down to the roll
 * interval before generating SQL, which makes the key stable for five minutes
 * — see `QUANTIZE_MS`.
 *
 * ## What it is safe to serve
 *
 * A window that ends in the past cannot change: no event will ever be added
 * to a range the table has already settled. Those answers keep for a long
 * time. A window that runs up to now gains rows on every roll, so its answer
 * keeps only until the next one. `ttlFor` draws that line, and the caller's
 * clock decides it rather than a guess baked into the key.
 *
 * ## What is not in the SQL
 *
 * A row can leave a settled window after all: a person erased is hidden from
 * every table at once, and the SQL that counted them is the same SQL after.
 * So a key may carry more than its question (`QueryCache.keyed`): the
 * project's erasure epoch (`epochCache`), which moves when an erasure hides
 * its person, and with it every answer kept before is out of reach.
 */

import { RAW_LAG_MS } from "./catalog.ts";
import type { QueryEngine, QueryPlan, QueryResult } from "./types.ts";

/**
 * Somewhere to keep answers. Deliberately small: the Cache API, KV and a Map
 * all satisfy it, and which one a deployment uses is its business.
 *
 * A `get` that fails should return `null` rather than throw — a cache that is
 * down must not take the dashboard with it.
 */
export interface QueryCache {
	get(key: string): Promise<QueryResult | null>;
	put(key: string, value: QueryResult, ttl_seconds: number): Promise<void>;
	/**
	 * The key an answer is kept under here, from its question's own
	 * (`keyFor`): asked once a question and before the engine is, so whatever
	 * else the key carries was read before the answer was computed, never
	 * after. Null: nothing is read or kept for this question. Absent, the
	 * question's key is the whole of it.
	 */
	keyed?(key: string): Promise<string | null>;
}

/**
 * `cache`, each key carrying an epoch: an answer is kept under the epoch read
 * before it was computed, and read only under the same one, so once the epoch
 * moves nothing kept before it is reached again. What a project's erasures
 * move (`erasureEpoch` in `@plovent/person`): an answer that counted or
 * listed a person is gone with them, its hour or its five minutes unspent.
 *
 * `epoch` is asked for each question, those asked at once sharing one read.
 * Where it answers null, or cannot be read, the question is neither read
 * from the cache nor kept in it: an answer nobody can vouch for is asked
 * again, never served. And a key that did not come from `keyed` is neither
 * read nor written, so nothing kept here goes around the epoch.
 */
export function epochCache(cache: QueryCache, epoch: () => Promise<string | null>): QueryCache {
	let reading: Promise<string | null> | null = null;
	const read = (): Promise<string | null> => {
		reading ??= epoch()
			.catch((error: unknown) => {
				console.error(
					"query cache's epoch unreadable",
					error instanceof Error ? error.message : "error",
				);
				return null;
			})
			.finally(() => {
				reading = null;
			});
		return reading;
	};
	const issued = new Set<string>();
	return {
		get: async (key) => (issued.has(key) ? cache.get(key) : null),
		put: async (key, value, ttl_seconds) => {
			if (issued.has(key)) await cache.put(key, value, ttl_seconds);
		},
		async keyed(key) {
			const at = await read();
			if (at === null) return null;
			const own = await digestOf(`${at}\u0000${key}`);
			issued.add(own);
			return own;
		},
	};
}

export interface CachedEngineOptions {
	/**
	 * Skip the cache and ask the engine. The answer is still stored, so this
	 * refreshes rather than merely avoids.
	 *
	 * The escape hatch matters more than it looks. A cache makes a *wrong*
	 * query fast too, and the thing an operator does when a number looks wrong
	 * is ask again — which, cached, returns the same wrong number instantly and
	 * looks like confirmation. This is how you get a real answer.
	 */
	bypass?: boolean;
	/**
	 * Fraction of cache hits to check against the engine, 0 to 1. Default 0.
	 *
	 * The cache cannot serve an answer to a different question — the key is a
	 * hash of the SQL — so this is not looking for the wrong query. It is
	 * looking for the cache itself going wrong: a truncated entry, a key
	 * collision, a backing store that lies. Those are rare and silent, which is
	 * exactly the combination worth sampling for. A mismatch is logged loudly,
	 * and the engine's answer is served and replaces the cached one.
	 *
	 * Only a settled window's answer is sampled. A live one is allowed to trail
	 * the engine by a roll — that is the freshness the docs promise — so a
	 * difference there is the cache working as designed, and checking it would
	 * raise a false alarm on every dashboard that shows today.
	 */
	verify_fraction?: number;
	/** For the sampling decision. Injectable so a test is not flaky. */
	random?: () => number;
	/** How long an answer covering a settled window keeps. Default one hour. */
	settled_ttl_seconds?: number;
	/** How long an answer that runs up to now keeps. Default five minutes. */
	live_ttl_seconds?: number;
	/** For writing to the cache without making the dashboard wait. */
	waitUntil?: (promise: Promise<unknown>) => void;
	now?: () => number;
}

const DEFAULTS = {
	settled_ttl_seconds: 3600,
	live_ttl_seconds: 300,
} satisfies Required<Pick<CachedEngineOptions, "settled_ttl_seconds" | "live_ttl_seconds">>;

/**
 * How long this plan's answer is good for.
 *
 * The question is only ever whether the window can still gain rows. It can if
 * it reaches into the period the table is still settling — the roll interval
 * plus the lag the query already widens its partition predicate by. Past
 * that, the answer is final and can be kept as long as anyone likes.
 */
export function ttlFor(plan: QueryPlan, now: number, options: CachedEngineOptions = {}): number {
	return isSettled(plan, now)
		? (options.settled_ttl_seconds ?? DEFAULTS.settled_ttl_seconds)
		: (options.live_ttl_seconds ?? DEFAULTS.live_ttl_seconds);
}

/**
 * Whether nothing can be added to the plan's window any more. Unknown counts
 * as not: a plan whose window cannot be found is treated as live.
 */
function isSettled(plan: QueryPlan, now: number): boolean {
	const end = windowEndOf(plan);
	return end !== null && end < now - RAW_LAG_MS;
}

/**
 * The latest instant the plan's window reaches, read back out of the SQL.
 *
 * Reading it from the generated SQL rather than taking it as an argument
 * keeps the cache honest: it is the query's own upper bound that decides
 * whether the answer can change, and the query is the only thing the cache
 * sees.
 */
function windowEndOf(plan: QueryPlan): number | null {
	let latest: number | null = null;
	for (const match of plan.sql.matchAll(/TIMESTAMP '([^']+)'/g)) {
		const at = Date.parse(`${(match[1] as string).replace(" ", "T")}Z`);
		if (!Number.isNaN(at) && (latest === null || at > latest)) latest = at;
	}
	return latest;
}

/**
 * A stable key for a plan. The SQL is the question; nothing else decides it,
 * though a cache may key what it keeps by more (`QueryCache.keyed`).
 */
export async function keyFor(plan: QueryPlan): Promise<string> {
	return digestOf(`${plan.source}\u0000${plan.sql}`);
}

/** SHA-256 of a text, as hex: what a key is. */
async function digestOf(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A `QueryEngine` that answers from cache where it can.
 *
 * Wraps any other engine, so it composes with R2 SQL in a deployment and with
 * DuckDB in a test. A miss runs the inner engine and stores the answer; a
 * store that fails is logged and otherwise ignored, because a broken cache
 * should cost latency and nothing else.
 */
export class CachedEngine implements QueryEngine {
	private readonly inner: QueryEngine;
	private readonly cache: QueryCache;
	private readonly options: CachedEngineOptions;
	/** Hits and misses since construction, for a deployment to report. */
	hits = 0;
	misses = 0;
	/** Sampled hits the engine disagreed with. Should always be zero. */
	mismatches = 0;

	constructor(inner: QueryEngine, cache: QueryCache, options: CachedEngineOptions = {}) {
		this.inner = inner;
		this.cache = cache;
		this.options = options;
	}

	async run(plan: QueryPlan): Promise<QueryResult> {
		// Before the engine is asked: what the key carries was read before the answer was.
		const key = await this.keyOf(plan);
		const now = this.options.now?.() ?? Date.now();
		// Nothing may be kept for it: the engine answers, and its answer is not kept.
		if (key === null) {
			this.misses++;
			const result = await this.inner.run(plan);
			return { ...result, computed_at: result.computed_at ?? now, cached: false };
		}

		let hit: QueryResult | null = null;
		if (!this.options.bypass) {
			try {
				hit = await this.cache.get(key);
			} catch (error) {
				console.error("query cache unreadable", error);
			}
		}
		if (hit) {
			this.hits++;
			if (this.sampled(plan, now)) {
				const fresh = await this.verify(plan, hit);
				// The engine's answer wins, and replaces the one that was wrong.
				if (fresh) return this.store(key, plan, fresh, now);
			}
			return { ...hit, cached: true };
		}

		this.misses++;
		return this.store(key, plan, await this.inner.run(plan), now);
	}

	/**
	 * The key a plan's answer is kept under: its own, or what the cache makes
	 * of it (`QueryCache.keyed`); null where the cache keeps nothing for it, or
	 * could not say, which costs the question its cache and nothing else.
	 */
	private async keyOf(plan: QueryPlan): Promise<string | null> {
		const own = await keyFor(plan);
		if (!this.cache.keyed) return own;
		try {
			return await this.cache.keyed(own);
		} catch (error) {
			console.error("query cache's key unreadable", error);
			return null;
		}
	}

	/** Whether to check this hit against the engine. See `verify_fraction`. */
	private sampled(plan: QueryPlan, now: number): boolean {
		const fraction = this.options.verify_fraction ?? 0;
		if (fraction <= 0 || !isSettled(plan, now)) return false;
		return (this.options.random ?? Math.random)() < fraction;
	}

	/** Keeps an answer the engine gave, and hands it back as not cached. */
	private async store(
		key: string,
		plan: QueryPlan,
		result: QueryResult,
		now: number,
	): Promise<QueryResult> {
		const stamped: QueryResult = { ...result, computed_at: result.computed_at ?? now };
		const storing = this.cache
			.put(key, stamped, ttlFor(plan, now, this.options))
			.catch((error: unknown) => {
				console.error("query cache unwritable", error);
			});
		// Storing is not the dashboard's problem: it already has its answer.
		if (this.options.waitUntil) this.options.waitUntil(storing);
		else await storing;

		return { ...stamped, cached: false };
	}

	/**
	 * Checks one served answer against the engine, and says so loudly if they
	 * differ. Counted so a deployment can alarm on it: a single mismatch means
	 * the cache is not trustworthy, and the right response is to stop using it
	 * rather than to reason about which answer was right.
	 *
	 * Returns the engine's answer when it disagrees, and `null` when it agrees
	 * or could not be asked.
	 */
	private async verify(plan: QueryPlan, served: QueryResult): Promise<QueryResult | null> {
		try {
			const fresh = await this.inner.run(plan);
			if (JSON.stringify(fresh.rows) === JSON.stringify(served.rows)) return null;
			this.mismatches++;
			console.error(
				"query cache served an answer the engine disagrees with",
				JSON.stringify({ sql: plan.sql.slice(0, 200), served: served.rows, fresh: fresh.rows }),
			);
			return fresh;
		} catch (error) {
			// A failed check is not a failed query: the caller already has an
			// answer, and this was only ever a sample.
			console.error("query cache verification could not run", error);
			return null;
		}
	}
}

/** A cache in memory. For tests, and for a single long-lived process. */
export class MemoryQueryCache implements QueryCache {
	private readonly entries = new Map<string, { value: QueryResult; expires: number }>();
	private readonly clock: () => number;

	constructor(clock: () => number = Date.now) {
		this.clock = clock;
	}

	async get(key: string): Promise<QueryResult | null> {
		const entry = this.entries.get(key);
		if (!entry) return null;
		if (entry.expires <= this.clock()) {
			this.entries.delete(key);
			return null;
		}
		return entry.value;
	}

	async put(key: string, value: QueryResult, ttl_seconds: number): Promise<void> {
		this.entries.set(key, { value, expires: this.clock() + ttl_seconds * 1000 });
	}
}
