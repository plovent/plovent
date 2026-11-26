/**
 * The hosts a site's own server served a page on (API.md §5.16,
 * `sitehosts.ts`): which hosts are kept at all, when one is written, what
 * a full list does with a new one, which count and in what order, and what
 * an isolate sends its project's object.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	countedSiteHosts,
	forgetSiteHostsSent,
	memorySiteHosts,
	SITE_HOST_COUNTED_MS,
	SITE_HOST_SEEN_EVERY_MS,
	SITE_HOSTS_KEPT,
	siteHostRegistry,
	siteHostsAfter,
	vouchableHost,
} from "./sitehosts.ts";
import { MemoryFlagStore } from "./store.ts";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 1);

beforeEach(() => forgetSiteHostsSent());

describe("a host a site's own server served a page on", () => {
	it("is kept only where the deployment could fetch a page of it: a name on the internet, no port", () => {
		expect(vouchableHost("WWW.Example.com")).toBe("www.example.com");
		expect(vouchableHost("shop.example.co.uk.")).toBe("shop.example.co.uk");
		expect(vouchableHost("preview-1a2b.acme.workers.dev")).toBe("preview-1a2b.acme.workers.dev");
		for (const host of [
			"localhost",
			"localhost:5173",
			"www.example.com:8443",
			"127.0.0.1",
			"10.0.0.8",
			"[::1]",
			"0x7f.0.0.1",
			"intranet",
			"shop.local",
			"api.internal",
			"site.test",
			"app.localhost",
			"metadata.google.internal",
			"*.example.com",
			"exa mple.com",
			"example.com/path",
			"https://example.com",
			"-bad.example.com",
			`${"a".repeat(64)}.example.com`,
			"",
		]) {
			expect(vouchableHost(host), host).toBeNull();
		}
	});

	it("is written when it is new, and again only a day after it was last written", () => {
		const rows = memorySiteHosts();
		expect(rows.see(["www.example.com"], T0)).toBe(1);
		expect(rows.seen()).toEqual([
			{ host: "www.example.com", first_seen: T0, last_seen: T0, days: 1 },
		]);
		// Every page served within the day writes nothing.
		for (const later of [1, 60_000, DAY - 1]) {
			expect(siteHostsAfter(rows.seen(), ["www.example.com"], T0 + later)).toBeNull();
			expect(rows.see(["WWW.example.com"], T0 + later)).toBe(0);
		}
		expect(rows.see(["www.example.com", "localhost:5173", "10.0.0.8"], T0 + DAY)).toBe(1);
		expect(rows.seen()).toEqual([
			{ host: "www.example.com", first_seen: T0, last_seen: T0 + DAY, days: 2 },
		]);
		expect(SITE_HOST_SEEN_EVERY_MS).toBe(DAY);
	});

	it("never pushes out a host still served on: a full list takes a new one only in place of one no longer counted", () => {
		const rows = memorySiteHosts();
		const names = Array.from({ length: SITE_HOSTS_KEPT }, (_, i) => `h${i}.example.com`);
		expect(rows.see(names, T0)).toBe(SITE_HOSTS_KEPT);
		// One more, the same day or a month on with every one of them still seen: not kept.
		expect(rows.see(["late.example.com"], T0 + 1)).toBe(0);
		expect(rows.see(names.slice(1), T0 + 20 * DAY)).toBe(SITE_HOSTS_KEPT - 1);
		expect(rows.see(["late.example.com"], T0 + SITE_HOST_COUNTED_MS)).toBe(0);
		expect(rows.seen().map((row) => row.host)).not.toContain("late.example.com");
		// Past the 30 days the first went unseen, its place is the new one's, and only its.
		expect(rows.see(["late.example.com"], T0 + SITE_HOST_COUNTED_MS + 1)).toBe(1);
		const kept = rows.seen().map((row) => row.host);
		expect(kept).toHaveLength(SITE_HOSTS_KEPT);
		expect(kept).toContain("late.example.com");
		expect(kept).not.toContain("h0.example.com");
		expect(kept).toContain("h1.example.com");
	});

	it("counts for 30 days after it was last seen, the one seen on the most days first", () => {
		const rows = memorySiteHosts();
		rows.see(["preview.acme.workers.dev"], T0);
		rows.see(["www.example.com", "old.example.com"], T0 + 1);
		rows.see(["www.example.com"], T0 + 2 * DAY);
		rows.see(["www.example.com", "preview.acme.workers.dev"], T0 + 10 * DAY);
		const at = (now: number) => countedSiteHosts(rows.seen(), now).map((row) => row.host);
		// Three days, then two, then one.
		expect(at(T0 + 10 * DAY)).toEqual([
			"www.example.com",
			"preview.acme.workers.dev",
			"old.example.com",
		]);
		expect(at(T0 + 1 + SITE_HOST_COUNTED_MS)).toContain("old.example.com");
		expect(at(T0 + 2 + SITE_HOST_COUNTED_MS)).toEqual([
			"www.example.com",
			"preview.acme.workers.dev",
		]);
		expect(at(T0 + 10 * DAY + SITE_HOST_COUNTED_MS + 1)).toEqual([]);
		// Seen as often, the one seen first is first.
		expect(
			countedSiteHosts(
				[
					{ host: "b.example.com", first_seen: T0 + 5, last_seen: T0 + DAY, days: 2 },
					{ host: "a.example.com", first_seen: T0 + 9, last_seen: T0 + DAY, days: 2 },
				],
				T0 + DAY,
			).map((row) => row.host),
		).toEqual(["b.example.com", "a.example.com"]);
		// What is kept is read as strictly as what is sent: a row that is no name on the internet counts for nothing.
		expect(
			countedSiteHosts(
				[
					{ host: "localhost", first_seen: T0, last_seen: T0, days: 9 },
					{ host: "10.0.0.8", first_seen: T0, last_seen: T0, days: 9 },
					{ host: "WWW.example.com", first_seen: T0, last_seen: T0, days: 9 },
				],
				T0,
			),
		).toEqual([]);
	});
});

describe("what an isolate sends its project's object", () => {
	function registry(store = new MemoryFlagStore()) {
		let now = T0;
		const calls: Array<[project: string, hosts: readonly string[]]> = [];
		const waiting: Promise<unknown>[] = [];
		const seen = siteHostRegistry(
			(project) => ({
				seeSiteHosts: async (hosts, at) => {
					calls.push([project, hosts]);
					return store.seeSiteHosts(hosts, at);
				},
			}),
			(promise) => waiting.push(promise),
			() => now,
		);
		return {
			seen,
			calls,
			store,
			settle: () => Promise.all(waiting),
			at: (next: number) => {
				now = next;
			},
		};
	}

	it("is a host once a day, off the response path, and nothing for a host no page could be fetched of", async () => {
		const { seen, calls, store, settle, at } = registry();
		for (let i = 0; i < 50; i++) seen.see("shop", "www.example.com");
		seen.see("shop", "WWW.EXAMPLE.COM");
		seen.see("shop", "localhost:8787");
		seen.see("shop", "192.168.1.4");
		expect(calls).toEqual([["shop", ["www.example.com"]]]);
		// Another project's is its own.
		seen.see("blog", "www.example.com");
		expect(calls).toHaveLength(2);
		at(T0 + DAY - 1);
		seen.see("shop", "www.example.com");
		expect(calls).toHaveLength(2);
		at(T0 + DAY);
		seen.see("shop", "www.example.com");
		expect(calls).toHaveLength(3);
		await settle();
		expect(await store.siteHostsSeen()).toEqual([
			{ host: "www.example.com", first_seen: T0, last_seen: T0 + DAY, days: 2 },
		]);
	});

	it("sends a host again with a later page where the call failed", async () => {
		const failed = vi.spyOn(console, "error").mockImplementation(() => undefined);
		let down = true;
		const calls: string[] = [];
		const waiting: Promise<unknown>[] = [];
		const seen = siteHostRegistry(
			() => ({
				seeSiteHosts: async (hosts) => {
					calls.push(...hosts);
					if (down) throw new Error("object unreachable");
					return 1;
				},
			}),
			(promise) => waiting.push(promise),
			() => T0,
		);
		seen.see("shop", "www.example.com");
		await Promise.all(waiting);
		expect(failed).toHaveBeenCalledOnce();
		down = false;
		seen.see("shop", "www.example.com");
		seen.see("shop", "www.example.com");
		expect(calls).toEqual(["www.example.com", "www.example.com"]);
		failed.mockRestore();
	});

	it("costs no call a request where a site answers on any name under its domain", () => {
		const { seen, calls, at } = registry();
		for (let i = 0; i < 1_000; i++) seen.see("shop", `x${i}.example.com`);
		// Only so many are remembered, and one past them waits: 64 calls, not 1,000.
		expect(calls).toHaveLength(64);
		seen.see("shop", "www.example.com");
		expect(calls).toHaveLength(64);
		// A day on, their places are free again.
		at(T0 + DAY);
		seen.see("shop", "www.example.com");
		expect(calls).toHaveLength(65);
		expect(calls.at(-1)).toEqual(["shop", ["www.example.com"]]);
	});
});
