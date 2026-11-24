import { cloudflareVerdictOf } from "@plovent/edge";
import { describe, expect, it } from "vitest";
import {
	CLIENT_IP_HEADER,
	placeOf,
	PROXIED_HEADER,
	proxiedVisitor,
	PROXY_HEADER,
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
});
