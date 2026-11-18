/**
 * The trusted-proxy recipes `platforms.mdx` shows (this directory), each run as
 * its host runs it, with the host's own headers or context, and what it sends
 * read by the deployment's own check (`fromTheInternet`, API.md §5.46): the
 * visitor's address, their place, the secret, and nothing of the site's
 * cookies. A batch `@plovent/browser` sends keeps its project token, which
 * PostHog's Capture V1 carries in `Authorization` alone, as the deployment's
 * own reading of it (`readV1Context`) finds it; any other `Authorization`
 * stays at the site. A page served (`/_p/served`) and a form's submission
 * (`/_p/form`) are passed on by none: they are the site's own Worker's word,
 * so a visitor's is refused at the site, 403; and the deployment takes
 * neither from a proxy unsigned, so one passed on anyway is refused there. nginx's is read, not run: its
 * variables filled in as its geoip2 module and the official image's template
 * step fill them. And each recipe is in the docs exactly as here.
 */

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@netlify/edge-functions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromTheInternet, placeOf, proxiedProject } from "../../apps/edge-self/src/proxied.ts";
import { readV1Context } from "../../packages/wire-posthog/src/v1.ts";
import netlify from "./netlify/edge-functions/plovent.ts";
import { proxy as next } from "./next/proxy.ts";
import worker from "./worker/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SECRET = `prx_${"r".repeat(43)}`;
const HOST = "https://plovent.example.com";
const TOKEN = "phc_shop_public_token";

/** The deployment's check, its token object a stand-in that knows the one secret. */
const deployment = (request: Request) =>
	fromTheInternet(request, async (given) => (given === SECRET ? { project: "shop" } : null));

