/**
 * The site audit's findings (API.md §5.72), worked out when asked from the
 * rows its runs wrote, never kept as text: each URL's latest row of the
 * last seven days, and the latest day's sitemaps. Each finding names its
 * URLs. The kinds, in the order they are answered:
 *
 * - `not_ok`: a sitemap URL that does not answer 200, or could not be read;
 * - `redirected`, `redirect_chain`: one that redirects, and one that takes
 *   two hops or more;
 * - `noindex`: one marked `noindex`, by a meta tag or `X-Robots-Tag`;
 * - `canonical_elsewhere`: one whose `rel=canonical` is another URL;
 * - `robots_blocked`: one `robots.txt` keeps Googlebot from;
 * - `not_audited`: one `robots.txt` keeps the audit from, Googlebot not;
 * - `title_missing`, `description_missing`, `duplicate_title`,
 *   `duplicate_description` (among the pages that answered 200, indexable);
 * - `jsonld_invalid`: a JSON-LD block that is not JSON;
 * - `rich_result_missing`: an item lacking what Google requires for its
 *   rich result (`richresults.ts`), and `rich_result_retired`, markup for one
 *   Google no longer shows;
 * - `hreflang_no_return`: an `hreflang` link to a fetched page that links
 *   no way back;
 * - `sitemap_unreadable`, `sitemap_too_many_urls`, `sitemap_too_large`.
 */

import type { JsonLdShape } from "./page.ts";
import { retiredOf, richResultGaps } from "./richresults.ts";
import { SITEMAP_MAX_BYTES, SITEMAP_MAX_URLS } from "./sitemap.ts";

/** A row of `site_audit_pages`, as read. */
export interface AuditPageRow {
	date: string;
	host: string;
	url: string;
	sitemap: string | null;
	lastmod: string | null;
	fetched_at: number;
	status: number | null;
	final_url: string | null;
	hops: number;
	hop_statuses: string | null;
	error: string | null;
	content_type: string | null;
	robots_blocked: boolean;
	noindex: boolean;
	noindex_source: string | null;
	canonical: string | null;
	title: string | null;
	description: string | null;
	h1: string | null;
	h1_count: number | null;
	jsonld_types: string[];
	jsonld: JsonLdShape[];
	jsonld_errors: string[];
	hreflang: Array<{ lang: string; href: string }>;
	bytes: number | null;
	truncated: boolean;
}

/** A row of `site_audit_sitemaps`, as read. */
export interface AuditSitemapRow {
	date: string;
	host: string;
	url: string;
	parent: string | null;
	status: number | null;
	kind: string | null;
	url_count: number | null;
	bytes: number | null;
	truncated: boolean;
	parse_error: string | null;
	in_robots: boolean;
}

export const AUDIT_FINDING_KINDS = [
	"not_ok",
	"redirected",
	"redirect_chain",
	"noindex",
	"canonical_elsewhere",
	"robots_blocked",
	"not_audited",
	"title_missing",
	"description_missing",
	"duplicate_title",
	"duplicate_description",
	"jsonld_invalid",
	"rich_result_missing",
	"rich_result_retired",
	"hreflang_no_return",
	"sitemap_unreadable",
	"sitemap_too_many_urls",
	"sitemap_too_large",
] as const;
export type AuditFindingKind = (typeof AUDIT_FINDING_KINDS)[number];

export type AuditSeverity = "error" | "warning" | "info";

/** A finding: its kind, what it means and what to do, and the URLs it names. */
export interface AuditFinding {
	kind: AuditFindingKind;
	severity: AuditSeverity;
	title: string;
	fix: string;
	/** URLs it names, all of them. */
	count: number;
	/** The first of them, each with what was found there. */
	urls: Array<{ url: string; detail: string | null }>;
}

/** URLs a finding lists, at most. */
export const AUDIT_FINDING_URLS = 100;

