/**
 * The framework recipes' own files (this directory), as the guides under
 * `apps/site/content/docs/guides` have them copied in, run against Plovent's
 * own `/flags` (`@plovent/edge`'s router, over an experiment in the flags
 * store) and the deployment's own check of a trusted proxy (`fromTheInternet`,
 * API.md §5.46):
 *
 * - a returning visitor's page: the server reads the identity cookie the
 *   browser client keeps, asks `/flags` for them, and reads their variant;
 *   the page's client, started from the bootstrap, has the same variant and
 *   asks `/flags` nothing, so the page hydrates as it was rendered;
 * - a first visit: no one, unless the site makes first visitors here, whose
 *   identity cookie the browser client then reads as its own;
 * - no one for Global Privacy Control, a bot, or `/flags` out of time, so the
 *   page renders the control;
 * - with a proxy secret, `/flags` and capture are the visitor's, from their
 *   address and place, as the deployment takes them; without one, the
 *   server's place is never the visitor's (`geoip_disable`);
 * - capture at `/_p`: the site's cookies kept back, a batch's project token
 *   passed on, `/_p/served` and `/_p/form` refused;
 * - the Flags SDK adapter (`plovent-adapter.ts`), deciding from the
 *   same bootstrap.
 */

import { runInNewContext } from "node:vm";
import { readIdentityCookie } from "@plovent/browser/cookie";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fromTheInternet, placeOf, proxiedProject } from "../../apps/edge-self/src/proxied.ts";
import { MemorySink, NoopMeter } from "../../packages/adapters/src/index.ts";
import { handleRequest } from "../../packages/edge/src/index.ts";
import { type FlagsPort, MemoryFlagStore } from "../../packages/flags/src/index.ts";
import type { IngestDeps } from "../../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../../packages/person/src/portable.ts";
import { readV1Context } from "../../packages/wire-posthog/src/v1.ts";
import { createPloventAdapter } from "./plovent-adapter.ts";
import { bootstrapScript } from "@plovent/browser/flags";
import { variantOf } from "./plovent.ts";
import {
	type PloventConfig,
	pageFlags,
	proxyCapture,
	uuidv7,
	visitorOf,
} from "./plovent.server.ts";

const TOKEN = "phc_recipes_public_token";
const PROJECT = "test";
const HOST = "https://plovent.example.test";
const SITE = "https://shop.example.test";
const SECRET = `prx_${"r".repeat(43)}`;
const BROWSER =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const FLAG = "hero-test";

/** The deployment: Plovent's own router answering `/flags`, an experiment splitting everyone to `bold`. */
async function deployment() {
	const store = new MemoryFlagStore();
	const made = await store.create(
		FLAG,
		{
			filters: {
				version: 2,
				return_type: "string",
				default_value: null,
				rules: [
					{
						rule_type: "experiment",
						targeting: { properties: [] },
						experiment_id: 7,
						rollout_percentage: 100,
						paused: false,
						on_rollout_miss: "return_default",
						variants: [
							{ key: "control", weight: 0, value: "control" },
							{ key: "bold", weight: 100, value: "bold" },
						],
					},
				],
			},
		},
		"admin",
		Date.now(),
	);
	if ("refused" in made) throw new Error(JSON.stringify(made.refused));
	const port: FlagsPort = {
		definitions: async (at) => {
			const listed = await store.list();
			return {
				flags: listed.flags,
				cohorts: listed.cohorts,
				groupTypes: listed.groupTypes,
				tallies: listed.tallies,
				tallyZone: listed.tallyZone,
				surveys: [],
				surveysOptIn: false,
				revision: listed.revision,
				read_at: at,
			};
		},
		person: async () => null,
		timezone: "UTC",
		geoip: {},
	};
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === TOKEN ? { project_id: PROJECT, enabled: true, quota: null } : null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink: new MemorySink(),
		meter: new NoopMeter(),
		clock: { now: () => Date.now() },
	};
	/** Each request as the deployment took it: after its check of a trusted proxy. */
	const taken: Request[] = [];
	const bodies: unknown[] = [];
	const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const sent = new Request(url, { ...init, duplex: "half" } as RequestInit);
		if (!sent.headers.has("user-agent")) sent.headers.set("user-agent", BROWSER);
		const request = await fromTheInternet(sent, async (given) =>
			given === SECRET ? { project: PROJECT } : null,
		);
		if (request instanceof Response) return request;
		taken.push(request);
		bodies.push(
			await request
				.clone()
				.json()
				.catch(() => null),
		);
		const project = proxiedProject(request);
		return handleRequest(request, {
			deps,
			flags: () => port,
			...(project ? { proxiedFor: project } : {}),
		});
	};
	return { fetch, taken, bodies };
}

const config = (more: Partial<PloventConfig> = {}): PloventConfig => ({
	host: HOST,
	projectToken: TOKEN,
	...more,
});

