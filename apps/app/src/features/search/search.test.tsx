/**
 * The Search page and the Overview's Search card (API.md §5.72), in the
 * app's router, against a stand-in of the API: the totals over the range
 * against the days before and the day they end on; each tab's rows with
 * their moves, kept to a term; a query opening its pages and a page its
 * queries; the note on what Google withholds; a page of the Overview's
 * Pages card opening its top 20 searches by its path; a line to Connections
 * where no property is connected; and no entry where the deployment keeps
 * none. Position is shown as the API weighs it, by impressions. Then a
 * goal's conversions credited to each page's Google organic landings, the
 * goal kept in the address, and the search findings on the Overview. And
 * AI Overviews and AI Mode's tab, by page and by day with no position, and
 * its line on the Overview's card. And the Site audit tab: its last run, its
 * findings by severity each opening its URLs, what a project naming no host
 * is told, and the tab shown with no property connected. And the Crawlers
 * tab: what search crawlers got and the pages people found missing, its
 * findings first. And the Bing tab: Bing Webmaster Tools' weekly figures by
 * query or page, Bing's own position, the note on its weeks, and the tab
 * shown with no property connected. And the AI visibility tab: each
 * engine's citation rate, each prompt's latest answers, the site's cited
 * pages beside the visits assistants sent them, the other domains cited,
 * and prompts added and archived.
 */

import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, type, until } from "../../lib/stand-in.tsx";
import {
	dailyClicks,
	formatCtr,
	formatMove,
	formatPosition,
	percentChange,
	positionMove,
	rowLabel,
	type SearchAnswer,
	scannerProbe,
} from "./search.ts";
import { byFix, canonicalSaid, type CrawlFinding, knownBy } from "./crawlers.tsx";
import { inspectionSaid, type SiteAuditResults } from "./site-audit.tsx";

const HAS = {
	project: { id: "shop", name: "Shop" },
	projects: [{ id: "shop", name: "Shop", token: "phc_shop" }],
	token: { id: "oauth:me" },
	features: { search_console: true },
};

const CONNECTION = {
	id: "scc_0192f3a0000070008000000000000001",
	property: "sc-domain:example.com",
	search_types: ["web"],
	credential: {
		kind: "service_account",
		hint: "reader@acme.iam.gserviceaccount.com",
		cloud_project: "acme",
	},
	permission: "siteRestrictedUser",
	status: "active",
	setup: null,
	created_at: Date.parse("2026-12-01T09:00:00Z"),
	created_by: "oauth:me",
	updated_at: Date.parse("2026-12-01T09:00:00Z"),
	next_read_at: null,
	read_through: { web: "2026-12-10" },
	sitemaps_day: "2026-12-13",
	last_success_at: Date.parse("2026-12-13T06:00:00Z"),
};

/** What the Search page asks with: the property, the first connected unless the address names one. */
const ON = { kind: "search_performance", property: "sc-domain:example.com" } as const;

const metrics = (clicks: number, impressions: number, position: number | null) => ({
	clicks,
	impressions,
	ctr: impressions ? clicks / impressions : null,
	position,
});

const ROWS: Record<string, unknown[]> = {
	query: [
		{ key: "acme shoes", ...metrics(120, 2400, 2.4), previous: metrics(100, 2000, 3.1) },
		{ key: "running shoes", ...metrics(30, 3000, 11.2), previous: metrics(0, 0, null) },
	],
	page: [
		{ key: "https://example.com/shoes", ...metrics(140, 4000, 4), previous: metrics(90, 3000, 5) },
	],
	country: [
		{ key: "US", ...metrics(100, 3000, 5), previous: null },
		{ key: null, ...metrics(5, 50, 9), previous: null },
	],
	device: [{ key: "MOBILE", ...metrics(90, 3500, 6), previous: null }],
};

/** What a `search_performance` question the page asks holds. */
type Asked = Partial<
	Record<"dimension" | "search" | "page" | "path" | "query" | "scope", string>
> & {
	compare?: boolean;
	conversion_goal?: unknown;
};

/** What `search_performance` answers of AI Overviews and AI Mode: no position anywhere. */
function aiAnswer(asked: Asked) {
	return {
		kind: "search_performance",
		results: {
			status: "ok",
			detail: null,
			property: CONNECTION.property,
			properties: [CONNECTION.property],
			search_type: "web",
			scope: "generative_ai",
			dimension: asked.dimension ?? "page",
			days: { from: "2026-12-04", to: "2026-12-10" },
			previous_days: asked.compare === false ? null : { from: "2026-11-27", to: "2026-12-03" },
			last_day: "2026-12-10",
			totals: metrics(20, 900, null),
			previous_totals: asked.compare === false ? null : metrics(10, 600, null),
			daily: [
				{ date: "2026-12-04", ...metrics(14, 500, null) },
				{ date: "2026-12-10", ...metrics(6, 400, null) },
			],
			rows: [
				{
					key: "https://example.com/guide",
					...metrics(12, 400, null),
					previous: metrics(8, 300, null),
					landing: null,
				},
			],
			table: "search_ai_by_page",
			landing: null,
		},
		meta: { window: { from: "", to: "" }, timezone: "UTC" },
	};
}

