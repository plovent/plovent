/**
 * Trusted proxies end to end (API.md §5.46): a proxy secret issued through
 * `POST /v0/tokens` into the real token object, checked through the real
 * Cache API, and capture through the real router, its cookieless visitors
 * hashed with the real `CookielessDO`'s salts, as the deployment's Worker
 * wires them (`index.ts`'s default `fetch`, `fromTheInternet`, then
 * `handleRequest` with the request's place, network and project).
 */

import { MemorySink, NoopMeter, StaticTenantResolver } from "@plovent/adapters";
import { handleApi, objectTokenStore, verifyProxySecret } from "@plovent/api";
import { forgetKeptSalts, networkOf, objectCookielessStore } from "@plovent/cookieless";
import { handleRequest, type RateLimitBinding, rateLimits } from "@plovent/edge";
import type { IngestDeps, PersonRef } from "@plovent/ingest";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
// The site's side, as a Worker on another account runs it: not a dependency of the deployment's.
import { proxyCapture } from "../../../packages/worker/src/index.ts";
import {
	CLIENT_IP_HEADER,
	fromTheInternet,
	placeOf,
	PROXIED_HEADER,
	proxiedProject,
	PROXY_HEADER,
} from "../src/proxied.ts";

const ADMIN = "admin-secret-for-proxy-tests";
const SHOP = "phc_proxy_shop";
const BLOG = "phc_proxy_blog";
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36";
/** The proxy's own address: what Cloudflare names as the sender of everything it passes on. */
const PROXY_ADDRESS = "76.76.21.21";

beforeEach(() => forgetKeptSalts());

const store = objectTokenStore(env.TOKENS);

/** A proxy secret, issued as a person issues one: `capture:proxy` alone, for `project`. */
async function issueProxySecret(project: string): Promise<{ id: string; secret: string }> {
	const response = await handleApi(
		new Request("https://deployment.example/v0/tokens", {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify({ label: `${project}: vercel`, scopes: ["capture:proxy"] }),
		}),
		{ ADMIN_TOKEN: ADMIN, PROJECT_ID: project },
		{ tokens: store, now: () => Date.now() },
	);
	expect(response?.status).toBe(201);
	const body = (await response?.json()) as { id: string; token: string };
	return { id: body.id, secret: body.token };
}

async function revoke(project: string, id: string): Promise<void> {
	const response = await handleApi(
		new Request(`https://deployment.example/v0/tokens/${id}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${ADMIN}` },
		}),
		{ ADMIN_TOKEN: ADMIN, PROJECT_ID: project },
		{ tokens: store, now: () => Date.now(), tokenCache: caches.default },
	);
	expect(response?.status).toBe(204);
}

/** The deployment, as its Worker answers the internet: two projects, each with its own token. */
function deployment() {
	const sink = new MemorySink();
	const counted: string[] = [];
	const binding: RateLimitBinding = {
		limit: async ({ key }) => {
			counted.push(key);
			return { success: true };
		},
	};
	const tenants: IngestDeps["tenants"] = {
		byToken: async (token) =>
			(await new StaticTenantResolver(SHOP, "shop").byToken(token)) ??
			(await new StaticTenantResolver(BLOG, "blog").byToken(token)),
	};
	const call = async (request: Request): Promise<Response> => {
		const taken = await fromTheInternet(request, (secret) =>
			verifyProxySecret(secret, { store, cache: caches.default, now: Date.now() }),
		);
		if (taken instanceof Response) return taken;
		const cf = placeOf(taken);
		const project = proxiedProject(taken);
		const deps: IngestDeps = {
			tenants,
			people: {
				touches: 0,
				process: async (_p, distinctId, steps) => ({
					results: steps.map((): PersonRef => ({
						person_id: `person-${distinctId}`,
						properties: {},
						created_at: 0,
					})),
					cached: true,
				}),
				lookup: async () => null,
			},
			sink,
			meter: new NoopMeter(),
			clock: { now: () => Date.now() },
			geo: {
				country: (cf?.country as string | undefined) ?? null,
				region: (cf?.region as string | undefined) ?? null,
				city: (cf?.city as string | undefined) ?? null,
			},
		};
		return handleRequest(taken, {
			deps,
			cookieless: {
				store: objectCookielessStore(env.COOKIELESS),
				mode: async () => 2,
				timezone: () => "UTC",
			},
			limits: rateLimits(binding),
			...(cf !== taken.cf ? { network: networkOf(cf) } : {}),
			...(project !== undefined ? { proxiedFor: project } : {}),
		});
	};
	return { call, sink, counted };
}

