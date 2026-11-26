// Ad-to-page routing through the API (API.md §5.66, the internal plan
// plan's F5): each platform's tracking suffix, exactly; the match report of
// an ad group's headlines, keywords and search terms against its landing
// page, read from the page's HTML (fetched only from the project's own
// hosts, as Googlebot, its ad parameters left off) and from a slot
// variant's props, beside Google's ratings and the visits its ads sent off
// the router's pages, its findings kept as evidence to cite; an ad router's
// holdout of a fifth; and a router's results over whole weeks, its small
// routes clustered by campaign, each route's arms beside its ads' spend.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { LOCAL_CATALOG, MemoryQueryCache, type QueryEngine, type QueryPlan } from "@plovent/query";
import { type Made, madeEngine, sessionId } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { adTableName } from "@plovent/warehouse/ads";
import { afterAll, describe, expect, it } from "vitest";
import type { AdsDeps } from "./ads.ts";
import { clusterUnits, routeAdsOf, TRACKING_SUFFIXES } from "./adrouting.ts";
import { copyOfHtml, copyOfProps, scoreMatch, stem, words } from "./adtext.ts";
import { readingOf } from "./routers.ts";
import { type Json, project } from "./savedexperiments.fixture.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-11-02T00:00:00Z");
const HOST = "www.trailshoes.com";

/** The ad tables, as the engine is asked for them by their names. */
const TABLES = ["groups", "campaigns", "assets", "keywords", "search_terms", "metrics"] as const;

function adsOf(made: readonly string[]): AdsDeps {
	return {
		store: { tables: async () => [...made] } as unknown as AdsDeps["store"],
		box: null,
		fetch: async () => new Response("{}"),
		namespace: "warehouse",
	};
}

/** An engine answering the ad tables' SQL from rows, and every other plan from DuckDB. */
function withAdTables(
	duck: QueryEngine,
	rows: Partial<Record<(typeof TABLES)[number], Json[]>>,
	asked: string[] = [],
): QueryEngine {
	return {
		run: async (plan: QueryPlan) => {
			for (const kind of TABLES) {
				if (plan.sql.includes(adTableName("test", kind))) {
					asked.push(plan.sql);
					return { rows: rows[kind] ?? [] };
				}
			}
			return duck.run(plan);
		},
	};
}

describe("the tracking suffix", () => {
	it("is each platform's exact text, and where a person sets it", async () => {
		const p = project({ now: new Date(START).toISOString(), options: { ads: adsOf([]) } });
		const all = await p.call("GET", "/v0/ad_accounts/tracking_suffix");
		expect(all.status, JSON.stringify(all.body)).toBe(200);
		const texts = (all.body.suffixes as Json[]).map((one) => [
			one.platform,
			one.campaigns,
			one.text,
		]);
		expect(texts).toEqual([
			["google", "search", "plv_ag={adgroupid}&plv_c={campaignid}"],
			["google", "performance_max", "plv_asg={assetgroupid}&plv_c={campaignid}"],
			["meta", "all", "plv_ad={{ad.id}}&plv_as={{adset.id}}&plv_c={{campaign.id}}"],
			["openai", "all", "plv_ad={ad_id}&plv_c={campaign_id}"],
		]);
		expect(all.body.instruction).toContain("never set it yourself");
		expect((all.body.unverified as string[])[0]).toContain("§8 q25");
		const meta = await p.call("GET", "/v0/ad_accounts/tracking_suffix?platform=meta");
		expect((meta.body.suffixes as Json[]).map((one) => one.platform)).toEqual(["meta"]);
		expect((await p.call("GET", "/v0/ad_accounts/tracking_suffix?platform=bing")).status).toBe(400);
		// Each routes by the request properties its parameters give.
		expect(TRACKING_SUFFIXES[1].routes_by).toContain("$request.asset_group");
	});
});