/** What `search_performance` answers, by what it was asked. */
function searchAnswer(asked: Asked, status = "ok") {
	if (asked.scope === "generative_ai" && status === "ok") return aiAnswer(asked);
	const dimension = String(asked.dimension ?? "query");
	const ok = status === "ok";
	const goal = asked.conversion_goal !== undefined;
	const rows =
		dimension === "date"
			? [{ key: "2026-12-10", ...metrics(15, 400, 8), previous: null }]
			: asked.page
				? [{ key: "acme shoes", ...metrics(80, 900, 1.9), previous: metrics(70, 800, 2) }]
				: asked.path
					? [{ key: "trail shoes", ...metrics(12, 300, 6.5), previous: metrics(10, 200, 7) }]
					: asked.query
						? [{ key: "https://example.com/shoes", ...metrics(80, 900, 1.9), previous: null }]
						: (ROWS[dimension] ?? []);
	return {
		kind: "search_performance",
		results: {
			status,
			detail: ok
				? null
				: "No Search Console property is connected: connect one on the Connections page",
			property: ok ? CONNECTION.property : null,
			properties: ok ? [CONNECTION.property] : [],
			search_type: "web",
			scope: "overall",
			dimension,
			days: ok ? { from: "2026-12-04", to: "2026-12-10" } : null,
			previous_days:
				ok && asked.compare !== false ? { from: "2026-11-27", to: "2026-12-03" } : null,
			last_day: ok ? "2026-12-10" : null,
			totals: ok ? metrics(150, 5400, 6.9) : null,
			previous_totals: ok && asked.compare !== false ? metrics(100, 5000, 7.5) : null,
			daily: ok
				? [
						{ date: "2026-12-04", ...metrics(100, 3000, 6) },
						{ date: "2026-12-10", ...metrics(50, 2400, 8) },
					]
				: [],
			rows: ok
				? rows
						.filter(
							(row) =>
								!asked.search ||
								String((row as { key: string }).key).includes(String(asked.search)),
						)
						.map((row) => ({
							...(row as object),
							landing: goal ? { sessions: 64, conversions: 2.5 } : null,
						}))
				: [],
			table: ok ? `search_analytics_by_${dimension}` : null,
			landing:
				ok && goal
					? { model: "last_touch", lookback_days: 30, sessions: 64, conversions: 2.5, more: false }
					: null,
		},
		meta: { window: { from: "", to: "" }, timezone: "UTC" },
	};
}

/** What `site_audit` answers: two findings over four pages, or why there are none. */
function auditAnswer(status: "ok" | "no_site_hosts") {
	const ok = status === "ok";
	return {
		kind: "site_audit",
		results: {
			status,
			detail: ok
				? null
				: "The project names no host of its own, so its site is not audited: set `site_hosts` in its settings",
			hosts: ok ? ["example.com"] : [],
			hosts_source: ok ? "site_hosts" : null,
			pages_per_day: 200,
			inspect_per_day: 100,
			last_run: ok
				? {
						id: "aud_x_20261213_d1",
						day: "2026-12-13",
						status: "completed",
						started_at: "2026-12-13T04:15:00.000Z",
						finished_at: "2026-12-13T04:20:00.000Z",
						hosts: ["example.com"],
						pages_per_day: 200,
						read: [{ host: "example.com", robots_status: 200, sitemaps: 2, listed: 40 }],
						off_host: 0,
						inspect_per_day: 100,
						inspection: {
							planned: 4,
							inspected: 3,
							requests: 4,
							problems: [
								{
									property: "https://example.com/",
									problem: {
										code: "daily_quota_exhausted",
										message: "Quota exceeded",
										fix: "The read goes on tomorrow.",
									},
								},
							],
						},
						planned: 4,
						fetched: 4,
						requests: 9,
						error: null,
					}
				: null,
			days: ok ? { from: "2026-12-07", to: "2026-12-13" } : null,
			pages: ok ? 4 : 0,
			sitemaps: ok ? 2 : 0,
			inspected: ok ? 3 : 0,
			rich_results_read: "2026-12-13",
			findings: ok
				? [
						{
							kind: "not_ok",
							severity: "error",
							title: "Pages that don't answer 200",
							fix: "Fix the page, or take it out of the sitemap.",
							count: 1,
							urls: [{ url: "https://example.com/gone", detail: "404" }],
						},
						{
							kind: "duplicate_title",
							severity: "warning",
							title: "Titles more than one page shares",
							fix: "Give each page a title of its own.",
							count: 2,
							urls: [
								{ url: "https://example.com/a", detail: "“Same”, on 1 other page" },
								{ url: "https://example.com/b", detail: "“Same”, on 1 other page" },
							],
						},
					]
				: [],
		},
		meta: {},
	};
}

