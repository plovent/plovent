/**
 * What the daily site audit reads of a site (API.md §5.72): `robots.txt` as
 * Google reads it, a sitemap or a sitemap index, `X-Robots-Tag`, and a
 * page's title, headings, canonical, JSON-LD shapes and `hreflang` links;
 * and the properties Google requires for each rich result checked.
 */

import { describe, expect, it } from "vitest";
import { readPage } from "./page.ts";
import { headerNoindex } from "./read.ts";
import { RICH_RESULT_RULES, RICH_RESULTS_READ, retiredOf, richResultGaps } from "./richresults.ts";
import { parseRobots, robotsAllows } from "./robots.ts";
import { parseSitemap } from "./sitemap.ts";

describe("robots.txt, as Google reads it", () => {
	const robots = parseRobots(`# a comment
User-agent: *
Disallow: /private
Allow: /private/open
Disallow: /*.pdf$

User-agent: Googlebot
User-agent: PloventAudit
Disallow: /drafts
Allow: /drafts/public

User-agent: OtherBot
Disallow: /
Sitemap: https://example.com/sitemap.xml
`);

	it("keeps a crawler to its own group, and to everyone's only where none names it", () => {
		expect(robotsAllows(robots, "googlebot", "/private/x")).toBe(true);
		expect(robotsAllows(robots, "googlebot", "/drafts/x")).toBe(false);
		expect(robotsAllows(robots, "ploventaudit", "/drafts/x")).toBe(false);
		expect(robotsAllows(robots, "bingbot", "/private/x")).toBe(false);
		expect(robotsAllows(robots, "otherbot", "/anything")).toBe(false);
		expect(robots.sitemaps).toEqual(["https://example.com/sitemap.xml"]);
	});

	it("takes the longest rule that matches, an allow on a tie, and reads `*` and `$`", () => {
		expect(robotsAllows(robots, "bingbot", "/private/open/page")).toBe(true);
		expect(robotsAllows(robots, "googlebot", "/drafts/public/a")).toBe(true);
		expect(robotsAllows(robots, "bingbot", "/files/a.pdf")).toBe(false);
		expect(robotsAllows(robots, "bingbot", "/files/a.pdf?x=1")).toBe(true);
		const tie = parseRobots("User-agent: *\nDisallow: /a\nAllow: /a\n");
		expect(robotsAllows(tie, "googlebot", "/a")).toBe(true);
	});

	it("allows what no rule matches, an empty Disallow, and robots.txt itself", () => {
		expect(robotsAllows(parseRobots(""), "googlebot", "/x")).toBe(true);
		expect(robotsAllows(parseRobots("User-agent: *\nDisallow:\n"), "googlebot", "/x")).toBe(true);
		expect(robotsAllows(parseRobots("User-agent: *\nDisallow: /\n"), "x", "/robots.txt")).toBe(
			true,
		);
	});
});

describe("a sitemap", () => {
	it("lists its pages with their lastmod, through a prefix, CDATA and entities", () => {
		const read = parseSitemap(`<?xml version="1.0"?>
<!-- <url><loc>https://example.com/commented</loc></url> -->
<sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sm:url><sm:loc>https://example.com/a?x=1&amp;y=2</sm:loc><sm:lastmod>2026-12-01</sm:lastmod></sm:url>
  <sm:url><sm:loc><![CDATA[https://example.com/b]]></sm:loc></sm:url>
  <sm:url><sm:lastmod>2026-12-02</sm:lastmod></sm:url>
</sm:urlset>`);
		expect(read).toEqual({
			kind: "urlset",
			entries: [
				{ loc: "https://example.com/a?x=1&y=2", lastmod: "2026-12-01" },
				{ loc: "https://example.com/b", lastmod: null },
			],
			count: 2,
			error: "1 <url> without a <loc>",
		});
	});

	it("tells an index from a urlset, keeps as many entries as asked, and counts them all", () => {
		const index = parseSitemap(
			"<sitemapindex><sitemap><loc>https://example.com/s1.xml</loc></sitemap><sitemap><loc>https://example.com/s2.xml</loc></sitemap></sitemapindex>",
			1,
		);
		expect(index).toMatchObject({ kind: "sitemapindex", count: 2, error: null });
		expect(index.entries).toHaveLength(1);
	});

	it("says what is not a sitemap, and one cut short", () => {
		expect(parseSitemap("<html><body>Not found</body></html>")).toMatchObject({
			kind: null,
			error: "not a sitemap: no <urlset> or <sitemapindex>",
		});
		expect(parseSitemap("<urlset><url><loc>https://example.com/</loc></url>").error).toBe(
			"no closing </urlset>",
		);
	});
});