/** A page's request from a browser, with the cookies it holds for the site. */
const page = (cookie?: string, headers: Record<string, string> = {}) => ({
	url: `${SITE}/pricing`,
	headers: new Headers({
		accept: "text/html",
		"user-agent": BROWSER,
		...(cookie ? { cookie } : {}),
		...headers,
	}),
});

/** The identity cookie as `@plovent/browser`'s `identityCookie()` writes it for an anonymous visitor. */
const returning = (id: string) =>
	`plovent_${TOKEN}=${encodeURIComponent(JSON.stringify({ d: id }))}; other=1`;

/** What the page's head runs: the bootstrap script, read back as the browser reads it. */
function inPage(script: string): Record<string, unknown> {
	const window: Record<string, unknown> = {};
	runInNewContext(script, { window });
	return window.__PLOVENT_BOOTSTRAP__ as Record<string, unknown>;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("a returning visitor's page", () => {
	it("renders their variant, and their browser starts with the same one, asking /flags nothing", async () => {
		const deployed = await deployment();
		const visitor = uuidv7();
		const { bootstrap, setCookie } = await pageFlags(
			page(returning(visitor)),
			config({ fetch: deployed.fetch }),
		);
		expect(setCookie).toBeUndefined();
		expect(bootstrap?.distinctId).toBe(visitor);
		expect(variantOf(bootstrap, FLAG)).toBe("bold");
		expect(deployed.bodies[0]).toMatchObject({
			token: TOKEN,
			distinct_id: visitor,
			page: { url: `${SITE}/pricing`, returning: true },
			// No proxy secret: the server's own place is no one's.
			geoip_disable: true,
		});

		// The page: the bootstrap script in its head, as the browser runs it, and the client from it.
		const fromPage = inPage(bootstrapScript(bootstrap));
		expect(variantOf(fromPage, FLAG)).toBe("bold");
		// The browser library from its source, by a path this directory's typecheck does not follow.
		const source = "../../packages/browser/src";
		const core = (await import(/* @vite-ignore */ `${source}/core.ts`)) as {
			createPostHog: (options: Record<string, unknown>) => Promise<{
				distinctId: string;
				getExtension(name: string): {
					hasLoadedFlags: boolean;
					getFeatureFlag(key: string, options?: { sendEvent?: boolean }): { variantKey?: string };
				};
				shutdown(): Promise<void>;
			}>;
		};
		const { flags } = (await import(/* @vite-ignore */ `${source}/flags/index.ts`)) as {
			flags: (options?: Record<string, unknown>) => unknown;
		};
		const asked = deployed.taken.length;
		const client = await core.createPostHog({
			projectToken: TOKEN,
			apiHost: `${HOST}/posthog`,
			fetch: deployed.fetch,
			navigator: false,
			storage: false,
			capturePageview: false,
			remoteConfigLoader: false,
			analytics: false,
			bootstrap: fromPage,
			extensions: [flags({ bootstrap: fromPage })],
		});
		expect(client.distinctId).toBe(visitor);
		const featureFlags = client.getExtension("featureFlags");
		expect(featureFlags.hasLoadedFlags).toBe(true);
		expect(featureFlags.getFeatureFlag(FLAG, { sendEvent: false }).variantKey).toBe("bold");
		expect(deployed.taken.length).toBe(asked);
		await client.shutdown();
	});

	it("escapes the bootstrap so nothing in a flag's value ends the script", () => {
		const script = bootstrapScript({
			distinctId: "a",
			featureFlags: { banner: "</script><script>alert(1)</script>" },
		});
		expect(script).not.toContain("</script>");
		expect(inPage(script)).toMatchObject({
			featureFlags: { banner: "</script><script>alert(1)</script>" },
		});
	});
});

describe("a first visit", () => {
	it("is decided in the browser unless the site makes first visitors here", async () => {
		const deployed = await deployment();
		const { bootstrap, setCookie } = await pageFlags(page(), config({ fetch: deployed.fetch }));
		expect(bootstrap).toBeUndefined();
		expect(setCookie).toBeUndefined();
		expect(variantOf(bootstrap, FLAG)).toBeUndefined();
		expect(deployed.taken).toHaveLength(0);
	});

	it("is given an id here with `firstVisit`, in the identity cookie the browser client reads", async () => {
		const deployed = await deployment();
		const { bootstrap, setCookie } = await pageFlags(
			page(),
			config({ fetch: deployed.fetch, firstVisit: true }),
		);
		expect(bootstrap?.distinctId).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
		);
		expect(variantOf(bootstrap, FLAG)).toBe("bold");
		expect(deployed.bodies[0]).toMatchObject({ page: { returning: false } });
		expect(setCookie).toMatch(
			new RegExp(`^plovent_${TOKEN}=[^;]+; Path=/; Max-Age=31536000; SameSite=Lax; Secure$`, "u"),
		);
		const [pair = ""] = (setCookie ?? "").split(";");
		expect(readIdentityCookie(pair, TOKEN)).toMatchObject({
			distinctId: bootstrap?.distinctId,
			isIdentified: false,
		});
	});

	it("keeps a made visitor's id where /flags did not answer, so the browser takes them up", async () => {
		const { bootstrap, setCookie } = await pageFlags(
			page(),
			config({ firstVisit: true, fetch: async () => new Response("", { status: 503 }) }),
		);
		expect(bootstrap).toEqual({ distinctId: expect.any(String), isIdentified: false });
		expect(setCookie).toContain(encodeURIComponent(bootstrap?.distinctId ?? "?"));
	});
});