/** What `crawls` answers: Googlebot's crawls, a 404 it got, noindex on a sitemap page, and a broken link. */
function crawlsAnswer(status: "ok" | "not_configured" = "ok") {
	const ok = status === "ok";
	const counts = { non_2xx: 0, errors: 0, redirects: 0, noindex: 0, canonical_elsewhere: 0 };
	return {
		kind: "crawls",
		results: {
			status,
			detail: ok ? null : "crawls are read with ACCOUNT_ANALYTICS_TOKEN",
			requests: ok ? 120 : 0,
			days: ok ? [{ day: "2026-12-12", requests: 120, errors: 37 }] : [],
			crawlers: ok
				? [
						{
							agent: "Googlebot",
							category: "Search Engine Crawler",
							identity: "verified",
							requests: 120,
							...counts,
							non_2xx: 37,
							errors: 37,
							noindex: 4,
						},
					]
				: [],
			paths: ok
				? [
						{
							host: "example.com",
							path: "/gone",
							agent: "Googlebot",
							category: "Search Engine Crawler",
							requests: 37,
							...counts,
							non_2xx: 37,
							errors: 37,
							last_status: 404,
							last_at: "2026-12-12T10:00:00Z",
							redirect: null,
							canonical: null,
							in_sitemap: true,
						},
						{
							host: "example.com",
							path: "/pricing",
							agent: "Googlebot",
							category: "Search Engine Crawler",
							requests: 80,
							...counts,
							last_status: 200,
							last_at: "2026-12-12T11:00:00Z",
							redirect: null,
							canonical: "/plans",
							in_sitemap: false,
						},
					]
				: [],
			missing: {
				requests: ok ? 6 : 0,
				paths: ok
					? [
							{
								host: "example.com",
								path: "/old",
								requests: 6,
								last_status: 404,
								referrers: [{ referrer: "/blog", internal: true, requests: 6 }],
							},
						]
					: [],
			},
			findings: ok
				? [
						{
							kind: "crawl_error",
							severity: "error",
							title: "Googlebot got 404 on /gone 37 times",
							fix: "The sitemaps list this page: serve it again.",
							agent: "Googlebot",
							host: "example.com",
							path: "/gone",
							count: 37,
							detail: "in the sitemap",
						},
					]
				: [],
			sitemap: ok ? { urls: 40 } : null,
			truncated: false,
		},
		meta: { window: { from: "2026-12-06T00:00:00Z", to: "2026-12-13T00:00:00Z" }, timezone: "UTC" },
	};
}

function api(
	options: { connected?: boolean; hosts?: boolean; crawls?: boolean; bing?: boolean } = {},
) {
	const connected = options.connected ?? true;
	return (sent: Sent) => {
		if (sent.method === "POST" && sent.path === "/query") {
			const asked = sent.body as { kind?: string };
			if (asked.kind === "site_audit") {
				return Response.json(auditAnswer(options.hosts === false ? "no_site_hosts" : "ok"));
			}
			if (asked.kind === "crawls") {
				return Response.json(crawlsAnswer(options.crawls === false ? "not_configured" : "ok"));
			}
			if (asked.kind === "bing_performance") {
				return Response.json(bingAnswer(sent.body as { dimension?: string }, options.bing));
			}
			if (asked.kind === "ai_visibility") return Response.json(aiVisibilityAnswer());
		}
		const prompts = aiPromptsAnswer(sent);
		if (prompts) return prompts;
		if (sent.path === "/search_console") {
			return Response.json({ results: connected ? [CONNECTION] : [], tables: [] });
		}
		if (sent.path.startsWith("/events?")) {
			return Response.json({ events: [{ name: "$pageview" }, { name: "purchase" }] });
		}
		if (sent.method === "POST" && sent.path === "/query") {
			const asked = sent.body as Asked & { kind?: string };
			if (asked.kind === "search_performance") {
				return Response.json(searchAnswer(asked, connected ? "ok" : "not_connected"));
			}
			if (asked.kind === "search_opportunities") {
				return Response.json(opportunities(connected));
			}
			if (asked.kind === "web_stats") {
				return Response.json({
					kind: "web_stats",
					results: {
						rows: [{ breakdown_value: "/shoes", visitors: [321], fill_fraction: 1 }],
					},
					meta: {},
				});
			}
		}
		return undefined;
	};
}

/** What `search_opportunities` answers: six findings, the busiest first. */
function opportunities(connected: boolean) {
	const finding = (n: number) => ({
		type: n === 0 ? "falling_page" : "low_ctr",
		query: n === 0 ? null : `query ${n}`,
		page: `https://example.com/p${n}`,
		days: { from: "2026-12-04", to: "2026-12-10" },
		...metrics(1, 300 - n, 3),
		previous: n === 0 ? metrics(100, 2000, 3) : null,
		sentence: n === 0 ? "https://example.com/p0 had 1 click, down 99%." : `Finding ${n}.`,
	});
	return {
		kind: "search_opportunities",
		results: {
			status: connected ? "ok" : "not_connected",
			detail: null,
			property: connected ? CONNECTION.property : null,
			properties: connected ? [CONNECTION.property] : [],
			search_type: "web",
			last_day: connected ? "2026-12-10" : null,
			rules: {},
			findings: connected ? [0, 1, 2, 3, 4, 5].map(finding) : [],
			more: connected ? 1 : 0,
		},
		meta: {},
	};
}

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

const searchQuestions = (sent: readonly Sent[]) =>
	sent
		.filter((one) => one.path === "/query")
		.map((one) => one.body as Record<string, unknown>)
		.filter((body) => body.kind === "search_performance");

const rows = (host: Element) =>
	[...host.querySelectorAll("tbody tr")].map((tr) =>
		[...tr.querySelectorAll("td")].map((td) => td.textContent),
	);

