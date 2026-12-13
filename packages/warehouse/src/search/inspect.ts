/**
 * Search Console's URL Inspection (API.md §5.72), read against Google's
 * reference on 2026-12-13: `POST
 * https://searchconsole.googleapis.com/v1/urlInspection/index:inspect` with
 * `inspectionUrl` (a URL under the property) and `siteUrl` (the property as
 * Search Console lists it), under `webmasters.readonly` as the Search
 * Analytics reads are; the answer's `inspectionResult` holds Google's index
 * status of the page (verdict, coverage, indexing, robots.txt and fetch
 * states, its canonical and the site's, its last crawl, the sitemaps
 * listing it) and its rich results. 2,000 calls a day and 600 a minute a
 * property: calls are paced 120 ms apart, 500 a minute. A refusal is told
 * as `google.ts`' `searchCall` tells one: a quota waited out in place, then
 * the day's quota or a setup problem said as what to do. Of pages, never
 * visitors.
 */

import { plainText } from "../ads/types.ts";
import { type SearchCallDeps, searchCall, type SearchWho, Throttle } from "./google.ts";

export const URL_INSPECTION_URL =
	"https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";
/** The least time between two inspections of one property: 500 a minute, under Google's 600. */
export const INSPECT_INTERVAL_MS = 120;

/** Calls to one property paced for URL Inspection's minute. */
export const inspectThrottle = (deps: Pick<SearchCallDeps, "now" | "wait">) =>
	new Throttle(deps, INSPECT_INTERVAL_MS);

/** `index:inspect` for one URL: Google's `inspectionResult`, or `{}` where it sent none. */
export async function inspectUrl(
	token: string,
	who: SearchWho,
	url: string,
	deps: SearchCallDeps,
	throttle: Throttle,
	counted?: () => void,
): Promise<Record<string, unknown>> {
	const body = (await searchCall(
		URL_INSPECTION_URL,
		{
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ inspectionUrl: url, siteUrl: who.property, languageCode: "en-US" }),
		},
		who,
		deps,
		throttle,
		counted,
	)) as { inspectionResult?: unknown } | null;
	const result = body?.inspectionResult;
	return result && typeof result === "object" ? (result as Record<string, unknown>) : {};
}

const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const instant = (value: unknown): number | null => {
	if (typeof value !== "string" || !value) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
};

/** A rich result Google detected on the page: its type, and each item with its issues. */
export interface InspectedRichResult {
	type: string;
	items: Array<{ name: string | null; issues: Array<{ message: string; severity: string }> }>;
}

/**
 * An inspection's result as `search_url_inspection` holds it: the index
 * status's fields by name, the sitemaps Google knows listing the page and
 * its rich results as JSON text, its last crawl as a time. Deprecated
 * fields (mobile usability) are not kept.
 */
export function inspectionRowOf(result: Record<string, unknown>): Record<string, unknown> {
	const index = record(result.indexStatusResult);
	const rich = record(result.richResultsResult);
	const sitemaps = array(index.sitemap)
		.map(plainText)
		.filter((one): one is string => !!one);
	const detected: InspectedRichResult[] = array(rich.detectedItems).map((one) => {
		const item = record(one);
		return {
			type: plainText(item.richResultType) || "unknown",
			items: array(item.items).map((entry) => {
				const it = record(entry);
				return {
					name: plainText(it.name) || null,
					issues: array(it.issues).map((issue) => ({
						message: plainText(record(issue).issueMessage) ?? "",
						severity: plainText(record(issue).severity) || "SEVERITY_UNSPECIFIED",
					})),
				};
			}),
		};
	});
	const text = (value: unknown) => plainText(value) || null;
	return {
		verdict: text(index.verdict),
		coverage_state: text(index.coverageState),
		indexing_state: text(index.indexingState),
		robots_txt_state: text(index.robotsTxtState),
		page_fetch_state: text(index.pageFetchState),
		google_canonical: text(index.googleCanonical),
		user_canonical: text(index.userCanonical),
		last_crawl_time: instant(index.lastCrawlTime),
		crawled_as: text(index.crawledAs),
		google_sitemaps: sitemaps.length > 0 ? JSON.stringify(sitemaps) : null,
		rich_results_verdict: text(rich.verdict),
		rich_results: detected.length > 0 ? JSON.stringify(detected) : null,
		inspection_link: text(result.inspectionResultLink),
	};
}
