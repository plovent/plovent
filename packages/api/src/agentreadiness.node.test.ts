// A site's readiness for agents (the internal plan's G3): Cloudflare's
// Agent Readiness checks a site's own pages answer, run against a fake site
// through the API, only on the project's own hosts; each failure with the
// change to make in the site's repository; robots.txt read as RFC 9309
// groups it. The project's hosts are read from events through DuckDB;
// nothing here reaches the internet.

import { execFileSync } from "node:child_process";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import * as v from "valibot";
import { afterAll, describe, expect, it } from "vitest";
import {
	aiBotRules,
	parseRobots,
	READINESS_AGENT,
	READINESS_MAX_FETCHES,
} from "./agentreadiness.ts";
import type { Fetcher } from "./crawlers.ts";
import { AgentReadiness } from "./readinessschema.ts";
import { project } from "./savedexperiments.fixture.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const NOW = "2026-11-14T12:00:00Z";
const HOST = "shop.example.com";
const ORIGIN = `https://${HOST}`;

const READY_ROBOTS = `# robots
User-agent: *
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

User-agent: GPTBot
User-agent: ClaudeBot
Disallow: /

User-agent: ChatGPT-User
Allow: /

Sitemap: ${ORIGIN}/sitemap.xml
`;
const SITEMAP = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${ORIGIN}/</loc></url></urlset>`;
const PAGE =
	"<!doctype html><html><head><title>Shop</title></head><body><h1>Shop</h1></body></html>";

interface Asked {
	url: string;
	accept: string | null;
	agent: string | null;
}

/** A site: `ready` answers every check, else as little as a bare site does. */
function site(ready: boolean, more: Record<string, () => Response> = {}) {
	const asked: Asked[] = [];
	const fetch: Fetcher = async (url, init) => {
		const headers = new Headers(init.headers);
		asked.push({ url, accept: headers.get("accept"), agent: headers.get("user-agent") });
		const { pathname } = new URL(url);
		const extra = more[pathname];
		if (extra) return extra();
		const markdown = (headers.get("accept") ?? "").startsWith("text/markdown");
		if (pathname === "/robots.txt") {
			return ready
				? new Response(READY_ROBOTS, { headers: { "content-type": "text/plain" } })
				: new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
		}
		if (pathname === "/sitemap.xml") {
			return ready
				? new Response(SITEMAP, { headers: { "content-type": "application/xml" } })
				: new Response("not found", { status: 404 });
		}
		if (pathname === "/llms.txt") {
			return ready
				? new Response("# Shop\n\n> A shop.\n", { headers: { "content-type": "text/plain" } })
				: new Response("no", { status: 404 });
		}
		if (pathname === "/index.md") {
			return ready
				? new Response("# Shop\n", {
						headers: { "content-type": "text/markdown; charset=utf-8", "x-robots-tag": "noindex" },
					})
				: new Response("no", { status: 404 });
		}
		if (pathname === "/") {
			if (ready && markdown) {
				return new Response("# Shop\n", {
					headers: {
						"content-type": "text/markdown; charset=utf-8",
						vary: "Accept",
						"content-signal": "search=yes, ai-input=yes, ai-train=no",
					},
				});
			}
			return new Response(PAGE, {
				headers: {
					"content-type": "text/html; charset=utf-8",
					...(ready
						? {
								link: `<${ORIGIN}/index.md>; rel="alternate"; type="text/markdown"`,
								vary: "Accept",
							}
						: {}),
				},
			});
		}
		return new Response("no", { status: 404 });
	};
	return { asked, fetch };
}

const cleanups: (() => void)[] = [];
afterAll(() => {
	for (const done of cleanups) done();
});

/** A project whose page views were on `hosts`, naming `named` as its site's (`site_hosts`). */
function setup(fake: { fetch: Fetcher }, hosts: string[] = [HOST], named: string[] = hosts) {
	const now = Date.parse(NOW);
	const made: Made[] = hosts.flatMap((host, n) =>
		Array.from({ length: 10 - n }, (_, i) => ({
			person: `p${n}-${i}`,
			event: "$pageview",
			at: new Date(now - 86_400_000).toISOString().replace("T", " ").slice(0, 19),
			properties: { $current_url: `https://${host}/`, $host: host },
		})),
	);
	const { engine, done } = madeEngine(made);
	cleanups.push(done);
	const p = project({
		now: NOW,
		options: { engine, build: { catalog: LOCAL_CATALOG, dialect: "duckdb" }, seoFetch: fake.fetch },
	});
	// The memory store takes the setting at once.
	void p.flags.changeProjectSettings({ site_hosts: named }, 0);
	return async (body: Record<string, unknown> = {}) => p.call("POST", "/v0/agent_readiness", body);
}

