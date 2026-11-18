/**
 * `llms.txt` from the build's sitemap (the internal plan's G3), as
 * llmstxt.org lays one out (read 2026-11-18): an H1 with the site's name,
 * a blockquote of what it is, and an H2 list of its pages as Markdown
 * links, each with its title. Written where the build's static output has
 * a sitemap (`sitemap.xml`, `sitemap-index.xml` and the sitemaps it names,
 * as `@astrojs/sitemap` and TanStack Start write them), else from the pages
 * the framework says it built (Astro's), and no `llms.txt` of the site's
 * own, which is never written over.
 *
 * It is shipped because it is cheap, not as answer-engine optimization: of
 * 137K domains Ahrefs looked at, 97% of the valid `llms.txt` files were
 * never requested (ahrefs.com/blog/llmstxt-study); its readers are coding
 * agents and SEO tools. Nothing in it is written for agents alone: each
 * page's title, and the links the sitemap already lists.
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** `llms.txt`'s settings (`PloventOptions.llmsTxt`). */
export interface LlmsTxtOptions {
	/** The site's name, its H1: the home page's title unless given. */
	name?: string;
	/** What the site is, its blockquote: the home page's description unless given. */
	description?: string;
}

/** The most pages listed: a sitemap's 50,000 would be no summary. */
export const LLMS_TXT_MAX_PAGES = 500;

/** The sitemaps a build's output may hold, at its root, in the order looked for. */
const SITEMAPS = ["sitemap-index.xml", "sitemap_index.xml", "sitemap.xml"];

const ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

/** XML or HTML text with its references decoded and its whitespace collapsed. */
function textOf(raw: string): string {
	return raw
		.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/giu, (whole, name: string) => {
			if (name.startsWith("#")) {
				const code = /^#x/iu.test(name)
					? Number.parseInt(name.slice(2), 16)
					: Number.parseInt(name.slice(1), 10);
				return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
			}
			return ENTITIES[name.toLowerCase()] ?? whole;
		})
		.replace(/\s+/gu, " ")
		.trim();
}

/** A sitemap's `<loc>`s, and whether it is an index of sitemaps. */
export function sitemapLocations(xml: string): { index: boolean; locations: string[] } {
	const index = /<(?:[\w-]+:)?sitemapindex\b/u.test(xml);
	const locations = [...xml.matchAll(/<(?:[\w-]+:)?loc>\s*([^<]+?)\s*<\/(?:[\w-]+:)?loc>/gu)]
		.map((match) => textOf(match[1] as string))
		.filter((one) => /^https?:\/\//iu.test(one));
	return { index, locations };
}

/** A page's title and description, from its HTML's head. */
export function pageFacts(html: string): { title: string | null; description: string | null } {
	const title = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html)?.[1];
	const meta = [...html.matchAll(/<meta\b[^>]*>/giu)].map((match) => match[0]);
	const described = meta.find((tag) => /\bname\s*=\s*["']?description["']?/iu.test(tag));
	const content = described ? /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(described) : null;
	return {
		title: title ? textOf(title) || null : null,
		description: content ? textOf(content[1] ?? content[2] ?? "") || null : null,
	};
}

/** A page's prerendered HTML in the build's output, where it has one. */
async function prerendered(dir: string, url: string): Promise<string | null> {
	let path: string;
	try {
		path = decodeURIComponent(new URL(url).pathname);
	} catch {
		return null;
	}
	if (path.split("/").includes("..")) return null;
	const candidates = path.endsWith("/")
		? [join(dir, path, "index.html")]
		: path.endsWith(".html")
			? [join(dir, path)]
			: [join(dir, `${path}.html`), join(dir, path, "index.html")];
	for (const candidate of candidates) {
		try {
			return await readFile(candidate, "utf8");
		} catch {
			// the next
		}
	}
	return null;
}

/** Text a Markdown link's label may hold: its brackets escaped, on one line. */
const label = (text: string) => text.replace(/[[\]]/gu, "\\$&").replace(/\s+/gu, " ").trim();

/**
 * The build's `llms.txt`, from the sitemap in `dir`: null where there is no
 * sitemap, or it lists no page.
 */
export async function llmsTxtOf(
	dir: string,
	options: LlmsTxtOptions = {},
	/** The pages built, where the framework says, for an output with no sitemap (yet). */
	built: readonly string[] = [],
): Promise<string | null> {
	let root: string | null = null;
	for (const name of SITEMAPS) {
		try {
			root = await readFile(join(dir, name), "utf8");
			break;
		} catch {
			// the next
		}
	}
	if (root === null && built.length === 0) return null;
	const first = root === null ? { index: false, locations: [...built] } : sitemapLocations(root);
	let pages = first.locations;
	if (first.index) {
		// The sitemaps it names, as files of the same output, by their last path segment.
		pages = [];
		for (const location of first.locations.slice(0, 50)) {
			const file = new URL(location).pathname.split("/").pop() ?? "";
			if (!/^[\w.-]+\.xml$/u.test(file)) continue;
			try {
				pages.push(...sitemapLocations(await readFile(join(dir, file), "utf8")).locations);
			} catch {
				// one the build did not write here
			}
		}
	}
	pages = [...new Set(pages)].slice(0, LLMS_TXT_MAX_PAGES);
	if (pages.length === 0) return null;
	const facts = await Promise.all(
		pages.map(async (url) => {
			const html = await prerendered(dir, url);
			return { url, ...(html ? pageFacts(html) : { title: null, description: null }) };
		}),
	);
	const home =
		facts.find((one) => {
			try {
				return new URL(one.url).pathname === "/";
			} catch {
				return false;
			}
		}) ?? facts[0];
	const name = options.name?.trim() || home?.title || new URL(pages[0] as string).hostname;
	const description = options.description?.trim() || home?.description || null;
	const lines = [`# ${label(name)}`, ""];
	if (description) lines.push(`> ${description.replace(/\s+/gu, " ").trim()}`, "");
	lines.push("## Pages", "");
	for (const one of facts) {
		const title = one.title ?? new URL(one.url).pathname;
		lines.push(
			`- [${label(title)}](${one.url})${one.description ? `: ${one.description.replace(/\s+/gu, " ").trim()}` : ""}`,
		);
	}
	return `${lines.join("\n")}\n`;
}

/**
 * `llms.txt` written into `dir` from its sitemap (`llmsTxtOf`), never over
 * one the site has: what was done, in words, or null where nothing was.
 */
export async function writeLlmsTxt(
	dir: string,
	options: LlmsTxtOptions = {},
	built: readonly string[] = [],
): Promise<{ written: boolean; message: string }> {
	const target = join(dir, "llms.txt");
	try {
		await readFile(target);
		return { written: false, message: "Plovent: the site has its own llms.txt, left as it is." };
	} catch {
		// none: written below
	}
	const text = await llmsTxtOf(dir, options, built);
	if (text === null) {
		return {
			written: false,
			message:
				"Plovent: no sitemap in the build's output, so no llms.txt was written (`llmsTxt: false` to stop looking).",
		};
	}
	await writeFile(target, text);
	return {
		written: true,
		message: `Plovent: llms.txt written from the sitemap (${text.split("\n").filter((line) => line.startsWith("- [")).length} pages).`,
	};
}
