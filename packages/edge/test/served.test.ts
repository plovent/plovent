/**
 * A page a site's own server served, counted as a number (API.md §5.46):
 * `/posthog/served`, passed on by the site's server, never from the
 * internet; a bot's page left out; each counted by project, host, path and
 * the visitor's country, and nothing else.
 */

import { MemorySink, NoopMeter, StaticTenantResolver } from "@plovent/adapters";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import type { IngestLimits } from "../src/limits.ts";
import { handleRequest } from "../src/router.ts";
import { type AgentRequest, type ServedPage, signatureAgentOf } from "../src/served.ts";
import type { CloudflareBotVerdict } from "../src/bots.ts";

const TOKEN = "phc_served_test";
const DEPLOYMENT = "https://ingest.example.test/posthog";
const CHROME =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

function deployment(
	options: {
		passedOn?: boolean;
		proxiedFor?: string;
		limits?: IngestLimits;
		cloudflare?: CloudflareBotVerdict | null;
	} = { passedOn: true },
) {
	const counted: ServedPage[] = [];
	const agents: AgentRequest[] = [];
	const learned: Array<[project: string, host: string]> = [];
	const deps: IngestDeps = {
		tenants: new StaticTenantResolver(TOKEN, "shop"),
		people: {
			touches: 0,
			process: async (_project, distinctId, steps) => ({
				results: steps.map(() => ({
					person_id: `person-${distinctId}`,
					properties: {},
					created_at: 0,
				})),
				cached: true,
			}),
			lookup: async () => null,
		},
		sink: new MemorySink(),
		meter: new NoopMeter(),
		clock: { now: () => Date.now() },
		geo: { country: "DE", region: null, city: null },
	};
	const { cloudflare, ...rest } = options;
	const call = (request: Request) =>
		handleRequest(request, {
			deps,
			...rest,
			served: { count: (page) => counted.push(page), agent: (asked) => agents.push(asked) },
			siteHosts: { see: (project, host) => void learned.push([project, host]) },
			bots: { visitor: true, ...(cloudflare !== undefined ? { cloudflare } : {}) },
		});
	return { call, counted, agents, learned };
}

const served = (body: unknown, userAgent = CHROME, more: Record<string, string> = {}) =>
	new Request(`${DEPLOYMENT}/served`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"user-agent": userAgent,
			"accept-language": "de-DE,de;q=0.9",
			"sec-fetch-mode": "navigate",
			...more,
		},
		body: JSON.stringify(body),
	});

const page = { api_key: TOKEN, host: "Shop.Example.com", path: "/pricing" };

describe("a page a site's own server served", () => {
	it("is counted by project, host, path and the visitor's country, and nothing else", async () => {
		const { call, counted } = deployment();
		const answered = await call(served(page));
		expect(answered.status).toBe(204);
		expect(counted).toEqual([
			{ project: "shop", host: "shop.example.com", path: "/pricing", country: "DE" },
		]);
	});

	it("is taken only from a site's own server, and for the project its proxy secret is", async () => {
		const internet = deployment({});
		expect((await internet.call(served(page))).status).toBe(403);
		expect(internet.counted).toHaveLength(0);
		// A proxy secret holds every request to its own project: another's token is no one's there.
		const other = deployment({ passedOn: true, proxiedFor: "another" });
		expect((await other.call(served(page))).status).toBe(401);
		expect(other.counted).toHaveLength(0);
	});

	it("leaves out a bot's page, answered all the same", async () => {
		const { call, counted } = deployment();
		const crawler = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
		expect((await call(served(page, crawler))).status).toBe(204);
		// Nor Plovent's own daily site audit's.
		const audit = "PloventAudit/1.0 (+https://plovent.com/docs/search#audit)";
		expect((await call(served(page, audit))).status).toBe(204);
		expect(counted).toHaveLength(0);
	});

	it("is held to the project's rate limits and its visitor's, as their capture is: 429, and not counted", async () => {
		const asked: Array<[project: string, events: number]> = [];
		let over = false;
		const { call, counted } = deployment({
			passedOn: true,
			limits: {
				admit: async (tenant, _request, events) => {
					asked.push([tenant.project_id, events]);
					return over ? { scope: "client", retryAfter: 30 } : null;
				},
			},
		});
		expect((await call(served(page))).status).toBe(204);
		over = true;
		const refused = await call(served(page));
		expect(refused.status).toBe(429);
		expect(refused.headers.get("retry-after")).toBe("30");
		expect(counted).toHaveLength(1);
		// Each asked as one event of its project; what is no count asks nothing.
		expect(asked).toEqual([
			["shop", 1],
			["shop", 1],
		]);
		await call(served({ ...page, path: "pricing" }));
		await call(served({ ...page, api_key: "phc_unknown" }));
		expect(asked).toHaveLength(2);
	});

	it("refuses what is no count, a token no project has, and anything but a POST", async () => {
		const { call, counted } = deployment();
		for (const body of [
			{ ...page, path: "pricing" },
			{ ...page, path: "/pricing?utm_source=mail" },
			{ ...page, host: "shop example" },
			{ host: "shop.example.com", path: "/" },
			"not an object",
		]) {
			expect((await call(served(body))).status).toBe(400);
		}
		expect((await call(served({ ...page, api_key: "phc_unknown" }))).status).toBe(401);
		expect((await call(new Request(`${DEPLOYMENT}/served`))).status).toBe(405);
		expect(counted).toHaveLength(0);
	});
});

