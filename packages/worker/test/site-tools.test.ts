/**
 * A site's tools for agents over MCP (`site-tools.ts`), in workerd, where a
 * page's HTML is made Markdown (`HTMLRewriter`): the endpoint off unless
 * turned on; its tools listed and called in either era; the site's pages
 * read from its own `llms.txt` or sitemap and a page through its own
 * handler; a form sent as an agent's to the deployment; each call recorded
 * as `tool_called`; the Server Card, the AI Catalog and the `llms.txt` line;
 * and the origins and the rate it holds callers to.
 */

import { describe, expect, it } from "vitest";
import {
	AI_CATALOG_PATH,
	forgetSitePages,
	handle,
	serveForAgents,
	settle,
	type WorkerOptions,
} from "../src/index.ts";
import { META, MODERN } from "../src/mcp-protocol.ts";

const TOKEN = "phc_site_tools";
const SITE = "https://site.example.com";
const CLAUDE =
	"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)";

type Json = Record<string, unknown>;

const PRICING = `<!doctype html><html><head><title>Pricing</title>
<meta name="description" content="What it costs"></head><body>
<nav><a href="/">Home</a></nav><main><h1>Pricing</h1><p>Team: $79 a month.</p></main>
<footer>© Example</footer></body></html>`;

/** The site's own handler: its pages, `llms.txt` or a sitemap, as `files` says. */
function site(files: Record<string, string | Response> = {}) {
	const asked: Request[] = [];
	const handler = (request: Request): Response => {
		asked.push(request);
		const path = new URL(request.url).pathname;
		const file = files[path];
		if (file instanceof Response) return file;
		if (typeof file === "string") {
			const type = path.endsWith(".xml")
				? "application/xml"
				: path.endsWith(".txt")
					? "text/plain; charset=utf-8"
					: path.endsWith(".json")
						? "application/json"
						: "text/html; charset=utf-8";
			return new Response(file, { headers: { "content-type": type } });
		}
		return new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
	};
	return { asked, handler };
}

/** The deployment: what it was sent, and a form's intake answered as accepted. */
function deployment(intake: (body: Json) => Response = accepted) {
	const sent: Array<{ path: string; body: Json; headers: Headers }> = [];
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const path = new URL(request.url).pathname;
		const body = (await request.json().catch(() => ({}))) as Json;
		sent.push({ path, body, headers: request.headers });
		if (path === "/posthog/form") return intake(body);
		return Response.json({ status: 1 });
	}) as typeof globalThis.fetch;
	const options = (more: Partial<WorkerOptions> = {}): WorkerOptions => ({
		projectToken: TOKEN,
		host: "https://plovent.example.com",
		binding: "PLOVENT",
		env: { PLOVENT: { fetch } },
		fetch,
		consent: false,
		siteTools: { mcp: true, forms: [CONTACT] },
		...more,
	});
	return {
		sent,
		options,
		events: () => sent.filter((one) => one.path === "/posthog/batch/"),
		intakes: () => sent.filter((one) => one.path === "/posthog/form"),
	};
}

const accepted = (body: Json) =>
	Response.json({
		status: "accepted",
		id: "sub-1",
		record: false,
		redirect: null,
		form_name: "Contact",
		fields: Object.keys(body.fields as Json),
	});

const CONTACT = {
	id: "contact",
	description: "Ask the team a question.",
	fields: {
		email: { type: "email" as const, required: true, description: "Where to answer" },
		message: { required: true },
	},
};

/** A 2026-07-28 request to the endpoint, its headers mirroring its body. */
function rpc(
	method: string,
	params: Json = {},
	{ headers = {}, cf }: { headers?: Record<string, string>; cf?: Json } = {},
): Request {
	const name = typeof params.name === "string" ? params.name : undefined;
	const request = new Request(`${SITE}/_p/mcp`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": MODERN,
			"mcp-method": method,
			...(name ? { "mcp-name": name } : {}),
			"user-agent": CLAUDE,
			"cf-connecting-ip": "198.51.100.7",
			...headers,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params: {
				...params,
				_meta: {
					[META.version]: MODERN,
					[META.capabilities]: {},
					[META.clientInfo]: { name: "claude-code", version: "2.1" },
				},
			},
		}),
	});
	if (cf) Object.defineProperty(request, "cf", { value: cf });
	return request;
}

