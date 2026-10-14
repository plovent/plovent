/**
 * The person layer on Durable Objects, with the caches that keep them off the
 * hot path. Each cache holds a distinct id's person as stored — or that it has
 * none, which is what keeps personless traffic from asking twice.
 *
 *   L1  isolate-local Map   free, survives requests on a warm isolate
 *   L2  Cache API           free, colo-local, survives isolate churn
 *   L3  PersonDO            billed — the number this design exists to keep low
 *
 * ## Staleness
 *
 * A cached distinct id → person goes stale when that person merges into
 * another. The layer notices on its next write — the old person answers
 * "merged into X" — and follows it, and a merge forgets the ids it moved in
 * this colo. Other colos can keep reading the old person for up to
 * `CACHE_TTL_SECONDS`, so events from them carry it; the override the merge
 * wrote corrects them at read time. That trade is the design: the alternative
 * is a Durable Object touch on every event.
 */

import type { PersonRef } from "@plovent/ingest";
import type { PersonDO } from "./do.ts";
import { type CacheEntry, type PersonCache, PersonLayer, type PersonObject } from "./layer.ts";

const CACHE_TTL_SECONDS = 300;
const CACHE_ORIGIN = "https://person.plovent.internal";

/** Isolate-local. Bounded so a long-lived isolate cannot grow without limit. */
const MAX_LOCAL_ENTRIES = 5_000;
const local = new Map<string, { entry: CacheEntry; expires: number }>();

export interface DOPersonResolverOptions {
	namespace: DurableObjectNamespace<PersonDO>;
	/** For non-blocking cache writes. */
	waitUntil: (promise: Promise<unknown>) => void;
	cache?: Cache;
	now?: () => number;
}

export class DOPersonResolver extends PersonLayer {
	constructor(options: DOPersonResolverOptions) {
		const now = options.now ?? (() => Date.now());
		super({
			// A stub's methods are the object's methods, over RPC.
			objects: (personId) => options.namespace.getByName(personId) as unknown as PersonObject,
			cache: new TieredCache(options.waitUntil, options.cache, now),
		});
	}
}

class TieredCache implements PersonCache {
	private readonly waitUntil: (promise: Promise<unknown>) => void;
	private readonly cache: Cache | undefined;
	private readonly now: () => number;

	constructor(
		waitUntil: (promise: Promise<unknown>) => void,
		cache: Cache | undefined,
		now: () => number,
	) {
		this.waitUntil = waitUntil;
		this.cache = cache;
		this.now = now;
	}

	async get(projectId: string, distinctId: string): Promise<CacheEntry | null> {
		const key = cacheKey(projectId, distinctId);
		const hit = local.get(key);
		if (hit && hit.expires > this.now()) return hit.entry;
		if (hit) local.delete(key);

		if (!this.cache) return null;
		const response = await this.cache.match(new Request(key));
		if (!response) return null;
		try {
			const entry = (await response.json()) as CacheEntry;
			this.remember(key, entry);
			return entry;
		} catch {
			return null;
		}
	}

	set(projectId: string, distinctId: string, person: PersonRef | null): void {
		const key = cacheKey(projectId, distinctId);
		const entry: CacheEntry = { person };
		this.remember(key, entry);
		if (this.cache) {
			const response = new Response(JSON.stringify(entry), {
				headers: {
					"content-type": "application/json",
					"cache-control": `max-age=${CACHE_TTL_SECONDS}`,
				},
			});
			this.waitUntil(this.cache.put(new Request(key), response));
		}
	}

	delete(projectId: string, distinctId: string): void {
		const key = cacheKey(projectId, distinctId);
		local.delete(key);
		if (this.cache) this.waitUntil(this.cache.delete(new Request(key)));
	}

	private remember(key: string, entry: CacheEntry): void {
		if (local.size >= MAX_LOCAL_ENTRIES) {
			// Cheapest eviction that cannot degenerate: drop the oldest insertion.
			const oldest = local.keys().next();
			if (!oldest.done) local.delete(oldest.value);
		}
		local.set(key, { entry, expires: this.now() + CACHE_TTL_SECONDS * 1000 });
	}
}

/**
 * Forgets these distinct ids' persons in this isolate and this colo, for
 * erasure. Other colos' copies expire within `CACHE_TTL_SECONDS` — the same
 * window a merge accepts — so an erased person can be read from a cache
 * elsewhere for up to five minutes after. This colo's cache forgets the
 * first `limit`, a Cache API call each; the rest expire as elsewhere.
 */
export async function forgetCached(
	cache: Cache | undefined,
	projectId: string,
	distinctIds: readonly string[],
	limit = Number.POSITIVE_INFINITY,
): Promise<void> {
	let calls = 0;
	for (const distinctId of distinctIds) {
		const key = cacheKey(projectId, distinctId);
		local.delete(key);
		if (cache && calls < limit) {
			calls++;
			await cache.delete(new Request(key));
		}
	}
}

/** How long another colo may still hold an erased person. */
export const PERSON_CACHE_TTL_SECONDS = CACHE_TTL_SECONDS;

function cacheKey(projectId: string, distinctId: string): string {
	return `${CACHE_ORIGIN}/${encodeURIComponent(projectId)}/${encodeURIComponent(distinctId)}`;
}

/** Test seam: the isolate-local layer is module state by design. */
export function __clearLocalCache(): void {
	local.clear();
}