describe("the host of a page a site's own server served (API.md §5.16)", () => {
	it("is told as one of its project's own, whoever the page was for: a person, a bot, an agent", async () => {
		const { call, counted, learned } = deployment();
		expect((await call(served(page))).status).toBe(204);
		expect(learned).toEqual([["shop", "Shop.Example.com"]]);
		// A bot's page is left out of the count, and its host is the site's all the same.
		const crawler = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
		await call(served({ ...page, host: "www.example.com" }, crawler));
		await call(served({ ...page, host: "docs.example.com", path: "/llms.txt", kind: "llms_txt" }));
		expect(counted).toHaveLength(1);
		expect(learned.map(([, host]) => host)).toEqual([
			"Shop.Example.com",
			"www.example.com",
			"docs.example.com",
		]);
	});

	it("is told of nothing a site's server did not pass on, or passed on for another project", async () => {
		// From the internet, with the project's public token alone: refused before its host is read.
		const internet = deployment({});
		expect((await internet.call(served({ ...page, host: "evil.example.net" }))).status).toBe(403);
		expect(internet.learned).toHaveLength(0);
		// With another project's proxy secret: no project's there.
		const other = deployment({ passedOn: true, proxiedFor: "another" });
		expect((await other.call(served({ ...page, host: "evil.example.net" }))).status).toBe(401);
		expect(other.learned).toHaveLength(0);
		// Its own secret's: told, for its project.
		const own = deployment({ passedOn: true, proxiedFor: "shop" });
		expect((await own.call(served(page))).status).toBe(204);
		expect(own.learned).toEqual([["shop", "Shop.Example.com"]]);
	});

	it("is told of nothing where the request is no count, names no project, or is past its limits", async () => {
		let over = false;
		const { call, learned } = deployment({
			passedOn: true,
			limits: { admit: async () => (over ? { scope: "client", retryAfter: 30 } : null) },
		});
		for (const body of [
			{ ...page, path: "pricing" },
			{ ...page, host: "shop example" },
			{ ...page, host: "https://shop.example.com" },
			{ ...page, api_key: "phc_unknown" },
			{ ...page, kind: "page" },
		]) {
			expect((await call(served(body))).status).toBeGreaterThanOrEqual(400);
		}
		over = true;
		expect((await call(served(page))).status).toBe(429);
		expect(learned).toHaveLength(0);
		// Any other path teaches none, passed on or not: a capture's `$host` is its sender's word.
		over = false;
		const capture = new Request(`${DEPLOYMENT}/e/`, {
			method: "POST",
			headers: { "content-type": "application/json", "user-agent": CHROME },
			body: JSON.stringify({
				api_key: TOKEN,
				event: "$pageview",
				distinct_id: "visitor",
				properties: { $host: "evil.example.net", $current_url: "https://evil.example.net/" },
			}),
		});
		expect((await call(capture)).status).toBe(200);
		expect(learned).toHaveLength(0);
	});
});

