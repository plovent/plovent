/**
 * The hosts a project's source maps may be fetched from (API.md §5.22):
 * those it names as its own, its `source_map_hosts` and the hosts its site
 * is served on, and no other; the page a request came from narrows them,
 * never widens them.
 */

import { describe, expect, it } from "vitest";
import { sourceMapHosts } from "./hosts.ts";

const at = (url: string) => new URL(url);

describe("sourceMapHosts", () => {
	it("fetches nothing for a project that names no host, whatever page the request says it came from", () => {
		for (const origin of ["https://www.example.com", null]) {
			for (const listed of [undefined, [], [" "]]) {
				expect(sourceMapHosts(listed, origin)(at("https://www.example.com/app.js"))).toMatch(
					/^this project names no host of its own, so no source map is fetched for it: list its scripts' hosts in its source_map_hosts setting, or upload its source maps$/,
				);
			}
		}
	});

	it("reaches only the hosts the setting lists, a domain's every host where it says so", () => {
		const refuses = sourceMapHosts(
			["cdn.example.net", "*.assets.example.org"],
			"https://cdn.example.net",
		);
		expect(refuses(at("https://cdn.example.net/app.js"))).toBeUndefined();
		expect(refuses(at("https://assets.example.org/app.js"))).toBeUndefined();
		expect(refuses(at("https://eu.assets.example.org/app.js"))).toBeUndefined();
		expect(refuses(at("https://www.example.net/app.js"))).toMatch(
			/^www\.example\.net is not one of this project's hosts: list it in the project's source_map_hosts setting$/,
		);
		expect(refuses(at("https://evil-assets.example.org/app.js"))).toBeDefined();
	});

	it("reaches the hosts the project's site is served on, with no setting at all", () => {
		const refuses = sourceMapHosts(undefined, "https://www.example.com", [
			"example.com",
			"www.example.com",
		]);
		expect(refuses(at("https://www.example.com/app.js"))).toBeUndefined();
		expect(refuses(at("https://example.com/app.js"))).toBeUndefined();
		// A host it is served on is that host: another under its domain is named, or not reached.
		expect(refuses(at("https://cdn.example.com/app.js"))).toMatch(/is not one of this project's/);
		const both = sourceMapHosts(["*.example-cdn.net"], "https://www.example.com", [
			"www.example.com",
		]);
		expect(both(at("https://www.example.com/app.js"))).toBeUndefined();
		expect(both(at("https://a.example-cdn.net/app.js"))).toBeUndefined();
	});

	it("is not widened by the page a request says it came from: a forged Origin names no host the project's", () => {
		// Anyone holding the project's public token may send any Origin.
		const forged = sourceMapHosts(["www.example.com"], "https://victim.example");
		expect(forged(at("https://victim.example/internal.js"))).toMatch(
			/^victim\.example is not one of this project's hosts/,
		);
		// Nor does a page elsewhere fetch the project's own scripts' maps.
		expect(forged(at("https://www.example.com/app.js"))).toMatch(
			/^the exception came from a page on victim\.example, which is not one of this project's hosts/,
		);
		// The same registrable domain is not the same host, as it once was taken to be.
		const sibling = sourceMapHosts(["www.example.com"], "https://www.example.com");
		expect(sibling(at("https://cdn.example.com/app.js"))).toBeDefined();
	});

	it("holds a request that came from no page, a server's, to the project's hosts alone", () => {
		const refuses = sourceMapHosts(["www.example.com"], null);
		expect(refuses(at("https://www.example.com/a.js"))).toBeUndefined();
		expect(refuses(at("https://other.example/a.js"))).toBeDefined();
		// An origin that names no page, as a sandboxed frame's `null`, is none.
		expect(sourceMapHosts(["www.example.com"], "null")(at("https://www.example.com/a.js"))).toBe(
			undefined,
		);
	});

	it("fetches only http and https", () => {
		const refuses = sourceMapHosts(["*.example.com"], null);
		expect(refuses(at("file:///etc/passwd"))).toMatch(/only http and https/);
		expect(refuses(at("ftp://files.example.com/app.js"))).toMatch(/only http and https/);
	});

	it("matches hosts whatever their case, or a trailing dot", () => {
		const refuses = sourceMapHosts([" CDN.Example.com. "], "https://CDN.example.com.");
		expect(refuses(at("https://cdn.example.com./app.js"))).toBeUndefined();
	});
});
