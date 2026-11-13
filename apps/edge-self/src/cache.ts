/**
 * The Worker's cache, every key made this deployment's own.
 *
 * Cloudflare keeps one cache a zone, and what the packages keep there goes
 * by made-up addresses, the same in every deployment: a token by
 * `tokens.plovent.invalid/<hash>`, a project's flags by
 * `flags.plovent.invalid/<project>`, an answer by its digest. Two
 * deployments on one zone's hostnames, a staging beside production, would
 * each read what the other kept: a token checked at one let in at the other
 * for its minute, one's flags and answers given for the other's project of
 * the same id. So the deployment's own address (`PUBLIC_URL`) goes first in
 * each key's path. One that names no address keeps its keys as they are: a
 * workers.dev address, where the cache keeps nothing anyway, or a config
 * from before the var.
 */

/** What of the cache the packages use. */
type Kept = Pick<Cache, "match" | "put" | "delete">;

const scoped = new Map<string, Cache>();

/** The address as a path segment, or null where there is none to read. */
function scopeOf(address: string | undefined): string | null {
	if (!address) return null;
	try {
		return encodeURIComponent(new URL(address).host);
	} catch {
		return null;
	}
}

/** `cache`, each key's path under `scope`. */
export function scopedCache(cache: Kept, scope: string): Cache {
	const keyed = (key: RequestInfo | URL): Request => {
		const request = new Request(key);
		const url = new URL(request.url);
		url.pathname = `/${scope}${url.pathname}`;
		return new Request(url, request);
	};
	const kept: Kept = {
		match: (key, options) => cache.match(keyed(key), options),
		put: (key, response) => cache.put(keyed(key), response),
		delete: (key, options) => cache.delete(keyed(key), options),
	};
	return kept as Cache;
}

/** The deployment's cache: `caches.default`, keyed under its own address where it names one. */
export function cacheOf(env: { PUBLIC_URL?: string }): Cache {
	const scope = scopeOf(env.PUBLIC_URL);
	if (scope === null) return caches.default;
	let cache = scoped.get(scope);
	if (!cache) {
		cache = scopedCache(caches.default, scope);
		scoped.set(scope, cache);
	}
	return cache;
}
