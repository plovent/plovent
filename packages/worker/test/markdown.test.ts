/**
 * Markdown versions of a site's pages, in workerd (`HTMLRewriter`): the
 * page's own HTML made Markdown by negotiation and at `.md`, with the
 * headers that keep it out of search indexes and caches, the experiments it
 * shows as its HTML shows them, the variant cache keeping HTML alone, and
 * each agent's request counted at the deployment.
 */

import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import { localFeed, type StoredFlag } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_CONTENT_SIGNAL,
	handle,
	htmlToMarkdown,
	MARKDOWN_MAX_BYTES,
	type PageContext,
	SERVED_PATH,
	serveForAgents,
	settle,
	type WorkerOptions,
} from "../src/index.ts";

const TOKEN = "phc_markdown_test";
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const CLAUDE =
	"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)";

const PAGE = `<!doctype html><html><head>
<title>Pricing &amp; plans</title>
<meta name="description" content="What it costs">
<meta property="og:image" content="/og.png">
<link rel="canonical" href="https://site.example.com/pricing">
<script>window.secret = 1</script>
<style>body { color: red }</style>
<script type="application/ld+json">{"@type":"Product","name":"Team"}</script>
</head><body>
<header><nav><a href="/">Home</a> <a href="/docs">Docs</a></nav></header>
<main>
<h1>Pricing   &amp; plans</h1>
<p>Pay for what you use &mdash; <strong>no</strong> seats. See <a href="/docs/billing?x=1">billing</a>.</p>
<ul><li>Team: $79</li><li>Usage <ul><li>$14 a million</li></ul></li></ul>
<ol start="3"><li>Third</li><li>Fourth</li></ol>
<table><tr><th>Plan</th><th>Price</th></tr><tr><td>Team</td><td>$79 | month</td></tr></table>
<pre class="language-ts">const a  = 1;
const b = 2;</pre>
<blockquote><p>Cheaper than the rest.</p></blockquote>
<p>Run <code>pnpm add plovent</code>.</p>
<img src="/chart.png" alt="Costs by month"><img src="/spacer.gif" alt="">
<div hidden>Not shown</div><span aria-hidden="true">Nor this</span>
<form><button>Buy</button></form>
<article><header><h2>An article's own header</h2></header><p>Body</p><footer>Its footer</footer></article>
</main>
<aside>Sidebar</aside>
<div class="promo">Join the newsletter</div>
<footer>© Example</footer>
<script>track()</script>
</body></html>`;

const html = (body = PAGE, headers: Record<string, string> = {}) =>
	new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });

const markdownOf = async (body: string, base = "https://site.example.com/pricing") =>
	(await htmlToMarkdown(html(body), base))?.markdown ?? "";

describe("a page's HTML, as Markdown", () => {
	it("keeps what a reader reads of the page's main content, and nothing of its chrome or code", async () => {
		const markdown = await markdownOf(PAGE);
		expect(markdown).toMatch(
			/^---\ntitle: "Pricing & plans"\ndescription: "What it costs"\nimage: "https:\/\/site\.example\.com\/og\.png"\n---\n\n# Pricing & plans\n/u,
		);
		expect(markdown).toContain(
			"Pay for what you use — no seats. See [billing](https://site.example.com/docs/billing?x=1).",
		);
		expect(markdown).toContain("- Team: $79\n- Usage\n  - $14 a million");
		expect(markdown).toContain("3. Third\n4. Fourth");
		expect(markdown).toContain("| Plan | Price |\n| --- | --- |\n| Team | $79 \\| month |");
		expect(markdown).toContain("```ts\nconst a  = 1;\nconst b = 2;\n```");
		expect(markdown).toContain("> Cheaper than the rest.");
		expect(markdown).toContain("Run `pnpm add plovent`.");
		expect(markdown).toContain("![Costs by month](https://site.example.com/chart.png)");
		// An article's own header is its content; the site's are not.
		expect(markdown).toContain("## An article's own header");
		expect(markdown).toContain("Its footer");
		// JSON-LD kept, at the end, as Cloudflare's converter keeps it.
		expect(markdown.trimEnd().endsWith('```json\n{"@type":"Product","name":"Team"}\n```')).toBe(
			true,
		);
		for (const gone of [
			"Home",
			"Docs]",
			"window.secret",
			"color: red",
			"track()",
			"Not shown",
			"Nor this",
			"Buy",
			"Sidebar",
			// Outside the page's main: not its content, chrome or not.
			"Join the newsletter",
			"© Example",
			"spacer",
		]) {
			expect(markdown).not.toContain(gone);
		}
	});

	it("reads the whole body where the page has no main, its nav and site footer still left out", async () => {
		const markdown = await markdownOf(
			"<html><head><title>T</title></head><body><nav>Menu</nav><h1>Hi</h1><p>Text</p><footer>Foot</footer></body></html>",
		);
		expect(markdown).toBe('---\ntitle: "T"\n---\n\n# Hi\n\nText\n');
	});

	it("reads no more of a page than it is allowed", async () => {
		const big = `<html><body><main>${"<p>x</p>".repeat(200)}</main></body></html>`;
		expect(await htmlToMarkdown(html(big), "https://site.example.com/", 100)).toBeNull();
		expect(MARKDOWN_MAX_BYTES).toBe(6 * 1024 * 1024);
	});
});

