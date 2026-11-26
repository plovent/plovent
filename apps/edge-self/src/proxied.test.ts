import { handleApi } from "@plovent/api";
import { cloudflareVerdictOf } from "@plovent/edge";
import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import {
	CLIENT_IP_HEADER,
	passedOn,
	placeOf,
	PROXIED_HEADER,
	proxiedVisitor,
	PROXY_HEADER,
	SITE_CALLER,
	siteFeed,
	TEST_COUNTRY_HEADER,
	takesTestCountry,
	testPlaced,
} from "./proxied.ts";

const marked = (path: string, place: unknown, headers: Record<string, string> = {}) =>
	new Request(`https://deployment.invalid${path}`, {
		method: "POST",
		body: "batch",
		headers: {
			[PROXIED_HEADER]: encodeURIComponent(JSON.stringify(place)),
			"cf-connecting-ip": "203.0.113.9",
			...headers,
		},
	});

describe("a visitor's capture a site passed on", () => {
	it("is placed where their site's server said, and its country is the request's", async () => {
		const visitor = proxiedVisitor(
			marked("/posthog/i/v0/e/", { country: "FR", city: "Lyon", asn: 5410 }),
		);
		if (!(visitor instanceof Request)) throw new Error("not passed on");
		expect(placeOf(visitor)).toEqual({ country: "FR", city: "Lyon", asn: 5410 });
		expect(visitor.headers.get("cf-ipcountry")).toBe("FR");
		expect(visitor.headers.get(PROXIED_HEADER)).toBeNull();
		expect(visitor.headers.get("cf-connecting-ip")).toBe("203.0.113.9");
		expect(await visitor.text()).toBe("batch");
	});

	it("carries Bot Management's verdict on them where their site's zone has it, as the bot filter reads it", () => {
		const visitor = proxiedVisitor(
			marked("/posthog/e/", { country: "US", botManagement: { score: 2, verifiedBot: false } }),
		);
		if (!(visitor instanceof Request)) throw new Error("not passed on");
		expect(cloudflareVerdictOf(placeOf(visitor))).toEqual({ score: 2, verifiedBot: false });
		const without = proxiedVisitor(marked("/posthog/e/", { country: "US" }));
		if (!(without instanceof Request)) throw new Error("not passed on");
		expect(cloudflareVerdictOf(placeOf(without))).toBeNull();
	});

	it("is refused outside capture's paths, so a visitor can't ask what the site's server may", () => {
		expect(proxiedVisitor(marked("/v0/flags/local", {}))).toBe("refused");
		expect(proxiedVisitor(marked("/posthog", {}))).toBe("refused");
	});

	it("takes no country it wasn't given, whatever the request carried", () => {
		const visitor = proxiedVisitor(
			marked("/posthog/i/v0/e/", "nonsense", { "cf-ipcountry": "US" }),
		);
		if (!(visitor instanceof Request)) throw new Error("not passed on");
		expect(placeOf(visitor)).toEqual({});
		expect(visitor.headers.get("cf-ipcountry")).toBeNull();
	});

	it("drops a proxy's headers a visitor sent the site, keeping the address Cloudflare gave", () => {
		const visitor = proxiedVisitor(
			marked(
				"/posthog/e/",
				{ country: "FR" },
				{ [PROXY_HEADER]: "prx_made_up", [CLIENT_IP_HEADER]: "198.51.100.1" },
			),
		);
		if (!(visitor instanceof Request)) throw new Error("not passed on");
		expect(visitor.headers.get(PROXY_HEADER)).toBeNull();
		expect(visitor.headers.get(CLIENT_IP_HEADER)).toBeNull();
		expect(visitor.headers.get("cf-connecting-ip")).toBe("203.0.113.9");
	});

	it("leaves the site's own requests as they are", () => {
		const own = new Request("https://deployment.invalid/v0/flags/local");
		expect(proxiedVisitor(own)).toBeUndefined();
		expect(placeOf(own)).toBeUndefined();
	});
});

