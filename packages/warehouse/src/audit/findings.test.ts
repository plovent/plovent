/**
 * Bing's crawl issues as the site audit's findings (API.md §5.72): a URL
 * Bingbot got a 4xx, a 5xx, a DNS failure or a timeout from is a crawl
 * error, one robots.txt keeps it from is blocked (an important one said
 * so), one with malware is said apart; each named with what was found.
 */

import { describe, expect, it } from "vitest";
import { auditFindings, type BingIssueRow, bingIssueRowOf } from "./findings.ts";

const issue = (url: string, more: Partial<BingIssueRow>): BingIssueRow => ({
	site_url: "https://example.com/",
	url,
	http_code: null,
	in_links: 0,
	is_4xx: false,
	is_5xx: false,
	robots_blocked: false,
	malware: false,
	important_url_blocked: false,
	dns_error: false,
	timeout: false,
	...more,
});

describe("Bing's crawl issues, as findings", () => {
	it("says each kind of issue with its URL and what Bing found", () => {
		const findings = auditFindings(
			[],
			[],
			[],
			[
				issue("https://example.com/gone", { is_4xx: true, http_code: 404, in_links: 3 }),
				issue("https://example.com/slow", { timeout: true, dns_error: true }),
				issue("https://example.com/admin", { important_url_blocked: true }),
				issue("https://example.com/private", { robots_blocked: true }),
				issue("https://example.com/bad", { malware: true, http_code: 200 }),
			],
		);
		expect(findings.map((one) => [one.kind, one.severity, one.count])).toEqual([
			["bing_crawl_error", "error", 2],
			["bing_robots_blocked", "warning", 2],
			["bing_malware", "error", 1],
		]);
		expect(findings[0]?.urls).toEqual([
			{ url: "https://example.com/gone", detail: "answered 404, 3 links in" },
			{ url: "https://example.com/slow", detail: "DNS failure, timed out" },
		]);
		expect(findings[1]?.urls[0]).toEqual({
			url: "https://example.com/admin",
			detail: "an important URL, Bing says",
		});
	});

	it("reads a row whatever types the engine answered", () => {
		expect(
			bingIssueRowOf({
				site_url: "https://example.com/",
				url: "https://example.com/a",
				http_code: 404n,
				in_links: "2",
				is_4xx: true,
				timeout: "true",
			}),
		).toMatchObject({ http_code: 404, in_links: 2, is_4xx: true, timeout: true, malware: false });
	});
});