/**
 * A visitor's batch, as a proxy passes it on: posthog-js's cookieless page
 * view, which is hashed by address and placed in its country alone, and an
 * identified visitor's event, which is placed.
 */
function capture(token: string, headers: Record<string, string>): Request {
	const now = Date.now();
	return new Request(`https://deployment.example/posthog/e/?ver=1.300.0&_=${now}`, {
		method: "POST",
		body: JSON.stringify({
			api_key: token,
			batch: [
				{
					event: "signed_up",
					uuid: crypto.randomUUID(),
					timestamp: new Date(now).toISOString(),
					properties: { distinct_id: "user-1", $lib: "web" },
				},
				{
					event: "$pageview",
					uuid: crypto.randomUUID(),
					timestamp: new Date(now).toISOString(),
					properties: {
						distinct_id: "$posthog_cookieless",
						$cookieless_mode: true,
						$host: "www.shop.example",
						$current_url: "https://www.shop.example/pricing",
						$raw_user_agent: UA,
						$timezone: "UTC",
						$lib: "web",
					},
				},
			],
		}),
		headers: {
			"content-type": "application/json",
			"user-agent": UA,
			origin: "https://www.shop.example",
			// Cloudflare's, for a request from the proxy: its address, and where it is.
			"cf-connecting-ip": PROXY_ADDRESS,
			"cf-ipcountry": "US",
			"x-forwarded-for": PROXY_ADDRESS,
			...headers,
		},
	});
}

const place = (value: unknown) => encodeURIComponent(JSON.stringify(value));