describe("the match report's scoring", () => {
	it("stems the ads' words and the page's alike, English function words dropped", () => {
		expect(["shoes", "shoe", "Shoes"].map((one) => stem(words(one)[0] as string))).toEqual([
			"sho",
			"sho",
			"sho",
		]);
		expect(["pricing", "prices", "price"].map(stem)).toEqual(["pric", "pric", "pric"]);
		expect(["running", "run", "runs"].map(stem)).toEqual(["run", "run", "run"]);
		expect(words("The best shoes for you")).toEqual(["best", "shoes"]);
		expect(words("Café crème")).toEqual(["cafe", "creme"]);
	});

	it("covers each term by the share of its words the page says, weighted, and names what it misses", () => {
		const result = scoreMatch(
			[
				{ text: "Trail Running Shoes", source: "headline", weight: 1 },
				{ text: "Free Returns", source: "headline", weight: 1 },
				{ text: "trail running shoes", source: "keyword", weight: 1 },
				{ text: "waterproof trail shoes", source: "search_term", weight: 9 },
				{ text: "cheap sneakers", source: "search_term", weight: 1 },
			],
			{ headline: "Trail running shoes", subhead: "Built for mud and rock", cta: "Shop now" },
		);
		const byText = Object.fromEntries(result.terms.map((one) => [one.text, one]));
		expect(byText["Trail Running Shoes"]).toMatchObject({
			match: "matched",
			phrase: true,
			fields: ["headline"],
		});
		expect(byText["Free Returns"]).toMatchObject({
			match: "unmatched",
			unsaid: ["free", "returns"],
		});
		expect(byText["waterproof trail shoes"]).toMatchObject({
			match: "partial",
			coverage: 0.6667,
			unsaid: ["waterproof"],
			phrase: false,
		});
		// Headlines half, keywords whole, search terms by clicks: (9 × ⅔ + 0) / 10.
		expect(result.sources).toEqual([
			{ source: "headline", terms: 2, coverage: 0.5, matched: 1, partial: 0, unmatched: 1 },
			{ source: "keyword", terms: 1, coverage: 1, matched: 1, partial: 0, unmatched: 0 },
			{ source: "search_term", terms: 2, coverage: 0.6, matched: 0, partial: 1, unmatched: 1 },
		]);
		expect(result.score).toBe(7);
		expect(result.missing_words[0]).toEqual({ word: "waterproof", weight: 9, terms: 1 });
		expect(scoreMatch([], { headline: "x", subhead: null, cta: null }).score).toBeNull();
	});

	it("reads a page's headline, subhead and call to action from its HTML as data, its scripts never run", () => {
		const read = copyOfHtml(`<!doctype html><html><head><title>Trail shoes</title>
			<meta name="description" content="Shoes for trails"><script>document.write("<h1>Injected</h1>")</script></head>
			<body><nav><a class="btn" href="/login">Log in</a></nav>
			<h1>Trail <em>running</em> shoes<script>track("hero")</script></h1><p>Grip for mud and rock.</p>
			<a class="button primary" href="/shop">Shop trail shoes</a><button>Later</button></body></html>`);
		expect(read).toEqual({
			copy: {
				headline: "Trail running shoes",
				subhead: "Grip for mud and rock.",
				cta: "Shop trail shoes",
			},
			title: "Trail shoes",
			description: "Shoes for trails",
		});
	});

	it("reads a slot variant's copy from its props by their names", () => {
		expect(
			copyOfProps({
				title: "Waterproof trail shoes",
				subHeadline: "Dry feet on every trail",
				cta: { label: "Shop waterproof", href: "/shop" },
				image: { alt: "A shoe" },
			}),
		).toEqual({
			copy: {
				headline: "Waterproof trail shoes",
				subhead: "Dry feet on every trail",
				cta: "Shop waterproof",
			},
			unread: ["cta.href", "image.alt"],
		});
	});
});