const SAID: Record<AuditFindingKind, { severity: AuditSeverity; title: string; fix: string }> = {
	not_ok: {
		severity: "error",
		title: "Sitemap URLs that don't answer 200",
		fix: "Take the URL out of the sitemap, or make it answer 200: a sitemap lists only pages to be indexed.",
	},
	redirected: {
		severity: "warning",
		title: "Sitemap URLs that redirect",
		fix: "List the page the redirect ends on instead: a sitemap's URLs are the canonical ones.",
	},
	redirect_chain: {
		severity: "warning",
		title: "Redirect chains of two hops or more",
		fix: "Point the first redirect straight at the last page, and list that page in the sitemap.",
	},
	noindex: {
		severity: "error",
		title: "Sitemap URLs marked noindex",
		fix: "Remove `noindex` from the page (its robots meta tag or `X-Robots-Tag`), or take it out of the sitemap.",
	},
	canonical_elsewhere: {
		severity: "warning",
		title: "Sitemap URLs whose canonical is another page",
		fix: "List the canonical page in the sitemap instead, or point the page's `rel=canonical` at itself.",
	},
	robots_blocked: {
		severity: "error",
		title: "Sitemap URLs robots.txt keeps Googlebot from",
		fix: "Allow the path in robots.txt, or take the URL out of the sitemap.",
	},
	not_audited: {
		severity: "info",
		title: "Sitemap URLs robots.txt keeps the audit from",
		fix: "The audit keeps to robots.txt as any crawler does. To have it read them, allow `PloventAudit` there.",
	},
	title_missing: {
		severity: "warning",
		title: "Pages without a title",
		fix: "Give the page a `<title>` that says what it is.",
	},
	description_missing: {
		severity: "warning",
		title: "Pages without a meta description",
		fix: 'Add `<meta name="description">`: Google may show it under the title.',
	},
	duplicate_title: {
		severity: "warning",
		title: "Titles more than one page shares",
		fix: "Give each page a title of its own, or point the copies' canonical at one of them.",
	},
	duplicate_description: {
		severity: "info",
		title: "Meta descriptions more than one page shares",
		fix: "Write each page's description for that page.",
	},
	jsonld_invalid: {
		severity: "error",
		title: "JSON-LD that is not JSON",
		fix: "Fix the block's syntax: Google reads none of a block it cannot parse.",
	},
	rich_result_missing: {
		severity: "warning",
		title: "Structured data missing what Google requires",
		fix: "Add the properties named: without them the page can't show as that rich result.",
	},
	rich_result_retired: {
		severity: "info",
		title: "Structured data for a rich result Google no longer shows",
		fix: "Nothing is needed: the markup does no harm, but earns no rich result.",
	},
	hreflang_no_return: {
		severity: "warning",
		title: "hreflang links with no link back",
		fix: "Each page an `hreflang` link names must link back to the page: add the return link there.",
	},
	sitemap_unreadable: {
		severity: "error",
		title: "Sitemaps that couldn't be read",
		fix: "Serve the sitemap with status 200 as XML with a `<urlset>` or `<sitemapindex>`.",
	},
	sitemap_too_many_urls: {
		severity: "error",
		title: "Sitemaps over 50,000 URLs",
		fix: "Split it into sitemaps of 50,000 URLs or fewer, named by a sitemap index: Google reads no more of one.",
	},
	sitemap_too_large: {
		severity: "error",
		title: "Sitemaps over 50 MB",
		fix: "Split it into sitemaps of 50 MB or less uncompressed, named by a sitemap index.",
	},
};

/** Each URL's latest row: the one fetched last. */
export function latestRows(rows: readonly AuditPageRow[]): AuditPageRow[] {
	const latest = new Map<string, AuditPageRow>();
	for (const row of rows) {
		const kept = latest.get(row.url);
		if (!kept || row.fetched_at > kept.fetched_at) latest.set(row.url, row);
	}
	return [...latest.values()].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
}

/** A URL as a canonical names it: its fragment cut, its host in lower case. */
function sameUrl(a: string, b: string): boolean {
	try {
		const one = new URL(a);
		const two = new URL(b);
		one.hash = "";
		two.hash = "";
		return one.href === two.href;
	} catch {
		return a === b;
	}
}

