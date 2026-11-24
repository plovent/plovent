// @vitest-environment jsdom
/**
 * `@plovent/browser/tools`: the site's tools registered with the page's
 * WebMCP, against a fake `document.modelContext` as the spec lays it out
 * (webmachinelearning.github.io/webmcp, read 2026-11-23): nothing where the
 * browser has none; the read tools and each form named, with WebMCP's
 * hints; the page read from its DOM, another fetched; a form posted to its
 * agents' path; each call recorded as `tool_called`; and every tool
 * unregistered by the signal.
 */

import {
	type ModelContextTool,
	PAGES_LISTED_MAX,
	pagesFromLlmsTxt,
	pagesFromSitemap,
	registerSiteTools,
	type SiteForm,
	siteTools,
	formFieldsOf,
	siteToolDefinitions,
} from "../src/tools/index.ts";
import type { Client } from "../src/common/index.ts";

const ORIGIN = "http://localhost:3000";

const CONTACT: SiteForm = {
	id: "contact",
	description: "Ask the team a question.",
	fields: {
		email: { type: "email", required: true },
		message: { required: true },
		seats: { type: "number" },
	},
};

/** A fake `document.modelContext`: the tools registered, each with its options; aborting removes it. */
function modelContext() {
	const tools = new Map<string, { tool: ModelContextTool; options: Record<string, unknown> }>();
	const context = {
		registerTool: async (
			tool: ModelContextTool,
			options: { exposedTo?: string[]; signal?: AbortSignal } = {},
		) => {
			if (tools.has(tool.name)) throw new DOMException("taken", "InvalidStateError");
			tools.set(tool.name, { tool, options });
			options.signal?.addEventListener("abort", () => tools.delete(tool.name), { once: true });
		},
	};
	Object.defineProperty(document, "modelContext", { value: context, configurable: true });
	return tools;
}

afterEach(() => {
	delete (document as { modelContext?: unknown }).modelContext;
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
	document.head.innerHTML = "";
});