/** What the recipe fetched, answered as the deployment answers capture. */
let sent: Request[] = [];
beforeEach(() => {
	sent = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		// `duplex` is what Node asks of a streamed body; Deno, workerd and Vercel's runtime let be.
		sent.push(new Request(input, { ...init, duplex: "half" } as RequestInit));
		return new Response('{"status":"Ok"}', {
			headers: {
				"content-type": "application/json",
				"content-encoding": "gzip",
				"set-cookie": "x=1",
			},
		});
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

/** A visitor's batch, as the browser sends it to the site's /_p. */
const visitor = (headers: Record<string, string> = {}) =>
	new Request("https://www.shop.example/_p/i/v0/e/?compression=gzip-js", {
		method: "POST",
		body: "batch",
		headers: { cookie: "session=secret", "user-agent": "Mozilla/5.0", ...headers },
	});

/** What the deployment takes the recipe's request as: the visitor's, from where they are. */
async function taken(): Promise<Request> {
	const [forwarded] = sent;
	if (!forwarded) throw new Error("nothing sent");
	expect(forwarded.url).toBe(`${HOST}/posthog/i/v0/e/?compression=gzip-js`);
	expect(forwarded.headers.get("cookie")).toBeNull();
	expect(await forwarded.clone().text()).toBe("batch");
	const request = await deployment(forwarded);
	if (!(request instanceof Request)) throw new Error(`refused: ${await request.text()}`);
	expect(proxiedProject(request)).toBe("shop");
	return request;
}

describe("the Next.js recipe, on Vercel", () => {
	it("passes the visitor's address and Vercel's place on, and its answer back without the cookie or a stale encoding", async () => {
		vi.stubEnv("PLOVENT_HOST", HOST);
		vi.stubEnv("PLOVENT_PROXY_SECRET", SECRET);
		const response = await next(
			visitor({
				"x-real-ip": "198.51.100.7",
				"x-forwarded-for": "198.51.100.7",
				"x-vercel-ip-country": "BR",
				"x-vercel-ip-country-region": "SP",
				"x-vercel-ip-city": "S%C3%A3o%20Paulo",
				"x-vercel-ip-latitude": "-23.5475",
				"x-vercel-ip-longitude": "-46.6361",
				"x-vercel-ip-timezone": "America/Sao_Paulo",
			}),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("set-cookie")).toBeNull();
		expect(response.headers.get("content-encoding")).toBeNull();
		const request = await taken();
		expect(request.headers.get("cf-connecting-ip")).toBe("198.51.100.7");
		expect(request.headers.get("cf-ipcountry")).toBe("BR");
		expect(placeOf(request)).toEqual({
			country: "BR",
			regionCode: "SP",
			city: "São Paulo",
			latitude: -23.5475,
			longitude: -46.6361,
			timezone: "America/Sao_Paulo",
		});
	});

	it("answers 503 without its two settings, and sends nothing", async () => {
		vi.stubEnv("PLOVENT_HOST", "");
		expect((await next(visitor())).status).toBe(503);
		expect(sent).toHaveLength(0);
	});
});

describe("the Netlify Edge Functions recipe", () => {
	it("passes `context.ip` and `context.geo` on", async () => {
		const env = new Map([
			["PLOVENT_HOST", HOST],
			["PLOVENT_PROXY_SECRET", SECRET],
		]);
		vi.stubGlobal("Netlify", { env: { get: (name: string) => env.get(name) } });
		const response = await netlify(visitor(), {
			ip: "2001:db8::42",
			geo: {
				city: "Köln",
				country: { code: "DE", name: "Germany" },
				subdivision: { code: "NW", name: "North Rhine-Westphalia" },
				timezone: "Europe/Berlin",
			},
			// Of Netlify's context, what the recipe reads.
		} as Context);
		expect(response.status).toBe(200);
		const request = await taken();
		expect(request.headers.get("cf-connecting-ip")).toBe("2001:db8::42");
		expect(placeOf(request)).toEqual({
			country: "DE",
			regionCode: "NW",
			city: "Köln",
			timezone: "Europe/Berlin",
		});
	});
});

describe("the Worker on another account", () => {
	it("passes Cloudflare's `CF-Connecting-IP` and `request.cf` on, and leaves every other path to the site", async () => {
		const request = visitor({ "cf-connecting-ip": "203.0.113.80" });
		Object.defineProperty(request, "cf", { value: { country: "JP", city: "Osaka", asn: 2516 } });
		const env = { PLOVENT_HOST: HOST, PLOVENT_PROXY_SECRET: SECRET };
		expect((await worker.fetch(request, env)).status).toBe(200);
		const taking = await taken();
		expect(taking.headers.get("cf-connecting-ip")).toBe("203.0.113.80");
		expect(placeOf(taking)).toEqual({ country: "JP", city: "Osaka", asn: 2516 });
		await worker.fetch(new Request("https://www.shop.example/pricing"), env);
		expect(sent[1]?.url).toBe("https://www.shop.example/pricing");
	});
});

/** A visitor's batch as `@plovent/browser` sends it to the site's /_p: PostHog's Capture V1, its project in `Authorization` alone. */
const batch = (authorization: string, headers: Record<string, string> = {}) =>
	new Request("https://www.shop.example/_p/i/v1/analytics/events", {
		method: "POST",
		body: '{"created_at":"2026-11-12T00:00:00.000Z","batch":[]}',
		headers: {
			authorization,
			cookie: "session=secret",
			"content-type": "application/json",
			"user-agent": "Mozilla/5.0",
			"posthog-sdk-info": "plovent-browser/0.1.0",
			"posthog-attempt": "1",
			"posthog-request-id": "0192e1a0-5b7c-7d3e-8f50-6b7c8d9e0f1a",
			"posthog-request-timestamp": "2026-11-12T00:00:00.000Z",
			...headers,
		},
	});

/** Each recipe as its host runs it, the visitor's address where the host says it. */
const recipes: Array<[string, (request: Request) => Promise<Response>]> = [
	[
		"Next.js",
		(request) => {
			vi.stubEnv("PLOVENT_HOST", HOST);
			vi.stubEnv("PLOVENT_PROXY_SECRET", SECRET);
			request.headers.set("x-real-ip", "198.51.100.7");
			return next(request);
		},
	],
	[
		"Netlify",
		(request) => {
			const env = new Map([
				["PLOVENT_HOST", HOST],
				["PLOVENT_PROXY_SECRET", SECRET],
			]);
			vi.stubGlobal("Netlify", { env: { get: (name: string) => env.get(name) } });
			return netlify(request, { ip: "198.51.100.7", geo: {} } as Context);
		},
	],
	[
		"the Worker",
		(request) => {
			request.headers.set("cf-connecting-ip", "198.51.100.7");
			return worker.fetch(request, { PLOVENT_HOST: HOST, PLOVENT_PROXY_SECRET: SECRET });
		},
	],
];

describe("a batch the browser library sends, through each recipe", () => {
	it.each(recipes)(
		"%s passes its project token on, as the deployment's Capture V1 reads it, and no other Authorization",
		async (_name, run) => {
			expect((await run(batch(`Bearer ${TOKEN}`))).status).toBe(200);
			const forwarded = sent.at(-1) as Request;
			expect(forwarded.url).toBe(`${HOST}/posthog/i/v1/analytics/events`);
			expect(forwarded.headers.get("cookie")).toBeNull();
			const taken = await deployment(forwarded);
			if (!(taken instanceof Request)) throw new Error(`refused: ${await taken.text()}`);
			expect(readV1Context(taken.headers).token).toBe(TOKEN);
			// The site's own, as a browser sends a site behind a password: never the deployment's to see.
			await run(batch("Basic c2l0ZTpwYXNzd29yZA=="));
			expect(sent.at(-1)?.headers.get("authorization")).toBeNull();
			// Nor a bearer on any other path, which names its project in its address or body.
			await run(visitor({ authorization: `Bearer ${TOKEN}` }));
			expect(sent.at(-1)?.url).toBe(`${HOST}/posthog/i/v0/e/?compression=gzip-js`);
			expect(sent.at(-1)?.headers.get("authorization")).toBeNull();
		},
	);

	it("nginx passes it on the same, by its map", async () => {
		const template = await readFile(join(HERE, "./nginx/plovent.conf.template"), "utf8");
		expect(template).toMatch(/proxy_set_header Authorization \$plovent_authorization;/);
		// The map's one pattern, a PCRE that reads the same as JavaScript's.
		const map =
			/map "\$uri \$http_authorization" \$plovent_authorization \{\s*default "";\s*"~([^"]+)" \$plovent_bearer;\s*\}/.exec(
				template,
			);
		if (!map?.[1]) throw new Error("no map for Authorization");
		const pattern = new RegExp(map[1]);
		const passed = (uri: string, authorization: string) =>
			pattern.exec(`${uri} ${authorization}`)?.groups?.plovent_bearer ?? "";
		expect(passed("/_p/i/v1/analytics/events", `Bearer ${TOKEN}`)).toBe(`Bearer ${TOKEN}`);
		expect(passed("/_p/i/v1/analytics/events", "Basic c2l0ZTpwYXNzd29yZA==")).toBe("");
		expect(passed("/_p/i/v1/analytics/events", `Bearer ${"e".repeat(65)}`)).toBe("");
		expect(passed("/_p/i/v1/analytics/events", "")).toBe("");
		expect(passed("/_p/i/v0/e/", `Bearer ${TOKEN}`)).toBe("");
		expect(passed("/_p/flags/", `Bearer ${TOKEN}`)).toBe("");
		// What it passes is what the deployment's Capture V1 reads a batch's project by.
		const headers = new Headers(
			batch(passed("/_p/i/v1/analytics/events", `Bearer ${TOKEN}`)).headers,
		);
		expect(readV1Context(headers).token).toBe(TOKEN);
	});
});

