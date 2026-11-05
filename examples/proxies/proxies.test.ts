/**
 * The trusted-proxy recipes `platforms.mdx` shows (this directory), each run as
 * its host runs it, with the host's own headers or context, and what it sends
 * read by the deployment's own check (`fromTheInternet`, API.md §5.46): the
 * visitor's address, their place, the secret, and nothing of the site's
 * cookies. nginx's is read, not run: its variables filled in as its geoip2
 * module and the official image's template step fill them. And each recipe
 * is in the docs exactly as here.
 */

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@netlify/edge-functions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromTheInternet, placeOf, proxiedProject } from "../../apps/edge-self/src/proxied.ts";
import netlify from "./netlify/edge-functions/plovent.ts";
import { proxy as next } from "./next/proxy.ts";
import worker from "./worker/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SECRET = `prx_${"r".repeat(43)}`;
const HOST = "https://plovent.example.com";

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
