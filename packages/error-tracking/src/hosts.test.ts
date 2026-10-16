/**
 * The hosts a project's source maps may be fetched from (API.md §5.22): its
 * `source_map_hosts` where it lists any, else the site of the page the
 * exception came from.
 */

import { describe, expect, it } from "vitest";
import { sourceMapHosts } from "./hosts.ts";

const at = (url: string) => new URL(url);

describe("sourceMapHosts", () => {
	it("reaches the page's own host, and every host of its registrable domain", () => {
		const refuses = sourceMapHosts(undefined, "https://www.example.com");
		expect(refuses(at("https://www.example.com/app.js"))).toBeUndefined();
		expect(refuses(at("https://cdn.example.com/app.js"))).toBeUndefined();
		expect(refuses(at("https://example.com/app.js"))).toBeUndefined();
		expect(refuses(at("https://cdn.jsdelivr.net/npm/x/app.js"))).toMatch(
			/^cdn\.jsdelivr\.net is not the site of the page the exception came from, www\.example\.com/,
		);
	});

	it("keeps a public suffix's sites apart, as the Public Suffix List does", () => {
		const refuses = sourceMapHosts([], "https://mine.github.io");
		expect(refuses(at("https://mine.github.io/app.js"))).toBeUndefined();
		expect(refuses(at("https://theirs.github.io/app.js"))).toBeDefined();
		const uk = sourceMapHosts([], "https://shop.example.co.uk");
		expect(uk(at("https://static.example.co.uk/app.js"))).toBeUndefined();
		expect(uk(at("https://other.co.uk/app.js"))).toBeDefined();
	});

	it("reaches only the hosts the setting lists, where it lists any", () => {
		const refuses = sourceMapHosts(
			["cdn.example.net", "*.assets.example.org"],
			"https://www.example.com",
		);
		expect(refuses(at("https://cdn.example.net/app.js"))).toBeUndefined();
		expect(refuses(at("https://assets.example.org/app.js"))).toBeUndefined();
		expect(refuses(at("https://eu.assets.example.org/app.js"))).toBeUndefined();
		// The page's own site no longer, once the setting says which.
		expect(refuses(at("https://www.example.com/app.js"))).toMatch(/source_map_hosts setting lists/);
		expect(refuses(at("https://evil-assets.example.org/app.js"))).toBeDefined();
	});

	it("reaches none from a request that came from no page, until the setting lists them", () => {
		expect(sourceMapHosts([], null)(at("https://www.example.com/app.js"))).toMatch(
			/came from no page/,
		);
		expect(
			sourceMapHosts(["www.example.com"], null)(at("https://www.example.com/a.js")),
		).toBeUndefined();
	});

	it("fetches only http and https", () => {
		const refuses = sourceMapHosts(["*.example.com"], null);
		expect(refuses(at("file:///etc/passwd"))).toMatch(/only http and https/);
		expect(refuses(at("ftp://files.example.com/app.js"))).toMatch(/only http and https/);
	});

	it("matches hosts whatever their case, or a trailing dot", () => {
		const refuses = sourceMapHosts([" CDN.Example.com. "], null);
		expect(refuses(at("https://cdn.example.com./app.js"))).toBeUndefined();
	});
});