/** A deployment that counts what it is sent: pages served and agents' requests. */
function deployment() {
	const sent: Array<{ path: string; body: Record<string, unknown>; headers: Headers }> = [];
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.pathname === SERVED_PATH) {
			sent.push({
				path: url.pathname,
				body: (await request.json()) as Record<string, unknown>,
				headers: request.headers,
			});
			return new Response(null, { status: 204 });
		}
		return Response.json({ hasFeatureFlags: false });
	}) as typeof globalThis.fetch;
	const options: WorkerOptions = {
		projectToken: TOKEN,
		host: "https://plovent.example.com",
		binding: "PLOVENT",
		env: { PLOVENT: { fetch } },
		fetch,
		consent: false,
	};
	return { sent, options };
}

const asking = (path: string, accept: string, headers: Record<string, string> = {}) =>
	new Request(`https://site.example.com${path}`, {
		headers: { accept, "user-agent": CLAUDE, ...headers },
	});

describe("Markdown by negotiation", () => {
	it("answers an Accept preferring Markdown at the page's own URL, with the headers that say what it is", async () => {
		const { sent, options } = deployment();
		const response = await handle(
			asking("/pricing", "text/markdown, text/html;q=0.9"),
			() =>
				html(PAGE, {
					"content-length": "9999",
					etag: '"abc"',
					"cache-control": "public, max-age=60",
				}),
			options,
		);
		expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
		expect(response.headers.get("vary")).toContain("Accept");
		expect(response.headers.get("link")).toContain(
			'<https://site.example.com/pricing>; rel="canonical"',
		);
		expect(response.headers.get("link")).toContain('rel="alternate"; type="text/html"');
		expect(response.headers.get("content-signal")).toBe(DEFAULT_CONTENT_SIGNAL);
		expect(DEFAULT_CONTENT_SIGNAL).toBe("search=yes, ai-input=yes, ai-train=no");
		// The page's own URL: indexed as the page is, so never noindex.
		expect(response.headers.get("x-robots-tag")).toBeNull();
		expect(response.headers.get("content-length")).toBeNull();
		expect(response.headers.get("etag")).toBeNull();
		expect(response.headers.get("cache-control")).toBe("public, max-age=60");
		expect(await response.text()).toContain("# Pricing & plans");
		await settle();
		expect(sent).toHaveLength(1);
		expect(sent[0]?.body).toEqual({
			api_key: TOKEN,
			host: "site.example.com",
			path: "/pricing",
			kind: "markdown",
		});
		// The agent's user agent goes with it, for the deployment to name it; its cookies do not.
		expect(sent[0]?.headers.get("user-agent")).toBe(CLAUDE);
	});

	it("leaves a page asked for HTML first as HTML, saying its URL answers Markdown too", async () => {
		const { sent, options } = deployment();
		for (const accept of [
			"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			"text/html, text/markdown;q=0.5",
		]) {
			const response = await handle(
				asking("/pricing", accept, { "user-agent": UA, "sec-fetch-dest": "document" }),
				() => html(),
				{ ...options, servedPages: false },
			);
			expect(response.headers.get("content-type")).toContain("text/html");
			expect(response.headers.get("vary")).toContain("Accept");
			expect(response.headers.get("link")).toBe(
				'<https://site.example.com/pricing>; rel="alternate"; type="text/markdown"',
			);
			expect(await response.text()).toContain("<main>");
		}
		await settle();
		expect(sent).toHaveLength(0);
	});

	it("keeps a page's own Content-Signal, takes the site's, or sets none", async () => {
		const { options } = deployment();
		const ask = async (given: WorkerOptions, headers: Record<string, string> = {}) =>
			(
				await handle(asking("/", "text/markdown"), () => html(PAGE, headers), {
					...given,
					servedPages: false,
				})
			).headers.get("content-signal");
		expect(await ask(options, { "content-signal": "ai-train=yes" })).toBe("ai-train=yes");
		expect(await ask({ ...options, markdown: { contentSignal: "search=yes, ai-train=no" } })).toBe(
			"search=yes, ai-train=no",
		);
		// A signal that is not one is not sent as one: the default stands.
		expect(await ask({ ...options, markdown: { contentSignal: "train me\r\nx: y" } })).toBe(
			DEFAULT_CONTENT_SIGNAL,
		);
		expect(await ask({ ...options, markdown: { contentSignal: false } })).toBeNull();
	});

	it("serves the HTML as it was where the page is past the limit, is not a page, or Markdown is off", async () => {
		const { sent, options } = deployment();
		const big = await handle(asking("/", "text/markdown"), () => html(), {
			...options,
			markdown: { maxBytes: 100 },
		});
		expect(big.headers.get("content-type")).toContain("text/html");
		expect(big.headers.get("vary")).toContain("Accept");
		expect(await big.text()).toBe(PAGE);
		const missing = await handle(
			asking("/gone", "text/markdown"),
			() =>
				new Response("<h1>Not found</h1>", {
					status: 404,
					headers: { "content-type": "text/html" },
				}),
			options,
		);
		expect(missing.status).toBe(404);
		expect(missing.headers.get("content-type")).toBe("text/html");
		const off = await handle(asking("/", "text/markdown"), () => html(), {
			...options,
			markdown: false,
		});
		expect(off.headers.get("content-type")).toContain("text/html");
		expect(off.headers.get("vary")).toBeNull();
		await settle();
		expect(sent).toHaveLength(0);
	});
});