test("says changes and positions as a person reads them, position lower being better", () => {
	expect(percentChange(120, 100)).toBe(20);
	expect(percentChange(5, 0)).toBeNull();
	expect(positionMove(2.4, 3.1)).toBe(-0.7);
	expect(formatMove(-0.7)).toEqual({ text: "▲ 0.7", better: true });
	expect(formatMove(1.25)).toEqual({ text: "▼ 1.3", better: false });
	expect(formatMove(null)).toEqual({ text: "–", better: null });
	expect(formatCtr(0.05)).toBe("5%");
	expect(formatCtr(null)).toBe("–");
	expect(formatPosition(6.94)).toBe("6.9");
	expect(rowLabel("country", null)).toBe("Unknown");
	expect(rowLabel("device", "MOBILE")).toBe("Mobile");
	expect(rowLabel("page", "https://example.com/shoes")).toBe("example.com/shoes");
	const answer = searchAnswer({ dimension: "date" }).results as unknown as SearchAnswer;
	// Each day of the days read, a day with no row a zero.
	expect(dailyClicks(answer)).toEqual([100, 0, 0, 0, 0, 0, 50]);
});

test("shows the totals to the day they end on, and each query with its moves, and says what Google withholds", async () => {
	const app = await renderApp(
		`/search?${new URLSearchParams({ range: JSON.stringify("30d") })}`,
		api(),
		HAS,
	);
	unmount = app.unmount;
	await until(() => rows(app.host).length > 0);
	expect(app.host.querySelector("h1")?.textContent).toBe("Search");
	expect(searchQuestions(app.sent)).toEqual(
		expect.arrayContaining([
			{ ...ON, window: { from: "-30d" }, dimension: "date", limit: 1 },
			{ ...ON, window: { from: "-30d" }, dimension: "query" },
		]),
	);
	expect(app.host.textContent).toContain("Clicks150");
	expect(app.host.textContent).toContain("Avg. position6.9");
	expect(app.host.textContent).toContain("Google Search, Dec 4 to Dec 10");
	expect([...app.host.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
		"Query",
		"Clicks",
		"Change",
		"Impressions",
		"CTR",
		"Position",
		"Moved",
	]);
	expect(rows(app.host)).toEqual([
		["acme shoes", "120", "+20%", "2,400", "5%", "2.4", "▲ 0.7"],
		["running shoes", "30", "–", "3,000", "1%", "11.2", "–"],
	]);
	expect(app.host.textContent).toContain("Google leaves out rare queries");
	// The sidebar names it.
	expect([...app.host.querySelectorAll("a")].map((a) => a.textContent)).toContain("Search");
});

test("keeps the rows to a term, opens a query's pages, and a page's queries on the Pages tab", async () => {
	const app = await renderApp("/search", api(), HAS);
	unmount = app.unmount;
	await until(() => rows(app.host).length > 0);
	const box = app.host.querySelector("search input") as HTMLInputElement;
	type(box, "acme");
	// Enter submits the search.
	await act(async () => box.form?.requestSubmit());
	await until(() => searchQuestions(app.sent).some((one) => one.search === "acme"));
	expect(searchQuestions(app.sent)).toContainEqual({
		...ON,
		window: { from: "-7d" },
		dimension: "query",
		search: "acme",
	});
	await until(() => rows(app.host).length === 1);
	await click(button("acme shoes"));
	await until(() => searchQuestions(app.sent).some((one) => one.query === "acme shoes"));
	expect(searchQuestions(app.sent)).toContainEqual({
		...ON,
		window: { from: "-7d" },
		dimension: "page",
		query: "acme shoes",
	});
	await until(() => document.body.textContent?.includes("The pages this query led to") ?? false);
	const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
	await until(() => rows(dialog).length > 0);
	expect(rows(dialog)[0]?.[0]).toBe("example.com/shoes");
	await click(button("Close"));

	// The tabs scroll the one chosen into view, which jsdom lays out none of.
	if (!("scrollIntoView" in Element.prototype)) {
		Reflect.set(Element.prototype, "scrollIntoView", () => {});
	}
	// Another tab starts with no term.
	await click(button("Pages"));
	await until(() => rows(app.host).some((row) => row[0] === "example.com/shoes"));
	await click(button("example.com/shoes"));
	await until(() => searchQuestions(app.sent).some((one) => one.page !== undefined));
	expect(searchQuestions(app.sent)).toContainEqual({
		...ON,
		window: { from: "-7d" },
		dimension: "query",
		page: "https://example.com/shoes",
	});
	await until(
		() => document.body.textContent?.includes("The queries that led to this page") ?? false,
	);
});

test("says where to connect a property where none is, and has no entry where the deployment keeps none", async () => {
	const app = await renderApp("/search", api({ connected: false }), HAS);
	unmount = app.unmount;
	await until(
		() => app.host.textContent?.includes("No Search Console property connected") ?? false,
	);
	expect([...app.host.querySelectorAll("a")].map((a) => a.textContent)).toContain(
		"Connect Search Console",
	);
	expect(searchQuestions(app.sent)).toEqual([]);
	unmount();
	const without = await renderApp("/search", api(), { ...HAS, features: {} });
	unmount = without.unmount;
	expect(without.host.textContent).toContain("Search Console isn't set up here");
	expect(
		[...without.host.querySelectorAll("nav a, aside a")].map((a) => a.textContent),
	).not.toContain("Search");
});

