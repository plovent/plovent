/**
 * `QueryCache` on the Cloudflare Cache API.
 *
 * The Cache API rather than KV, for two reasons. It is free and it is
 * colo-local, which suits a dashboard: the person reloading it is behind the
 * same colo as they were a minute ago, and a cross-region miss costs only the
 * query that would have run anyway. KV would be global but bills per read and
 * takes up to a minute to converge, which is the wrong trade for answers that
 * expire in five.
 *
 * The cache is keyed on a synthetic URL rather than the request, because the
 * question is the SQL and not the HTTP that asked it — two dashboards phrasing
 * the same query differently should share an answer.
 */

import type { QueryCache, QueryResult } from "@plovent/query";

/** A host that is never resolved: these requests exist only as cache keys. */
const KEY_ORIGIN = "https://query-cache.plovent.internal";

export interface CacheApiQueryCacheOptions {
	cache: Cache;
	/** Distinguishes deployments, or schema versions, sharing a colo cache. */
	prefix?: string;
}

export class CacheApiQueryCache implements QueryCache {
	private readonly cache: Cache;
	private readonly prefix: string;

	constructor(options: CacheApiQueryCacheOptions) {
		this.cache = options.cache;
		this.prefix = options.prefix ?? "v1";
	}

	private request(key: string): Request {
		return new Request(`${KEY_ORIGIN}/${this.prefix}/${key}`);
	}

	async get(key: string): Promise<QueryResult | null> {
		const response = await this.cache.match(this.request(key));
		if (!response) return null;
		try {
			return (await response.json()) as QueryResult;
		} catch {
			// A truncated or half-written entry is a miss, not a failure.
			return null;
		}
	}

	async put(key: string, value: QueryResult, ttl_seconds: number): Promise<void> {
		await this.cache.put(
			this.request(key),
			new Response(JSON.stringify(value), {
				headers: {
					"content-type": "application/json",
					// Not optional. Without a `cache-control`, workerd stores nothing
					// at all — `put` still resolves and reports no error, so the only
					// symptom is a hit rate of zero in production. `max-age` is also
					// the only thing that expires these; nothing else sweeps them.
					"cache-control": `max-age=${Math.max(1, Math.trunc(ttl_seconds))}`,
				},
			}),
		);
	}
}