describe("a site's own server, through the `Site` entrypoint", () => {
	const HASH = "ab".repeat(32);

	it("asks its local feeds with no token: its flags, its landing pages' index and each version", () => {
		for (const path of ["/v0/flags/local", "/v0/pages/local", `/v0/pages/local/${HASH}`]) {
			expect(siteFeed(path), path).toBe(true);
		}
		for (const path of [
			"/v0/pages",
			"/v0/pages/local/",
			"/v0/pages/local/not-a-hash",
			`/v0/pages/local/${HASH}/publish`,
			"/v0/pages/localx",
			"/v0/flags",
			"/v0/flags/local/activity",
			"/v0/query",
			"/v0/tokens",
		]) {
			expect(siteFeed(path), path).toBe(false);
		}
	});

	it("is answered the pages feed as the flags feed, where the internet needs a token", async () => {
		const env = { ADMIN_TOKEN: "admin-secret", PROJECT_ID: "shop", PROJECT_TOKEN: "phc_shop" };
		const flags = new MemoryFlagStore();
		const ask = (path: string, bound: boolean) =>
			handleApi(new Request(`https://deployment.invalid${path}?token=phc_shop`), env, {
				flags,
				...(bound ? { caller: SITE_CALLER } : {}),
			});
		for (const path of ["/v0/flags/local", "/v0/pages/local"]) {
			expect((await ask(path, true))?.status, path).toBe(200);
			expect((await ask(path, false))?.status, path).toBe(401);
		}
		expect(await (await ask("/v0/pages/local", true))?.json()).toEqual({ format: 1, pages: [] });
		// A version it does not have is no page, not a refusal.
		expect((await ask(`/v0/pages/local/${HASH}`, true))?.status).toBe(404);
		expect((await ask(`/v0/pages/local/${HASH}`, false))?.status).toBe(401);
		// And it holds nothing else: no write, no other read.
		expect(SITE_CALLER.scopes).toEqual(["feature_flag:read"]);
		expect(SITE_CALLER.limited).toBe(true);
	});
});

describe("a test deployment's country switch", () => {
	const named = (country: string, init: RequestInit = {}) =>
		new Request("https://deployment.invalid/posthog/flags/", {
			method: "POST",
			body: "{}",
			...init,
			headers: {
				[TEST_COUNTRY_HEADER]: country,
				"cf-ipcountry": "US",
				...(init.headers as Record<string, string> | undefined),
			},
		});

	it('is off unless the deployment\'s environment says "1"', () => {
		expect(takesTestCountry({})).toBe(false);
		expect(takesTestCountry({ PLOVENT_TEST_COUNTRY_HEADER: "0" })).toBe(false);
		expect(takesTestCountry({ PLOVENT_TEST_COUNTRY_HEADER: "true" })).toBe(false);
		expect(takesTestCountry({ PLOVENT_TEST_COUNTRY_HEADER: "1" })).toBe(true);
	});

	it("leaves a request as it came where it is off", () => {
		const request = named("GB");
		expect(testPlaced(request, false)).toBe(request);
		expect(request.headers.get("cf-ipcountry")).toBe("US");
	});

	it("places the visitor in the country named where it is on, body and all", async () => {
		const placed = testPlaced(named("gb"), true);
		expect(placed.headers.get("cf-ipcountry")).toBe("GB");
		expect(placed.headers.get(TEST_COUNTRY_HEADER)).toBeNull();
		expect(placeOf(placed)).toEqual({ country: "GB" });
		expect(await placed.text()).toBe("{}");
	});

	it("takes XX, nothing or no country code as a visitor not placed", () => {
		for (const country of ["XX", "", "GBR"]) {
			const placed = testPlaced(named(country), true);
			expect(placed.headers.get("cf-ipcountry")).toBeNull();
			expect(placeOf(placed)).toEqual({});
		}
	});

	it("leaves a request without the header as it came", () => {
		const request = new Request("https://deployment.invalid/posthog/flags/");
		expect(testPlaced(request, true)).toBe(request);
	});

	it("stands in for the country alone: the request is no one a site's server passed on", () => {
		// Placed as a proxied visitor's is, and still whoever's sent the header.
		const placed = testPlaced(named("GB"), true);
		expect(placeOf(placed)).toEqual({ country: "GB" });
		expect(passedOn(placed)).toBe(false);
		// So it counts no page served, which is the site's own server's word (`served.ts`, 403).
		const unplaced = testPlaced(named("XX"), true);
		expect(placeOf(unplaced)).toEqual({});
		expect(passedOn(unplaced)).toBe(false);
		// One a site's server did pass on, through the `Site` entrypoint, is.
		const visitor = proxiedVisitor(marked("/posthog/e/", { country: "FR" }));
		if (!(visitor instanceof Request)) throw new Error("not passed on");
		expect(passedOn(visitor)).toBe(true);
		// And one from the internet, placed by Cloudflare, is not.
		expect(passedOn(new Request("https://deployment.invalid/posthog/e/"))).toBe(false);
	});
});