describe("site tools in the page", () => {
	it("registers nothing where the browser has no WebMCP", async () => {
		expect(await registerSiteTools({ forms: [CONTACT] })).toEqual([]);
	});

	it("registers the read tools and each form named, with WebMCP's hints, exposed to the page's own origin", async () => {
		const tools = modelContext();
		const names = await registerSiteTools({
			forms: [CONTACT, { id: "Bad Id", description: "x", fields: { a: {} } }],
		});
		expect(names).toEqual(["list_pages", "get_page", "submit_contact"]);
		expect(tools.get("get_page")?.tool.annotations).toEqual({
			readOnlyHint: true,
			consequentialHint: false,
		});
		expect(tools.get("submit_contact")?.tool.annotations).toEqual({
			readOnlyHint: false,
			consequentialHint: true,
		});
		expect(tools.get("list_pages")?.options.exposedTo).toBeUndefined();
		// The same definitions the site's Worker serves over MCP.
		expect(siteToolDefinitions([CONTACT]).map((tool) => tool.inputSchema)).toEqual(
			[...tools.values()].map(({ tool }) => tool.inputSchema),
		);
	});

	it("reads the page the visitor is on from its DOM, without its scripts or what is hidden", async () => {
		const tools = modelContext();
		document.head.innerHTML = '<meta name="description" content="What it costs">';
		document.title = "Pricing";
		document.body.innerHTML =
			"<nav>Menu</nav><main><h1>Pricing</h1><p>Team: $79</p><script>x()</script><div hidden>secret</div></main>";
		await registerSiteTools();
		const read = (await tools.get("get_page")?.tool.execute({})) as {
			markdown: string;
			truncated: boolean;
		};
		expect(read.markdown).toMatch(/^---\ntitle: "Pricing"\ndescription: "What it costs"\n---\n\n/u);
		expect(read.markdown).toContain("Pricing\n\nTeam: $79");
		expect(read.markdown).not.toContain("Menu");
		expect(read.markdown).not.toContain("secret");
		expect(read.markdown).not.toContain("x()");
		expect(read.truncated).toBe(false);
	});

	it("fetches another page of the site as Markdown, and refuses another site's", async () => {
		const tools = modelContext();
		const asked: Array<{ url: string; accept: string }> = [];
		vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
			asked.push({
				url: String(url),
				accept: String((init.headers as Record<string, string>).accept),
			});
			return new Response("# Docs\n\nRead me.", { headers: { "content-type": "text/markdown" } });
		});
		await registerSiteTools();
		const read = (await tools.get("get_page")?.tool.execute({ path: "/docs" })) as {
			url: string;
			markdown: string;
		};
		expect(read.markdown).toBe("# Docs\n\nRead me.");
		expect(asked).toEqual([{ url: `${ORIGIN}/docs`, accept: "text/markdown, text/html;q=0.9" }]);
		await expect(
			tools.get("get_page")?.tool.execute({ path: "https://other.example.org/" }),
		).rejects.toThrow(/only this site's pages/u);
	});

	it("lists the site's pages from its llms.txt", async () => {
		const tools = modelContext();
		vi.stubGlobal("fetch", async (url: URL) =>
			String(url).endsWith("/llms.txt")
				? new Response("# Site\n\n- [Home](/)\n- [Docs](/docs.md)\n")
				: new Response("", { status: 404 }),
		);
		await registerSiteTools();
		const listed = (await tools.get("list_pages")?.tool.execute({})) as {
			pages: Array<{ path: string; title?: string }>;
			source: string;
		};
		expect(listed.source).toBe("llms_txt");
		expect(listed.pages).toEqual([
			{ url: `${ORIGIN}/`, path: "/", title: "Home" },
			{ url: `${ORIGIN}/docs`, path: "/docs", title: "Docs" },
		]);
	});

	it("posts a form to its agents' path, held to its fields first", async () => {
		const tools = modelContext();
		const sent: Array<{ url: string; body: unknown }> = [];
		vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
			sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
			return Response.json({ ok: true, id: "sub-9" });
		});
		await registerSiteTools({ forms: [CONTACT], path: "/_plovent" });
		const submit = tools.get("submit_contact")?.tool;
		await expect(submit?.execute({ email: "not an address", message: "Hi" })).rejects.toThrow(
			/email address/u,
		);
		expect(sent).toHaveLength(0);
		expect(await submit?.execute({ email: "a@example.com", message: "Hi", seats: 3 })).toEqual({
			sent: true,
			form: "contact",
			id: "sub-9",
		});
		expect(sent).toEqual([
			{
				url: `${ORIGIN}/_plovent/f/contact/agent`,
				body: { email: "a@example.com", message: "Hi", seats: "3" },
			},
		]);
	});

	it("records each call as `tool_called` through the client, and unregisters on dispose", async () => {
		const tools = modelContext();
		vi.stubGlobal("fetch", async () =>
			Response.json(
				{ ok: false, error: "rate_limited" },
				{ status: 429, headers: { "retry-after": "60" } },
			),
		);
		const captured: Array<{ event: string; properties: unknown }> = [];
		const client = {
			capture: (event: string, properties: unknown) => captured.push({ event, properties }),
		} as unknown as Client;
		const extension = siteTools({ forms: [CONTACT] });
		await extension.setup(client);
		expect(await extension.ready()).toHaveLength(3);
		await tools.get("get_page")?.tool.execute({});
		await expect(
			tools.get("submit_contact")?.tool.execute({ email: "a@example.com", message: "Hi" }),
		).rejects.toThrow(/rate_limited; try again after 60 s/u);
		expect(captured).toEqual([
			{ event: "tool_called", properties: { tool: "get_page", surface: "webmcp", outcome: "ok" } },
			{
				event: "tool_called",
				properties: {
					tool: "submit_contact",
					surface: "webmcp",
					form_id: "contact",
					outcome: "rate_limited",
				},
			},
		]);
		extension.dispose?.();
		expect(tools.size).toBe(0);
	});
});

describe("the definitions", () => {
	it("read a sitemap's and llms.txt's pages of the site alone", () => {
		const { pages, sitemaps } = pagesFromSitemap(
			`<urlset><url><loc>${ORIGIN}/a</loc></url><url><loc>https://other.example/b</loc></url></urlset>`,
			ORIGIN,
		);
		expect(pages.map((page) => page.path)).toEqual(["/a"]);
		expect(sitemaps).toEqual([]);
		expect(
			pagesFromSitemap(
				`<sitemapindex><sitemap><loc>${ORIGIN}/s1.xml</loc></sitemap></sitemapindex>`,
				ORIGIN,
			).sitemaps,
		).toEqual(["/s1.xml"]);
		expect(pagesFromLlmsTxt("- [Index](/index.md)\n- [Mail](mailto:a@b.c)", ORIGIN)).toEqual([
			{ url: `${ORIGIN}/`, path: "/", title: "Index" },
		]);
		expect(PAGES_LISTED_MAX).toBe(500);
	});

	it("hold a form's arguments to its fields", () => {
		expect(formFieldsOf(CONTACT, { email: "a@example.com" })).toEqual({
			refused: "`message` is required",
		});
		expect(
			formFieldsOf(CONTACT, { email: "a@example.com", message: "Hi", other: 1 }),
		).toMatchObject({
			refused: expect.stringContaining("not a field"),
		});
		expect(formFieldsOf(CONTACT, { email: "a@example.com", message: "Hi", seats: "3" })).toEqual({
			refused: "`seats` is a number",
		});
	});
});