describe("a page served, which the site's own server alone tells the deployment of", () => {
	/** A visitor's own count of one, sent to the site's /_p as a site's server sends it to the deployment. */
	const served = (path = "/_p/served") =>
		new Request(`https://www.shop.example${path}`, {
			method: "POST",
			body: JSON.stringify({ api_key: TOKEN, host: "www.shop.example", path: "/pricing" }),
			headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0" },
		});

	it.each(recipes)(
		"%s passes on none a visitor sends: 403, and nothing sent",
		async (_name, run) => {
			expect((await run(served())).status).toBe(403);
			// With a query, and however its dots are spelled, which a URL resolves before a recipe reads it.
			for (const path of ["/_p/served?v=1", "/_p/./served", "/_p/i/%2e%2e/served"]) {
				expect((await run(served(path))).status, path).toBe(403);
			}
			expect(sent).toHaveLength(0);
			expect((await run(served("/_p/form"))).status).toBe(403);
			expect(sent).toHaveLength(0);
			// Had either gone on with the secret, the deployment refuses it unsigned all the same.
			for (const path of ["/posthog/served", "/posthog/form"]) {
				const passedOn = await deployment(
					new Request(`${HOST}${path}`, {
						method: "POST",
						body: "{}",
						headers: { "x-plovent-proxy": SECRET, "x-plovent-client-ip": "198.51.100.7" },
					}),
				);
				expect(passedOn instanceof Response && passedOn.status, path).toBe(403);
			}
			// Every other path goes on as before: the deployment counts a page served at that one alone.
			expect((await run(served("/_p/served/x"))).status).toBe(200);
			expect(sent.map((one) => new URL(one.url).pathname)).toEqual(["/posthog/served/x"]);
		},
	);

	it("nginx passes on none either: its own location answers 403, ahead of the one that proxies", async () => {
		const template = await readFile(join(HERE, "./nginx/plovent.conf.template"), "utf8");
		// An exact location is matched before a prefix's, on the URI as nginx normalizes it.
		for (const path of ["served", "form"]) {
			const refusal = new RegExp(`location = /_p/${path} \\{\\s*return 403;\\s*\\}`).exec(template);
			expect(refusal, path).not.toBeNull();
			expect(template.indexOf("location /_p/ {")).toBeGreaterThan(refusal?.index ?? Infinity);
		}
		// And it is the one location that sends anything on.
		expect(template.match(/proxy_pass /g)).toHaveLength(1);
	});
});