describe("no one, and the control", () => {
	it("names no one for Global Privacy Control, even with the cookie, nor makes one", async () => {
		const deployed = await deployment();
		const asked = page(returning(uuidv7()), { "sec-gpc": "1" });
		expect(visitorOf(asked.headers, config())).toBeUndefined();
		const { bootstrap, setCookie } = await pageFlags(
			asked,
			config({ fetch: deployed.fetch, firstVisit: true }),
		);
		expect(bootstrap).toBeUndefined();
		expect(setCookie).toBeUndefined();
		expect(deployed.taken).toHaveLength(0);
	});

	it("shows a bot no variant, and makes it no one", async () => {
		const deployed = await deployment();
		for (const agent of [
			"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
			"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
			"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/141.0.0.0 Safari/537.36",
		]) {
			const { bootstrap } = await pageFlags(
				page(returning(uuidv7()), { "user-agent": agent }),
				config({ fetch: deployed.fetch, firstVisit: true }),
			);
			expect(bootstrap, agent).toBeUndefined();
		}
		expect(deployed.taken).toHaveLength(0);
	});

	it("goes without when /flags is slower than the page may wait", async () => {
		const slow = (_: RequestInfo | URL, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			});
		const started = Date.now();
		const { bootstrap } = await pageFlags(
			page(returning(uuidv7())),
			config({ fetch: slow, timeoutMs: 50 }),
		);
		expect(bootstrap).toBeUndefined();
		expect(Date.now() - started).toBeLessThan(1000);
	});
});

