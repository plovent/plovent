/**
 * `llms.txt` from the build's sitemap: llmstxt.org's layout, each page's
 * title and description from its prerendered HTML, a sitemap index's
 * sitemaps followed within the output, the pages the framework built where
 * there is no sitemap, and the site's own `llms.txt` never written over.
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	LLMS_TXT_MAX_PAGES,
	llmsTxtOf,
	pageFacts,
	sitemapLocations,
	writeLlmsTxt,
} from "./llms-txt.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A build's output with these files. */
function output(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "plovent-llms-"));
	dirs.push(dir);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(dir, path, ".."), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	return dir;
}

const urlset = (...urls: string[]) =>
	`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((url) => `<url><loc>${url}</loc></url>`).join("")}</urlset>`;
const page = (title: string, description?: string) =>
	`<!doctype html><html><head><title>${title}</title>${description ? `<meta name="description" content="${description}">` : ""}</head><body></body></html>`;

describe("llms.txt from the sitemap", () => {
	it("names the site, says what it is, and lists each page with its title, as llmstxt.org lays it out", async () => {
		const dir = output({
			"sitemap.xml": urlset(
				"https://shop.example.com/",
				"https://shop.example.com/pricing",
				"https://shop.example.com/docs/",
			),
			"index.html": page("Shop &amp; Co", "Things for sale"),
			"pricing.html": page("Pricing [2026]"),
			"docs/index.html": page("Docs", "How it works"),
		});
		expect(await llmsTxtOf(dir)).toBe(
			[
				"# Shop & Co",
				"",
				"> Things for sale",
				"",
				"## Pages",
				"",
				"- [Shop & Co](https://shop.example.com/): Things for sale",
				"- [Pricing \\[2026\\]](https://shop.example.com/pricing)",
				"- [Docs](https://shop.example.com/docs/): How it works",
				"",
			].join("\n"),
		);
		expect(await llmsTxtOf(dir, { name: "Shop", description: "A shop." })).toMatch(
			/^# Shop\n\n> A shop\.\n/u,
		);
	});

	it("follows a sitemap index to the sitemaps the output holds, and names a page with no HTML by its path", async () => {
		const dir = output({
			"sitemap-index.xml": `<sitemapindex><sitemap><loc>https://a.example.com/sitemap-0.xml</loc></sitemap><sitemap><loc>https://a.example.com/elsewhere.xml</loc></sitemap></sitemapindex>`,
			"sitemap-0.xml": urlset("https://a.example.com/blog/post"),
		});
		expect(await llmsTxtOf(dir)).toBe(
			"# a.example.com\n\n## Pages\n\n- [/blog/post](https://a.example.com/blog/post)\n",
		);
	});

	it("lists the pages the framework built where there is no sitemap, and nothing where there are neither", async () => {
		const dir = output({ "about/index.html": page("About") });
		expect(await llmsTxtOf(dir)).toBeNull();
		expect(await llmsTxtOf(dir, {}, ["https://site.example.com/about/"])).toContain(
			"- [About](https://site.example.com/about/)",
		);
	});

	it("never writes over the site's own, and says why it wrote none", async () => {
		const own = output({ "llms.txt": "# Mine\n", "sitemap.xml": urlset("https://x.example.com/") });
		expect((await writeLlmsTxt(own)).written).toBe(false);
		expect(readFileSync(join(own, "llms.txt"), "utf8")).toBe("# Mine\n");
		const none = output({ "index.html": page("Home") });
		expect(await writeLlmsTxt(none)).toEqual({
			written: false,
			message:
				"Plovent: no sitemap in the build's output, so no llms.txt was written (`llmsTxt: false` to stop looking).",
		});
		const fresh = output({ "sitemap.xml": urlset("https://x.example.com/") });
		expect((await writeLlmsTxt(fresh)).written).toBe(true);
		expect(readFileSync(join(fresh, "llms.txt"), "utf8")).toMatch(/^# x\.example\.com\n/u);
	});

	it("reads no path out of the output, and lists no more than its limit", async () => {
		const many = Array.from(
			{ length: LLMS_TXT_MAX_PAGES + 5 },
			(_, i) => `https://m.example.com/p${i}`,
		);
		const dir = output({
			"sitemap.xml": urlset(...many, "https://m.example.com/../../etc/passwd"),
		});
		const text = (await llmsTxtOf(dir)) ?? "";
		expect(text.split("\n").filter((line) => line.startsWith("- ["))).toHaveLength(
			LLMS_TXT_MAX_PAGES,
		);
		expect(
			sitemapLocations("<urlset><url><loc>javascript:alert(1)</loc></url></urlset>").locations,
		).toEqual([]);
		expect(pageFacts("<title>  A\n b </title>")).toEqual({ title: "A b", description: null });
	});
});
