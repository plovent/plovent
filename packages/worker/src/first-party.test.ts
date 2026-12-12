/**
 * Capture served from the site's own address (`proxyCapture`): passed on
 * through the binding as the deployment's `/posthog/…`, the visitor's place
 * with it, the site's cookies left behind.
 */

import { describe, expect, it } from "vitest";
import {
	CLIENT_IP_HEADER,
	FIRST_PARTY_PATH,
	firstPartyPath,
	handle,
	PROXY_HEADER,
	proxyCapture,
	VISITOR_HEADER,
} from "./index.ts";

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

	it("says what to set where neither the binding nor a proxy secret is had, rather than sending every visitor as the site", async () => {
		const response = await proxyCapture(
			visitorRequest("/_p/i/v0/e/", { method: "POST", body: "x" }),
			{
				binding: "PLOVENT",
				env: {},
			},
		);
		expect(response?.status).toBe(503);
		const said = await response?.text();
		expect(said).toContain("`PLOVENT`");
		expect(said).toContain("PLOVENT_PROXY_SECRET");
		expect(said).toContain("PLOVENT_HOST");
	});

	it("is on with a proxy secret alone, and off without either", () => {
		expect(firstPartyPath({ proxySecret: "prx_x" })).toBe(FIRST_PARTY_PATH);
		expect(firstPartyPath({ proxySecret: "prx_x", firstParty: false })).toBeUndefined();
	});

	it("goes over the internet with the proxy secret where no binding reaches, the visitor's address and place with it", async () => {
		const { sent, fetch } = deployment();
		const secret = `prx_${"s".repeat(43)}`;
		const response = await proxyCapture(
			visitorRequest("/_p/e/?ver=1", {
				method: "POST",
				body: "batch",
				headers: {
					cookie: "session=secret",
					"cf-connecting-ip": "198.51.100.7",
					"cf-ipcountry": "FR",
					"cf-ray": "8f0000000000000-CDG",
					"x-forwarded-for": "198.51.100.7",
					"user-agent": "Mozilla/5.0",
					// Made up by the visitor: never passed on as theirs.
					"x-plovent-proxy": "prx_made_up",
					"x-plovent-client-ip": "10.0.0.1",
				},
				cf: { country: "FR", city: "Paris", asn: 3215 },
			}),
			{
				binding: "PLOVENT",
				fetch,
				env: { PLOVENT_PROXY_SECRET: secret, PLOVENT_HOST: "https://plovent.example.com" },
			},
		);
		expect(response?.status).toBe(200);
		const [forwarded] = sent;
		expect(forwarded?.url).toBe("https://plovent.example.com/posthog/e/?ver=1");
		expect(await forwarded?.text()).toBe("batch");
		expect(forwarded?.headers.get(PROXY_HEADER)).toBe(secret);
		expect(forwarded?.headers.get(CLIENT_IP_HEADER)).toBe("198.51.100.7");
		expect(JSON.parse(decodeURIComponent(forwarded?.headers.get(VISITOR_HEADER) ?? ""))).toEqual({
			country: "FR",
			city: "Paris",
			asn: 3215,
		});
		expect(forwarded?.headers.get("user-agent")).toBe("Mozilla/5.0");
		for (const gone of ["cookie", "cf-connecting-ip", "cf-ipcountry", "cf-ray", "x-forwarded-for"])
			expect(forwarded?.headers.get(gone), gone).toBeNull();
	});

	it("drops a proxy's headers a visitor sent, through the binding", async () => {
		const { sent, fetch } = deployment();
		await proxyCapture(
			visitorRequest("/_p/e/", {
				method: "POST",
				body: "batch",
				headers: { "x-plovent-proxy": "prx_made_up", "x-plovent-client-ip": "10.0.0.1" },
			}),
			{ firstParty: true, fetch },
		);
		expect(sent[0]?.headers.get(PROXY_HEADER)).toBeNull();
		expect(sent[0]?.headers.get(CLIENT_IP_HEADER)).toBeNull();
	});

	it("passes Capture V1's project token on, which a batch names nowhere else, and no other Authorization", async () => {
		const { sent, fetch } = deployment();
		const options = { firstParty: true, fetch, host: "https://plovent.example.com" } as const;
		const batch = (path: string, authorization: string) =>
			proxyCapture(
				visitorRequest(path, {
					method: "POST",
					body: "{}",
					headers: { authorization, cookie: "session=secret", "content-type": "application/json" },
				}),
				options,
			);
		const forwarded = () => sent.at(-1)?.headers.get("authorization") ?? null;
		// The browser library's own: `Authorization: Bearer <project token>` (PostHog's Capture V1).
		await batch("/_p/i/v1/analytics/events", `Bearer ${TOKEN}`);
		expect(sent.at(-1)?.url).toBe("https://plovent.example.com/posthog/i/v1/analytics/events");
		await batch("/_p/i/v1/b", `Bearer ${TOKEN}`);
		expect(sent.at(-1)?.url).toBe("https://plovent.example.com/posthog/i/v1/b");
		expect(forwarded()).toBe(`Bearer ${TOKEN}`);
		expect(sent.at(-1)?.headers.get("cookie")).toBeNull();
		await batch("/_p/i/v1/ai/events/", `bearer ${TOKEN}`);
		expect(forwarded()).toBe(`bearer ${TOKEN}`);
		// The site's own, which a browser sends a site behind a password, or a session's: left behind.
		await batch("/_p/i/v1/analytics/events", "Basic c2l0ZTpwYXNzd29yZA==");
		expect(forwarded()).toBeNull();
		await batch("/_p/i/v1/analytics/events", `Bearer ${"e".repeat(65)}`);
		expect(forwarded()).toBeNull();
		await batch("/_p/i/v1/analytics/events", "Bearer two words");
		expect(forwarded()).toBeNull();
		// Nowhere else: every other path names its project in its address or its body.
		for (const path of ["/_p/flags/?v=3", "/_p/i/v0/e/", "/_p/i/v1", "/_p/s/", "/_p/v"]) {
			await batch(path, `Bearer ${TOKEN}`);
			expect(forwarded(), path).toBeNull();
		}
	});

	it("passes it on over the internet too, beside the proxy secret", async () => {
		const { sent, fetch } = deployment();
		const secret = `prx_${"s".repeat(43)}`;
		await proxyCapture(
			visitorRequest("/_p/i/v1/analytics/events", {
				method: "POST",
				body: "{}",
				headers: { authorization: `Bearer ${TOKEN}`, "cf-connecting-ip": "198.51.100.7" },
			}),
			{ fetch, env: { PLOVENT_PROXY_SECRET: secret, PLOVENT_HOST: "https://plovent.example.com" } },
		);
		expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
		expect(sent[0]?.headers.get(PROXY_HEADER)).toBe(secret);
	});

	it("passes on no page served a visitor sends: that count is the site's own to send", async () => {
		const { sent, fetch } = deployment();
		const count = JSON.stringify({ api_key: TOKEN, host: "example.com", path: "/made-up" });
		const secret = `prx_${"s".repeat(43)}`;
		// Passed on, it reached the deployment as the site's own word, and was counted.
		for (const answered of [
			await proxyCapture(visitorRequest("/_p/served", { method: "POST", body: count }), {
				firstParty: true,
				fetch,
			}),
			await proxyCapture(visitorRequest("/_p/served?v=1", { method: "POST", body: count }), {
				firstParty: true,
				fetch,
			}),
			await proxyCapture(visitorRequest("/stats/served", { method: "POST", body: count }), {
				firstParty: { path: "/stats" },
				proxySecret: secret,
				host: "https://plovent.example",
				fetch,
			}),
			await handle(
				visitorRequest("/_p/served", { method: "POST", body: count }),
				() => new Response("page"),
				{ projectToken: TOKEN, firstParty: true, fetch, tracing: null },
			),
		]) {
			expect(answered?.status).toBe(403);
			expect(await answered?.text()).toBe("A page served is counted by the site's own server");
		}
		expect(sent).toEqual([]);
		// Only that path: any other below the first-party path goes on as it did.
		await proxyCapture(visitorRequest("/_p/served/x", { method: "POST", body: count }), {
			firstParty: true,
			fetch,
		});
		expect(sent.map((one) => new URL(one.url).pathname)).toEqual(["/posthog/served/x"]);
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