describe("with a proxy secret", () => {
	it("asks /flags as the visitor, from their address and place", async () => {
		const deployed = await deployment();
		const visitor = uuidv7();
		const { bootstrap } = await pageFlags(
			{
				...page(returning(visitor)),
				ip: "198.51.100.7",
				place: { country: "BR", regionCode: "SP", city: "São Paulo" },
			},
			config({ fetch: deployed.fetch, proxySecret: SECRET }),
		);
		expect(variantOf(bootstrap, FLAG)).toBe("bold");
		const [request] = deployed.taken;
		expect(proxiedProject(request as Request)).toBe(PROJECT);
		expect(request?.headers.get("cf-connecting-ip")).toBe("198.51.100.7");
		expect(request?.headers.get("cf-ipcountry")).toBe("BR");
		expect(placeOf(request as Request)).toEqual({
			country: "BR",
			regionCode: "SP",
			city: "São Paulo",
		});
		expect(deployed.bodies[0]).not.toHaveProperty("geoip_disable");
	});

	it("passes capture on, the site's cookies kept back, a batch's token passed on, /_p/served and /_p/form refused", async () => {
		const sent: Request[] = [];
		const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			sent.push(new Request(input, { ...init, duplex: "half" } as RequestInit));
			return new Response('{"status":"Ok"}', {
				headers: { "content-encoding": "gzip", "set-cookie": "x=1" },
			});
		};
		const batch = new Request(`${SITE}/_p/i/v1/analytics/events`, {
			method: "POST",
			body: '{"created_at":"2026-11-18T00:00:00.000Z","batch":[]}',
			headers: {
				authorization: `Bearer ${TOKEN}`,
				cookie: "session=secret",
				"content-type": "application/json",
				"user-agent": BROWSER,
				"x-forwarded-for": "10.0.0.1",
				"posthog-sdk-info": "plovent-browser/0.1.0",
				"posthog-attempt": "1",
				"posthog-request-id": "0192e1a0-5b7c-7d3e-8f50-6b7c8d9e0f1a",
				"posthog-request-timestamp": "2026-11-18T00:00:00.000Z",
			},
		});
		const answered = await proxyCapture(batch, config({ fetch, proxySecret: SECRET }), {
			ip: "2001:db8::42",
			place: { country: "DE" },
		});
		expect(answered.status).toBe(200);
		expect(answered.headers.get("set-cookie")).toBeNull();
		expect(answered.headers.get("content-encoding")).toBeNull();
		const [forwarded] = sent;
		expect(forwarded?.url).toBe(`${HOST}/posthog/i/v1/analytics/events`);
		expect(forwarded?.headers.get("cookie")).toBeNull();
		const request = await fromTheInternet(forwarded as Request, async (given) =>
			given === SECRET ? { project: PROJECT } : null,
		);
		if (!(request instanceof Request)) throw new Error(`refused: ${await request.text()}`);
		expect(request.headers.get("cf-connecting-ip")).toBe("2001:db8::42");
		expect(request.headers.get("x-forwarded-for")).toBeNull();
		expect(readV1Context(request.headers).token).toBe(TOKEN);

		// The site's own Authorization, anywhere else, stays at the site.
		await proxyCapture(
			new Request(`${SITE}/_p/flags/?v=3`, {
				method: "POST",
				body: "{}",
				headers: { authorization: "Bearer site-session" },
			}),
			config({ fetch, proxySecret: SECRET }),
			{ ip: "2001:db8::42" },
		);
		expect(sent[1]?.headers.get("authorization")).toBeNull();

		for (const path of ["/_p/served", "/_p/form"]) {
			const said = await proxyCapture(
				new Request(`${SITE}${path}`, { method: "POST", body: "{}" }),
				config({ fetch, proxySecret: SECRET }),
				{ ip: "2001:db8::42" },
			);
			expect(said.status, path).toBe(403);
		}
		expect(sent).toHaveLength(2);
	});

	it("refuses to pass capture on without the secret or the visitor's address", async () => {
		const fetch = vi.fn();
		const request = () => new Request(`${SITE}/_p/i/v0/e/`, { method: "POST", body: "{}" });
		expect((await proxyCapture(request(), config({ fetch }), { ip: "198.51.100.7" })).status).toBe(
			503,
		);
		expect(
			(await proxyCapture(request(), config({ fetch, proxySecret: SECRET }), { ip: undefined }))
				.status,
		).toBe(400);
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("the Flags SDK adapter", () => {
	it("decides a page's flags from one /flags answer, the variant and the value", async () => {
		const deployed = await deployment();
		const visitor = uuidv7();
		const plovent = createPloventAdapter(config({ fetch: deployed.fetch }));
		const variant = plovent.variant();
		const value = plovent.value<string>();
		const headers = page(returning(visitor)).headers;
		// The SDK's own cookies object, which the adapter never reads.
		const cookies = undefined as never;
		const entities = await variant.identify?.({ headers, cookies });
		expect(entities).toMatchObject({ distinctId: visitor });
		expect(await value.identify?.({ headers, cookies })).toBe(entities);
		expect(await variant.decide({ key: FLAG, entities, headers, cookies })).toBe("bold");
		expect(await value.decide({ key: FLAG, entities, headers, cookies })).toBe("bold");
		expect(
			await variant.decide({
				key: "no-such-flag",
				entities,
				headers,
				cookies,
				defaultValue: "control",
			}),
		).toBe("control");
		expect(
			await variant.bulkDecide?.({
				flags: [{ key: FLAG }, { key: "no-such-flag", defaultValue: false }],
				entities,
				headers,
				cookies,
			}),
		).toEqual({ [FLAG]: "bold", "no-such-flag": false });
		// The page's bootstrap, from the same answer, for the browser to report what it shows.
		const bootstrap = await plovent.bootstrap({ headers });
		expect(bootstrap?.distinctId).toBe(visitor);
		expect(variantOf(bootstrap, FLAG)).toBe("bold");
		expect(deployed.taken).toHaveLength(1);
		expect(variant.adapterId).not.toBe(value.adapterId);
	});

	it("gives a first visit the default, asking nothing, and Vercel's place to /flags with a secret", async () => {
		const deployed = await deployment();
		const plovent = createPloventAdapter(config({ fetch: deployed.fetch, proxySecret: SECRET }));
		const cookies = undefined as never;
		const first = page().headers;
		const none = plovent.identify({ headers: first });
		expect(none).toBeUndefined();
		expect(
			await plovent
				.variant()
				.decide({ key: FLAG, entities: none, headers: first, cookies, defaultValue: "control" }),
		).toBe("control");
		expect(deployed.taken).toHaveLength(0);

		const headers = page(returning(uuidv7()), {
			"x-real-ip": "198.51.100.7",
			"x-vercel-ip-country": "BR",
			"x-vercel-ip-city": "S%C3%A3o%20Paulo",
		}).headers;
		const entities = plovent.identify({ headers });
		expect(await plovent.variant().decide({ key: FLAG, entities, headers, cookies })).toBe("bold");
		expect(deployed.taken[0]?.headers.get("cf-connecting-ip")).toBe("198.51.100.7");
		expect(placeOf(deployed.taken[0] as Request)).toEqual({ country: "BR", city: "São Paulo" });
	});
});
