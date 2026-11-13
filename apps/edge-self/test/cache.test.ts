/**
 * The deployment's cache in workerd, against the real Cache API: what one
 * deployment keeps under a made-up address, another on the same zone, its
 * keys under its own address, does not read.
 */

import { describe, expect, it } from "vitest";
import { cacheOf, scopedCache } from "../src/cache.ts";

// A fresh key a test: `caches.default` is one store for the whole run.
const key = () => new Request(`https://tokens.plovent.invalid/${crypto.randomUUID()}`);
const kept = (body: string) =>
	new Response(body, { headers: { "cache-control": "public, max-age=60" } });

describe("the deployment's cache", () => {
	it("keeps each deployment's entries apart, though both name the same key", async () => {
		const production = cacheOf({ PUBLIC_URL: "https://plovent.example.com" });
		const staging = cacheOf({ PUBLIC_URL: "https://plovent-staging.example.com/" });
		const token = key();
		await staging.put(token, kept("staging's token"));
		expect(await production.match(token)).toBeUndefined();
		expect(await (await staging.match(token))?.text()).toBe("staging's token");
		// Nor under the bare key, where a deployment that names no address keeps its own.
		expect(await caches.default.match(token)).toBeUndefined();

		await production.put(token, kept("production's token"));
		expect(await (await staging.match(token))?.text()).toBe("staging's token");
		expect(await staging.delete(token)).toBe(true);
		expect(await staging.match(token)).toBeUndefined();
		expect(await (await production.match(token))?.text()).toBe("production's token");
	});

	it("is the same cache for the same address, however it is written", async () => {
		const one = cacheOf({ PUBLIC_URL: "https://plovent.example.com" });
		const other = cacheOf({ PUBLIC_URL: "https://plovent.example.com/" });
		const flags = key();
		await one.put(flags, kept("kept"));
		expect(await (await other.match(flags))?.text()).toBe("kept");
	});

	it("is the Worker's own cache, its keys as they are, where the deployment names no address", async () => {
		expect(cacheOf({})).toBe(caches.default);
		expect(cacheOf({ PUBLIC_URL: "" })).toBe(caches.default);
		expect(cacheOf({ PUBLIC_URL: "not an address" })).toBe(caches.default);
	});

	it("puts the scope first in the key's path, the rest of the key as it was", async () => {
		const asked: string[] = [];
		const cache = scopedCache(
			{
				match: async (request) => {
					asked.push(new Request(request).url);
					return undefined;
				},
				put: async () => {},
				delete: async () => false,
			},
			"plovent.example.com",
		);
		await cache.match(new Request("https://flags.plovent.invalid/default?v=2"));
		await cache.match("https://tokens.plovent.invalid/refused/abc");
		expect(asked).toEqual([
			"https://flags.plovent.invalid/plovent.example.com/default?v=2",
			"https://tokens.plovent.invalid/plovent.example.com/refused/abc",
		]);
	});
});
