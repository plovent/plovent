/**
 * A site's readiness for agents (the internal plan's G3):
 * `POST /v0/agent_readiness`, MCP's `check_agent_readiness`. The checks are
 * Cloudflare's, as its Agent Readiness score publishes them
 * (blog.cloudflare.com/agent-readiness, 2026-04-17, read 2026-11-18): four
 * dimensions, of which those a site's own pages answer are run here.
 *
 * - **Discoverability**: `robots.txt`; a sitemap (its `Sitemap:` line, else
 *   `/sitemap.xml`); `Link` headers (RFC 8288) on the page.
 * - **Content**: Markdown by `Accept: text/markdown`, as Cloudflare's own
 *   converter or `@plovent/worker` answers it; and Plovent's `.md` page, not
 *   one of Cloudflare's, so not scored.
 * - **Bot access control**: Content Signals in `robots.txt`; rules naming AI
 *   companies' bots there (the AI bots' catalog, `@plovent/query`'s
 *   `AI_BOTS`). Web Bot Auth's key directory is an agent operator's, not a
 *   site's that agents read: not run.
 * - **Capabilities** (Agent Skills, an API catalog, OAuth discovery, an MCP
 *   server card, WebMCP) describe a site's API and its own agent tooling:
 *   not run here; Cloudflare's scanner (isitagentready.com, or the URL
 *   Scanner API's `agentReadiness`) runs them. Nor are the commerce
 *   protocols, which Cloudflare does not score.
 * - **`llms.txt`**, only where asked, as Cloudflare checks it only then: of
 *   137K domains Ahrefs looked at, 97% of the valid `llms.txt` files were
 *   never requested (ahrefs.com/blog/llmstxt-study). Never answer-engine
 *   optimization.
 *
 * Each failure comes with what to change in the site's repository: the
 * file, what to do, and the text to add. Plovent changes nothing of the
 * site. The site is fetched by the deployment as an experiment's SEO check
 * fetches it (`seocheck.ts`'s `fetchPage`): only `https://` on the default
 * port, a host among the project's own (its `site_hosts`, else the hosts its
 * site is served on, configured or learned from its own server:
 * `seocheck.ts`' `ownHosts`, never its events'), each
 * redirect held to the same, 5 seconds and 1 MiB a response, ten requests a
 * check. What it reads is data: nothing in it is followed but a sitemap's
 * URL, on the same terms.
 */

import { AI_BOTS } from "@plovent/query";
import * as v from "valibot";
import type { Fetcher } from "./crawlers.ts";
import { invalid } from "./errors.ts";
import { problemOf } from "./issues.ts";
import type { WholeQuestion } from "./question.ts";
import { AgentReadinessRequest } from "./readinessschema.ts";
import {
	type FetchBudget,
	type Fetched,
	fetchPage,
	hostsOf,
	noSiteHosts,
	refusalOf,
} from "./seocheck.ts";

type Json = Record<string, unknown>;

/** Requests to the site in one check, redirects each one. */
export const READINESS_MAX_FETCHES = 10;

/** Every request names the check. */
export const READINESS_AGENT =
	"Mozilla/5.0 (compatible; PloventAgentReadiness/1.0; +https://plovent.com/docs)";

/** Where the checks are published. */
export const READINESS_SOURCE = "https://blog.cloudflare.com/agent-readiness/";

/** The `Content-Signal` Plovent suggests, as `@plovent/worker` sends with Markdown unless told. */
const SIGNAL = "search=yes, ai-input=yes, ai-train=no";

export type ReadinessStatus = "pass" | "warn" | "fail" | "skipped";

export interface ReadinessFix {
	file: string | null;
	instructions: string;
	patch: string | null;
}

export interface ReadinessCheck {
	id: string;
	dimension: "discoverability" | "content" | "bot_access_control" | "capabilities" | "optional";
	status: ReadinessStatus;
	scored: boolean;
	detail: string;
	fix: ReadinessFix | null;
}

// ---------------------------------------------------------------------------
// robots.txt

export interface Robots {
	groups: Array<{ agents: string[]; allow: string[]; disallow: string[] }>;
	sitemaps: string[];
	/** Each `Content-Signal` line's value. */
	signals: string[];
}