test("the Overview's Search card shows the totals, each day's clicks and the top queries and pages, and a page opens its searches", async () => {
	const app = await renderApp("/", api(), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Clicks each day, to Dec 10") ?? false);
	expect(searchQuestions(app.sent)).toEqual(
		expect.arrayContaining([
			{ kind: "search_performance", window: { from: "-7d" }, dimension: "query", limit: 5 },
			{
				kind: "search_performance",
				window: { from: "-7d" },
				dimension: "page",
				limit: 5,
				compare: false,
			},
		]),
	);
	expect(app.host.textContent).toContain("acme shoes");
	await until(() => app.host.textContent?.includes("example.com/shoes") ?? false);
	// A page of the Pages card opens the top 20 searches that led to it, by its path.
	await until(() => app.host.textContent?.includes("/shoes321") ?? false);
	const page = [...app.host.querySelectorAll("li button")].find((one) =>
		one.textContent?.startsWith("/shoes"),
	) as HTMLElement;
	await click(page);
	await until(() => searchQuestions(app.sent).some((one) => one.path === "/shoes"));
	expect(searchQuestions(app.sent)).toContainEqual({
		kind: "search_performance",
		window: { from: "-7d" },
		dimension: "query",
		path: "/shoes",
		limit: 20,
	});
	await until(() => document.body.textContent?.includes("trail shoes") ?? false);
	expect(document.body.textContent).toContain("321 visitors in the last 7 days");
});

test("the Overview's Search card says where to connect a property where none is", async () => {
	const app = await renderApp("/", api({ connected: false }), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Connect Search Console") ?? false);
	expect(app.host.textContent).toContain("See the Google searches that bring people here");
});

test("sets a goal's conversions credited to Google's organic landings beside each page, the goal kept in the address", async () => {
	const app = await renderApp(
		`/search?${new URLSearchParams({ tab: JSON.stringify("page"), goal: JSON.stringify("purchase") })}`,
		api(),
		HAS,
	);
	unmount = app.unmount;
	await until(() => rows(app.host).some((row) => row[row.length - 1] === "2.5"));
	expect(searchQuestions(app.sent)).toContainEqual({
		...ON,
		window: { from: "-7d" },
		dimension: "page",
		conversion_goal: { event: "purchase" },
	});
	expect([...app.host.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
		"Page",
		"Clicks",
		"Change",
		"Impressions",
		"CTR",
		"Position",
		"Moved",
		"Organic sessions",
		"Conversions",
	]);
	expect(rows(app.host)[0]?.slice(-2)).toEqual(["64", "2.5"]);
	expect(app.host.textContent).toContain("A search query is never credited");
	expect(app.host.textContent).toContain("last touch");
	unmount();
	// The Queries tab asks no conversions, whatever the address keeps.
	const queries = await renderApp(
		`/search?${new URLSearchParams({ goal: JSON.stringify("purchase") })}`,
		api(),
		HAS,
	);
	unmount = queries.unmount;
	await until(() => rows(queries.host).length > 0);
	expect(searchQuestions(queries.sent).some((one) => one.conversion_goal !== undefined)).toBe(
		false,
	);
	expect([...queries.host.querySelectorAll("thead th")].map((th) => th.textContent)).not.toContain(
		"Conversions",
	);
});

test("the Overview's findings card says what in Google Search is worth acting on, five at most", async () => {
	const app = await renderApp("/", api(), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("On Google Search, to Dec 10") ?? false);
	expect(
		app.sent.some(
			(one) => (one.body as { kind?: string } | undefined)?.kind === "search_opportunities",
		),
	).toBe(true);
	expect(app.host.textContent).toContain("https://example.com/p0 had 1 click, down 99%.");
	expect(app.host.textContent).toContain("Finding 4.");
	expect(app.host.textContent).not.toContain("Finding 5.");
	expect(app.host.textContent).toContain("2 more through the search_opportunities tool.");
	unmount();
	// None connected: no findings asked of it shown.
	const none = await renderApp("/", api({ connected: false }), HAS);
	unmount = none.unmount;
	await until(() => none.host.textContent?.includes("Connect Search Console") ?? false);
	expect(none.host.textContent).not.toContain("On Google Search");
});

test("the AI Overviews tab shows AI Overviews and AI Mode's clicks by page and by day, with no position", async () => {
	if (!("scrollIntoView" in Element.prototype)) {
		Reflect.set(Element.prototype, "scrollIntoView", () => {});
	}
	const app = await renderApp(
		`/search?${new URLSearchParams({ tab: JSON.stringify("ai") })}`,
		api(),
		HAS,
	);
	unmount = app.unmount;
	await until(() => rows(app.host).some((row) => row[0] === "example.com/guide"));
	expect(searchQuestions(app.sent)).toContainEqual({
		...ON,
		window: { from: "-7d" },
		scope: "generative_ai",
		dimension: "page",
	});
	expect([...app.host.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
		"Page",
		"Clicks",
		"Change",
		"Impressions",
		"CTR",
	]);
	expect(rows(app.host)).toEqual([["example.com/guide", "12", "+50%", "400", "3%"]]);
	expect(app.host.textContent).toContain(
		"Clicks from AI Overviews and AI Mode each day, Dec 4 to Dec 10",
	);
	expect(app.host.textContent).toContain("Google gives no position and no queries for them");
	// The tab's own figures have no position: the only one shown is the search results' above.
	expect(app.host.textContent?.match(/Avg\. position/g)).toHaveLength(1);
	await click(button("By day"));
	await until(() => rows(app.host).some((row) => row[0] === "Dec 10"));
	expect([...app.host.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
		"Day",
		"Clicks",
		"Impressions",
		"CTR",
	]);
	expect(rows(app.host)).toEqual([
		["Dec 10", "6", "400", "1.5%"],
		["Dec 4", "14", "500", "2.8%"],
	]);
});

test("the Overview's Search card says AI Overviews' clicks and impressions in a line", async () => {
	const app = await renderApp("/", api(), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("AI Overviews and AI Mode: 20 clicks") ?? false);
	expect(app.host.textContent).toContain(
		"AI Overviews and AI Mode: 20 clicks from 900 impressions (2.2% CTR).",
	);
	expect(searchQuestions(app.sent)).toContainEqual({
		kind: "search_performance",
		window: { from: "-7d" },
		scope: "generative_ai",
		dimension: "date",
		limit: 1,
		compare: false,
	});
});

const AUDITING = { ...HAS, features: { search_console: true, site_audit: true } };

test("the Site audit tab says its last run and its findings, each opening its URLs and what to change", async () => {
	const app = await renderApp("/search?tab=audit", api(), AUDITING);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Pages that don't answer 200") ?? false);
	expect(app.sent.filter((one) => one.path === "/query").map((one) => one.body)).toContainEqual({
		kind: "site_audit",
	});
	// Search Console's totals are not the audit's: not asked on its tab.
	expect(searchQuestions(app.sent)).toEqual([]);
	expect(app.host.textContent).toContain(
		"4 pages fetched of 40 listed in 2 sitemaps, up to 200 a day.",
	);
	// Google's own index status, asked of URL Inspection, and the property it stopped at.
	expect(app.host.textContent).toContain(
		"Google's index status: 3 of 4 URLs asked of Search Console's URL Inspection last run, up to 100 a day; 3 read in the last 14 days.",
	);
	expect(app.host.textContent).toContain(
		"https://example.com/: Quota exceeded. The read goes on tomorrow.",
	);
	expect(app.host.textContent).toContain("1 error");
	expect(app.host.textContent).toContain("2 warnings");
	expect(app.host.textContent).toContain("Titles more than one page shares (2)");
	const opener = [...app.host.querySelectorAll("button")].find((one) =>
		one.textContent?.includes("Titles more than one page shares (2)"),
	);
	if (!opener) throw new Error("no finding to open");
	await click(opener);
	await until(() => app.host.textContent?.includes("https://example.com/b") ?? false);
	expect(app.host.textContent).toContain("Give each page a title of its own.");
	expect(app.host.textContent).toContain("https://example.com/a: “Same”, on 1 other page");
});

test("the Site audit tab tells a project naming no host what to set", async () => {
	const app = await renderApp("/search?tab=audit", api({ hosts: false }), AUDITING);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("No site hosts set") ?? false);
	expect(app.host.textContent).toContain("set `site_hosts` in its settings");
});

test("the site audit is shown with no Search Console property connected, and not where the deployment runs none", async () => {
	const app = await renderApp("/search", api({ connected: false }), AUDITING);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Pages that don't answer 200") ?? false);
	expect(app.host.textContent).toContain("No Search Console property connected");
	unmount();
	const without = await renderApp("/search", api({ connected: false }), HAS);
	unmount = without.unmount;
	await until(
		() => without.host.textContent?.includes("No Search Console property connected") ?? false,
	);
	expect(without.host.textContent).not.toContain("Site audit");
	expect(
		without.sent.some((one) => (one.body as { kind?: string } | null)?.kind === "site_audit"),
	).toBe(false);
});

test("the Site audit tab offers Search Console where no property covers the site, and says nothing where none is asked", () => {
	const results = auditAnswer("ok").results as unknown as SiteAuditResults;
	const unconnected = {
		...results,
		inspected: 0,
		last_run: results.last_run ? { ...results.last_run, inspection: null } : null,
	};
	expect(inspectionSaid(unconnected)).toMatchObject({ connect: true, problems: [] });
	expect(inspectionSaid({ ...unconnected, inspected: 2 })?.said).toBe(
		"Google's index status of 2 URLs, as Search Console's URL Inspection said in the last 14 days.",
	);
	expect(inspectionSaid({ ...unconnected, inspect_per_day: 0 })).toBeNull();
});

const CRAWLING = { ...HAS, features: { search_console: true, crawls: true } };

test("the Crawlers tab says what search crawlers got over the range, its findings first, and the pages people found missing", async () => {
	const app = await renderApp("/search?tab=crawlers", api(), CRAWLING);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Googlebot got 404 on /gone 37 times") ?? false);
	expect(app.sent.filter((one) => one.path === "/query").map((one) => one.body)).toContainEqual({
		kind: "crawls",
		window: { from: "-7d" },
	});
	// Search Console's totals are not the crawlers': not asked on its tab.
	expect(searchQuestions(app.sent)).toEqual([]);
	const text = app.host.textContent ?? "";
	expect(text).toContain(
		"120 requests by search crawlers in the range, 37 answered an error (4xx or 5xx).",
	);
	expect(text).toContain("matched to the 40 sitemap URLs the site audit fetched");
	expect(text).toContain("The sitemaps list this page: serve it again.");
	expect(text).toContain("Verified by Cloudflare");
	expect(text).toContain("In the sitemap");
	expect(text).toContain("→ /plans");
	expect(text).toContain("Pages not found people navigated to");
	expect(text).toContain("/old");
	expect(text).toContain("/blog");
});

test("the Crawlers tab says why where none are counted, and is not offered where the deployment reads none", async () => {
	const app = await renderApp("/search?tab=crawlers", api({ crawls: false }), CRAWLING);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Crawls aren't counted here") ?? false);
	unmount();
	const without = await renderApp("/search", api(), HAS);
	unmount = without.unmount;
	await until(() => without.host.textContent?.includes("Performance") ?? false);
	expect(without.host.textContent).not.toContain("Crawlers");
	expect(knownBy("none")).toBe("User agent only");
	expect(canonicalSaid("self")).toBe("Itself");
	expect(canonicalSaid(null)).toBe("–");
});

// ---- Bing ---------------------------------------------------------------------------------

/** What `bing_performance` answers: Bing's figures by query or page, or no key connected. */
function bingAnswer(asked: { dimension?: string }, connected = true) {
	const row = (key: string, clicks: number, impressions: number, position: number | null) => ({
		key,
		clicks,
		impressions,
		ctr: impressions ? clicks / impressions : null,
		position,
	});
	const byPage = asked.dimension === "page";
	return {
		kind: "bing_performance",
		results: {
			status: connected ? "ok" : "not_connected",
			detail: connected ? null : "No Bing Webmaster Tools key is connected",
			site: connected ? "https://example.com/" : null,
			sites: connected ? ["https://example.com/"] : [],
			dimension: byPage ? "page" : "query",
			days: connected ? { from: "2026-11-15", to: "2026-12-12" } : null,
			last_day: connected ? "2026-12-12" : null,
			totals: connected ? row("", 15, 400, 8) : null,
			daily: connected
				? [
						{ date: "2026-12-05", ...row("", 10, 100, 2) },
						{ date: "2026-12-12", ...row("", 5, 300, 10) },
					]
				: [],
			rows: !connected
				? []
				: byPage
					? [row("https://example.com/shoes", 9, 120, 3.25)]
					: [row("acme shoes", 10, 100, 2), row("acme boots", 5, 300, 10)],
			table: connected ? (byPage ? "bing_page_stats" : "bing_query_stats") : null,
		},
		meta: { window: { from: "2026-11-15T00:00:00Z", to: "2026-12-13T00:00:00Z" }, timezone: "UTC" },
	};
}

const BINGED = { ...HAS, features: { search_console: true, bing_webmaster: true } };

test("the Bing tab shows Bing's weekly figures by query and by page, with Bing's own position", async () => {
	const app = await renderApp("/search?tab=bing", api(), BINGED);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("acme boots") ?? false);
	expect(app.sent.filter((one) => one.path === "/query").map((one) => one.body)).toContainEqual({
		kind: "bing_performance",
		window: { from: "-7d" },
		dimension: "query",
	});
	// Search Console's totals are not Bing's: not asked on its tab.
	expect(searchQuestions(app.sent)).toEqual([]);
	const text = app.host.textContent ?? "";
	expect(text).toContain("Avg. position");
	expect(text).toContain("8.0");
	expect(text).toContain("3.8%");
	expect(text).toContain("updates these figures once a week");
	expect(text).toContain("Read to Dec 12");
	unmount();
	// By page, kept in the address.
	const pages = await renderApp("/search?tab=bing&by=page", api(), BINGED);
	unmount = pages.unmount;
	await until(() => pages.host.textContent?.includes("example.com/shoes") ?? false);
	expect(pages.host.textContent).toContain("3.3");
	expect(pages.sent.map((one) => one.body)).toContainEqual({
		kind: "bing_performance",
		window: { from: "-7d" },
		dimension: "page",
	});
});