const statuses = (body: unknown) =>
	Object.fromEntries(v.parse(AgentReadiness, body).checks.map((check) => [check.id, check.status]));

describe.skipIf(!hasDuckDb())("an agent readiness check, through the API", () => {
	it("passes a site that answers every check, its main host's home page by default", async () => {
		const fake = site(true);
		const answered = await setup(fake)({ llms_txt: true });
		expect(answered.status, JSON.stringify(answered.body)).toBe(200);
		const read = v.parse(AgentReadiness, answered.body);
		expect(read.url).toBe(`${ORIGIN}/`);
		expect(statuses(read)).toEqual({
			robots_txt: "pass",
			sitemap: "pass",
			link_headers: "pass",
			markdown_negotiation: "pass",
			markdown_path: "pass",
			content_signals: "pass",
			ai_bot_rules: "pass",
			web_bot_auth: "skipped",
			capabilities: "skipped",
			llms_txt: "pass",
		});
		expect(read.ok).toBe(true);
		expect(read.score).toEqual({ passed: 6, scored: 6 });
		expect(read.source.url).toBe("https://blog.cloudflare.com/agent-readiness/");
		expect(read.source.not_run).not.toContain("llms_txt");
		expect(read.checks.every((check) => check.status !== "pass" || check.fix === null)).toBe(true);
		// Each request names the check; the page asked for its Markdown by Accept.
		expect(fake.asked.every((one) => one.agent === READINESS_AGENT)).toBe(true);
		expect(
			fake.asked.find((one) => one.url === `${ORIGIN}/` && one.accept === "text/markdown"),
		).toBeDefined();
		expect(read.fetches).toBe(fake.asked.length);
	});

	it("fails a bare site, each failure with the change to make in its repository", async () => {
		const answered = await setup(site(false))();
		expect(answered.status).toBe(200);
		const read = v.parse(AgentReadiness, answered.body);
		expect(statuses(read)).toEqual({
			robots_txt: "fail",
			sitemap: "fail",
			link_headers: "fail",
			markdown_negotiation: "fail",
			markdown_path: "fail",
			content_signals: "fail",
			ai_bot_rules: "fail",
			web_bot_auth: "skipped",
			capabilities: "skipped",
		});
		expect(read.ok).toBe(false);
		expect(read.score).toEqual({ passed: 0, scored: 6 });
		// llms.txt only where asked, as Cloudflare's scorer.
		expect(read.source.not_run).toContain("llms_txt");
		const fixes = Object.fromEntries(read.checks.map((check) => [check.id, check.fix]));
		expect(fixes.robots_txt?.file).toBe("public/robots.txt");
		expect(fixes.robots_txt?.patch).toContain(
			"Content-Signal: search=yes, ai-input=yes, ai-train=no",
		);
		expect(fixes.robots_txt?.patch).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
		expect(fixes.ai_bot_rules?.patch).toMatch(
			/User-agent: GPTBot[\s\S]*Disallow: \/[\s\S]*User-agent: ChatGPT-User[\s\S]*Allow: \//u,
		);
		expect(fixes.markdown_negotiation?.instructions).toContain("serveForAgents");
		expect(fixes.markdown_negotiation?.instructions).toContain(
			"Never write separate pages for agents",
		);
	});

	it("warns where Markdown would be cached for browsers, an assistant is kept out, or the sitemap is unnamed", async () => {
		const fake = site(true, {
			"/robots.txt": () =>
				new Response("User-agent: ChatGPT-User\nDisallow: /\n", {
					headers: { "content-type": "text/plain" },
				}),
		});
		const read = v.parse(AgentReadiness, (await setup(fake)()).body);
		const by = Object.fromEntries(read.checks.map((check) => [check.id, check]));
		expect(by.ai_bot_rules?.status).toBe("warn");
		expect(by.ai_bot_rules?.detail).toContain("ChatGPT-User");
		expect(by.sitemap?.status).toBe("warn");
		expect(by.content_signals?.status).toBe("warn");
	});

	it("fetches only the project's own hosts: a URL elsewhere, or an address, is refused, and a redirect off them stopped", async () => {
		const call = setup(site(true), [HOST, "other.example.com"]);
		for (const url of [
			"https://evil.example.org/",
			"https://169.254.169.254/latest/meta-data/",
			`http://${HOST}/`,
			`https://${HOST}:8443/`,
			"https://localhost/",
		]) {
			const refused = await call({ url });
			expect(refused.status, url).toBe(400);
		}
		// A sitemap robots.txt names on another site is not followed: the usual path is read instead.
		const fake = site(true, {
			"/robots.txt": () =>
				new Response(`User-agent: *\nSitemap: https://evil.example.org/sitemap.xml\n`, {
					headers: { "content-type": "text/plain" },
				}),
			"/": () =>
				new Response(null, { status: 302, headers: { location: "https://evil.example.org/" } }),
		});
		const read = v.parse(AgentReadiness, (await setup(fake)()).body);
		expect(fake.asked.some((one) => one.url.startsWith("https://evil.example.org"))).toBe(false);
		expect(fake.asked.some((one) => one.url === `${ORIGIN}/sitemap.xml`)).toBe(true);
		expect(read.checks.find((check) => check.id === "link_headers")?.detail).toContain(
			"not one of the project's hosts",
		);
		expect(read.fetches).toBeLessThanOrEqual(READINESS_MAX_FETCHES);
	});

	it("refuses where the project names no host, whatever its page views say, with the setting to set", async () => {
		const fake = site(true);
		const ask = setup(fake, [HOST, "evil.example.org"], []);
		for (const body of [{}, { url: `${ORIGIN}/` }, { url: "https://evil.example.org/" }]) {
			const answered = await ask(body);
			expect(answered.status, JSON.stringify(answered.body)).toBe(409);
			expect(answered.body).toMatchObject({
				code: "no_site_host",
				extra: { setting: "site_hosts", suggested_hosts: [HOST, "evil.example.org"] },
			});
		}
		expect(fake.asked).toEqual([]);
		// Named, a host its page views were on is still not its own.
		const named = setup(fake, ["evil.example.org", HOST], [HOST]);
		const refused = await named({ url: "https://evil.example.org/" });
		expect(refused.status).toBe(400);
		expect(JSON.stringify(refused.body)).toContain("not one of the project's hosts");
		expect((await named()).status).toBe(200);
		expect(fake.asked.every((one) => one.url.startsWith(ORIGIN))).toBe(true);
	});
});

describe("robots.txt, as RFC 9309 groups it", () => {
	it("groups consecutive user agents, and reads the Sitemap and Content-Signal lines beside", () => {
		const robots = parseRobots(READY_ROBOTS);
		expect(robots.groups.map((group) => group.agents)).toEqual([
			["*"],
			["gptbot", "claudebot"],
			["chatgpt-user"],
		]);
		expect(robots.sitemaps).toEqual([`${ORIGIN}/sitemap.xml`]);
		expect(robots.signals).toEqual(["search=yes, ai-input=yes, ai-train=no"]);
		expect(aiBotRules(robots)).toEqual({
			named: ["ChatGPT-User", "GPTBot", "ClaudeBot"],
			blocked: ["GPTBot", "ClaudeBot"],
		});
	});

	it("names no AI bot that a group only allows partly", () => {
		const robots = parseRobots("User-agent: GPTBot\nDisallow: /private\n");
		expect(aiBotRules(robots)).toEqual({ named: ["GPTBot"], blocked: [] });
		expect(aiBotRules(parseRobots("User-agent: *\nDisallow: /\n"))).toEqual({
			named: [],
			blocked: [],
		});
	});
});