/** A `robots.txt` read as RFC 9309 groups it, with the `Sitemap` and `Content-Signal` lines beside. */
export function parseRobots(text: string): Robots {
	const robots: Robots = { groups: [], sitemaps: [], signals: [] };
	let current: Robots["groups"][number] | null = null;
	let agentsOpen = false;
	for (const raw of text.split(/\r?\n/u).slice(0, 5000)) {
		const line = raw.replace(/#.*$/u, "").trim();
		const at = line.indexOf(":");
		if (at <= 0) continue;
		const key = line.slice(0, at).trim().toLowerCase();
		const value = line.slice(at + 1).trim();
		if (key === "user-agent") {
			if (!current || !agentsOpen) {
				current = { agents: [], allow: [], disallow: [] };
				robots.groups.push(current);
			}
			current.agents.push(value.toLowerCase());
			agentsOpen = true;
			continue;
		}
		if (key === "sitemap") {
			if (value) robots.sitemaps.push(value);
			continue;
		}
		if (key === "content-signal") {
			if (value) robots.signals.push(value);
			agentsOpen = false;
			continue;
		}
		agentsOpen = false;
		if (!current) continue;
		if (key === "allow") current.allow.push(value);
		else if (key === "disallow") current.disallow.push(value);
	}
	return robots;
}

/** The AI bots the catalog knows that a `robots.txt` names, and those it keeps out of the whole site. */
export function aiBotRules(robots: Robots): { named: string[]; blocked: string[] } {
	const named = new Set<string>();
	const blocked = new Set<string>();
	for (const bot of AI_BOTS) {
		const token = bot.token.toLowerCase();
		for (const group of robots.groups) {
			if (!group.agents.includes(token)) continue;
			named.add(bot.name);
			if (group.disallow.includes("/") && !group.allow.includes("/")) blocked.add(bot.name);
		}
	}
	return { named: [...named], blocked: [...blocked] };
}

// ---------------------------------------------------------------------------
// The check

/** What the check needs. */
export interface ReadinessAsked {
	body: unknown;
	now: number;
	/** A question asked as `/v0/query` asks it: the hosts its page views were on, which a refusal suggests. */
	ask: (question: WholeQuestion) => Promise<unknown>;
	/** The project's own hosts (`seocheck.ts`' `ownHosts`): the only ones fetched. */
	hosts: () => Promise<Set<string>>;
	/** How the site is fetched. */
	fetch: Fetcher;
}

const typeOf = (fetched: Fetched) =>
	(fetched.headers?.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

const failedOf = (fetched: Fetched) =>
	fetched.failed
		? fetched.failed.detail
		: fetched.status !== 200
			? `answered ${fetched.status}`
			: null;

/** What Plovent's own server does for an agent, said once where Markdown is missing. */
const MARKDOWN_FIX: ReadinessFix = {
	file: null,
	instructions:
		"Serve each page's Markdown from its own HTML. With `@plovent/astro` or `@plovent/vite`'s server on (`server`), Plovent's middleware answers `Accept: text/markdown` with the page's Markdown unless `server.markdown` is `false`; for `<path>.md` too, wrap the Worker's fetch handler in `@plovent/worker`'s `serveForAgents` (`@plovent/astro/worker` does), and for prerendered pages name them in wrangler's `assets.run_worker_first`, as static assets are served before the Worker. On a Pro or higher zone, Cloudflare's Markdown for Agents does it instead (Agent Readiness > Markdown for Agents, or the zone setting `content_converter`). Never write separate pages for agents: Markdown made from the page says what the page says.",
	patch: null,
};

/**
 * The check (above): the page and the site's files fetched, each check's
 * status, and what to change. Refused (400) for a URL that is not one of
 * the project's own pages.
 */
export async function checkAgentReadiness(asked: ReadinessAsked): Promise<Json> {
	const parsed = v.safeParse(AgentReadinessRequest, asked.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "an agent readiness check");
	const { url: given, llms_txt } = parsed.output;
	const hosts = await asked.hosts();
	if (hosts.size === 0) {
		throw noSiteHosts(
			await hostsOf(asked.ask, asked.now).catch(() => new Set<string>()),
			"no page of its site is fetched",
		);
	}
	let page: URL;
	if (given !== undefined) {
		try {
			page = new URL(given);
		} catch {
			throw invalid("invalid_value", "`url` is a whole `https://` URL", "url");
		}
		const refused = refusalOf(page, hosts);
		if (refused) throw invalid("invalid_value", `\`url\`: ${refused}`, "url");
	} else {
		// Its main host: the first it names.
		page = new URL(`https://${[...hosts][0] as string}/`);
		const refused = refusalOf(page, hosts);
		if (refused) throw invalid("invalid_value", `the project's host: ${refused}`, "url");
	}
	page.hash = "";
	const origin = page.origin;
	const budget: FetchBudget = { used: 0, max: READINESS_MAX_FETCHES };
	const get = (target: string, accept?: string, anyType = true) =>
		fetchPage(asked.fetch, target, {
			agent: READINESS_AGENT,
			hosts,
			budget,
			...(accept ? { accept } : {}),
			anyType,
		});
	const mdUrl = new URL(page.href);
	mdUrl.search = "";
	mdUrl.pathname = page.pathname.endsWith("/") ? `${page.pathname}index.md` : `${page.pathname}.md`;
	const [html, markdown, md, robotsFetched] = await Promise.all([
		get(page.href, undefined, false),
		get(page.href, "text/markdown"),
		get(mdUrl.href, "text/markdown, text/plain;q=0.5"),
		get(`${origin}/robots.txt`, "text/plain"),
	]);
	const checks: ReadinessCheck[] = [];
	const robotsOk =
		robotsFetched.status === 200 && robotsFetched.html !== null && !robotsFetched.failed;
	const robots = robotsOk ? parseRobots(robotsFetched.html ?? "") : null;

	// robots.txt
	checks.push({
		id: "robots_txt",
		dimension: "discoverability",
		status: robots ? "pass" : "fail",
		scored: true,
		detail: robots
			? `${origin}/robots.txt: ${robots.groups.length} group(s), ${robots.sitemaps.length} sitemap(s)`
			: `${origin}/robots.txt ${failedOf(robotsFetched) ?? "is not there"}`,
		fix: robots
			? null
			: {
					file: "public/robots.txt",
					instructions:
						"Serve a robots.txt at the site's root: a file in the static assets' directory (Astro's and Vite's `public/`). The text below allows everyone, names the sitemap, and says what the content may be used for.",
					patch: `User-agent: *\nContent-Signal: ${SIGNAL}\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`,
				},
	});

	// The sitemap: its robots line, else the usual path, on the project's own hosts alone.
	const named = robots?.sitemaps.find((one) => {
		try {
			return refusalOf(new URL(one), hosts) === null;
		} catch {
			return false;
		}
	});
	const sitemapUrl = named ?? `${origin}/sitemap.xml`;
	const sitemap = await get(sitemapUrl, "application/xml, text/xml;q=0.9, */*;q=0.1");
	const isSitemap =
		sitemap.status === 200 &&
		!sitemap.failed &&
		/<(?:[\w-]+:)?(?:urlset|sitemapindex)\b/u.test(sitemap.html ?? "");
	checks.push({
		id: "sitemap",
		dimension: "discoverability",
		status: isSitemap ? (named ? "pass" : "warn") : "fail",
		scored: true,
		detail: isSitemap
			? named
				? `${sitemapUrl}, named in robots.txt`
				: `${sitemapUrl} is a sitemap, but robots.txt does not name it`
			: `${sitemapUrl} ${failedOf(sitemap) ?? "is not a sitemap (no <urlset> or <sitemapindex>)"}`,
		fix: isSitemap
			? named
				? null
				: {
						file: "public/robots.txt",
						instructions: "Name the sitemap in robots.txt, so an agent finds it.",
						patch: `Sitemap: ${sitemapUrl}\n`,
					}
			: {
					file: "astro.config.mjs or vite.config.ts",
					instructions:
						"Generate a sitemap at build: Astro's `@astrojs/sitemap` integration (with `site` set), or TanStack Start's `sitemap: { enabled: true, host }` beside `prerender`; then name it in robots.txt. `@plovent/astro` and `@plovent/vite` write `llms.txt` from it.",
					patch: `Sitemap: ${origin}/sitemap.xml\n`,
				},
	});

	// Link headers, RFC 8288, on the page itself.
	const links = html.headers?.get("link") ?? "";
	const markdownLink =
		/rel="?alternate"?[^,]*type="?text\/markdown"?|type="?text\/markdown"?[^,]*rel="?alternate"?/iu.test(
			links,
		);
	checks.push({
		id: "link_headers",
		dimension: "discoverability",
		status:
			html.failed || html.status !== 200
				? "fail"
				: links
					? markdownLink
						? "pass"
						: "warn"
					: "fail",
		scored: true,
		detail:
			html.failed || html.status !== 200
				? `${page.href} ${failedOf(html)}`
				: links
					? markdownLink
						? "the page's Link header names its Markdown"
						: `the page's Link header names no Markdown version: ${links.slice(0, 200)}`
					: "the page sends no Link header",
		fix: markdownLink
			? null
			: {
					...MARKDOWN_FIX,
					instructions: `Send \`Link: <${mdUrl.href}>; rel="alternate"; type="text/markdown"\` with each page. ${MARKDOWN_FIX.instructions}`,
				},
	});

	// Markdown by negotiation: Cloudflare's own check.
	const negotiated =
		markdown.status === 200 && !markdown.failed && typeOf(markdown) === "text/markdown";
	const varies = /(^|,)\s*(accept|\*)\s*(,|$)/iu.test(markdown.headers?.get("vary") ?? "");
	checks.push({
		id: "markdown_negotiation",
		dimension: "content",
		status: negotiated ? (varies ? "pass" : "warn") : "fail",
		scored: true,
		detail: negotiated
			? varies
				? "`Accept: text/markdown` is answered Markdown at the page's own URL"
				: "`Accept: text/markdown` is answered Markdown, without `Vary: Accept`: a cache may give it to a browser"
			: `\`Accept: text/markdown\` was answered ${failedOf(markdown) ?? (typeOf(markdown) || "with no type")}`,
		fix: negotiated
			? varies
				? null
				: {
						file: null,
						instructions: "Send `Vary: Accept` with both the page's HTML and its Markdown.",
						patch: null,
					}
			: MARKDOWN_FIX,
	});

	// `.md`: Plovent's, from llmstxt.org's convention; not Cloudflare's, so not scored.
	const mdServed = md.status === 200 && !md.failed && typeOf(md) === "text/markdown";
	const noindex = /noindex/iu.test(md.headers?.get("x-robots-tag") ?? "");
	checks.push({
		id: "markdown_path",
		dimension: "content",
		status: mdServed ? (noindex ? "pass" : "warn") : "fail",
		scored: false,
		detail: mdServed
			? noindex
				? `${mdUrl.href} is the page's Markdown, kept out of search indexes`
				: `${mdUrl.href} is the page's Markdown but says no \`X-Robots-Tag: noindex\`: a search engine may index it beside the page`
			: `${mdUrl.href} ${failedOf(md) ?? `answered ${typeOf(md) || "with no type"}`}`,
		fix: mdServed && noindex ? null : MARKDOWN_FIX,
	});

	// Content Signals.
	const headerSignal = markdown.headers?.get("content-signal") ?? null;
	const robotsSignal = robots?.signals[0] ?? null;
	checks.push({
		id: "content_signals",
		dimension: "bot_access_control",
		status: robotsSignal ? "pass" : headerSignal ? "warn" : "fail",
		scored: true,
		detail: robotsSignal
			? `robots.txt says \`Content-Signal: ${robotsSignal}\``
			: headerSignal
				? `only the Markdown's header says \`Content-Signal: ${headerSignal}\`; robots.txt says none`
				: "neither robots.txt nor the page's Markdown says what the content may be used for",
		fix: robotsSignal
			? null
			: {
					file: "public/robots.txt",
					instructions:
						"Say what the content may be used for (contentsignals.org) under `User-agent: *`: searched and used to answer a person, not trained on, unless the site means otherwise. Cloudflare's managed robots.txt says `search=yes, ai-train=no`; its Markdown converter's default header is `ai-train=yes`.",
					patch: `User-agent: *\nContent-Signal: ${SIGNAL}\nAllow: /\n`,
				},
	});

	// AI bots' rules.
	const rules = robots ? aiBotRules(robots) : { named: [], blocked: [] };
	const assistants = new Set(
		AI_BOTS.filter((bot) => bot.purpose !== "training").map((bot) => bot.name),
	);
	const blockedAssistants = rules.blocked.filter((name) => assistants.has(name));
	checks.push({
		id: "ai_bot_rules",
		dimension: "bot_access_control",
		status:
			!robots || rules.named.length === 0 ? "fail" : blockedAssistants.length > 0 ? "warn" : "pass",
		scored: true,
		detail: !robots
			? "there is no robots.txt to read"
			: rules.named.length === 0
				? "robots.txt names no AI company's bot: each follows `User-agent: *`"
				: `robots.txt names ${rules.named.join(", ")}${rules.blocked.length > 0 ? `; keeps ${rules.blocked.join(", ")} out of the whole site` : ""}${blockedAssistants.length > 0 ? `, of which ${blockedAssistants.join(", ")} fetch pages for a person or a search index, so the site is not read or cited for them` : ""}`,
		fix:
			robots && rules.named.length > 0 && blockedAssistants.length === 0
				? null
				: {
						file: "public/robots.txt",
						instructions:
							"Name AI companies' bots, so each is told what the site means for it rather than left to `User-agent: *`. The text below lets assistants and AI search read the site and keeps training crawlers out, as the Content-Signal above says; change it to what the site means.",
						patch: [
							...AI_BOTS.filter((bot) => bot.purpose === "training").map(
								(bot) => `User-agent: ${bot.token}`,
							),
							"Disallow: /",
							"",
							...AI_BOTS.filter((bot) => bot.purpose !== "training").map(
								(bot) => `User-agent: ${bot.token}`,
							),
							"Allow: /",
							"",
						].join("\n"),
					},
	});

	checks.push({
		id: "web_bot_auth",
		dimension: "bot_access_control",
		status: "skipped",
		scored: false,
		detail:
			"Web Bot Auth's key directory (`/.well-known/http-message-signatures-directory`) is published by a site that runs agents, to sign their requests; a site agents read needs none. Plovent counts signed agents' requests to the site instead (`web_ai_bots`' `agents`).",
		fix: null,
	});
	checks.push({
		id: "capabilities",
		dimension: "capabilities",
		status: "skipped",
		scored: false,
		detail:
			"Agent Skills' index, an API catalog (RFC 9727), OAuth discovery (RFC 8414, 9728), an MCP server card and WebMCP describe a site's API and its own agent tooling, which a marketing site has none of: not run here. Cloudflare's scanner runs them: isitagentready.com, or the URL Scanner API with `agentReadiness`.",
		fix: null,
	});

	if (llms_txt === true) {
		const llms = await get(`${origin}/llms.txt`, "text/plain, text/markdown;q=0.9");
		const valid = llms.status === 200 && !llms.failed && /^﻿?#\s+\S/u.test(llms.html ?? "");
		checks.push({
			id: "llms_txt",
			dimension: "optional",
			status: valid ? "pass" : "fail",
			scored: false,
			detail: valid
				? `${origin}/llms.txt starts with its H1, as llmstxt.org asks. Ahrefs found 97% of valid ones never requested: its readers are coding agents and SEO tools, not answer engines`
				: `${origin}/llms.txt ${failedOf(llms) ?? "does not start with an H1 (`# Name`)"}`,
			fix: valid
				? null
				: {
						file: "astro.config.mjs or vite.config.ts",
						instructions:
							"`@plovent/astro` and `@plovent/vite` write `llms.txt` from the build's sitemap unless `llmsTxt: false`, never over one the site has. It costs nothing and helps coding agents; it is no answer-engine optimization (Ahrefs: 97% of valid ones were never requested).",
						patch: null,
					},
		});
	}

	const scored = checks.filter((check) => check.scored);
	const run = checks.filter((check) => check.status !== "skipped").map((check) => check.id);
	return {
		ok: !scored.some((check) => check.status === "fail"),
		url: page.href,
		checked_at: new Date(asked.now).toISOString(),
		score: {
			passed: scored.filter((check) => check.status === "pass").length,
			scored: scored.length,
		},
		source: {
			name: "Cloudflare Agent Readiness",
			url: READINESS_SOURCE,
			run_here: run,
			not_run: [
				"web_bot_auth",
				"agent_skills",
				"api_catalog",
				"oauth_discovery",
				"mcp_server_card",
				"webmcp",
				...(llms_txt === true ? [] : ["llms_txt"]),
			],
		},
		checks,
		fetches: budget.used,
	};
}
