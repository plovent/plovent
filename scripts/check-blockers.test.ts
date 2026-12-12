import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

import { type Asked, asked, parseList, PATHS, verdict } from "./check-blockers.ts";

const source = (path: string): string =>
	readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/** A constant's string value as its file writes it. */
const constant = (path: string, name: string): string => {
	const found = new RegExp(`export const ${name}(?:: string)? = "([^"]+)"`, "u").exec(source(path));
	if (!found?.[1]) throw new Error(`${name} not found in ${path}`);
	return found[1];
};

const request = (
	url: string,
	type: Asked["type"] = "xmlhttprequest",
	page = "https://www.example.com",
): Asked => ({
	what: url,
	type,
	method: "post",
	url,
	page,
});

/** Filters as the lists held them on 2026-12-13, and a few of each syntax. */
const FILTERS = parseList(
	[
		"! a comment",
		"example.com##.ad",
		"/analytics/event$domain=~app.diagrams.net",
		"/beacon.js",
		"/i/v0/e/*",
		"*$ping,third-party",
		"||tracker.example.net^$third-party",
		"/collect?$xmlhttprequest,method=get",
		String.raw`/\/pixel\d+\.gif/`,
		"/blocked-then-allowed/",
		"@@/blocked-then-allowed/$xmlhttprequest",
		"/rewritten?$removeparam=utm_source",
		"*$strict3p,ipaddress=0.0.0.0,domain=~localhost",
	].join("\n"),
	"test",
);

const blocked = (asking: Asked): boolean => {
	const { blocked: by, allowed } = verdict(FILTERS, asking);
	return by.length > 0 && allowed.length === 0;
};

describe("the addresses asked about", () => {
	it("are the code's own", () => {
		const paths = PATHS.map(({ path }) => path);
		expect(paths).toContain(constant("packages/browser/src/capture-v1.ts", "CAPTURE_V1_PATH"));
		expect(paths).toContain(constant("packages/browser/src/replay/config.ts", "DEFAULT_ENDPOINT"));
		expect(paths).toContain(constant("packages/edge/src/beacon.ts", "BEACON_PATH"));
		expect(paths).toContain(constant("packages/edge/src/beacon.ts", "BEACON_SCRIPT_PATH"));
		expect(constant("packages/worker/src/index.ts", "FIRST_PARTY_PATH")).toBe("/_p");
	});

	it("are each asked on the site's own address and from the deployment, with the script tag's", () => {
		const all = asked("9.9.9");
		expect(all).toHaveLength(PATHS.length * 2 + 1);
		expect(all.filter(({ url }) => url.startsWith("https://www.example.com/_p/"))).toHaveLength(
			PATHS.length,
		);
		expect(all.at(-1)?.url).toContain("@plovent/browser@9.9.9/");
	});
});

describe("the matcher", () => {
	it("blocks what the lists blocked on 2026-12-13, and not what replaced it", () => {
		expect(blocked(request("https://www.example.com/_p/i/v1/analytics/events"))).toBe(true);
		expect(blocked(request("https://www.example.com/_p/beacon.js", "script"))).toBe(true);
		expect(blocked(request("https://www.example.com/ingest/i/v0/e/"))).toBe(true);
		expect(blocked(request("https://www.example.com/_p/i/v1/b"))).toBe(false);
		expect(blocked(request("https://www.example.com/_p/v.js", "script"))).toBe(false);
	});

	it("keeps to a filter's domains, party, kind and method", () => {
		// `domain=~app.diagrams.net`: everywhere but there.
		expect(
			blocked(
				request(
					"https://app.diagrams.net/analytics/event",
					"xmlhttprequest",
					"https://app.diagrams.net",
				),
			),
		).toBe(false);
		expect(blocked(request("https://www.example.com/s/", "ping"))).toBe(false);
		expect(blocked(request("https://plovent.example.workers.dev/posthog/s/", "ping"))).toBe(true);
		expect(blocked(request("https://tracker.example.net/x"))).toBe(true);
		expect(
			blocked(
				request("https://tracker.example.net/x", "xmlhttprequest", "https://tracker.example.net"),
			),
		).toBe(false);
		expect(blocked({ ...request("https://www.example.com/collect?v=1"), method: "get" })).toBe(
			true,
		);
		expect(blocked(request("https://www.example.com/collect?v=1"))).toBe(false);
		expect(blocked(request("https://www.example.com/collect?v=1", "script"))).toBe(false);
	});

	it("reads a regex filter, an exception, and leaves out what rewrites or resolves", () => {
		expect(blocked(request("https://www.example.com/pixel42.gif"))).toBe(true);
		expect(blocked(request("https://www.example.com/blocked-then-allowed/x"))).toBe(false);
		expect(blocked(request("https://www.example.com/blocked-then-allowed/x", "script"))).toBe(true);
		expect(blocked(request("https://www.example.com/rewritten?utm_source=x"))).toBe(false);
		expect(blocked(request("https://www.example.com/anything"))).toBe(false);
	});

	it("reads no comment or cosmetic filter as one blocking a request", () => {
		expect(FILTERS.some(({ text }) => text.startsWith("!") || text.includes("##"))).toBe(false);
	});
});