const resultOf = async (response: Response) => ((await response.json()) as { result: Json }).result;

const call = (name: string, args: Json = {}, more: Parameters<typeof rpc>[2] = {}) =>
	rpc("tools/call", { name, arguments: args }, more);

describe("the site's MCP endpoint", () => {
	it("is off unless the site turns it on: the request is the site's own", async () => {
		const { handler, asked } = site();
		const { options } = deployment();
		const response = await serveForAgents(
			rpc("tools/list"),
			handler,
			options({ siteTools: undefined }),
		);
		expect(response.status).toBe(404);
		expect(asked).toHaveLength(1);
		const card = await serveForAgents(
			new Request(`${SITE}/_p/mcp/server-card`),
			handler,
			options({ siteTools: { mcp: false } }),
		);
		expect(card.status).toBe(404);
	});

	it("lists the read tools and a tool for each form named, with MCP's hints", async () => {
		const { handler } = site();
		const { options } = deployment();
		const response = await serveForAgents(rpc("tools/list"), handler, options());
		expect(response.status).toBe(200);
		const result = await resultOf(response);
		expect(result.resultType).toBe("complete");
		expect(result.cacheScope).toBe("public");
		const tools = result.tools as Array<{ name: string; annotations: Json; inputSchema: Json }>;
		expect(tools.map((tool) => tool.name)).toEqual(["list_pages", "get_page", "submit_contact"]);
		expect(tools[1]?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
		expect(tools[2]?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
		expect(tools[2]?.inputSchema).toMatchObject({
			required: ["email", "message"],
			properties: { email: { type: "string", format: "email" } },
		});
		// Forms off: no form's tool.
		const off = await resultOf(
			await serveForAgents(rpc("tools/list"), handler, options({ forms: false })),
		);
		expect((off.tools as Json[]).map((tool) => tool.name)).toEqual(["list_pages", "get_page"]);
	});

	it("answers `server/discover`, and a 2025-era client's `initialize`, `ping` and calls", async () => {
		const { handler } = site({ "/pricing": PRICING });
		const { options } = deployment();
		const discovered = await resultOf(
			await serveForAgents(rpc("server/discover"), handler, options()),
		);
		expect(discovered.supportedVersions).toContain(MODERN);
		const legacy = (body: Json, version?: string) =>
			new Request(`${SITE}/_p/mcp`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(version ? { "mcp-protocol-version": version } : {}),
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 2, ...body }),
			});
		const opened = await resultOf(
			await serveForAgents(
				legacy({ method: "initialize", params: { protocolVersion: "2025-11-25" } }),
				handler,
				options(),
			),
		);
		expect(opened).toMatchObject({ protocolVersion: "2025-11-25", capabilities: { tools: {} } });
		expect(
			await resultOf(
				await serveForAgents(legacy({ method: "ping" }, "2025-11-25"), handler, options()),
			),
		).toEqual({});
		const read = await resultOf(
			await serveForAgents(
				legacy(
					{ method: "tools/call", params: { name: "get_page", arguments: { path: "/pricing" } } },
					"2025-11-25",
				),
				handler,
				options(),
			),
		);
		expect((read.structuredContent as Json).markdown).toContain("Team: $79 a month.");
		expect(
			(await serveForAgents(legacy({ method: "tools/list" }), handler, options())).status,
		).toBe(400);
	});

	it("refuses what is no tools call: GET, a header that says otherwise, an unknown method", async () => {
		const { handler } = site();
		const { options } = deployment();
		const get = await serveForAgents(new Request(`${SITE}/_p/mcp`), handler, options());
		expect(get.status).toBe(405);
		const mismatch = await serveForAgents(
			rpc("tools/list", {}, { headers: { "mcp-method": "tools/call" } }),
			handler,
			options(),
		);
		expect(mismatch.status).toBe(400);
		expect(((await mismatch.json()) as { error: { code: number } }).error.code).toBe(-32020);
		expect((await serveForAgents(rpc("prompts/list"), handler, options())).status).toBe(404);
	});
});