describe("clustering", () => {
	it("leaves a unit with enough held alone, pools small ones by campaign, and the rest together", () => {
		expect(
			clusterUnits([
				{ key: "big", campaign: "c1", held: 150 },
				{ key: "a", campaign: "c2", held: 60 },
				{ key: "b", campaign: "c2", held: 50 },
				{ key: "c", campaign: "c3", held: 20 },
				{ key: "d", campaign: "c4", held: 10 },
				{ key: "e", campaign: null, held: 5 },
				{ key: "f", campaign: "c5", held: 30 },
				{ key: "g", campaign: "c5", held: 20 },
			]),
		).toEqual([
			{ key: "campaign:c2", campaign: "c2", members: ["a", "b"], held: 110 },
			{ key: "rest", campaign: null, members: ["e", "c", "d", "f", "g"], held: 85 },
		]);
		// One small unit left alone is read alone, directional: a cluster of one is none.
		expect(clusterUnits([{ key: "x", campaign: "c", held: 5 }])).toEqual([]);
	});

	it("reads a route's ads from its exact conditions, and none from any other", () => {
		expect(
			routeAdsOf({
				key: "r",
				conditions: [
					{ key: "$request.ad_group", value: ["1", "2"] },
					{ key: "$request.campaign", value: "9", operator: "exact" },
				],
			}),
		).toEqual({ key: "r", campaign_ids: ["9"], group_ids: ["1", "2"], ad_ids: null });
		expect(
			routeAdsOf({
				key: "r",
				conditions: [{ key: "$request.ad_group", operator: "icontains", value: "1" }],
			}),
		).toEqual({ key: "r", campaign_ids: null, group_ids: null, ad_ids: null });
	});

	it("marks a result directional while its arms are maturing or in its first week", () => {
		const answer = (share: number) => ({
			results: {
				baseline: { number_of_samples: 120 },
				variant_results: [{ credible_interval: [-0.01, 0.01] }],
				maturity: { arms: [{ share: 1 }, { share }] },
			},
		});
		expect(readingOf(answer(1), 10, false)).toMatchObject({
			directional: false,
			why: [],
			holdout: 120,
		});
		expect(readingOf(answer(0.4), 10, false)).toMatchObject({
			directional: true,
			why: ["maturing"],
		});
		expect(readingOf(answer(1), 10, true).why).toEqual(["first_week"]);
	});
});

// ---------------------------------------------------------------------------
// The match report, through the API.

const BRAND = `https://${HOST}/trail?plv_ag=111&plv_c=11`;

/** The project's page views on its host, which it names as its own (`site_hosts`); and visits landed off the router's pages. */
function siteEvents(): Made[] {
	const made: Made[] = [];
	for (let i = 0; i < 20; i++)
		made.push({
			person: `v${i}`,
			event: "$pageview",
			at: new Date(START + i * HOUR).toISOString(),
			properties: { $current_url: `https://${HOST}/trail`, $host: HOST },
		});
	for (const person of ["x1", "x2"])
		made.push({
			person,
			event: "$feature_flag_called",
			at: new Date(START + DAY).toISOString(),
			properties: {
				$feature_flag: "router-search",
				$feature_flag_reason_code: "url_expanded",
				$current_url: `https://${HOST}/blog/guide?plv_ag=111&plv_c=11`,
			},
		});
	return made;
}

const GROUPS: Json[] = [
	{ platform: "google", campaign_id: "11", ad_group_id: "111", kind: "ad_group", name: "Trail" },
	{ platform: "google", campaign_id: "11", ad_group_id: "112", kind: "ad_group", name: "Road" },
	{ platform: "google", campaign_id: "12", ad_group_id: "121", kind: "asset_group", name: "PMax" },
];
const ASSETS: Json[] = [
	{
		platform: "google",
		campaign_id: "11",
		ad_group_id: "111",
		field: "headline",
		text: "Trail Running Shoes",
		ads: 2,
	},
	{
		platform: "google",
		campaign_id: "11",
		ad_group_id: "111",
		field: "headline",
		text: "Free Returns",
		ads: 1,
	},
	{
		platform: "google",
		campaign_id: "11",
		ad_group_id: "111",
		field: "final_url",
		text: BRAND,
		ads: 2,
	},
	{
		platform: "google",
		campaign_id: "11",
		ad_group_id: "112",
		field: "headline",
		text: "Road Shoes",
		ads: 1,
	},
	// A final URL on an address: never fetched.
	{
		platform: "google",
		campaign_id: "11",
		ad_group_id: "112",
		field: "final_url",
		text: "https://169.254.169.254/latest",
		ads: 1,
	},
	{
		platform: "google",
		campaign_id: "12",
		ad_group_id: "121",
		field: "final_url",
		text: `https://${HOST}/trail`,
		ads: 0,
	},
];
const KEYWORDS: Json[] = [
	{
		platform: "google",
		campaign_id: "11",
		ad_group_id: "111",
		text: "trail running shoes",
		match_type: "PHRASE",
		status: "ENABLED",
		quality_score: 7,
		ad_relevance: "ABOVE_AVERAGE",
		landing_page_experience: "BELOW_AVERAGE",
		expected_ctr: "AVERAGE",
	},
	{
		platform: "google",
		campaign_id: "11",
		ad_group_id: "111",
		text: "waterproof trail shoes",
		match_type: "BROAD",
		status: "ENABLED",
		quality_score: 5,
		ad_relevance: "AVERAGE",
		landing_page_experience: "BELOW_AVERAGE",
		expected_ctr: "AVERAGE",
	},
	{
		platform: "google",
		campaign_id: "11",
		ad_group_id: "111",
		text: "old keyword",
		match_type: "BROAD",
		status: "REMOVED",
		quality_score: 1,
		ad_relevance: "BELOW_AVERAGE",
		landing_page_experience: "BELOW_AVERAGE",
		expected_ctr: "BELOW_AVERAGE",
	},
];
const TERMS: Json[] = [
	{
		platform: "google",
		campaign_id: "11",
		ad_group_id: "111",
		search_term: "waterproof trail shoes",
		clicks: 30,
		impressions: 300,
	},
	{
		platform: "google",
		campaign_id: "12",
		ad_group_id: null,
		search_term: "trail shoes sale",
		clicks: 8,
		impressions: 90,
	},
];
const SPEND: Json[] = [
	{
		platform: "google",
		campaign_id: "11",
		ad_group_id: "111",
		cost: 300,
		clicks: 400,
		impressions: 4000,
		currency: "USD",
	},
	{
		platform: "google",
		campaign_id: "11",
		ad_group_id: "112",
		cost: 40,
		clicks: 150,
		impressions: 500,
		currency: "USD",
	},
	{
		platform: "google",
		campaign_id: "12",
		ad_group_id: "121",
		cost: 20,
		clicks: 10,
		impressions: 400,
		currency: "USD",
	},
];