describe("an agent's request a site's own server served", () => {
	const CLAUDE_USER =
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)";
	const signature = {
		"signature-agent": '"https://chatgpt.com"',
		"signature-input":
			'sig2=("@authority" "signature-agent");created=1;keyid="k";alg="ed25519";expires=2;tag="web-bot-auth"',
		signature: "sig2=:abc:",
	};

	it("is counted bots and all, by kind and the bot its user agent names, never as a page served", async () => {
		const { call, counted, agents } = deployment();
		expect(
			(await call(served({ ...page, path: "/pricing.md", kind: "md" }, CLAUDE_USER))).status,
		).toBe(204);
		expect(counted).toHaveLength(0);
		expect(agents).toEqual([
			{
				project: "shop",
				host: "shop.example.com",
				path: "/pricing.md",
				country: "DE",
				kind: "md",
				agent: "Claude-User",
				category: null,
				identity: "none",
				signatureAgent: null,
			},
		]);
		// A person's browser asking for Markdown names no one.
		await call(served({ ...page, kind: "markdown" }));
		expect(agents[1]?.agent).toBeNull();
		await call(served({ ...page, path: "/llms.txt", kind: "llms_txt" }, "curl/8.7.1"));
		expect(agents[2]).toMatchObject({ kind: "llms_txt", agent: "curl" });
	});

	it("says how it is known: Cloudflare's signed agent, its verified bot, or a signature nothing checked", async () => {
		const signed = deployment({
			passedOn: true,
			cloudflare: { score: null, verifiedBot: false, signedAgent: true, category: "Agent" },
		});
		await signed.call(served({ ...page, kind: "markdown" }, CLAUDE_USER, signature));
		expect(signed.agents[0]).toMatchObject({
			identity: "signed",
			category: "Agent",
			signatureAgent: "chatgpt.com",
		});
		const verified = deployment({
			passedOn: true,
			cloudflare: { score: 1, verifiedBot: true, category: "AI Crawler" },
		});
		await verified.call(served({ ...page, kind: "markdown" }, "GPTBot/1.2"));
		expect(verified.agents[0]).toMatchObject({ identity: "verified", category: "AI Crawler" });
		const claimed = deployment();
		await claimed.call(served({ ...page, kind: "markdown" }, CLAUDE_USER, signature));
		expect(claimed.agents[0]).toMatchObject({
			identity: "claimed",
			category: null,
			signatureAgent: "chatgpt.com",
		});
		const unscored = deployment({
			passedOn: true,
			cloudflare: { score: 80, verifiedBot: false, category: "Search" },
		});
		await unscored.call(served({ ...page, kind: "markdown" }, CLAUDE_USER));
		expect(unscored.agents[0]).toMatchObject({ identity: "none", category: null });
	});

	it("refuses a kind that is none, and is taken only from a site's own server", async () => {
		const { call, agents } = deployment();
		expect((await call(served({ ...page, kind: "page" }))).status).toBe(400);
		const internet = deployment({});
		expect((await internet.call(served({ ...page, kind: "md" }))).status).toBe(403);
		expect([...agents, ...internet.agents]).toHaveLength(0);
	});

	it("reads a Signature-Agent only as Cloudflare takes one: a quoted https URL, beside a web-bot-auth input", () => {
		const of = (headers: Record<string, string>) => signatureAgentOf(new Headers(headers));
		expect(of(signature)).toBe("chatgpt.com");
		expect(of({ ...signature, "signature-agent": "https://chatgpt.com" })).toBeNull();
		expect(of({ ...signature, "signature-agent": '"http://chatgpt.com"' })).toBeNull();
		expect(of({ ...signature, "signature-agent": 'sig2="https://chatgpt.com"' })).toBeNull();
		expect(of({ ...signature, "signature-input": 'sig2=("@authority");tag="other"' })).toBeNull();
		expect(of({ "signature-agent": '"https://chatgpt.com"' })).toBeNull();
	});
});