test("the Bing tab is shown with no property connected, says where to connect a key, and is not offered where the deployment keeps none", async () => {
	const app = await renderApp("/search", api({ connected: false, bing: false }), BINGED);
	unmount = app.unmount;
	await until(
		() => app.host.textContent?.includes("No Bing Webmaster Tools key connected") ?? false,
	);
	expect([...app.host.querySelectorAll("a")].map((a) => a.textContent)).toContain(
		"Connect Bing Webmaster Tools",
	);
	unmount();
	const without = await renderApp("/search", api(), HAS);
	unmount = without.unmount;
	await until(() => without.host.textContent?.includes("Performance") ?? false);
	expect(without.host.textContent).not.toContain("Bing");
});

// ---- AI visibility ------------------------------------------------------------------------

const rate = (checks: number, cited: number, brand = 0) => ({
	checks,
	answered: checks,
	failed: 0,
	cited,
	brand_named: brand,
	citation_rate: checks ? cited / checks : null,
	brand_rate: checks ? brand / checks : null,
});

/** What `ai_visibility` answers: two engines over a week, one prompt, one page cited. */
function aiVisibilityAnswer() {
	return {
		kind: "ai_visibility",
		results: {
			status: "ok",
			detail: null,
			days: { from: "2026-12-07", to: "2026-12-14" },
			totals: { ...rate(8, 2, 1), cost_usd: 0.35 },
			engines: [
				{
					engine: "perplexity-api",
					label: "Perplexity Sonar",
					...rate(4, 2, 1),
					cost_usd: 0.02,
					mean_position: 1.5,
				},
				{
					engine: "claude-web-search",
					label: "Claude with web search",
					...rate(4, 0),
					cost_usd: 0.33,
					mean_position: null,
				},
			],
			daily: [{ date: "2026-12-14", engine: "perplexity-api", ...rate(1, 1) }],
			prompts: [
				{
					prompt_id: "p1",
					prompt: "best boots for hiking",
					...rate(8, 2, 1),
					last_checked: "2026-12-14",
					latest: { "perplexity-api": true, "claude-web-search": false },
				},
			],
			domains: [{ host: "rei.com", answers: 6 }],
			pages: [
				{
					url: "https://example.com/boots",
					host: "example.com",
					path: "/boots",
					answers: 2,
					engines: ["perplexity-api"],
					best_position: 1,
					ai_sessions: 17,
					search_crawls: 4,
				},
			],
			table: "aiv_checks",
		},
		meta: { window: { from: "2026-12-07T00:00:00Z", to: "2026-12-14T00:00:00Z" }, timezone: "UTC" },
	};
}