describe("a trusted proxy's capture", () => {
	it("keeps its two visitors two, each in their own country, limited by their own address", async () => {
		const { secret } = await issueProxySecret("shop");
		const { call, sink, counted } = deployment();
		const paris = await call(
			capture(SHOP, {
				[PROXY_HEADER]: secret,
				[CLIENT_IP_HEADER]: "198.51.100.7",
				[PROXIED_HEADER]: place({ country: "FR", city: "Paris" }),
			}),
		);
		expect(paris.status).toBe(200);
		const austin = await call(
			capture(SHOP, {
				[PROXY_HEADER]: secret,
				[CLIENT_IP_HEADER]: "2001:db8:85a3::8a2e:370:7334",
				[PROXIED_HEADER]: place({ country: "US", region: "Texas", city: "Austin" }),
			}),
		);
		expect(austin.status).toBe(200);
		const [first, second] = sink.events.filter((event) => event.event === "$pageview");
		expect(first?.distinct_id).toMatch(/^cookieless_/);
		expect(second?.distinct_id).toMatch(/^cookieless_/);
		expect(first?.distinct_id).not.toBe(second?.distinct_id);
		// Counted without cookies, each is placed in their country, and no closer.
		expect([first, second].map((event) => [event?.country, event?.region, event?.city])).toEqual([
			["FR", null, null],
			["US", null, null],
		]);
		const placed = sink.events.filter((event) => event.event === "signed_up");
		expect(placed.map((event) => [event.country, event.city])).toEqual([
			["FR", "Paris"],
			["US", "Austin"],
		]);
		// Held to the project's limit and each visitor's own, never the proxy's address.
		expect(counted.some((key) => key.startsWith("c:shop:198.51.100.7#"))).toBe(true);
		expect(counted.some((key) => key.startsWith("c:shop:2001:db8:85a3:0::/64#"))).toBe(true);
		expect(counted.some((key) => key.includes(PROXY_ADDRESS))).toBe(false);
	});

	it("ignores the headers of a request without a secret: everyone is the proxy, where it is", async () => {
		const { call, sink, counted } = deployment();
		for (const [address, country] of [
			["198.51.100.7", "FR"],
			["203.0.113.80", "DE"],
		] as const) {
			// Cloudflare places the proxy's own request where the proxy is: here, where no one is asked.
			const request = new Request(
				capture(SHOP, {
					[CLIENT_IP_HEADER]: address,
					[PROXIED_HEADER]: place({ country }),
				}),
				{ cf: { country: "US" } },
			);
			const response = await call(request);
			expect(response.status).toBe(200);
		}
		const [first, second] = sink.events.filter((event) => event.event === "$pageview");
		expect(first?.distinct_id).toBe(second?.distinct_id);
		expect(
			sink.events.filter((event) => event.event === "signed_up").map((event) => event.country),
		).toEqual(["US", "US"]);
		expect(counted.every((key) => !key.startsWith("c:") || key.includes(PROXY_ADDRESS))).toBe(true);
	});

	it("refuses a wrong secret, a revoked one, and another project's token, clearly", async () => {
		const { id, secret } = await issueProxySecret("shop");
		const { call, sink } = deployment();
		const headers = {
			[CLIENT_IP_HEADER]: "198.51.100.7",
			[PROXIED_HEADER]: place({ country: "FR" }),
		};
		const wrong = await call(
			capture(SHOP, { ...headers, [PROXY_HEADER]: `prx_${"A".repeat(43)}` }),
		);
		expect(wrong.status).toBe(401);
		expect(await wrong.json()).toMatchObject({ code: "invalid_proxy_secret" });
		const garbage = await call(capture(SHOP, { ...headers, [PROXY_HEADER]: "not-a-secret" }));
		expect(garbage.status).toBe(401);
		const blog = await call(capture(BLOG, { ...headers, [PROXY_HEADER]: secret }));
		expect(blog.status).toBe(401);
		expect(await blog.json()).toMatchObject({
			code: "invalid_proxy_secret",
			detail: expect.stringContaining("`shop`"),
		});
		const noAddress = await call(
			capture(SHOP, { [PROXY_HEADER]: secret, [CLIENT_IP_HEADER]: "localhost" }),
		);
		expect(noAddress.status).toBe(400);
		expect(await noAddress.json()).toMatchObject({ code: "invalid_client_ip" });
		expect(sink.events).toHaveLength(0);
		// Revoked: dropped from this location's cache at once, and refused.
		expect((await call(capture(SHOP, { ...headers, [PROXY_HEADER]: secret }))).status).toBe(200);
		await revoke("shop", id);
		expect((await call(capture(SHOP, { ...headers, [PROXY_HEADER]: secret }))).status).toBe(401);
	});

	it("takes a site's Worker on another account, `@plovent/worker` with the secret, as its visitors", async () => {
		const { secret } = await issueProxySecret("shop");
		const { call, sink } = deployment();
		// What Cloudflare tells the deployment of a Worker's request: its own address for Workers.
		const internet = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			const headers = new Headers(request.headers);
			headers.set("cf-connecting-ip", "2a06:98c0:3600::103");
			return call(new Request(request, { headers }));
		}) as typeof fetch;
		for (const [address, country] of [
			["198.51.100.7", "FR"],
			["203.0.113.80", "DE"],
		] as const) {
			const visitor = new Request("https://www.shop.example/_p/e/", {
				method: "POST",
				body: await capture(SHOP, {}).text(),
				headers: {
					"content-type": "application/json",
					"user-agent": UA,
					"cf-connecting-ip": address,
				},
			});
			Object.defineProperty(visitor, "cf", { value: { country } });
			const response = await proxyCapture(visitor, {
				fetch: internet,
				env: { PLOVENT_PROXY_SECRET: secret, PLOVENT_HOST: "https://deployment.example" },
			});
			expect(response?.status).toBe(200);
		}
		const pages = sink.events.filter((event) => event.event === "$pageview");
		expect(new Set(pages.map((event) => event.distinct_id)).size).toBe(2);
		expect(
			sink.events.filter((event) => event.event === "signed_up").map((event) => event.country),
		).toEqual(["FR", "DE"]);
	});

	it("drops the headers anywhere but capture, and takes none of Cloudflare's place for the proxy", async () => {
		const { secret } = await issueProxySecret("shop");
		const elsewhere = await fromTheInternet(
			new Request("https://deployment.example/v0/tokens", {
				headers: { [PROXY_HEADER]: secret, [CLIENT_IP_HEADER]: "198.51.100.7" },
			}),
			async () => {
				throw new Error("not asked");
			},
		);
		if (!(elsewhere instanceof Request)) throw new Error("refused");
		expect(elsewhere.headers.get(PROXY_HEADER)).toBeNull();
		expect(elsewhere.headers.get(CLIENT_IP_HEADER)).toBeNull();
		const taken = await fromTheInternet(
			capture(SHOP, {
				[PROXY_HEADER]: secret,
				[CLIENT_IP_HEADER]: "198.51.100.7",
				[PROXIED_HEADER]: place({ country: "FR", asn: 3215, tlsVersion: "TLSv1.3" }),
			}),
			(given) => verifyProxySecret(given, { store, cache: caches.default, now: Date.now() }),
		);
		if (!(taken instanceof Request)) throw new Error("refused");
		expect(taken.cf).toBeUndefined();
		expect(placeOf(taken)).toEqual({ country: "FR", asn: 3215 });
		expect(taken.headers.get("cf-connecting-ip")).toBe("198.51.100.7");
		expect(taken.headers.get("cf-ipcountry")).toBe("FR");
		expect(taken.headers.get("x-forwarded-for")).toBeNull();
		expect(taken.headers.get(PROXY_HEADER)).toBeNull();
		expect(proxiedProject(taken)).toBe("shop");
	});
});
