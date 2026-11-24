/**
 * `ploventFetch` serves the build's `llms.txt` and sitemap from the
 * Worker's static assets, which TanStack Start's router never serves: to a
 * request the Worker runs first for (`run_worker_first: ["/llms.txt"]`),
 * counted and with the MCP line, and to the site's tools, whose
 * `list_pages` reads them through the same handler. Only those paths, only
 * a GET or HEAD, only a file the assets have; else, and with no binding,
 * the site's own handler answers.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const SITE = "https://site.example";
const sent: string[] = [];

vi.mock("virtual:plovent/server", () => ({
	default: {
		projectToken: "phc_test",
		host: "https://plovent.example.com",
		consent: false,
		env: {},
		siteTools: { mcp: true },
		fetch: async (input: RequestInfo | URL) => {
			sent.push(new Request(input).url);
			return Response.json({ status: 1 });
		},
	},
	prerenderSlots: null,
	slotData: async () => null,
}));
vi.mock("@tanstack/react-start/server", () => ({}));

const { ploventFetch } = await import("./tanstack-start.ts");
const { forgetSitePages } = await import("@plovent/worker");

const LLMS = `# Example\n\n> A site.\n\n## Pages\n\n- [Home](${SITE}/)\n- [Pricing](${SITE}/pricing)\n- [Landing](${SITE}/landing)\n`;
const SITEMAP = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${SITE}/</loc></url><url><loc>${SITE}/pricing</loc></url></urlset>`;

/** The Worker's static assets: the build's files, a 404 for any other path (or the SPA shell, where asked). */
function assets(files: Record<string, string>, { spa = false } = {}) {
	const asked: Request[] = [];
	return {
		asked,
		fetch: async (request: Request) => {
			asked.push(request);
			const path = new URL(request.url).pathname;
			const file = files[path];
			if (file !== undefined) {
				const type = path.endsWith(".xml") ? "application/xml" : "text/plain; charset=utf-8";
				return new Response(request.method === "HEAD" ? null : file, {
					headers: { "content-type": type },
				});
			}
			if (spa)
				return new Response("<!doctype html><html></html>", {
					headers: { "content-type": "text/html" },
				});
			return new Response("not found", { status: 404 });
		},
	};
}

/** TanStack Start's handler: its pages, and its own 404 for any file the build wrote. */
function start() {
	const asked: string[] = [];
	const handler = (request: Request): Response => {
		const path = new URL(request.url).pathname;
		asked.push(`${request.method} ${path}`);
		if (path === "/" || path === "/pricing")
			return new Response(
				`<html><head><title>${path}</title></head><body><main>Page</main></body></html>`,
				{
					headers: { "content-type": "text/html; charset=utf-8" },
				},
			);
		return new Response("<html><body>Not found</body></html>", {
			status: 404,
			headers: { "content-type": "text/html" },
		});
	};
	return { asked, handler };
}

/** A tool's call, as an MCP client sends it to `/_p/mcp` (2026-07-28). */
function call(name: string): Request {
	return new Request(`${SITE}/_p/mcp`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2026-07-28",
			"mcp-method": "tools/call",
			"mcp-name": name,
			"cf-connecting-ip": "198.51.100.7",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name,
				arguments: {},
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientCapabilities": {},
					"io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
				},
			},
		}),
	});
}

type Listed = { pages: Array<{ path: string; title?: string }>; source: string };

const listed = async (response: Response): Promise<Listed> =>
	((await response.json()) as { result: { structuredContent: Listed } }).result.structuredContent;

describe("ploventFetch, with the build's files in the static assets", () => {
	beforeEach(() => {
		forgetSitePages();
		sent.length = 0;
	});

	it("serves llms.txt from the assets, counted and with the MCP line, where Start's router has none", async () => {
		const files = assets({ "/llms.txt": LLMS });
		const { asked, handler } = start();
		const fetch = ploventFetch((request: Request, _env: unknown) => handler(request));
		const response = await fetch(new Request(`${SITE}/llms.txt`), { ASSETS: files });
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toContain("- [Pricing](https://site.example/pricing)");
		expect(text).toContain("/_p/mcp");
		expect(asked).toEqual([]);
		const head = await fetch(new Request(`${SITE}/llms.txt`, { method: "HEAD" }), {
			ASSETS: files,
		});
		expect(head.status).toBe(200);
	});

	it("lists the site's pages from the build's llms.txt, else its sitemap, never the home page alone", async () => {
		const { handler } = start();
		const fetch = ploventFetch((request: Request, _env: unknown) => handler(request));
		const fromLlms = await listed(
			await fetch(call("list_pages"), {
				ASSETS: assets({ "/llms.txt": LLMS, "/sitemap.xml": SITEMAP }),
			}),
		);
		expect(fromLlms.source).toBe("llms_txt");
		expect(fromLlms.pages.map((page) => page.path)).toEqual(["/", "/pricing", "/landing"]);
		forgetSitePages();
		const fromSitemap = await listed(
			await fetch(call("list_pages"), { ASSETS: assets({ "/sitemap.xml": SITEMAP }) }),
		);
		expect(fromSitemap.source).toBe("sitemap");
		expect(fromSitemap.pages.map((page) => page.path)).toEqual(["/", "/pricing"]);
	});

	it("leaves every other path, and any other method, to the site's handler", async () => {
		const files = assets({ "/llms.txt": LLMS, "/pricing": "a file" });
		const { asked, handler } = start();
		const fetch = ploventFetch((request: Request, _env: unknown) => handler(request));
		expect(
			(await fetch(new Request(`${SITE}/pricing`), { ASSETS: files })).headers.get("content-type"),
		).toContain("text/html");
		const posted = await fetch(new Request(`${SITE}/llms.txt`, { method: "POST", body: "x" }), {
			ASSETS: files,
		});
		expect(posted.status).toBe(404);
		expect(asked).toEqual(["GET /pricing", "POST /llms.txt"]);
		expect(files.asked).toEqual([]);
	});

	it("answers with the site's handler where the assets have no such file, or give their HTML shell for it", async () => {
		const { asked, handler } = start();
		const fetch = ploventFetch((request: Request, _env: unknown) => handler(request));
		// The site's own sitemap, made by a route: the assets have no file at its path.
		expect(
			(await fetch(new Request(`${SITE}/sitemap-pages.xml`), { ASSETS: assets({}) })).status,
		).toBe(404);
		const shell = await fetch(new Request(`${SITE}/sitemap.xml`), {
			ASSETS: assets({}, { spa: true }),
		});
		expect(shell.status).toBe(404);
		expect(asked).toEqual(["GET /sitemap-pages.xml", "GET /sitemap.xml"]);
	});

	it("is the site's handler alone with no assets binding", async () => {
		const { asked, handler } = start();
		const fetch = ploventFetch((request: Request) => handler(request));
		expect((await fetch(new Request(`${SITE}/llms.txt`))).status).toBe(404);
		const fromNone = await listed(await fetch(call("list_pages")));
		expect(fromNone.source).toBe("home");
		expect(asked).toContain("GET /llms.txt");
	});
});