describe("the nginx recipe", () => {
	it("sends what the deployment trusts, once its variables are filled in", async () => {
		const template = await readFile(join(HERE, "./nginx/plovent.conf.template"), "utf8");
		expect(template).toMatch(/proxy_pass \$\{PLOVENT_HOST\}\/posthog\/;/);
		// The official image's template step: only the environment's own variables are filled in.
		const conf = template
			.replaceAll("${PLOVENT_HOST}", HOST)
			.replaceAll("${PLOVENT_PROXY_SECRET}", SECRET);
		const header = (name: string) =>
			new RegExp(`proxy_set_header ${name} (?:"([^"]*)"|'([^']*)'|(\\S+));`).exec(conf);
		const value = (name: string) => {
			const match = header(name);
			return match?.[1] ?? match?.[2] ?? match?.[3];
		};
		// What geoip2 and the connection give nginx's variables for a visitor in Paris.
		const filled = (text: string | undefined) =>
			(text ?? "")
				.replaceAll("$remote_addr", "198.51.100.7")
				.replaceAll("$plovent_country", "FR")
				.replaceAll("$plovent_region", "IDF");
		const request = await deployment(
			new Request(`${HOST}/posthog/e/`, {
				method: "POST",
				body: "batch",
				headers: {
					"x-plovent-proxy": filled(value("X-Plovent-Proxy")),
					"x-plovent-client-ip": filled(value("X-Plovent-Client-IP")),
					"x-plovent-visitor": filled(value("X-Plovent-Visitor")),
				},
			}),
		);
		if (!(request instanceof Request)) throw new Error("refused");
		expect(request.headers.get("cf-connecting-ip")).toBe("198.51.100.7");
		expect(placeOf(request)).toEqual({ country: "FR", regionCode: "IDF" });
		expect(value("Cookie")).toBe("");
	});
});

describe("platforms.mdx", () => {
	it("shows each recipe exactly as it is tested", async () => {
		const docs = await readFile(join(HERE, "../../apps/site/content/docs/platforms.mdx"), "utf8");
		for (const file of [
			"next/proxy.ts",
			"netlify/edge-functions/plovent.ts",
			"worker/index.ts",
			"nginx/plovent.conf.template",
		]) {
			const text = await readFile(join(HERE, `./${file}`), "utf8");
			expect(docs, file).toContain(text.trim());
		}
	});
});
