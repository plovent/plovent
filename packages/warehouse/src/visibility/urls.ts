/**
 * What an answer's citations say of the site (API.md §5.72): one page
 * whatever tracking parameters an engine added to its link, whether the
 * project's own hosts are cited and where first, which hosts are cited, and
 * whether the answer names the brand.
 *
 * Ported by behaviour from PostHog's `products/aeo/backend/page_urls.py`,
 * `engines.py` (`is_target_host`, `target_position`, `top_domains`) and
 * `brand.py` (`names_brand`), MIT, read at 91bf421 (2026-12-09).
 */

import { getDomainWithoutSuffix } from "tldts";
import { AI_MAX_CITATIONS, AI_SNIPPET_CHARS, type AiCitation } from "./types.ts";

// Parameters that only say where a click came from. Parameters that pick the content, such as `?id=`
// or `?page=`, stay, so two different pages never merge (PostHog's `_TRACKING_KEYS`).
const TRACKING_PARAM =
	/^(?:utm_[^=]*|gclid|gbraid|wbraid|dclid|fbclid|msclkid|yclid|igshid|srsltid|mc_cid|mc_eid|_hsenc|_hsmi|trk)(?:=|$)/i;
// The query runs from the first `?` before any `#` to the first `#`.
const PARTS = /^([^?#]*)(?:\?([^#]*))?(#.*)?$/s;

/**
 * The URL without its tracking parameters. Only the query changes: the
 * scheme, host, path and fragment stay as the engine wrote them, and the
 * parameters kept stay byte for byte, in order.
 */
export function pageUrl(url: string): string {
	const match = PARTS.exec(url);
	if (!match) return url;
	const [, before = "", query, fragment] = match;
	if (query === undefined) return url;
	const kept = query
		.split("&")
		.filter((param) => param !== "" && !TRACKING_PARAM.test(param))
		.join("&");
	return before + (kept ? `?${kept}` : "") + (fragment ?? "");
}

/**
 * Whether a link is an http(s) link whose host is the one a browser opens:
 * a backslash or user info in the authority can make the parsed host
 * differ from a browser's, which would credit the wrong site.
 */
export function isWebLink(url: string): boolean {
	const lower = url.toLowerCase();
	if (!(lower.startsWith("https://") || lower.startsWith("http://")) || url.includes("\\"))
		return false;
	try {
		const parsed = new URL(url);
		return parsed.hostname !== "" && parsed.username === "" && parsed.password === "";
	} catch {
		return false;
	}
}

/** A link's host, lower case, without a leading `www.`; null where it does not parse. */
export function hostOf(url: string): string | null {
	try {
		const host = new URL(url).hostname.toLowerCase();
		return host ? host.replace(/^www\./, "") : null;
	} catch {
		return null;
	}
}

const bare = (host: string) =>
	host
		.trim()
		.toLowerCase()
		.replace(/:\d+$/, "")
		.replace(/^www\./, "");

/** Whether a host is one of the project's own, or under one. */
export function isOwnHost(host: string, own: readonly string[]): boolean {
	const h = bare(host);
	return own.some((one) => {
		const o = bare(one);
		return o !== "" && (h === o || h.endsWith(`.${o}`));
	});
}

/** Each URL once, tracking parameters dropped, web links alone, in the order first given. */
export function uniqueUrls(urls: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const url of urls) {
		if (!url || !isWebLink(url)) continue;
		const page = pageUrl(url);
		if (seen.has(page)) continue;
		seen.add(page);
		out.push(page);
	}
	return out;
}

/** What an answer's cited URLs say of the site. */
export interface CitationFields {
	citations: AiCitation[];
	cited: boolean;
	own_best_position: number | null;
	domains: string[];
}

/** The citations, at most 40, each with its host and place, and what they say of the project's hosts. */
export function citationFieldsOf(urls: readonly string[], own: readonly string[]): CitationFields {
	const citations: AiCitation[] = [];
	for (const url of uniqueUrls(urls).slice(0, AI_MAX_CITATIONS)) {
		const host = hostOf(url);
		if (host)
			citations.push({ url, host, position: citations.length + 1, own: isOwnHost(host, own) });
	}
	const first = citations.find((one) => one.own);
	return {
		citations,
		cited: first !== undefined,
		own_best_position: first?.position ?? null,
		domains: [...new Set(citations.map((one) => one.host))],
	};
}

/**
 * The names an answer names the brand by: each own host's registrable
 * name (`example` for `docs.example.co.uk`, by the public suffix list), the
 * host itself, and the brand name the owner set; lower case, each once.
 */
export function brandNames(own: readonly string[], brand: string | null): string[] {
	const names = new Set<string>();
	for (const host of own) {
		const h = bare(host);
		if (!h) continue;
		names.add(h);
		const name = getDomainWithoutSuffix(h);
		if (name && name.length >= 2) names.add(name.toLowerCase());
	}
	const named = brand?.trim().toLowerCase();
	if (named) names.add(named);
	return [...names].sort();
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether the text names one of the names as a word of its own, in any case. */
export function namesBrand(text: string | null, names: readonly string[]): boolean {
	if (!text || names.length === 0) return false;
	const pattern = new RegExp(
		`(?<![\\p{L}\\p{N}])(?:${names.map(escaped).join("|")})(?![\\p{L}\\p{N}])`,
		"iu",
	);
	return pattern.test(text);
}

// Control characters and the zero-width and bidirectional marks, which carry nothing a person reads.
// oxlint-disable-next-line no-control-regex -- stripping control characters is the point.
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁠-⁤﻿]/g;

/** An answer's first 300 characters, invisible characters dropped; null for none. */
export function snippetOf(text: string | null | undefined): string | null {
	if (!text) return null;
	const clean = text.replace(INVISIBLE, "").trim();
	if (!clean) return null;
	return Array.from(clean).slice(0, AI_SNIPPET_CHARS).join("");
}