/** AI visibility's prompts: one active, added to and archived from. */
function aiPromptsAnswer(sent: Sent) {
	if (!sent.path.startsWith("/ai_visibility/prompts")) return undefined;
	const prompt = (id: string, text: string, archived = false) => ({
		id,
		text,
		archived,
		agent_made: false,
		created_at: 0,
		created_by: "oauth:me",
		updated_at: 0,
		last_checked_at: null,
	});
	if (sent.method === "POST") {
		return Response.json(
			{ prompt: prompt("p2", (sent.body as { text: string }).text) },
			{ status: 201 },
		);
	}
	if (sent.method === "PATCH") return Response.json({ prompt: prompt("p1", "x", true) });
	return Response.json({ results: [prompt("p1", "best boots for hiking")], active: 1, cap: 25 });
}

const AI_SEEN = { ...HAS, features: { search_console: true, ai_visibility: true } };

test("the AI visibility tab shows each engine's citation rate, each prompt's latest answers, and the site's cited pages beside their AI visits", async () => {
	const app = await renderApp("/search?tab=ai_visibility", api(), AI_SEEN);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Perplexity Sonar") ?? false);
	expect(app.sent.map((one) => one.body)).toContainEqual({
		kind: "ai_visibility",
		window: { from: "-7d" },
	});
	expect(searchQuestions(app.sent)).toEqual([]);
	const text = app.host.textContent ?? "";
	expect(text).toContain("Citation rate");
	expect(text).toContain("25%");
	expect(text).toContain("50%");
	expect(text).toContain("Perplexity Sonar: cited");
	expect(text).toContain("Claude with web search: not cited");
	expect(text).toContain("example.com/boots");
	expect(text).toContain("17");
	expect(text).toContain("rei.com");
	expect(text).toContain("Prompts: 1 of 25 active");
	expect(text).toContain("billed to your own accounts");
	type(
		[...document.body.querySelectorAll("input")].find((one) =>
			one.placeholder?.startsWith("best privacy"),
		) as HTMLInputElement,
		"boots that last",
	);
	await click(button("Add"));
	await until(() =>
		app.sent.some((one) => one.method === "POST" && one.path === "/ai_visibility/prompts"),
	);
	await click(button("Archive"));
	await until(() => app.sent.some((one) => one.method === "PATCH"));
	expect(
		app.sent
			.filter((one) => one.path.startsWith("/ai_visibility/prompts") && one.method !== "GET")
			.map((one) => [one.method, one.path, one.body]),
	).toEqual([
		["POST", "/ai_visibility/prompts", { text: "boots that last" }],
		["PATCH", "/ai_visibility/prompts/p1", { archived: true }],
	]);
});

test("the AI visibility tab is not offered where the deployment runs none", async () => {
	const app = await renderApp("/search", api(), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Performance") ?? false);
	expect(app.host.textContent).not.toContain("AI visibility");
});

test("a finding's advice is said once over what it's about, and scanners' paths are told from a site's", () => {
	const broken = (path: string) => ({
		kind: "broken_link" as const,
		severity: "warning" as const,
		host: "example.com",
		path,
		agent: null,
		title: `${path} was not found`,
		fix: "Fix the link.",
	});
	const groups = byFix([
		broken("/a"),
		{ ...broken("/c"), severity: "error", fix: "Answer it." },
		broken("/b"),
	] as CrawlFinding[]);
	expect(groups.map((group) => [group.fix, group.findings.map((one) => one.path)])).toEqual([
		["Fix the link.", ["/a", "/b"]],
		["Answer it.", ["/c"]],
	]);
	for (const path of ["/.env", "/app/.env.local", "/.git/config", "/.svn/entries", "/wp-login.php"])
		expect(scannerProbe(path), path).toBe(true);
	for (const path of [
		"/",
		"/.well-known/security.txt",
		"/environment",
		"/blog/git/config",
		"/old.php",
	])
		expect(scannerProbe(path), path).toBe(false);
});
