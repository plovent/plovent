/**
 * A location's cache, in memory and by a clock a test moves: what the Cache
 * API does with a response's `max-age`, and nothing else of it.
 */
export function memoryCache(now: () => number = Date.now): Cache {
	const kept = new Map<string, { body: string; until: number }>();
	const address = (key: RequestInfo | URL): string =>
		typeof key === "string" ? key : key instanceof URL ? key.href : key.url;
	const cache = {
		async match(key: RequestInfo | URL): Promise<Response | undefined> {
			const hit = kept.get(address(key));
			if (!hit || hit.until <= now()) return undefined;
			return new Response(hit.body);
		},
		async put(key: RequestInfo | URL, response: Response): Promise<void> {
			const age = /max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "");
			// Without one the Cache API keeps nothing.
			if (!age) return;
			kept.set(address(key), { body: await response.text(), until: now() + Number(age[1]) * 1000 });
		},
		async delete(key: RequestInfo | URL): Promise<boolean> {
			return kept.delete(address(key));
		},
	};
	return cache as unknown as Cache;
}