/** Whether a row is a page read: answered 200 with no redirect, its HTML read. */
const read = (row: AuditPageRow) =>
	row.status === 200 && row.hops === 0 && (row.error === null || row.error === "");

/** Whether a read page is one Google may index as itself: no noindex, its canonical itself or none. */
const indexable = (row: AuditPageRow) =>
	read(row) && !row.noindex && (row.canonical === null || sameUrl(row.canonical, row.url));

const quoted = (text: string) => `"${text.length > 80 ? `${text.slice(0, 77)}…` : text}"`;

/** The findings of the rows given: each URL's latest page row, and the latest sitemaps. */
export function auditFindings(
	pages: readonly AuditPageRow[],
	sitemaps: readonly AuditSitemapRow[],
): AuditFinding[] {
	const found = new Map<AuditFindingKind, Array<{ url: string; detail: string | null }>>();
	const add = (kind: AuditFindingKind, url: string, detail: string | null = null) => {
		const list = found.get(kind) ?? [];
		list.push({ url, detail });
		found.set(kind, list);
	};

	for (const row of pages) {
		if (row.robots_blocked) add("robots_blocked", row.url);
		if (row.error?.startsWith("robots:")) {
			if (!row.robots_blocked) add("not_audited", row.url);
			continue;
		}
		if (row.hops > 0) {
			const statuses = (row.hop_statuses ?? "").split(",").filter(Boolean);
			add("redirected", row.url, `${statuses[0] ?? "redirect"} to ${row.final_url ?? "?"}`);
			if (row.hops >= 2) add("redirect_chain", row.url, `${row.hops} hops: ${statuses.join(", ")}`);
		}
		if (row.status !== 200 || (row.error && !row.error.startsWith("not_html"))) {
			add(
				"not_ok",
				row.url,
				row.error ? row.error : row.status === null ? "no answer" : `answered ${row.status}`,
			);
		}
		if (!read(row)) continue;
		if (row.noindex)
			add(
				"noindex",
				row.url,
				row.noindex_source === "header"
					? "X-Robots-Tag"
					: row.noindex_source === "meta,header"
						? "meta tag and X-Robots-Tag"
						: "robots meta tag",
			);
		if (row.canonical !== null && !sameUrl(row.canonical, row.url))
			add("canonical_elsewhere", row.url, row.canonical);
		if (!row.title) add("title_missing", row.url);
		if (!row.description) add("description_missing", row.url);
		for (const error of row.jsonld_errors) add("jsonld_invalid", row.url, error);
		for (const item of row.jsonld) {
			for (const gap of richResultGaps(item))
				add("rich_result_missing", row.url, `${gap.type}: ${gap.missing.join(", ")}`);
			for (const rule of retiredOf(item))
				add("rich_result_retired", row.url, `${rule.name}: ${rule.retired}`);
		}
	}

	// Duplicates among the pages Google may index as themselves.
	const shared = (field: "title" | "description", kind: AuditFindingKind) => {
		const by = new Map<string, string[]>();
		for (const row of pages) {
			const value = row[field]?.trim();
			if (!value || !indexable(row)) continue;
			by.set(value, [...(by.get(value) ?? []), row.url]);
		}
		for (const [value, urls] of by) {
			if (urls.length < 2) continue;
			for (const url of urls)
				add(
					kind,
					url,
					`${quoted(value)}, on ${urls.length - 1} other page${urls.length === 2 ? "" : "s"}`,
				);
		}
	};
	shared("title", "duplicate_title");
	shared("description", "duplicate_description");

	// hreflang: a link to a page fetched that links no way back.
	const alternates = new Map<string, Array<{ lang: string; href: string }>>();
	for (const row of pages) if (read(row)) alternates.set(row.url, row.hreflang);
	for (const [url, links] of alternates) {
		for (const link of links) {
			if (sameUrl(link.href, url)) continue;
			const back = [...alternates].find(([other]) => sameUrl(other, link.href))?.[1];
			if (!back) continue;
			if (!back.some((one) => sameUrl(one.href, url)))
				add("hreflang_no_return", url, `${link.href} (${link.lang}) links no way back`);
		}
	}

	for (const sitemap of sitemaps) {
		if (sitemap.status !== 200 || sitemap.parse_error)
			add(
				"sitemap_unreadable",
				sitemap.url,
				sitemap.parse_error ??
					(sitemap.status === null ? "no answer" : `answered ${sitemap.status}`),
			);
		if ((sitemap.url_count ?? 0) > SITEMAP_MAX_URLS)
			add("sitemap_too_many_urls", sitemap.url, `${sitemap.url_count} URLs`);
		if ((sitemap.bytes ?? 0) > SITEMAP_MAX_BYTES)
			add("sitemap_too_large", sitemap.url, `${Math.round((sitemap.bytes ?? 0) / 1_048_576)} MiB`);
	}

	return AUDIT_FINDING_KINDS.filter((kind) => found.has(kind)).map((kind) => {
		const urls = found.get(kind) ?? [];
		return {
			kind,
			...SAID[kind],
			count: new Set(urls.map((one) => one.url)).size,
			urls: urls.slice(0, AUDIT_FINDING_URLS),
		};
	});
}

