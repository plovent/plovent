/**
 * Capture served from the site's own address (`proxyCapture`): passed on
 * through the binding as the deployment's `/posthog/…`, the visitor's place
 * with it, the site's cookies left behind.
 */

import { describe, expect, it } from "vitest";
import { FIRST_PARTY_PATH, firstPartyPath, handle, proxyCapture, VISITOR_HEADER } from "./index.ts";

const TOKEN = "phc_first_party";

/** A binding's fetch that keeps what it was sent. */
function deployment(answer: () => Response = () => Response.json({ status: 1 })) {
	const sent: Request[] = [];
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		sent.push(new Request(input, init));
		return answer();
	}) as typeof globalThis.fetch;
	return { sent, fetch };
}

const visitorRequest = (path: string, init: RequestInit & { cf?: unknown } = {}) => {
	const request = new Request(`https://example.com${path}`, init);
	if (init.cf) Object.defineProperty(request, "cf", { value: init.cf });
	return request;
};

describe("capture from the site's own address", () => {
	it("is on where the deployment is bound, at /_p unless said, and never otherwise", () => {
		expect(firstPartyPath({ binding: "PLOVENT" })).toBe(FIRST_PARTY_PATH);
		expect(firstPartyPath({ binding: "PLOVENT", firstParty: { path: "/stats/" } })).toBe("/stats");
		expect(firstPartyPath({ binding: "PLOVENT", firstParty: false })).toBeUndefined();
		expect(firstPartyPath({})).toBeUndefined();
	});

	it("passes a visitor's batch on as the deployment's /posthog/…, with where they are", async () => {
		const { sent, fetch } = deployment();
		const response = await proxyCapture(
			visitorRequest("/_p/i/v0/e/?compression=gzip-js", {
				method: "POST",
				body: "batch",
				headers: {
					cookie: "session=secret; ph_phc_first_party_posthog=x",
					authorization: "Bearer site-session",
					"cf-connecting-ip": "203.0.113.9",
					"user-agent": "Mozilla/5.0",
				},
				cf: {
					country: "DE",
					city: "Köln",
					asn: 3320,
					asOrganization: "Deutsche Telekom",
					tlsVersion: "TLSv1.3",
				},
			}),
			{ firstParty: true, fetch, host: "https://plovent.example.com" },
		);
		expect(response?.status).toBe(200);
		const [forwarded] = sent;
		expect(forwarded?.url).toBe("https://plovent.example.com/posthog/i/v0/e/?compression=gzip-js");
		expect(forwarded?.method).toBe("POST");
		expect(await forwarded?.text()).toBe("batch");
		expect(forwarded?.headers.get("cookie")).toBeNull();
		expect(forwarded?.headers.get("authorization")).toBeNull();
		expect(forwarded?.headers.get("cf-connecting-ip")).toBe("203.0.113.9");
		// Where Cloudflare placed them, and their network: nothing else of `cf`.
		expect(JSON.parse(decodeURIComponent(forwarded?.headers.get(VISITOR_HEADER) ?? ""))).toEqual({
			country: "DE",
			city: "Köln",
			asn: 3320,
			asOrganization: "Deutsche Telekom",
		});
	});

	it("passes on of Bot Management's verdict only its score and whether the bot is verified", async () => {
		const { sent, fetch } = deployment();
		await proxyCapture(
			visitorRequest("/_p/e/", {
				method: "POST",
				body: "batch",
				cf: {
					country: "US",
					botManagement: {
						score: 1,
						verifiedBot: false,
						corporateProxy: false,
						ja3Hash: "e7d705a3286e19ea42f587b344ee6865",
						ja4: "t13d1516h2_8daaf6152771_02713d6af862",
						detectionIds: [201326592],
					},
				},
			}),
			{ firstParty: true, fetch },
		);
		expect(JSON.parse(decodeURIComponent(sent[0]?.headers.get(VISITOR_HEADER) ?? ""))).toEqual({
			country: "US",
			botManagement: { score: 1, verifiedBot: false },
		});
		// A zone without it passes none.
		await proxyCapture(
			visitorRequest("/_p/e/", { method: "POST", body: "batch", cf: { country: "US" } }),
			{ firstParty: true, fetch },
		);
		expect(JSON.parse(decodeURIComponent(sent[1]?.headers.get(VISITOR_HEADER) ?? ""))).toEqual({
			country: "US",
		});
		// A verified bot's category, which the audit counts it by.
		await proxyCapture(
			visitorRequest("/_p/e/", {
				method: "POST",
				body: "batch",
				cf: {
					verifiedBotCategory: "Search Engine Crawler",
					botManagement: { score: 1, verifiedBot: true },
				},
			}),
			{ firstParty: true, fetch },
		);
		expect(JSON.parse(decodeURIComponent(sent[2]?.headers.get(VISITOR_HEADER) ?? ""))).toEqual({
			botManagement: {
				score: 1,
				verifiedBot: true,
				verifiedBotCategory: "Search Engine Crawler",
			},
		});
	});

	it("leaves every other request alone, and sets no cookie on the site", async () => {
		const { sent, fetch } = deployment(
			() =>
				new Response("{}", {
					headers: { "set-cookie": "x=1", "content-type": "application/json" },
				}),
		);
		expect(
			await proxyCapture(visitorRequest("/pricing"), { firstParty: true, fetch }),
		).toBeUndefined();
		expect(
			await proxyCapture(visitorRequest("/_pages/x"), { firstParty: true, fetch }),
		).toBeUndefined();
		const flags = await proxyCapture(
			visitorRequest("/_p/flags/?v=2", { method: "POST", body: "{}" }),
			{
				firstParty: true,
				fetch,
			},
		);
		expect(flags?.headers.get("set-cookie")).toBeNull();
		expect(flags?.headers.get("content-type")).toBe("application/json");
		expect(sent.map((one) => new URL(one.url).pathname)).toEqual(["/posthog/flags/"]);
	});

	it("says so where the binding is missing, rather than sending every visitor as the site", async () => {
		const response = await proxyCapture(
			visitorRequest("/_p/i/v0/e/", { method: "POST", body: "x" }),
			{
				binding: "PLOVENT",
				env: {},
			},
		);
		expect(response?.status).toBe(503);
	});

	it("answers before the site's own handler, which never runs for capture", async () => {
		const { fetch } = deployment();
		let rendered = false;
		const response = await handle(
			visitorRequest("/_p/s/", { method: "POST", body: "chunk" }),
			() => {
				rendered = true;
				return new Response("page");
			},
			{ projectToken: TOKEN, firstParty: true, fetch, tracing: null },
		);
		expect(rendered).toBe(false);
		expect(response.status).toBe(200);
	});
});
