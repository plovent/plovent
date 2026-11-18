/**
 * Markdown versions of pages, the parts that need no `HTMLRewriter`: which
 * `Accept` prefers Markdown, which paths are a page's `.md`, the settings
 * as used, and a page's text decoded. The conversion itself is workerd's:
 * test/markdown.test.ts.
 */

import { describe, expect, it } from "vitest";
import {
	DEFAULT_CONTENT_SIGNAL,
	decodeEntities,
	MARKDOWN_MAX_BYTES,
	MARKDOWN_PATH_HEADER,
	markdownPathOf,
	markdownRequest,
	markdownSettingsOf,
	markdownSourcePath,
	prefersMarkdown,
} from "./markdown.ts";
import { handle } from "./index.ts";

describe("prefersMarkdown", () => {
	it("is Markdown where it is named above zero and no lower than HTML", () => {
		expect(prefersMarkdown("text/markdown")).toBe(true);
		expect(prefersMarkdown("text/markdown, text/html")).toBe(true);
		expect(prefersMarkdown("text/html, text/markdown")).toBe(true);
		expect(prefersMarkdown("text/markdown;q=0.9, text/html;q=0.8")).toBe(true);
		expect(prefersMarkdown("TEXT/MARKDOWN; charset=utf-8")).toBe(true);
		expect(prefersMarkdown("text/x-markdown")).toBe(true);
	});

	it("is HTML for a browser, for Markdown ranked below HTML, and for Markdown refused", () => {
		expect(prefersMarkdown("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")).toBe(
			false,
		);
		expect(prefersMarkdown("text/html, text/markdown;q=0.5")).toBe(false);
		expect(prefersMarkdown("text/markdown;q=0")).toBe(false);
		expect(prefersMarkdown("*/*")).toBe(false);
		expect(prefersMarkdown("")).toBe(false);
		expect(prefersMarkdown(null)).toBe(false);
	});
});

describe("a page's .md path", () => {
	it("is the page's path with .md, an index for a directory, as llmstxt.org names them", () => {
		expect(markdownSourcePath("/pricing.md")).toBe("/pricing");
		expect(markdownSourcePath("/guide.html.md")).toBe("/guide.html");
		expect(markdownSourcePath("/index.md")).toBe("/");
		expect(markdownSourcePath("/docs/index.md")).toBe("/docs/");
		expect(markdownSourcePath("/pricing")).toBeUndefined();
		expect(markdownSourcePath("/.md")).toBeUndefined();
		expect(markdownSourcePath("/docs/.md")).toBeUndefined();
		expect(markdownPathOf("/")).toBe("/index.md");
		expect(markdownPathOf("/docs/")).toBe("/docs/index.md");
		expect(markdownPathOf("/pricing")).toBe("/pricing.md");
		for (const path of ["/", "/docs/", "/pricing", "/guide.html"]) {
			expect(markdownSourcePath(markdownPathOf(path))).toBe(path);
		}
	});

	it("is asked for as its page, for Markdown, marked as asked at .md", () => {
		const asked = markdownRequest(
			new Request("https://site.example.com/pricing.md?plan=team", {
				headers: { accept: "*/*", "user-agent": "agent" },
			}),
		);
		expect(asked?.url).toBe("https://site.example.com/pricing?plan=team");
		expect(asked?.headers.get("accept")).toBe("text/markdown, text/html;q=0.9");
		expect(asked?.headers.get(MARKDOWN_PATH_HEADER)).toBe("path");
		expect(asked?.headers.get("user-agent")).toBe("agent");
		expect(markdownRequest(new Request("https://site.example.com/pricing"))).toBeUndefined();
		expect(
			markdownRequest(new Request("https://site.example.com/a.md", { method: "POST", body: "x" })),
		).toBeUndefined();
	});
});

describe("the settings", () => {
	it("are on unless turned off, the signal Plovent's unless the site gives a valid one", () => {
		expect(markdownSettingsOf(undefined)).toEqual({
			negotiate: true,
			paths: true,
			contentSignal: DEFAULT_CONTENT_SIGNAL,
			maxBytes: MARKDOWN_MAX_BYTES,
		});
		expect(markdownSettingsOf(false)).toBeUndefined();
		expect(markdownSettingsOf({ negotiate: false, paths: false })).toBeUndefined();
		expect(markdownSettingsOf({ contentSignal: "ai-train=yes" })?.contentSignal).toBe(
			"ai-train=yes",
		);
		expect(markdownSettingsOf({ contentSignal: "yes please" })?.contentSignal).toBe(
			DEFAULT_CONTENT_SIGNAL,
		);
		expect(markdownSettingsOf({ contentSignal: false })?.contentSignal).toBeUndefined();
		expect(markdownSettingsOf({ maxBytes: 10 * MARKDOWN_MAX_BYTES })?.maxBytes).toBe(
			MARKDOWN_MAX_BYTES,
		);
		expect(markdownSettingsOf({ maxBytes: 1000 })?.maxBytes).toBe(1000);
	});
});

describe("decodeEntities", () => {
	it("decodes what a reader sees, and leaves what is no reference", () => {
		expect(decodeEntities("a &amp; b &mdash; &#8220;c&#x201D; &copy; &bogus; &#xD800;")).toBe(
			"a & b — “c” © &bogus; &#xD800;",
		);
	});
});

describe("a Markdown request where nothing can convert it", () => {
	it("is a page request all the same, served the HTML with Vary: Accept", async () => {
		const response = await handle(
			new Request("https://site.example.com/", { headers: { accept: "text/markdown" } }),
			() => new Response("<p>hi</p>", { headers: { "content-type": "text/html" } }),
			{ projectToken: "phc_x", servedPages: false, consent: false },
		);
		// Node has no HTMLRewriter: the page as it was, said to vary.
		expect(response.headers.get("content-type")).toBe("text/html");
		expect(response.headers.get("vary")).toBe("Accept");
		expect(await response.text()).toBe("<p>hi</p>");
	});
});