describe("the tools", () => {
	it("list the site's pages from its llms.txt, its own alone, filtered by prefix", async () => {
		forgetSitePages();
		const { handler } = site({
			"/llms.txt": `# Example\n\n> A site.\n\n## Pages\n\n- [Home](${SITE}/): start\n- [Pricing](${SITE}/pricing.md)\n- [Blog post](/blog/one)\n- [Elsewhere](https://other.example.org/x)\n`,
		});
		const { options } = deployment();
		const listed = await resultOf(await serveForAgents(call("list_pages"), handler, options()));
		const body = listed.structuredContent as { pages: Json[]; source: string; total: number };
		expect(body.source).toBe("llms_txt");
		expect(body.pages).toEqual([
			{ url: `${SITE}/`, path: "/", title: "Home" },
			{ url: `${SITE}/pricing`, path: "/pricing", title: "Pricing" },
			{ url: `${SITE}/blog/one`, path: "/blog/one", title: "Blog post" },
		]);
		forgetSitePages();
		const blog = await resultOf(
			await serveForAgents(call("list_pages", { prefix: "/blog/" }), handler, options()),
		);
		expect((blog.structuredContent as { total: number }).total).toBe(1);
	});

	it("fall back to the sitemap, an index's sitemaps followed", async () => {
		forgetSitePages();
		const { handler } = site({
			"/sitemap-index.xml": `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${SITE}/sitemap-0.xml</loc></sitemap></sitemapindex>`,
			"/sitemap-0.xml": `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${SITE}/</loc></url><url><loc>${SITE}/docs/a?x=1&amp;y=2</loc></url></urlset>`,
		});
		const { options } = deployment();
		const listed = await resultOf(await serveForAgents(call("list_pages"), handler, options()));
		const body = listed.structuredContent as { pages: Json[]; source: string };
		expect(body.source).toBe("sitemap");
		expect(body.pages.map((page) => page.path)).toEqual(["/", "/docs/a?x=1&y=2"]);
	});

	it("keep the pages they read, and nothing of a read that failed", async () => {
		forgetSitePages();
		const llms = `- [Home](${SITE}/)\n- [Pricing](${SITE}/pricing)\n`;
		const sitemap = `<urlset><url><loc>${SITE}/docs</loc></url></urlset>`;
		let down = true;
		let throws = false;
		const asked: string[] = [];
		// A site whose files answer an error for a moment, as a cold origin or a deploy does.
		const handler = (request: Request): Response => {
			const path = new URL(request.url).pathname;
			asked.push(path);
			if (throws) throw new Error("origin unreachable");
			if (path === "/llms.txt")
				return down
					? new Response("busy", { status: 503 })
					: new Response(llms, { headers: { "content-type": "text/plain" } });
			if (path === "/sitemap.xml")
				return new Response(sitemap, { headers: { "content-type": "application/xml" } });
			return new Response("no", { status: 404 });
		};
		const { options } = deployment();
		const list = async () =>
			(await resultOf(await serveForAgents(call("list_pages"), handler, options())))
				.structuredContent as { source: string; pages: Json[] };
		// llms.txt failed: the sitemap's pages are answered, and not kept in its place.
		expect((await list()).source).toBe("sitemap");
		down = false;
		expect((await list()).source).toBe("llms_txt");
		// Read whole, they are kept: the handler is not asked again.
		const before = asked.length;
		expect((await list()).pages).toHaveLength(2);
		expect(asked).toHaveLength(before);
		// Every read failing leaves the home page alone, for that call only.
		forgetSitePages();
		throws = true;
		expect((await list()).source).toBe("home");
		throws = false;
		expect((await list()).source).toBe("llms_txt");
		// A site with neither file is no failure: its home page is kept, as its pages would be.
		forgetSitePages();
		const none = site();
		const bare = async () =>
			(await resultOf(await serveForAgents(call("list_pages"), none.handler, options())))
				.structuredContent as { source: string };
		expect((await bare()).source).toBe("home");
		const once = none.asked.length;
		expect((await bare()).source).toBe("home");
		expect(none.asked).toHaveLength(once);
	});

	it("read a page as Markdown through the site's own handler, with no visitor's cookie", async () => {
		const { handler, asked } = site({
			"/pricing": PRICING,
			"/old": new Response(null, { status: 301, headers: { location: "/pricing" } }),
		});
		const { options } = deployment();
		const read = await resultOf(
			await serveForAgents(
				call("get_page", { path: "/old" }, { headers: { cookie: "session=secret" } }),
				handler,
				options(),
			),
		);
		const body = read.structuredContent as { url: string; markdown: string; truncated: boolean };
		expect(body.url).toBe(`${SITE}/pricing`);
		expect(body.markdown).toMatch(/^---\ntitle: "Pricing"\ndescription: "What it costs"\n---/u);
		expect(body.markdown).toContain("# Pricing");
		expect(body.markdown).not.toContain("© Example");
		expect(body.truncated).toBe(false);
		expect((read.content as Json[])[0]).toMatchObject({ type: "text" });
		expect(asked.at(-1)?.headers.get("cookie")).toBeNull();
		expect(asked.at(-1)?.headers.get("x-plovent-markdown")).toBe("path");
	});

	it("refuse another site's page, Plovent's own paths, and say a page's status", async () => {
		const { handler } = site();
		const { options } = deployment();
		for (const path of ["https://other.example.org/", "/_p/mcp", "/missing"]) {
			const read = await resultOf(
				await serveForAgents(call("get_page", { path }), handler, options()),
			);
			expect(read.isError).toBe(true);
		}
		const missing = await resultOf(
			await serveForAgents(call("get_page", { path: "/missing" }), handler, options()),
		);
		expect(((missing.content as Json[])[0] as { text: string }).text).toContain("404");
		const unknown = await serveForAgents(call("delete_site"), handler, options());
		expect(((await unknown.json()) as { error: { code: number } }).error.code).toBe(-32602);
	});

	it("never ask the site's handler for another host, however `get_page`'s path spells one", async () => {
		// A Worker in front of an origin: what is not Plovent's goes on with `fetch(request)`.
		const { handler, asked } = site({ "/pricing": PRICING });
		const { options, events } = deployment();
		for (const path of [
			"/.//evil.example/x",
			"/%2e//evil.example/x",
			"/a/..//evil.example/x",
			"//evil.example/x",
			"/\\evil.example/x",
			`${SITE}//evil.example/x`,
			`${SITE}/.//internal.example/admin`,
			"//_p/mcp",
		]) {
			const read = await resultOf(
				await serveForAgents(call("get_page", { path }), handler, options()),
			);
			expect(read.isError, path).toBe(true);
			expect(((read.content as Json[])[0] as { text: string }).text, path).toMatch(
				/a path on this site|only this site's pages are read: site\.example\.com|is Plovent's/u,
			);
		}
		expect(asked).toEqual([]);
		// A redirect spelled the same way is followed on the site, or not at all.
		const moved = site({
			"/old": new Response(null, { status: 302, headers: { location: "//evil.example/x" } }),
			"/older": new Response(null, { status: 302, headers: { location: "/.//evil.example/x" } }),
		});
		for (const path of ["/old", "/older"]) {
			const read = await resultOf(
				await serveForAgents(call("get_page", { path }), moved.handler, options()),
			);
			expect(read.isError, path).toBe(true);
		}
		expect(moved.asked.map((request) => new URL(request.url).origin)).toEqual([SITE, SITE, SITE]);
		await settle();
		expect(JSON.stringify(events())).not.toContain("evil.example");
	});

	it("send a form as an agent's: its address and signature passed on; a field it lacks refused first", async () => {
		const { handler } = site();
		const { options, intakes } = deployment();
		const cf = { country: "DE", botManagement: { signedAgent: true, verifiedBot: true } };
		const refused = await resultOf(
			await serveForAgents(
				call("submit_contact", { email: "a@example.com" }, { cf }),
				handler,
				options(),
			),
		);
		expect(refused.isError).toBe(true);
		expect(intakes()).toHaveLength(0);
		const sent = await resultOf(
			await serveForAgents(
				call("submit_contact", { email: "a@example.com", message: "Hello" }, { cf }),
				handler,
				options(),
			),
		);
		expect(sent.structuredContent).toEqual({ sent: true, form: "contact", id: "sub-1" });
		const [intake] = intakes();
		expect(intake?.body).toMatchObject({
			form: "contact",
			agent: true,
			fields: { email: "a@example.com", message: "Hello" },
			checks: { signed_agent: true },
			visitor: { address: "198.51.100.7", country: "DE" },
		});
	});

	it("say why the deployment refused a form", async () => {
		const { handler } = site();
		const { options } = deployment(() =>
			Response.json({ code: "signed_agents_only" }, { status: 403 }),
		);
		const refused = await resultOf(
			await serveForAgents(
				call("submit_contact", { email: "a@example.com", message: "Hi" }),
				handler,
				options(),
			),
		);
		expect(refused.isError).toBe(true);
		expect(((refused.content as Json[])[0] as { text: string }).text).toContain(
			"signed_agents_only",
		);
	});

	it("are each recorded as `tool_called`, with no argument's value", async () => {
		const { handler } = site({ "/pricing": PRICING });
		const { options, events } = deployment();
		const cf = {
			botManagement: { signedAgent: true, verifiedBot: true },
			verifiedBotCategory: "AI Assistant",
		};
		await serveForAgents(call("get_page", { path: "/pricing" }, { cf }), handler, options());
		await settle();
		const [event] = events().flatMap((one) => one.body.batch as Json[]);
		expect(event).toMatchObject({
			event: "tool_called",
			distinct_id: "$posthog_cookieless",
			properties: {
				tool: "get_page",
				surface: "mcp",
				outcome: "ok",
				mcp_client: "claude-code 2.1",
				mcp_protocol: MODERN,
				agent_signed: true,
				agent_category: "AI Assistant",
				$current_url: `${SITE}/pricing`,
				$lib: "plovent-site-tools",
			},
		});
		expect(JSON.stringify(event)).not.toContain('"path"');
	});

	it("read a page without its being a page view or a page served, with Markdown on or off", async () => {
		for (const markdown of [undefined, false, { paths: false }] as const) {
			const { options, sent, events } = deployment();
			const given = options({
				pageviews: "requests",
				bootstrap: false,
				...(markdown === undefined ? {} : { markdown }),
			});
			// The site's handler runs `handle`, which records each page's view where it is one.
			const inner = (request: Request) =>
				handle(
					request,
					() => new Response(PRICING, { headers: { "content-type": "text/html; charset=utf-8" } }),
					given,
				);
			const read = await resultOf(
				await serveForAgents(
					call(
						"get_page",
						{ path: "/pricing" },
						{ headers: { "user-agent": "SomeAgent/1.0 (no known bot)" } },
					),
					inner,
					given,
				),
			);
			expect(read.isError, JSON.stringify(markdown)).toBe(false);
			await settle();
			const names = events().map(
				(one) => ((one.body.batch as Json[])[0] as { event: string }).event,
			);
			expect(names, JSON.stringify(markdown)).toEqual(["tool_called"]);
			expect(
				sent.filter((one) => one.path === "/posthog/served"),
				JSON.stringify(markdown),
			).toEqual([]);
		}
	});

	it("are held to the site's rate limiting binding, where it names one", async () => {
		const { handler } = site();
		const keys: string[] = [];
		const { options } = deployment();
		const limited = options({
			siteTools: { mcp: true, rateLimiter: "TOOLS_RATE" },
			env: {
				PLOVENT: options().env?.PLOVENT,
				TOOLS_RATE: {
					limit: async ({ key }: { key: string }) => {
						keys.push(key);
						return { success: false };
					},
				},
			},
		});
		const refused = await resultOf(await serveForAgents(call("list_pages"), handler, limited));
		expect(refused.isError).toBe(true);
		expect(keys).toEqual(["site-tools:198.51.100.7"]);
	});
});

