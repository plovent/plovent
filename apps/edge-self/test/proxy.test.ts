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
import { forgetSiteHostsSent, MemoryFlagStore, siteHostRegistry } from "@plovent/flags";
import type { IngestDeps, PersonRef } from "@plovent/ingest";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
// The site's side, as a Worker on another account runs it: not a dependency of the deployment's.
import { handle, proxyCapture } from "../../../packages/worker/src/index.ts";
import {
	CLIENT_IP_HEADER,
	fromTheInternet,
	passedOn,
	placeOf,
	PROXIED_HEADER,
	proxiedProject,
	proxiedVisitor,
	PROXY_HEADER,
	TEST_COUNTRY_HEADER,
	testPlaced,
} from "../src/proxied.ts";

const ADMIN = "admin-secret-for-proxy-tests";
const SHOP = "phc_proxy_shop";
const BLOG = "phc_proxy_blog";
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36";
/** The proxy's own address: what Cloudflare names as the sender of everything it passes on. */
const PROXY_ADDRESS = "76.76.21.21";

beforeEach(() => {
	forgetKeptSalts();
	forgetSiteHostsSent();
});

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

/**
 * The hosts a project's site is served on, learned from its own server's
 * word alone (API.md §5.16): a page served, counted through the `Site`
 * entrypoint or signed under the project's proxy secret, as the
 * deployment's Worker wires it (`index.ts`: `proxiedVisitor` for the
 * entrypoint, `testPlaced` then `fromTheInternet` for the internet, and
 * the registry only where `passedOn` says the site's server vouched).
 */
