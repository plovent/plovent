import { cloudflareVerdictOf } from "@plovent/edge";
import { describe, expect, it } from "vitest";
import {
	CLIENT_IP_HEADER,
	placeOf,
	PROXIED_HEADER,
	proxiedVisitor,
	PROXY_HEADER,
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