describe("Markdown at .md, and llms.txt, through the Worker's fetch handler", () => {
	it("serves a page's Markdown at its .md path, noindex, made by handle inside the handler", async () => {
		const { sent, options } = deployment();
		const asked: string[] = [];
		const handler = (request: Request) => {
			asked.push(new URL(request.url).pathname);
			return handle(request, () => html(), options);
		};
		const response = await serveForAgents(asking("/pricing.md", "*/*"), handler, options);
		expect(asked).toEqual(["/pricing"]);
		expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
		expect(response.headers.get("x-robots-tag")).toBe("noindex");
		expect(response.headers.get("link")).toContain(
			'<https://site.example.com/pricing>; rel="canonical"',
		);
		expect(await response.text()).toContain("# Pricing & plans");
		// The index of a directory, as llmstxt.org names it.
		await serveForAgents(asking("/docs/index.md", "*/*"), handler, options);
		expect(asked.at(-1)).toBe("/docs/");
		await settle();
		// Counted once each, as `.md`: by the wrapper, which alone serves that path.
		expect(sent.map((one) => one.body.kind)).toEqual(["md", "md"]);
		expect(sent[0]?.body.path).toBe("/pricing.md");
	});

	it("makes the Markdown itself where the handler runs no handle, and names it from each page's HTML", async () => {
		const { sent, options } = deployment();
		const plain = () => html();
		const md = await serveForAgents(asking("/pricing.md", "*/*"), plain, options);
		expect(md.headers.get("x-robots-tag")).toBe("noindex");
		expect(await md.text()).toContain("| Plan | Price |");
		const negotiated = await serveForAgents(asking("/pricing", "text/markdown"), plain, options);
		expect(negotiated.headers.get("x-robots-tag")).toBeNull();
		expect(negotiated.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
		const page = await serveForAgents(
			asking("/pricing", "text/html", { "user-agent": UA }),
			plain,
			options,
		);
		expect(page.headers.get("link")).toBe(
			'<https://site.example.com/pricing.md>; rel="alternate"; type="text/markdown"',
		);
		expect(page.headers.get("vary")).toContain("Accept");
		const home = await serveForAgents(asking("/", "text/html"), plain, options);
		expect(home.headers.get("link")).toContain("<https://site.example.com/index.md>");
		await settle();
		expect(sent.map((one) => one.body.kind)).toEqual(["md", "markdown"]);
	});

	it("passes a .md path the page of which is no page on as the handler answers it, uncounted", async () => {
		const { sent, options } = deployment();
		const response = await serveForAgents(
			asking("/missing.md", "*/*"),
			() => new Response("no", { status: 404, headers: { "content-type": "text/plain" } }),
			options,
		);
		expect(response.status).toBe(404);
		const off = await serveForAgents(
			asking("/pricing.md", "*/*"),
			(request) => new Response(new URL(request.url).pathname),
			{ ...options, markdown: { paths: false } },
		);
		expect(await off.text()).toBe("/pricing.md");
		await settle();
		expect(sent).toHaveLength(0);
	});

	it("leaves a .md path to the site where it has no page to make Markdown of: its own .md file or route is served", async () => {
		const { sent, options } = deployment();
		const asked: string[] = [];
		const accepts: Array<string | null> = [];
		const marks: Array<string | null> = [];
		// A site with Markdown files and routes of its own, and no page at their paths less `.md`.
		const handler = (request: Request) => {
			const path = new URL(request.url).pathname;
			asked.push(path);
			accepts.push(request.headers.get("accept"));
			marks.push(request.headers.get("x-plovent-markdown"));
			if (path === "/guide/raw.md")
				return new Response("# Mine\n", { headers: { "content-type": "text/markdown" } });
			if (path === "/README.md")
				return new Response("# Readme\n", { headers: { "content-type": "text/plain" } });
			if (path === "/data.json")
				return new Response("{}", { headers: { "content-type": "application/json" } });
			if (path === "/pricing") return html();
			if (path === "/docs")
				return new Response(null, { status: 308, headers: { location: "/docs/" } });
			if (path === "/moved")
				return new Response(null, { status: 301, headers: { location: "/pricing" } });
			if (path === "/moved.md")
				return new Response(null, { status: 301, headers: { location: "/pricing.md" } });
			return new Response(`no ${path}`, { status: 404, headers: { "content-type": "text/plain" } });
		};
		const raw = await serveForAgents(asking("/guide/raw.md", "text/x-own"), handler, options);
		expect(raw.status).toBe(200);
		expect(await raw.text()).toBe("# Mine\n");
		expect(raw.headers.get("x-robots-tag")).toBeNull();
		// The page first, for Markdown; then the path as it was asked, with the request's own headers.
		expect(asked).toEqual(["/guide/raw", "/guide/raw.md"]);
		expect(accepts).toEqual(["text/markdown, text/html;q=0.9", "text/x-own"]);
		expect(marks).toEqual(["path", null]);
		const readme = await serveForAgents(asking("/README.md", "*/*"), handler, options);
		expect(readme.status).toBe(200);
		expect(await readme.text()).toBe("# Readme\n");
		// A page of the site's is still its Markdown, its handler asked once.
		asked.length = 0;
		const pricing = await serveForAgents(asking("/pricing.md", "*/*"), handler, options);
		expect(pricing.headers.get("x-robots-tag")).toBe("noindex");
		expect(await pricing.text()).toContain("# Pricing & plans");
		expect(asked).toEqual(["/pricing"]);
		// Neither a page nor a file: the site's own answer for the path as asked.
		const missing = await serveForAgents(asking("/missing.md", "*/*"), handler, options);
		expect(missing.status).toBe(404);
		expect(await missing.text()).toBe("no /missing.md");
		const data = await serveForAgents(asking("/data.json.md", "*/*"), handler, options);
		expect(data.status).toBe(404);
		// A page that moved and has no file at its `.md`: its redirect, as before.
		const docs = await serveForAgents(asking("/docs.md", "*/*"), handler, options);
		expect([docs.status, docs.headers.get("location")]).toEqual([308, "/docs/"]);
		// And the site's own redirect of the `.md` path where it has one.
		const moved = await serveForAgents(asking("/moved.md", "*/*"), handler, options);
		expect([moved.status, moved.headers.get("location")]).toEqual([301, "/pricing.md"]);
		await settle();
		// Only the page's Markdown is counted as `.md`: what the site serves itself is its own.
		expect(sent.map((one) => [one.body.kind, one.body.path])).toEqual([["md", "/pricing.md"]]);
	});

	it("counts llms.txt where it is served, and nothing where it is not", async () => {
		const { sent, options } = deployment();
		const served = await serveForAgents(
			asking("/llms.txt", "*/*"),
			() => new Response("# Site\n", { headers: { "content-type": "text/plain" } }),
			options,
		);
		expect(await served.text()).toBe("# Site\n");
		await serveForAgents(
			asking("/llms-full.txt", "*/*"),
			() => new Response("no", { status: 404 }),
			options,
		);
		await settle();
		expect(sent.map((one) => [one.body.kind, one.body.path])).toEqual([["llms_txt", "/llms.txt"]]);
		// Nothing counted where the site says it counts nothing served.
		await serveForAgents(asking("/llms.txt", "*/*"), () => new Response("x"), {
			...options,
			servedPages: false,
		});
		await settle();
		expect(sent).toHaveLength(1);
	});
});

describe("Markdown and the page's experiments", () => {
	const experiment: StoredFlag = {
		id: 1,
		key: "hero",
		name: "",
		active: true,
		deleted: false,
		version: 1,
		evaluation_runtime: "all",
		evaluation_contexts: [],
		created_at: 0,
		updated_at: 0,
		created_by: "admin",
		filters: {
			version: 2,
			return_type: "string",
			default_value: null,
			rules: [
				{
					id: "00000000-0000-4000-8000-000000000001",
					rule_type: "experiment",
					targeting: { properties: [] },
					experiment_id: 101,
					paused: false,
					rollout_percentage: 100,
					on_rollout_miss: "return_default",
					assignment_algorithm: "sha1_60_v1",
					seed: "seed-1",
					variants: [
						{ key: "control", weight: 0, value: "control" },
						{ key: "bold", weight: 100, value: "bold" },
					],
				},
			],
		},
	};
	const visitor = (id: string) =>
		`${identityCookieName(TOKEN)}=${encodeURIComponent(serializeIdentityCookie({ distinctId: id, isIdentified: false }))}`;
	const options = async (name: string): Promise<WorkerOptions> => {
		const feed = localFeed(
			{
				flags: [experiment],
				groupTypes: {},
				cookielessExperiments: { "101": { mode: "control", control: "control" } },
			},
			{
				id: name,
				timezone: "UTC",
				weekStart: "sunday",
				consent: { required: [], unknown_country: true },
			},
		);
		const given: WorkerOptions = {
			projectToken: TOKEN,
			host: `https://${name}.plovent.example.com`,
			servedPages: false,
			consent: false,
			flagsToken: "phx_local",
			fetch: async (input: RequestInfo | URL) => {
				const url = new URL(input instanceof Request ? input.url : input.toString());
				if (url.pathname === "/v0/flags/local") {
					return Response.json(feed, { headers: { etag: `W/"local-${name}"` } });
				}
				return Response.json({ hasFeatureFlags: true });
			},
		};
		await (
			await handle(
				new Request("https://site.example.com/", {
					headers: { accept: "text/html", cookie: visitor("x") },
				}),
				() => html(),
				given,
			)
		).text();
		await settle();
		return given;
	};
	const site = () => {
		const seen: PageContext[] = [];
		return {
			seen,
			handler: (context: PageContext) => {
				seen.push(context);
				const shown = Object.values(context.variants).join(" ") || "control";
				return html(`<html><body><main><h1>Hero ${shown}</h1></main></body></html>`, {
					"cache-control": "public, s-maxage=60",
				});
			},
		};
	};

	it("shows an agent known for a bot the control, and a person's browser its own variant, as their HTML does", async () => {
		const given = await options("md-arms");
		const { seen, handler } = site();
		const bot = await handle(
			asking("/hero", "text/markdown", { cookie: visitor("ada") }),
			handler,
			given,
		);
		expect(seen[0]?.variants).toEqual({});
		expect(await bot.text()).toContain("# Hero control");
		const person = await handle(
			asking("/hero", "text/markdown", { cookie: visitor("ada"), "user-agent": UA }),
			handler,
			given,
		);
		expect(seen[1]?.variants).toEqual({ hero: "bold" });
		expect(await person.text()).toContain("# Hero bold");
		// The page's bootstrap is the HTML's alone: no script in the Markdown.
		const text = await (
			await handle(
				asking("/hero", "text/markdown", { cookie: visitor("ada"), "user-agent": UA }),
				handler,
				given,
			)
		).text();
		expect(text).not.toContain("__PLOVENT_BOOTSTRAP__");
		await settle();
	});

	it("keeps HTML alone in the variant cache, and makes the Markdown of a kept page", async () => {
		const given = await options("md-cache");
		const { seen, handler } = site();
		// An agent's Markdown, rendered: the page kept is its HTML.
		const first = await handle(
			asking("/kept", "text/markdown", { cookie: visitor("ada"), "user-agent": UA }),
			handler,
			given,
		);
		expect(await first.text()).toContain("# Hero bold");
		await settle();
		const browser = await handle(
			asking("/kept", "text/html", { cookie: visitor("grace"), "user-agent": UA }),
			handler,
			given,
		);
		const page = await browser.text();
		expect(seen).toHaveLength(1);
		expect(browser.headers.get("content-type")).toContain("text/html");
		expect(page).toContain("<h1>Hero bold</h1>");
		// And a kept page's Markdown, made from it.
		const again = await handle(
			asking("/kept", "text/markdown", { cookie: visitor("lin"), "user-agent": UA }),
			handler,
			given,
		);
		expect(seen).toHaveLength(1);
		expect(again.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
		expect(await again.text()).toContain("# Hero bold");
		await settle();
	});
});
