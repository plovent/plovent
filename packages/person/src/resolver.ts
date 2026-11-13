/**
 * The person layer on Durable Objects, with the caches that keep them off the
 * hot path. Each cache holds a distinct id's person as stored — or that it has
 * none, which is what keeps personless traffic from asking twice.
 *
 *   L1  isolate-local Map   free, survives requests on a warm isolate
 *   L2  Cache API           free, colo-local, survives isolate churn
 *   L3  PersonDO            billed — the number this design exists to keep low
 *
 * An invocation that counts its subrequests (`DOPersonResolverOptions.calls`,
 * an ingest queue's consumer) asks the colo's cache within its share of the
 * Cache API's calls, and its objects only while it has calls to spare.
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
import { personCell } from "./pool.ts";
import { type CacheEntry, type PersonCache, PersonLayer } from "./layer.ts";
import { Allowance, type Calls, PERSON_CACHE_CALLS } from "./subrequests.ts";

const CACHE_TTL_SECONDS = 300;
const CACHE_ORIGIN = "https://person.plovent.internal";

/** Isolate-local. Bounded so a long-lived isolate cannot grow without limit. */
const MAX_LOCAL_ENTRIES = 5_000;

/**
 * And bounded by what its entries hold, each counted as its JSON's length:
 * a person's properties may be half a megabyte, and 5,000 of those are twenty
 * isolates' memory. One past `MAX_LOCAL_ENTRY_CHARS` is kept by neither
 * cache, and is asked of its object each time: so a cached person is always
 * small, and what a call holds of the others is what it asked their objects
 * for (`allow`), where a hundred read from the colo's cache at once were an
 * isolate's memory. The rest are kept to `MAX_LOCAL_CHARS` between them, the
 * oldest dropped first, an eighth of an isolate's 128 MB as text and some
 * three times that read into objects.
 */
export const MAX_LOCAL_ENTRY_CHARS = 64_000;
export const MAX_LOCAL_CHARS = 16_000_000;

const local = new Map<string, { entry: CacheEntry; expires: number; chars: number }>();
let localChars = 0;

function forget(key: string): void {
	const kept = local.get(key);
	if (!kept) return;
	local.delete(key);
	localChars -= kept.chars;
}

/** What the isolate keeps, for tests: how many persons, and their JSON's length together. */
export function localCacheSize(): { entries: number; chars: number } {
	return { entries: local.size, chars: localChars };
}

export interface DOPersonResolverOptions {
	namespace: DurableObjectNamespace<PersonDO>;
	/** For non-blocking cache writes. */
	waitUntil: (promise: Promise<unknown>) => void;
	cache?: Cache;
	now?: () => number;
	/**
	 * The invocation's subrequests, where it counts them (`PersonLayerOptions.calls`):
	 * the colo's cache is then asked `PERSON_CACHE_CALLS` times at most, each a
	 * subrequest too, and past that, or with no more than `keep` left, a person
	 * is asked of their object and kept in the isolate alone.
	 */
	calls?: Calls;
}

export class DOPersonResolver extends PersonLayer {
	constructor(options: DOPersonResolverOptions) {
		const now = options.now ?? (() => Date.now());
		super({
			objects: (projectId, personId) => personCell(options.namespace, projectId, personId),
			cache: new TieredCache(options.waitUntil, options.cache, now, options.calls),
			...(options.calls ? { calls: options.calls } : {}),
		});
	}
}

class TieredCache implements PersonCache {
	private readonly waitUntil: (promise: Promise<unknown>) => void;
	private readonly cache: Cache | undefined;
	private readonly now: () => number;
	private readonly calls: Calls | undefined;
	/** What is left of the invocation's Cache API calls for its persons. */
	private readonly cacheCalls = new Allowance(PERSON_CACHE_CALLS);

	constructor(
		waitUntil: (promise: Promise<unknown>) => void,
		cache: Cache | undefined,
		now: () => number,
		calls?: Calls,
	) {
		this.waitUntil = waitUntil;
		this.cache = cache;
		this.now = now;
		this.calls = calls;
	}

	/** The colo's cache, where it may be asked once more: always, where the invocation counts no calls. */
	private colo(): Cache | undefined {
		if (!this.cache || !this.calls) return this.cache;
		const { allowance, keep } = this.calls;
		if (allowance.left <= keep || !this.cacheCalls.take(1)) return undefined;
		allowance.spend(1);
		return this.cache;
	}

	async get(projectId: string, distinctId: string): Promise<CacheEntry | null> {
		const key = cacheKey(projectId, distinctId);
		const hit = local.get(key);
		if (hit && hit.expires > this.now()) return hit.entry;
		if (hit) forget(key);

		const cache = this.colo();
		if (!cache) return null;
		const response = await cache.match(new Request(key));
		if (!response) return null;
		try {
			const text = await response.text();
			// Kept before no cache kept one so big: not read into an object.
			if (text.length > MAX_LOCAL_ENTRY_CHARS) return null;
			const entry = JSON.parse(text) as CacheEntry;
			this.remember(key, entry, text.length);
			return { person: entry.person, chars: text.length };
		} catch {
			return null;
		}
	}

	set(projectId: string, distinctId: string, person: PersonRef | null): void {
		const key = cacheKey(projectId, distinctId);
		const entry: CacheEntry = { person };
		const text = JSON.stringify(entry);
		this.remember(key, entry, text.length);
		const cache = this.colo();
		if (cache && text.length > MAX_LOCAL_ENTRY_CHARS) {
			// What the colo held of them, smaller, is no longer who they are.
			this.waitUntil(cache.delete(new Request(key)));
		} else if (cache) {
			const response = new Response(text, {
				headers: {
					"content-type": "application/json",
					"cache-control": `max-age=${CACHE_TTL_SECONDS}`,
				},
			});
			this.waitUntil(cache.put(new Request(key), response));
		}
	}

	delete(projectId: string, distinctId: string): void {
		const key = cacheKey(projectId, distinctId);
		forget(key);
		// Out of calls, the colo keeps what it had until it expires, as another colo does.
		const cache = this.colo();
		if (cache) this.waitUntil(cache.delete(new Request(key)));
	}

	private remember(key: string, entry: CacheEntry, chars: number): void {
		forget(key);
		if (chars > MAX_LOCAL_ENTRY_CHARS) return;
		// Cheapest eviction that cannot degenerate: drop the oldest insertion.
		while (local.size >= MAX_LOCAL_ENTRIES || localChars + chars > MAX_LOCAL_CHARS) {
			const oldest = local.keys().next();
			if (oldest.done) break;
			forget(oldest.value);
		}
		local.set(key, { entry, expires: this.now() + CACHE_TTL_SECONDS * 1000, chars });
		localChars += chars;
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
		forget(key);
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
	localChars = 0;
}
