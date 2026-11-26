// The hosts a project's site's own server served a page on (API.md §5.16),
// held to one set of cases twice: the project's FlagsDO, on Durable Object
// SQLite in workerd, and the in-memory store the API's own tests stand on.

import { env } from "cloudflare:workers";
import {
	countedSiteHosts,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
	SITE_HOST_COUNTED_MS,
	SITE_HOSTS_KEPT,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `sitehosts${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 1);
const byHost = (rows: { host: string }[]) => rows.sort((a, b) => a.host.localeCompare(b.host));

describe.each(stores)("%s", (_name, open) => {
	it("keeps a host when it is new, and writes it again only a day after it was last written", async () => {
		const store = open();
		expect(await store.siteHostsSeen()).toEqual([]);
		expect(await store.seeSiteHosts(["WWW.Example.com", "shop.example.com"], T0)).toBe(2);
		// Every page served within the day is nothing to write, and a call made twice writes once.
		expect(await store.seeSiteHosts(["www.example.com"], T0 + 60_000)).toBe(0);
		expect(await store.seeSiteHosts(["www.example.com", "shop.example.com"], T0 + DAY - 1)).toBe(0);
		expect(await store.seeSiteHosts(["www.example.com"], T0 + DAY)).toBe(1);
		expect(await store.seeSiteHosts(["www.example.com"], T0 + DAY)).toBe(0);
		expect(byHost(await store.siteHostsSeen())).toEqual([
			{ host: "shop.example.com", first_seen: T0, last_seen: T0, days: 1 },
			{ host: "www.example.com", first_seen: T0, last_seen: T0 + DAY, days: 2 },
		]);
	});

	it("keeps none the deployment could fetch no page of: a port, an address, a private network's name", async () => {
		const store = open();
		expect(
			await store.seeSiteHosts(
				[
					"localhost:5173",
					"localhost",
					"www.example.com:8443",
					"127.0.0.1",
					"[::1]",
					"shop.internal",
					"site.test",
					"*.example.com",
					"not a host",
					"",
				],
				T0,
			),
		).toBe(0);
		expect(await store.siteHostsSeen()).toEqual([]);
	});

	it("keeps 20 at most, a new one only in the place of one no page was served on for 30 days", async () => {
		const store = open();
		const names = Array.from({ length: SITE_HOSTS_KEPT + 5 }, (_, i) => `h${i}.example.com`);
		expect(await store.seeSiteHosts(names, T0)).toBe(SITE_HOSTS_KEPT);
		expect(await store.seeSiteHosts(["late.example.com"], T0 + DAY)).toBe(0);
		// All but the first are still served on a month later.
		const still = names.slice(1, SITE_HOSTS_KEPT);
		expect(await store.seeSiteHosts(still, T0 + SITE_HOST_COUNTED_MS)).toBe(SITE_HOSTS_KEPT - 1);
		expect(await store.seeSiteHosts(["late.example.com"], T0 + SITE_HOST_COUNTED_MS + 1)).toBe(1);
		expect(await store.seeSiteHosts(["later.example.com"], T0 + SITE_HOST_COUNTED_MS + 2)).toBe(0);
		const kept = (await store.siteHostsSeen()).map((row) => row.host);
		expect(kept).toHaveLength(SITE_HOSTS_KEPT);
		expect(kept).toContain("late.example.com");
		expect(kept).not.toContain("h0.example.com");
		expect(kept).not.toContain("later.example.com");
		expect(kept).toEqual(expect.arrayContaining(still));
		// Those seen on the most days come first, the newest last.
		const counted = countedSiteHosts(await store.siteHostsSeen(), T0 + SITE_HOST_COUNTED_MS + 2);
		expect(counted).toHaveLength(SITE_HOSTS_KEPT);
		expect(counted[0]?.days).toBe(2);
		expect(counted.at(-1)).toMatchObject({ host: "late.example.com", days: 1 });
	});
});