const PAGE = `<html><head><title>Trail</title></head><body>
	<h1>Trail running shoes</h1><p>Grip for every trail.</p><a class="cta" href="/shop">Shop now</a></body></html>`;

describe.skipIf(!hasDuckDb())("the match report, through the API", () => {
	it("scores each ad group against its page and a slot variant, beside Google's ratings and its visits landed off the router's pages, and keeps its findings", async () => {
		const { engine: duck, done } = madeEngine(siteEvents());
		cleanups.push(done);
		const asked: string[] = [];
		const fetched: Array<{ url: string; agent: string | null }> = [];
		const p = project({ now: new Date(START + 7 * DAY).toISOString() });
		// Its own host, named: the only one a landing page is fetched of.
		void p.flags.changeProjectSettings({ site_hosts: [HOST] }, 0);
		// A slot on the page, its live variant saying the search's words.
		const slotted = await p.flags.experiments({
			op: "create",
			fields: {
				type: "slot",
				name: "Hero",
				feature_flag_key: "slot-hero",
				slot: "hero",
				variants: [
					{ key: "control", rollout_percentage: 50, value: { slot: "hero" } },
					{
						key: "waterproof",
						rollout_percentage: 50,
						value: {
							slot: "hero",
							v: 1,
							schema: "s",
							props: {
								headline: "Waterproof trail running shoes",
								subhead: "Free returns",
								cta: "Shop waterproof shoes",
							},
						},
					},
				],
			},
			by: "admin",
			now: START,
		});
		if (!slotted || "refused" in slotted) throw new Error(JSON.stringify(slotted));
		await p.flags.putSlotCatalogue?.({
			format: 1,
			build_id: "b1",
			release: null,
			slots: [],
			routes: { "/trail": ["hero"] },
			uploaded_at: START,
			uploaded_by: "build",
			forced: [],
		});
		const q = project({
			store: p.flags,
			now: new Date(START + 7 * DAY).toISOString(),
			options: {
				engine: withAdTables(
					duck,
					{
						groups: GROUPS,
						assets: ASSETS,
						keywords: KEYWORDS,
						search_terms: TERMS,
						metrics: SPEND,
					},
					asked,
				),
				cache: new MemoryQueryCache(),
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				ads: adsOf(["groups", "assets", "keywords", "search_terms", "metrics"]),
				seoFetch: async (url, init) => {
					fetched.push({ url, agent: new Headers(init.headers).get("user-agent") });
					return new Response(PAGE, { headers: { "content-type": "text/html" } });
				},
			},
		});
		const got = await q.call("POST", "/v0/ad_accounts/match", { holdout_percentage: 20 });
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		expect(got.body.diagnostic).toContain("never a predicted lift");
		expect(got.body.window).toEqual({ from: "2026-10-12", to: "2026-11-08" });
		// The search terms over the days asked, the campaigns' kept beside.
		expect(asked.find((sql) => sql.includes("search_term"))).toContain("date >= '2026-10-12'");
		const groups = got.body.groups as Json[];
		// By spend: the trail group first.
		expect(groups.map((one) => one.ad_group_id)).toEqual(["111", "112", "121"]);
		const trail = groups[0] as Json;
		expect(trail.page).toMatchObject({
			url: `https://${HOST}/trail`,
			copy: { headline: "Trail running shoes", subhead: "Grip for every trail.", cta: "Shop now" },
		});
		// Fetched once a page, as Googlebot, its ad parameters left off; never the address.
		expect(fetched.map((one) => one.url)).toEqual([`https://${HOST}/trail`]);
		expect(fetched[0]?.agent).toContain("Googlebot");
		const match = trail.match as Json;
		expect(match.score).toBeGreaterThan(0);
		expect((match.unmatched as Json[]).map((one) => one.text)).toEqual(["Free Returns"]);
		expect((match.missing_words as Json[])[0]).toMatchObject({ word: "waterproof" });
		// The slot's live variant, by its props, says what the page does not.
		const variant = (trail.variants as Json[])[0] as Json;
		expect(variant).toMatchObject({ slot: "hero", variant: "waterproof" });
		expect(variant.score as number).toBeGreaterThan(match.score as number);
		// Google's own ratings beside, the removed keyword left out.
		expect(trail.google_ratings).toMatchObject({
			keywords: 2,
			landing_page_experience: { BELOW_AVERAGE: 2 },
			ad_relevance: { ABOVE_AVERAGE: 1, AVERAGE: 1 },
			quality_score_mean: 6,
		});
		// Landed off the router's pages: counted, with what to tell a person.
		expect(trail.url_expanded).toMatchObject({
			calls: 2,
			visitors: 2,
			pages: [{ path: "/blog/guide", calls: 2 }],
		});
		expect((trail.url_expanded as Json).advice).toContain("URL exclusions");
		// The address is refused, not fetched.
		expect((groups[1] as Json).page).toMatchObject({ problem: expect.stringContaining("address") });
		// Performance Max reads its campaign's search terms, and is told to tailor by asset group.
		const pmax = groups[2] as Json;
		expect(pmax.search_terms_read).toBe(1);
		expect((pmax.notes as string[])[0]).toContain("Performance Max");
		expect(pmax.routed_by).toBe("$request.asset_group");
		// Its findings are evidence, kept to be cited, in D1's ids.
		const ids = trail.evidence_ids as string[];
		expect(ids.map((id) => id.split(":")[1])).toEqual(["ad_match", "url_expanded"]);
		for (const id of ids) {
			expect(id).toMatch(/^ev:[a-z_]+:[0-9a-f]{16}$/);
			const kept = await q.call("GET", `/v0/opportunities/evidence/${id}`);
			expect(kept.status, JSON.stringify(kept.body)).toBe(200);
		}
		// Routing units: at a fifth held, four weeks of the trail group's clicks hold 80 and the road
		// group's 30, each too few alone and enough together; PMax's 2 is left alone, directional.
		const routing = got.body.routing as Json;
		expect(routing).toMatchObject({ holdout_percentage: 20, min_holdout_visitors: 100, weeks: 4 });
		const units = routing.units as Json[];
		expect(units.find((one) => one.kind === "campaign")).toMatchObject({
			key: "campaign:google:11",
			members: ["google:111", "google:112"],
			conditions: [
				{ key: "$request.ad_group", value: ["111", "112"] },
				{ key: "$request.campaign", value: "11" },
			],
		});
		expect(units.find((one) => one.key === "google:121")).toMatchObject({
			kind: "alone",
			directional: true,
			conditions: [
				{ key: "$request.asset_group", value: "121" },
				{ key: "$request.campaign", value: "12" },
			],
		});
	});

	it("says the ad tables are not made yet, before reading anything", async () => {
		const p = project({
			now: new Date(START).toISOString(),
			options: { ads: adsOf(["metrics"]), engine: { run: async () => ({ rows: [] }) } },
		});
		const got = await p.call("POST", "/v0/ad_accounts/match", {});
		expect(got.status).toBe(409);
		expect(got.body.detail).toContain("connect an ad account");
	});
});