/** A cell as text: a string as it is, a number or a time as written, anything else nothing. */
const text = (value: unknown): string | null => {
	if (typeof value === "string") return value === "" ? null : value;
	if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean")
		return String(value);
	if (value instanceof Date) return value.toISOString().slice(0, 10);
	return null;
};
const number = (value: unknown): number | null => {
	if (value === null || value === undefined || value === "") return null;
	const n = typeof value === "bigint" ? Number(value) : Number(value);
	return Number.isFinite(n) ? n : null;
};
const flag = (value: unknown) => value === true || value === "true" || value === 1;
function list<T>(value: unknown): T[] {
	if (typeof value !== "string" || value === "") return [];
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed) ? (parsed as T[]) : [];
	} catch {
		return [];
	}
}
const instant = (value: unknown): number => {
	if (typeof value === "number") return value;
	if (typeof value === "bigint") return Number(value);
	if (value instanceof Date) return value.getTime();
	const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : 0;
};

/** A `site_audit_pages` row as SQL answers it, its lists read from their JSON. */
export function auditPageRowOf(row: Record<string, unknown>): AuditPageRow {
	return {
		date: text(row.date) ?? "",
		host: text(row.host) ?? "",
		url: text(row.url) ?? "",
		sitemap: text(row.sitemap),
		lastmod: text(row.lastmod),
		fetched_at: instant(row.fetched_at),
		status: number(row.status),
		final_url: text(row.final_url),
		hops: number(row.hops) ?? 0,
		hop_statuses: text(row.hop_statuses),
		error: text(row.error),
		content_type: text(row.content_type),
		robots_blocked: flag(row.robots_blocked),
		noindex: flag(row.noindex),
		noindex_source: text(row.noindex_source),
		canonical: text(row.canonical),
		title: text(row.title),
		description: text(row.description),
		h1: text(row.h1),
		h1_count: number(row.h1_count),
		jsonld_types: list<string>(row.jsonld_types),
		jsonld: list<JsonLdShape>(row.jsonld),
		jsonld_errors: list<string>(row.jsonld_errors),
		hreflang: list<{ lang: string; href: string }>(row.hreflang),
		bytes: number(row.bytes),
		truncated: flag(row.truncated),
	};
}

/** A `site_audit_sitemaps` row as SQL answers it. */
export function auditSitemapRowOf(row: Record<string, unknown>): AuditSitemapRow {
	return {
		date: text(row.date) ?? "",
		host: text(row.host) ?? "",
		url: text(row.url) ?? "",
		parent: text(row.parent),
		status: number(row.status),
		kind: text(row.kind),
		url_count: number(row.url_count),
		bytes: number(row.bytes),
		truncated: flag(row.truncated),
		parse_error: text(row.parse_error),
		in_robots: flag(row.in_robots),
	};
}
