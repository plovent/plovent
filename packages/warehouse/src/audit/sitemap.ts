/**
 * A sitemap read for the daily site audit (API.md §5.72), as sitemaps.org
 * defines one: a `<urlset>` of pages, each its `<loc>` and `<lastmod>`, or
 * a `<sitemapindex>` of sitemaps. Read as text, never as markup that runs;
 * a namespace prefix, CDATA and XML's five entities are taken. Google
 * takes at most 50,000 URLs and 50 MB uncompressed a sitemap
 * (developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap,
 * read 2026-12-13).
 */

/** The most URLs a sitemap may list, as Google takes one. */
export const SITEMAP_MAX_URLS = 50_000;
/** The most bytes a sitemap may hold uncompressed, as Google takes one: 50 MB. */
export const SITEMAP_MAX_BYTES = 52_428_800;

/** A sitemap's entry: a page, or a sitemap an index names. */
export interface SitemapEntry {
	loc: string;
	lastmod: string | null;
}

export interface ParsedSitemap {
	kind: "urlset" | "sitemapindex" | null;
	/** Its entries, in order, up to the `keep` asked. */
	entries: SitemapEntry[];
	/** Every entry it listed, kept or not. */
	count: number;
	/** What could not be read, where anything could not. */
	error: string | null;
}

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
};

/** An element's text: CDATA taken as it is, XML's entities and character references undone. */
function textOf(raw: string): string {
	const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/u.exec(raw);
	if (cdata) return (cdata[1] ?? "").trim();
	return raw
		.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/giu, (whole, name: string) => {
			if (name[0] === "#") {
				const code =
					name[1] === "x" || name[1] === "X"
						? Number.parseInt(name.slice(2), 16)
						: Number(name.slice(1));
				return Number.isFinite(code) && code > 0 && code <= 0x10ffff
					? String.fromCodePoint(code)
					: whole;
			}
			return ENTITIES[name.toLowerCase()] ?? whole;
		})
		.trim();
}

const child = (block: string, name: string): string | null => {
	const found = new RegExp(
		`<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${name}\\s*>`,
		"iu",
	).exec(block);
	return found ? textOf(found[1] ?? "") : null;
};

/** A sitemap's text read: what it is, its entries up to `keep`, and what could not be read. */
export function parseSitemap(text: string, keep = SITEMAP_MAX_URLS): ParsedSitemap {
	const body = text.replace(/<!--[\s\S]*?-->/gu, "");
	const root = /<(?:[\w-]+:)?(urlset|sitemapindex)\b/iu.exec(body);
	if (!root) {
		return {
			kind: null,
			entries: [],
			count: 0,
			error: "not a sitemap: no <urlset> or <sitemapindex>",
		};
	}
	const kind = (root[1] ?? "").toLowerCase() === "urlset" ? "urlset" : "sitemapindex";
	const element = kind === "urlset" ? "url" : "sitemap";
	const blocks = new RegExp(
		`<(?:[\\w-]+:)?${element}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${element}\\s*>`,
		"giu",
	);
	const entries: SitemapEntry[] = [];
	let count = 0;
	let missing = 0;
	for (const match of body.matchAll(blocks)) {
		const block = match[1] ?? "";
		const loc = child(block, "loc");
		if (!loc) {
			missing += 1;
			continue;
		}
		count += 1;
		if (entries.length < keep) entries.push({ loc, lastmod: child(block, "lastmod") });
	}
	const closed = new RegExp(`</(?:[\\w-]+:)?${kind}\\s*>`, "iu").test(body);
	const errors = [
		...(missing > 0 ? [`${missing} <${element}> without a <loc>`] : []),
		...(closed ? [] : [`no closing </${kind}>`]),
	];
	return { kind, entries, count, error: errors.length > 0 ? errors.join("; ") : null };
}
