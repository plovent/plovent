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
 * - of Google's own index status, where URL Inspection was asked (each
 *   URL's latest inspection of the last 14 days): `not_indexed`, with
 *   Google's coverage state for why; `unknown_to_google`, a sitemap URL
 *   Google has never seen; `google_canonical_elsewhere`, Google choosing
 *   another canonical than the page names (or than itself, naming none);
 *   `rich_result_invalid`, a rich result Google reports an error in;
 * - of Bing's own crawl, where a Bing Webmaster Tools connection reads the
 *   site (`bing_crawl_issues`, now's issues): `bing_crawl_error`, a URL
 *   Bingbot got a 4xx or 5xx, a DNS failure or a timeout from;
 *   `bing_robots_blocked`, one robots.txt keeps Bingbot from (an important
 *   one said so); `bing_malware`, one Bing found malware on;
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

/** A rich result Google detected on a page, as `search_url_inspection` keeps it. */
export interface InspectedRich {
	type: string;
	items: Array<{ name: string | null; issues: Array<{ message: string; severity: string }> }>;
}

/** A row of `search_url_inspection`, as read. */
export interface InspectionRow {
	date: string;
	url: string;
	property: string;
	inspected_at: number;
	reason: string | null;
	audit_sitemap: string | null;
	verdict: string | null;
	coverage_state: string | null;
	indexing_state: string | null;
	robots_txt_state: string | null;
	page_fetch_state: string | null;
	google_canonical: string | null;
	user_canonical: string | null;
	last_crawl_time: number | null;
	crawled_as: string | null;
	google_sitemaps: string[];
	rich_results_verdict: string | null;
	rich_results: InspectedRich[];
	inspection_link: string | null;
	error: string | null;
}

/** A row of `bing_crawl_issues`, as read: its issues as flags, redirects left out. */
export interface BingIssueRow {
	site_url: string;
	url: string;
	http_code: number | null;
	in_links: number;
	is_4xx: boolean;
	is_5xx: boolean;
	robots_blocked: boolean;
	malware: boolean;
	important_url_blocked: boolean;
	dns_error: boolean;
	timeout: boolean;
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
	"not_indexed",
	"unknown_to_google",
	"google_canonical_elsewhere",
	"rich_result_invalid",
	"bing_crawl_error",
	"bing_robots_blocked",
	"bing_malware",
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
	not_indexed: {
		severity: "error",
		title: "Pages Google has not indexed",
		fix: "Read Google's reason (its coverage state, beside each URL) and mend what it names; then ask Google to index the page again in Search Console's URL Inspection.",
	},
	unknown_to_google: {
		severity: "warning",
		title: "Sitemap URLs unknown to Google",
		fix: "Submit the sitemap in Search Console (Sitemaps), and link the page from pages Google already knows.",
	},
	google_canonical_elsewhere: {
		severity: "warning",
		title: "Pages Google chose another canonical for",
		fix: "Google indexes the other URL in the page's place. Point the page's `rel=canonical`, internal links, redirects and sitemap at one URL, or make the page's content its own.",
	},
	rich_result_invalid: {
		severity: "error",
		title: "Rich results Google reports invalid",
		fix: "Fix the errors Google names in the page's structured data: an item with an error can't show as a rich result.",
	},
	bing_crawl_error: {
		severity: "error",
		title: "URLs Bingbot couldn't crawl",
		fix: "Make the URL answer 200 (or take it out of the sitemap and the links to it); for DNS failures and timeouts, check the host answers Bingbot. Bing drops a fixed issue within days.",
	},
	bing_robots_blocked: {
		severity: "warning",
		title: "URLs robots.txt keeps Bingbot from",
		fix: "Allow the path in robots.txt if Bing should index it: Bing marks the ones it judges important.",
	},
	bing_malware: {
		severity: "error",
		title: "URLs Bing found malware on",
		fix: "Clean the page and what it loads, then ask for a review in Bing Webmaster Tools (Security).",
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

/** Whether a coverage state says Google has never seen the URL (read 2026-12-13: "URL is unknown to Google"). */
export const unknownToGoogle = (coverage: string | null) =>
	coverage !== null && /unknown to google/iu.test(coverage);

/**
 * The findings of the rows given: each URL's latest page row, the latest
 * sitemaps, and each URL's latest URL Inspection.
 */
export function auditFindings(
	pages: readonly AuditPageRow[],
	sitemaps: readonly AuditSitemapRow[],
	inspections: readonly InspectionRow[] = [],
	bing: readonly BingIssueRow[] = [],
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

	// Google's own index status, as URL Inspection said it.
	for (const row of inspections) {
		if (row.error) continue;
		const coverage = row.coverage_state;
		if (unknownToGoogle(coverage)) {
			if (row.audit_sitemap) add("unknown_to_google", row.url, coverage);
			else add("not_indexed", row.url, coverage);
		} else if (row.verdict === "FAIL" || row.verdict === "NEUTRAL") {
			add("not_indexed", row.url, coverage ?? row.verdict);
		}
		const own = row.user_canonical ?? row.url;
		if (row.google_canonical && !sameUrl(row.google_canonical, own))
			add(
				"google_canonical_elsewhere",
				row.url,
				`Google chose ${row.google_canonical}; the page names ${row.user_canonical ?? "none, so itself"}`,
			);
		const errors = row.rich_results.flatMap((rich) =>
			rich.items.flatMap((item) =>
				item.issues
					.filter((issue) => issue.severity === "ERROR")
					.map((issue) => `${rich.type}${item.name ? ` "${item.name}"` : ""}: ${issue.message}`),
			),
		);
		if (errors.length > 0) add("rich_result_invalid", row.url, errors.join("; "));
		else if (row.rich_results_verdict === "FAIL")
			add(
				"rich_result_invalid",
				row.url,
				row.rich_results.map((rich) => rich.type).join(", ") || "Google's verdict: invalid",
			);
	}

	// Bing's own crawl, as its crawl issues say it now.
	for (const row of bing) {
		const said = [
			row.is_4xx || row.is_5xx ? `answered ${row.http_code ?? (row.is_5xx ? "5xx" : "4xx")}` : null,
			row.dns_error ? "DNS failure" : null,
			row.timeout ? "timed out" : null,
		].filter((one): one is string => one !== null);
		const links = row.in_links > 0 ? `, ${row.in_links} links in` : "";
		if (said.length > 0) add("bing_crawl_error", row.url, `${said.join(", ")}${links}`);
		if (row.robots_blocked || row.important_url_blocked)
			add(
				"bing_robots_blocked",
				row.url,
				row.important_url_blocked ? "an important URL, Bing says" : null,
			);
		if (row.malware) add("bing_malware", row.url);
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

/** Each URL's latest inspection: the one made last. */
export function latestInspections(rows: readonly InspectionRow[]): InspectionRow[] {
	const latest = new Map<string, InspectionRow>();
	for (const row of rows) {
		const kept = latest.get(row.url);
		if (!kept || row.inspected_at > kept.inspected_at) latest.set(row.url, row);
	}
	return [...latest.values()].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
}

/** A `search_url_inspection` row as SQL answers it, its lists read from their JSON. */
export function inspectionRowFrom(row: Record<string, unknown>): InspectionRow {
	const crawled = row.last_crawl_time;
	return {
		date: text(row.date) ?? "",
		url: text(row.url) ?? "",
		property: text(row.property) ?? "",
		inspected_at: instant(row.inspected_at),
		reason: text(row.reason),
		audit_sitemap: text(row.audit_sitemap),
		verdict: text(row.verdict),
		coverage_state: text(row.coverage_state),
		indexing_state: text(row.indexing_state),
		robots_txt_state: text(row.robots_txt_state),
		page_fetch_state: text(row.page_fetch_state),
		google_canonical: text(row.google_canonical),
		user_canonical: text(row.user_canonical),
		last_crawl_time: crawled === null || crawled === undefined ? null : instant(crawled) || null,
		crawled_as: text(row.crawled_as),
		google_sitemaps: list<string>(row.google_sitemaps),
		rich_results_verdict: text(row.rich_results_verdict),
		rich_results: list<InspectedRich>(row.rich_results),
		inspection_link: text(row.inspection_link),
		error: text(row.error),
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

/** A `bing_crawl_issues` row as read, whatever types the engine answered it in. */
export function bingIssueRowOf(raw: Record<string, unknown>): BingIssueRow {
	return {
		site_url: text(raw.site_url) ?? "",
		url: text(raw.url) ?? "",
		http_code: number(raw.http_code),
		in_links: number(raw.in_links) ?? 0,
		is_4xx: flag(raw.is_4xx),
		is_5xx: flag(raw.is_5xx),
		robots_blocked: flag(raw.robots_blocked),
		malware: flag(raw.malware),
		important_url_blocked: flag(raw.important_url_blocked),
		dns_error: flag(raw.dns_error),
		timeout: flag(raw.timeout),
	};
}