// ---------------------------------------------------------------------------
// An ad router: its holdout, and its results.

const AD_ROUTES = [
	{
		key: "trail",
		conditions: [
			{ key: "$request.ad_group", value: "111" },
			{ key: "$request.campaign", value: "11" },
		],
		variant: "trail_page",
	},
	{
		key: "road",
		conditions: [
			{ key: "$request.ad_group", value: "221" },
			{ key: "$request.campaign", value: "22" },
		],
		variant: "road_page",
	},
	{
		key: "hill",
		conditions: [
			{ key: "$request.ad_group", value: "222" },
			{ key: "$request.campaign", value: "22" },
		],
		variant: "hill_page",
	},
];

describe("an ad router's holdout", () => {
	it("is a fifth where a route names an ad, a tenth where none does, and what is said where said", async () => {
		const p = project({ now: new Date(START).toISOString() });
		const metrics = [{ type: "funnel", steps: [{ event: "purchase" }] }];
		const ad = await p.call("POST", "/v0/routers", { name: "Ads", routes: AD_ROUTES, metrics });
		expect(ad.body.holdout).toMatchObject({ percentage: 20 });
		const country = await p.call("POST", "/v0/routers", {
			name: "Countries",
			routes: [
				{ key: "de", conditions: [{ key: "$request.country", value: "DE" }], variant: "de" },
			],
			metrics,
		});
		expect(country.body.holdout).toMatchObject({ percentage: 10 });
		const said = await p.call("POST", "/v0/routers", {
			name: "Said",
			routes: AD_ROUTES,
			holdout_percentage: 15,
			metrics,
		});
		expect(said.body.holdout).toMatchObject({ percentage: 15 });
	});
});