describe("X-Robots-Tag", () => {
	it("is noindex for Googlebot where it says so to everyone, or to Googlebot by name", () => {
		expect(headerNoindex("noindex")).toBe(true);
		expect(headerNoindex("none")).toBe(true);
		expect(headerNoindex("googlebot: noindex, nofollow")).toBe(true);
		expect(headerNoindex("otherbot: noindex, nofollow")).toBe(false);
		expect(headerNoindex("otherbot: noindex, googlebot: nofollow")).toBe(false);
		expect(headerNoindex("unavailable_after: 2026-12-31")).toBe(false);
		expect(headerNoindex(null)).toBe(false);
	});
});

describe("a page, as the audit reads it", () => {
	const page = readPage(
		`<!doctype html><html><head>
<title> Shoes  for running </title>
<link rel="canonical" href="/shoes#top">
<link rel="alternate" hreflang="FR" href="https://example.com/fr/shoes">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"Acme"},{"@type":"Product","name":"Runner","offers":{"@type":"Offer","priceCurrency":"USD"}}]}</script>
<script type="application/ld+json">{"@type": "Event",</script>
</head><body><h1>Shoes</h1><h1>Again</h1><template><h1>Not this</h1></template></body></html>`,
		"https://example.com/shoes",
	);

	it("reads its title, headings, canonical and hreflang links", () => {
		expect(page).toMatchObject({
			title: "Shoes for running",
			h1: "Shoes",
			h1_count: 2,
			canonical: "https://example.com/shoes",
			hreflang: [{ lang: "fr", href: "https://example.com/fr/shoes" }],
		});
	});

	it("keeps each JSON-LD item's shape, never what it says, and each block that isn't JSON", () => {
		expect(page.jsonld).toEqual([
			{ "@type": "Organization", name: true },
			{ "@type": "Product", name: true, offers: { "@type": "Offer", priceCurrency: true } },
		]);
		expect(page.jsonld_errors).toHaveLength(1);
		expect(page.jsonld_errors[0]).toMatch(/^block 2: /u);
	});
});

describe("Google's rich results' required properties", () => {
	it("are dated, and name the six types checked", () => {
		expect(RICH_RESULTS_READ).toBe("2026-12-13");
		expect(RICH_RESULT_RULES.flatMap((rule) => rule.types)).toEqual(
			expect.arrayContaining([
				"Article",
				"Product",
				"BreadcrumbList",
				"Organization",
				"FAQPage",
				"Event",
			]),
		);
	});

	it("ask nothing of an Article or an Organization", () => {
		expect(richResultGaps({ "@type": "Article" })).toEqual([]);
		expect(richResultGaps({ "@type": ["Organization"] })).toEqual([]);
	});

	it("ask a Product's name, one of a review, rating or offer, and an offer's price", () => {
		const gaps = (item: Parameters<typeof richResultGaps>[0]) =>
			richResultGaps(item).map((gap) => gap.missing);
		expect(gaps({ "@type": "Product" })).toEqual([
			["name", "one of review, aggregateRating, offers"],
		]);
		expect(gaps({ "@type": "Product", name: true, offers: { "@type": "Offer" } })).toEqual([
			["offers.price"],
		]);
		expect(
			gaps({
				"@type": "https://schema.org/Product",
				name: true,
				offers: [{ "@type": "AggregateOffer", lowPrice: true }],
			}),
		).toEqual([]);
		expect(
			gaps({
				"@type": "Product",
				name: true,
				offers: { "@type": "Offer", priceSpecification: { price: true } },
			}),
		).toEqual([]);
	});

	it("ask a breadcrumb two items, each with its place and name, and a page but for the last", () => {
		const crumb = (n: number, page = true) => ({
			"@type": "ListItem",
			position: true as const,
			name: true as const,
			...(page ? { item: true as const } : {}),
		});
		expect(
			richResultGaps({ "@type": "BreadcrumbList", itemListElement: [crumb(1), crumb(2, false)] }),
		).toEqual([]);
		expect(
			richResultGaps({
				"@type": "BreadcrumbList",
				itemListElement: [{ "@type": "ListItem", item: { name: true } }],
			})[0]?.missing,
		).toEqual(["itemListElement (at least two)", "itemListElement.position"]);
		expect(richResultGaps({ "@type": "BreadcrumbList" })[0]?.missing).toEqual(["itemListElement"]);
	});

	it("ask an Event its name, start and a place with an address", () => {
		expect(
			richResultGaps({ "@type": "Event", name: true, location: { "@type": "Place" } })[0]?.missing,
		).toEqual(["startDate", "location.address"]);
	});

	it("say FAQ markup earns no rich result, and ask nothing of it", () => {
		expect(richResultGaps({ "@type": "FAQPage" })).toEqual([]);
		expect(retiredOf({ "@type": "FAQPage" })[0]?.retired).toMatch(/2026-05-07/u);
	});
});