describe("finding the tools", () => {
	it("serves the Server Card, cached, with its ETag, and 304 for the same", async () => {
		const { handler } = site();
		const { options } = deployment();
		const card = await serveForAgents(
			new Request(`${SITE}/_p/mcp/server-card`),
			handler,
			options(),
		);
		expect(card.headers.get("content-type")).toBe("application/mcp-server-card+json");
		expect(card.headers.get("access-control-allow-origin")).toBe("*");
		expect(card.headers.get("cache-control")).toBe("public, max-age=3600");
		expect(await card.json()).toEqual({
			$schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
			name: "com.example.site/site",
			version: "1.0.0",
			description: "site.example.com's pages, and the forms it offers agents, as MCP tools.",
			title: "site.example.com",
			websiteUrl: SITE,
			remotes: [
				{
					type: "streamable-http",
					url: `${SITE}/_p/mcp`,
					supportedProtocolVersions: [MODERN, "2025-11-25", "2025-06-18"],
				},
			],
		});
		const again = await serveForAgents(
			new Request(`${SITE}/_p/mcp/server-card`, {
				headers: { "if-none-match": card.headers.get("etag") ?? "" },
			}),
			handler,
			options(),
		);
		expect(again.status).toBe(304);
	});

	it("names the card in the site's AI Catalog, unless the site serves its own", async () => {
		const { handler } = site();
		const { options } = deployment();
		const catalog = await serveForAgents(
			new Request(`${SITE}${AI_CATALOG_PATH}`),
			handler,
			options(),
		);
		expect(catalog.headers.get("content-type")).toBe("application/ai-catalog+json");
		expect(await catalog.json()).toEqual({
			specVersion: "1.0",
			entries: [
				{
					identifier: "urn:air:site.example.com:mcp:site",
					type: "application/mcp-server-card+json",
					url: `${SITE}/_p/mcp/server-card`,
				},
			],
		});
		const own = site({ [AI_CATALOG_PATH]: '{"specVersion":"1.0","entries":[]}' });
		const kept = await serveForAgents(
			new Request(`${SITE}${AI_CATALOG_PATH}`),
			own.handler,
			options(),
		);
		expect(await kept.json()).toEqual({ specVersion: "1.0", entries: [] });
	});

	it("adds the endpoint to the site's llms.txt", async () => {
		const { handler } = site({ "/llms.txt": "# Example\n\n- [Home](/)\n" });
		const { options } = deployment();
		const llms = await serveForAgents(new Request(`${SITE}/llms.txt`), handler, options());
		const text = await llms.text();
		expect(text).toContain("## Tools for agents");
		expect(text).toContain(`[MCP server](${SITE}/_p/mcp)`);
		const off = await serveForAgents(
			new Request(`${SITE}/llms.txt`),
			handler,
			options({ siteTools: undefined }),
		);
		expect(await off.text()).not.toContain("MCP server");
	});
});

describe("origins", () => {
	it("answers the site's own pages and refuses another site's, 403", async () => {
		const { handler } = site();
		const { options } = deployment();
		const own = await serveForAgents(
			rpc("tools/list", {}, { headers: { origin: "https://www.site.example.com" } }),
			handler,
			options(),
		);
		expect(own.status).toBe(200);
		expect(own.headers.get("access-control-allow-origin")).toBe("https://www.site.example.com");
		const other = await serveForAgents(
			rpc("tools/list", {}, { headers: { origin: "https://evil.example.net" } }),
			handler,
			options(),
		);
		expect(other.status).toBe(403);
		const named = await serveForAgents(
			rpc("tools/list", {}, { headers: { origin: "https://agent.example.org" } }),
			handler,
			options({ siteTools: { mcp: true, origins: ["https://agent.example.org"] } }),
		);
		expect(named.status).toBe(200);
	});
});