/** The router's exposures and buyers, each in a session its ad began, and a later burst. */
function routerEvents(rules: Record<string, string>): Made[] {
	const made: Made[] = [];
	let n = 0;
	const visit = (
		person: string,
		route: string,
		group: string,
		campaign: string,
		variant: string,
		buys: boolean,
	) => {
		n += 1;
		const session = sessionId(n, "2026-11-02");
		const at = START + HOUR + n * 1000;
		const url = `https://${HOST}/trail?plv_ag=${group}&plv_c=${campaign}`;
		made.push({
			person,
			distinct_id: person,
			event: "$pageview",
			at: new Date(at).toISOString(),
			session,
			properties: { $current_url: url, $host: HOST },
		});
		made.push({
			person,
			distinct_id: person,
			event: "$feature_flag_called",
			at: new Date(at).toISOString(),
			session,
			properties: {
				$feature_flag: "router-ads",
				$feature_flag_response: variant,
				$feature_flag_variant: variant,
				$feature_flag_reason_code: "router",
				$feature_flag_rule_id: rules[route],
				$current_url: url,
			},
		});
		if (buys)
			made.push({
				person,
				distinct_id: person,
				event: "purchase",
				at: new Date(at + 60_000).toISOString(),
				session,
				properties: { revenue: 50 },
			});
	};
	for (let i = 0; i < 110; i++) visit(`th${i}`, "trail", "111", "11", "control", i < 11);
	for (let i = 0; i < 400; i++) visit(`tr${i}`, "trail", "111", "11", "trail_page", i < 60);
	for (let i = 0; i < 60; i++) visit(`rh${i}`, "road", "221", "22", "control", i < 3);
	for (let i = 0; i < 100; i++) visit(`rr${i}`, "road", "221", "22", "road_page", i < 8);
	for (let i = 0; i < 50; i++) visit(`hh${i}`, "hill", "222", "22", "control", i < 2);
	for (let i = 0; i < 100; i++) visit(`hr${i}`, "hill", "222", "22", "hill_page", i < 7);
	// After two whole weeks: every held trail visitor buys, which only `weeks=all` reads.
	for (let i = 0; i < 110; i++)
		made.push({
			person: `th${i}`,
			distinct_id: `th${i}`,
			event: "purchase",
			at: new Date(START + 14 * DAY + 6 * HOUR).toISOString(),
		});
	return made;
}