describe("the hosts a site's own server served a page on", () => {
	function deploymentLearning() {
		const flags = new Map<string, MemoryFlagStore>();
		const flagsOf = (project: string) => {
			let store = flags.get(project);
			if (!store) {
				store = new MemoryFlagStore();
				flags.set(project, store);
			}
			return store;
		};
		const waiting: Promise<unknown>[] = [];
		const tenants: IngestDeps["tenants"] = {
			byToken: async (token) =>
				(await new StaticTenantResolver(SHOP, "shop").byToken(token)) ??
				(await new StaticTenantResolver(BLOG, "blog").byToken(token)),
		};
		const sink = new MemorySink();
		const answer = (taken: Request): Promise<Response> => {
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
				geo: { country: null, region: null, city: null },
			};
			return handleRequest(taken, {
				deps,
				...(project !== undefined ? { proxiedFor: project } : {}),
				...(passedOn(taken)
					? {
							passedOn: true,
							siteHosts: siteHostRegistry(flagsOf, (promise) => waiting.push(promise)),
						}
					: {}),
				bots: { visitor: true },
			});
		};
		/** As the internet reaches the Worker, on a deployment that takes the test country header. */
		const internet = async (request: Request): Promise<Response> => {
			const taken = await fromTheInternet(testPlaced(request, true), (secret) =>
				verifyProxySecret(secret, { store, cache: caches.default, now: Date.now() }),
			);
			return taken instanceof Response ? taken : answer(taken);
		};
		/** As the `Site` entrypoint takes a request: a Worker's on the deployment's own account. */
		const entrypoint = async (request: Request): Promise<Response> => {
			const proxied = proxiedVisitor(request);
			if (proxied === "refused") return new Response(null, { status: 404 });
			return answer(proxied ?? request);
		};
		const learned = async (project: string) => {
			await Promise.all(waiting);
			return (await flagsOf(project).siteHostsSeen()).map((row) => row.host).sort();
		};
		return { internet, entrypoint, learned, sink };
	}

	/** A page a person's browser asks the site's Worker for. */
	const pageRequest = (url: string) =>
		new Request(url, {
			headers: {
				"sec-fetch-dest": "document",
				accept: "text/html,application/xhtml+xml",
				"user-agent": UA,
				"accept-language": "en-GB,en;q=0.9",
				"cf-connecting-ip": "198.51.100.7",
			},
		});
	const html = () =>
		new Response("<!doctype html><html><head><title>Shop</title></head><body>Hi</body></html>", {
			headers: { "content-type": "text/html; charset=utf-8" },
		});
	/** The site's Worker, serving `url` with `@plovent/worker`, its counts sent by `options`. */
	async function serve(url: string, token: string, options: Record<string, unknown>) {
		const sent: Promise<unknown>[] = [];
		const response = await handle(pageRequest(url), () => html(), {
			projectToken: token,
			bootstrap: false,
			serverTiming: false,
			tracing: null,
			consent: { ask: "none" },
			waitUntil: (promise: Promise<unknown>) => void sent.push(promise),
			...options,
		});
		expect(response.status).toBe(200);
		await Promise.all(sent);
	}
	/** A count as anyone might write one, with the project's public token. */
	const count = (token: string, host: string, headers: Record<string, string> = {}) =>
		new Request("https://deployment.example/posthog/served", {
			method: "POST",
			headers: { "content-type": "application/json", "user-agent": UA, ...headers },
			body: JSON.stringify({ api_key: token, host, path: "/" }),
		});

	it("are learned through the `Site` binding and under a proxy secret, each for its own project", async () => {
		const { secret } = await issueProxySecret("shop");
		const { internet, entrypoint, learned } = deploymentLearning();
		// On the deployment's account: the binding, nothing signed.
		await serve("https://www.blog-example.com/posts/one", BLOG, {
			binding: "PLOVENT",
			env: {
				PLOVENT: {
					fetch: (input: RequestInfo | URL, init?: RequestInit) =>
						entrypoint(new Request(input, init)),
				},
			},
		});
		// On another account: over the internet, signed under the project's proxy secret.
		const overInternet = {
			PLOVENT_PROXY_SECRET: secret,
			PLOVENT_HOST: "https://deployment.example",
		};
		for (const url of [
			"https://www.shop-example.com/pricing",
			"https://www.shop-example.com/docs",
			"https://shop-example.com/",
			// A development server's and a private network's are the site's word too, and no page to fetch.
			"http://localhost:5173/",
			"https://shop.internal/",
			"https://10.0.0.8/",
		]) {
			await serve(url, SHOP, {
				fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
					internet(new Request(input, init))) as typeof fetch,
				env: overInternet,
			});
		}
		expect(await learned("shop")).toEqual(["shop-example.com", "www.shop-example.com"]);
		expect(await learned("blog")).toEqual(["www.blog-example.com"]);
	});

	it("are learned from nothing the site's server did not vouch for", async () => {
		const shop = await issueProxySecret("shop");
		const blog = await issueProxySecret("blog");
		const { internet, entrypoint, learned, sink } = deploymentLearning();
		const visitor = {
			[CLIENT_IP_HEADER]: "198.51.100.7",
			[PROXIED_HEADER]: place({ country: "FR" }),
		};
		// The public token alone, from the internet; and with the header a site's server marks a visitor by.
		expect((await internet(count(SHOP, "evil-example.net"))).status).toBe(403);
		expect((await internet(count(SHOP, "evil-example.net", visitor))).status).toBe(403);
		// The test country header places a request, and vouches for nothing.
		expect(
			(await internet(count(SHOP, "evil-example.net", { [TEST_COUNTRY_HEADER]: "DE" }))).status,
		).toBe(403);
		// The proxy secret unsigned: what any proxy of the site's sends with a visitor's own request.
		const unsigned = await internet(
			count(SHOP, "evil-example.net", { ...visitor, [PROXY_HEADER]: shop.secret }),
		);
		expect(unsigned.status).toBe(403);
		expect(await unsigned.json()).toMatchObject({ code: "unsigned_site_request" });
		// Another project's site, signing under its own secret and naming this project's token.
		await serve("https://evil-example.net/", SHOP, {
			fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
				const answered = await internet(new Request(input, init));
				expect(answered.status).toBe(401);
				return answered;
			}) as typeof fetch,
			env: { PLOVENT_PROXY_SECRET: blog.secret, PLOVENT_HOST: "https://deployment.example" },
		});
		// A visitor's capture the site passed on, through either way: its `$host` is the sender's word.
		const captured = await internet(capture(SHOP, { ...visitor, [PROXY_HEADER]: shop.secret }));
		expect(captured.status).toBe(200);
		const bound = await entrypoint(capture(SHOP, { [PROXIED_HEADER]: place({ country: "FR" }) }));
		expect(bound.status).toBe(200);
		expect(sink.events.filter((event) => event.event === "signed_up")).toHaveLength(2);
		// The site's own request through the binding, marked as no visitor's: not passed on, so no count.
		expect((await entrypoint(count(SHOP, "evil-example.net"))).status).toBe(403);
		expect(await learned("shop")).toEqual([]);
		expect(await learned("blog")).toEqual([]);
	});
});