describe.skipIf(!hasDuckDb())("an ad router's results", () => {
	it("reads whole weeks, clusters its small routes by campaign, and joins each arm to its ads' spend", async () => {
		const p = project({ now: new Date(START).toISOString() });
		const made = await p.call("POST", "/v0/routers", {
			name: "Ads",
			feature_flag_key: "router-ads",
			routes: AD_ROUTES,
			metrics: [{ type: "funnel", steps: [{ event: "purchase" }], name: "Purchases" }],
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		const rules = Object.fromEntries(
			(made.body.routes as Json[]).map((one) => [one.key as string, one.rule_id as string]),
		);
		const { engine: duck, done } = madeEngine(routerEvents(rules));
		cleanups.push(done);
		const q = project({
			store: p.flags,
			now: new Date(START).toISOString(),
			options: {
				engine: withAdTables(duck, {
					metrics: [
						{
							platform: "google",
							campaign_id: "11",
							ad_group_id: "111",
							cost: 510,
							clicks: 600,
							impressions: 9000,
							currency: "USD",
						},
						{
							platform: "google",
							campaign_id: "22",
							ad_group_id: "221",
							cost: 80,
							clicks: 200,
							impressions: 3000,
							currency: "USD",
						},
					],
				}),
				cache: new MemoryQueryCache(),
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				ads: adsOf(["metrics"]),
			},
		});
		expect((await q.action(id, "launch")).status).toBe(200);
		q.clock.now = START + 15 * DAY;
		const got = await q.call("GET", `/v0/routers/${id}/results`);
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		expect(got.body.analysis).toMatchObject({
			from: new Date(START).toISOString(),
			to: new Date(START + 14 * DAY).toISOString(),
			whole_weeks: 2,
			weeks: "whole",
		});
		const routes = got.body.routes as Json[];
		const trail = routes.find((one) => one.key === "trail") as Json;
		// The trail route's own: 110 held, read alone; its burst after two weeks not read.
		const trailResults = (trail.answer as Json).results as Json;
		expect(trailResults.baseline).toMatchObject({ number_of_samples: 110 });
		expect(((trailResults.baseline as Json).step_counts as number[])[0]).toBe(11);
		expect(trail.cluster).toBeUndefined();
		// The road and hill routes, 60 and 50 held, read together as their campaign's.
		expect(routes.find((one) => one.key === "road")).toMatchObject({
			cluster: "campaign:22",
			directional: true,
		});
		const clusters = got.body.clusters as Json[];
		expect(clusters).toHaveLength(1);
		const cluster = clusters[0] as Json;
		expect(cluster).toMatchObject({ key: "campaign:22", campaign: "22", routes: ["road", "hill"] });
		const pooled = (cluster.answer as Json).results as Json;
		expect(pooled.baseline).toMatchObject({ number_of_samples: 110 });
		expect(((pooled.variant_results as Json[])[0] as Json).number_of_samples).toBe(200);
		// Each arm beside its ads' spend: the trail route's 510 split 110 to 400 by its sessions.
		const ads = got.body.ads as Json;
		expect(ads).toMatchObject({ from: "2026-11-02", to: "2026-11-15" });
		const trailAds = (ads.routes as Json[]).find((one) => one.key === "trail") as Json;
		const arm = (key: string) => (trailAds.arms as Json[]).find((one) => one.arm === key);
		expect(trailAds.spend).toMatchObject({ cost: 510, clicks: 600 });
		expect(arm("holdout")).toMatchObject({
			sessions: 110,
			conversions: 11,
			revenue: 550,
			cost: 110,
			roas: 5,
		});
		expect(arm("routed")).toMatchObject({
			sessions: 400,
			conversions: 60,
			cost: 400,
			cost_per_conversion: 6.6667,
			roas: 7.5,
		});
		// Read to now, the burst is read.
		const all = await q.call("GET", `/v0/routers/${id}/results?weeks=all`);
		const allTrail = ((all.body.routes as Json[]).find((one) => one.key === "trail") as Json)
			.answer as Json;
		expect((((allTrail.results as Json).baseline as Json).step_counts as number[])[0]).toBe(110);
		expect((await q.call("GET", `/v0/routers/${id}/results?weeks=some`)).status).toBe(400);
	});
});
