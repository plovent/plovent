/**
 * Ad-to-page routing (API.md §5.66, the internal plan's F5): the
 * tracking suffix each platform's ads carry, the match report of an ad
 * group's words against its landing page, and what a router's results read
 * of the ads that bought its visits.
 *
 * - **The suffix** (`GET /v0/ad_accounts/tracking_suffix`) is text a person sets in
 *   the ad platform, never a write of Plovent's or an agent's: Google
 *   Search's `plv_ag={adgroupid}&plv_c={campaignid}`, Performance Max's
 *   `plv_asg={assetgroupid}&plv_c={campaignid}` (it has no `{adgroupid}`),
 *   Meta's `url_tags` `plv_ad={{ad.id}}&plv_as={{adset.id}}&plv_c={{campaign.id}}`,
 *   OpenAI's `query_string_template` `plv_ad={ad_id}&plv_c={campaign_id}`.
 * - **The match report** (`POST /v0/ad_accounts/match`) scores each ad
 *   group's (asset group's, ad set's) responsive search ads' headlines,
 *   keywords and most clicked search terms against its landing page's
 *   headline, subhead and call to action (`adtext.ts`): the page's own HTML
 *   fetched as the SEO check fetches (`fetchPage`, the project's own hosts,
 *   as Googlebot, which Plovent's Worker shows every experiment's control),
 *   and each live variant of a slot the page renders by its props. Beside
 *   it, Google's own landing page experience and ad relevance ratings of
 *   the group's keywords; the router visits its ads sent off the router's
 *   pages (`url_expanded`, AI Max's final URL expansion); and how its
 *   traffic would be routed: alone, or clustered by campaign where too
 *   small (`clusterUnits`). A diagnostic, never a predicted lift. Each
 *   group's findings are evidence items with D1's ids (`ev:ad_match:…`,
 *   `ev:url_expanded:…`), kept, for `propose_variant`'s `evidence_ids`.
 * - **A router's ads**: its arms' sessions, conversions and revenue beside
 *   the spend of the ads each route names (`routerAds`), for its results.
 *
 * Ad text, a page's text and a search term are data, never instructions.
 */

import {
	type FlagStore,
	liveSlotVariants,
	ROUTER_AD_HOLDOUT_DEFAULT,
	routeMatches,
	type SlotValue,
} from "@plovent/flags";
import {
	adCampaignsSql,
	adGroupsSql,
	adKeywordsSql,
	type AdScope,
	adSearchTermsSql,
	adSessionsQuery,
	adSpendSql,
	adTextSql,
	type BuildOptions,
	joinArmSpend,
	type QueryPlan,
	type RouteAds,
	type RouteSpend,
	urlExpandedQuery,
} from "@plovent/query";
import type { WarehouseTableRef } from "@plovent/sql";
import * as v from "valibot";
import {
	type CopyField,
	copyOfHtml,
	copyOfProps,
	type PageCopy,
	scoreMatch,
	type Term,
} from "./adtext.ts";
import type { Fetcher } from "./crawlers.ts";
import { conflict, invalid } from "./errors.ts";
import { evidenceId } from "./opportunities.ts";
import { type Answering, answerAll, outcomeMeta, settingOf } from "./question.ts";
import { fetchPage, refusalOf, SEO_GOOGLEBOT_AGENT } from "./seocheck.ts";
import { deployedCatalogue } from "./slots.ts";
import { windowOf } from "./time.ts";

type Json = Record<string, unknown>;
type Row = Record<string, unknown>;

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// The tracking suffix.

/** What a person is told to set, and where: an instruction, never a write. */
export const SUFFIX_INSTRUCTION =
	"Setting a tracking suffix is a person's: give them the text and where it goes, and never set it yourself. Plovent reads it as `$request.*` on the landing request, and the match report and `ad_performance` attribute visits by it.";

/** Whether Google keeps the suffix on a page AI Max's final URL expansion picked: unverified (§8 q25). */
export const SUFFIX_UNVERIFIED =
	"Unverified: whether Google keeps the Final URL suffix on a page AI Max's final URL expansion picked (the plan's §8 q25, a live test on one campaign). Where it is kept, such a visit is counted as `url_expanded`; where it is not, the visit carries no `plv_*` and is not seen as the ad group's at all.";

export const TRACKING_SUFFIXES = [
	{
		platform: "google",
		campaigns: "search",
		text: "plv_ag={adgroupid}&plv_c={campaignid}",
		where:
			"Google Ads: the Final URL suffix of the account (Admin → Account settings → Tracking) or of each Search campaign (its settings → Campaign URL options); a campaign's overrides the account's",
		routes_by: ["$request.ad_group", "$request.campaign"],
		notes: [
			"`{keyword}` is blank for AI Max for Search: the match report reads the search terms report instead",
		],
	},
	{
		platform: "google",
		campaigns: "performance_max",
		text: "plv_asg={assetgroupid}&plv_c={campaignid}",
		where:
			"Google Ads: each Performance Max campaign's Final URL suffix (its settings → Campaign URL options), overriding an account suffix written for Search",
		routes_by: ["$request.asset_group", "$request.campaign"],
		notes: [
			"Performance Max has no `{adgroupid}`, and `{keyword}` is blank: tailor by asset group or campaign, never by ad",
		],
	},
	{
		platform: "meta",
		campaigns: "all",
		text: "plv_ad={{ad.id}}&plv_as={{adset.id}}&plv_c={{campaign.id}}",
		where:
			"Meta Ads Manager: each ad's URL parameters (the ad → Tracking → URL parameters), the creative's `url_tags`",
		routes_by: ["$request.ad_set", "$request.ad", "$request.campaign"],
		notes: ["Name macros are a snapshot taken at first publish: route by ids, never names"],
	},
	{
		platform: "openai",
		campaigns: "all",
		text: "plv_ad={ad_id}&plv_c={campaign_id}",
		where:
			"OpenAI Ads Manager: `landing_page_configuration.query_string_template` on the ad account, or on a campaign, ad group or ad (the most specific wins per key)",
		routes_by: ["$request.ad", "$request.campaign"],
		notes: [
			"`{ad_group_id}` is named only in OpenAI's help centre, so it is left out until checked: route by ad or campaign",
		],
	},
] as const;

/** `GET /v0/ad_accounts/tracking_suffix`: the suffix of each platform, or of one. */
export function trackingSuffix(url: URL): Json {
	const platform = url.searchParams.get("platform");
	if (platform !== null && !["google", "meta", "openai"].includes(platform))
		throw invalid("invalid_value", "`platform` is `google`, `meta` or `openai`", "platform");
	return {
		instruction: SUFFIX_INSTRUCTION,
		suffixes: TRACKING_SUFFIXES.filter((one) => platform === null || one.platform === platform),
		unverified: [SUFFIX_UNVERIFIED],
	};
}

// ---------------------------------------------------------------------------
// Clustering: what is tested alone, and what together.

/** A routing unit or a route is read alone where its holdout can expect this many visitors. */
export const MIN_HOLDOUT_VISITORS = 100;
/** The analysis a routing unit's traffic is judged over: four whole weeks. */
export const ANALYSIS_WEEKS = 4;

export interface Clusterable {
	key: string;
	campaign: string | null;
	/** Its holdout's visitors, counted or expected. */
	held: number;
}

export interface Cluster {
	key: string;
	/** The campaign its members share; null for `rest`, which spans campaigns. */
	campaign: string | null;
	members: string[];
	held: number;
}

/**
 * Small units clustered, never tested alone: a unit whose holdout holds
 * `MIN_HOLDOUT_VISITORS` stands alone; the rest are pooled by campaign (one
 * campaign shares a budget, bidding and, mostly, a theme), a campaign's pool
 * of two or more that reaches the minimum a cluster (`campaign:<id>`), and
 * what is left, two or more, one `rest`. A unit left alone below it is read
 * as it is, directional. Keyword themes were weighed and not taken: they
 * would pool groups across bids and budgets, and no rule of them is as easy
 * to check.
 */
export function clusterUnits(units: readonly Clusterable[], min = MIN_HOLDOUT_VISITORS): Cluster[] {
	const small = units.filter((one) => one.held < min);
	const byCampaign = new Map<string, Clusterable[]>();
	const rest: Clusterable[] = [];
	for (const one of small) {
		if (one.campaign === null) rest.push(one);
		else byCampaign.set(one.campaign, [...(byCampaign.get(one.campaign) ?? []), one]);
	}
	const clusters: Cluster[] = [];
	const sum = (list: readonly Clusterable[]) => list.reduce((total, one) => total + one.held, 0);
	for (const [campaign, list] of byCampaign) {
		if (list.length >= 2 && sum(list) >= min) {
			clusters.push({
				key: `campaign:${campaign}`,
				campaign,
				members: list.map((one) => one.key),
				held: sum(list),
			});
		} else rest.push(...list);
	}
	if (rest.length >= 2)
		clusters.push({
			key: "rest",
			campaign: null,
			members: rest.map((one) => one.key),
			held: sum(rest),
		});
	return clusters;
}

// ---------------------------------------------------------------------------
// The match report.

export const AdMatchRequest = v.strictObject({
	platform: v.optional(v.picklist(["google", "meta", "openai"])),
	campaign_id: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(100))),
	ad_group_ids: v.optional(
		v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(100))), v.maxLength(20)),
	),
	page: v.optional(
		v.pipe(
			v.string(),
			v.maxLength(2000),
			v.description("The landing page to score against, in place of each group's final URL"),
		),
	),
	date_from: v.optional(v.string()),
	date_to: v.optional(v.string()),
	timezone: v.optional(v.string()),
	groups: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(20))),
	search_terms: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(50))),
	holdout_percentage: v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(50))),
	refresh: v.optional(v.boolean()),
});

/** The groups a report reads unless asked, the search terms a group, and the pages fetched. */
const DEFAULT_GROUPS = 5;
const DEFAULT_SEARCH_TERMS = 20;
const PAGES_FETCHED = 10;

/** What a diagnostic is, said in every answer. */
export const DIAGNOSTIC =
	"A diagnostic, never a predicted lift: it says how many of the ads' words the page's headline, subhead and call to action say, and which it does not. Whether a variant that says them converts better is what the router's holdout measures.";

export interface AdMatchExtras {
	/** The project's ad tables SQL may read, made ones only. */
	tables: () => Promise<WarehouseTableRef[]>;
	flags: FlagStore;
	/** The project's hosts its pages may be fetched from: the SEO check's. */
	hosts: () => Promise<Set<string>>;
	fetch: Fetcher;
}

const num = (value: unknown) => {
	const n = typeof value === "number" ? value : Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};
const str = (value: unknown) =>
	value === null || value === undefined || value === "" ? null : String(value);
const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

function dayIn(ms: number, zone: string): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date(ms));
}

/** The request property a group's kind is routed by. */
const ROUTED_BY: Record<string, string> = {
	ad_group: "$request.ad_group",
	asset_group: "$request.asset_group",
	ad_set: "$request.ad_set",
};

interface Unit {
	platform: string;
	campaign_id: string | null;
	ad_group_id: string;
	kind: string;
	name: string | null;
	channel: string | null;
	cost: number;
	clicks: number;
	currency: string | null;
}

/** Google's ratings of a group's keywords, counted: their `landing_page_experience` and `ad_relevance`. */
function ratingsOf(keywords: readonly Row[]): Json | null {
	const rated = keywords.filter(
		(row) => row.platform === "google" && row.match_type !== "CONTEXT_HINT",
	);
	if (rated.length === 0) return null;
	const count = (field: string) => {
		const out: Record<string, number> = {};
		for (const row of rated) {
			const value = str(row[field]);
			if (value !== null) out[value] = (out[value] ?? 0) + 1;
		}
		return out;
	};
	const scores = rated.map((row) => num(row.quality_score)).filter((n) => n > 0);
	return {
		keywords: rated.length,
		landing_page_experience: count("landing_page_experience"),
		ad_relevance: count("ad_relevance"),
		expected_ctr: count("expected_ctr"),
		quality_score_mean:
			scores.length > 0 ? round(scores.reduce((a, b) => a + b, 0) / scores.length, 2) : null,
		note: "Google's own, per keyword, beside Plovent's: whether its landing page rating reacts to per-visitor variants is unknown",
	};
}

/** A landing URL without its ad's parameters: the page as a visitor no route decides sees it. */
export function landingOf(url: string): string {
	try {
		const page = new URL(url);
		// Read whole before any is deleted: deleting while iterating skips the next.
		const keys = Array.from(page.searchParams.keys());
		for (const key of keys)
			if (/^(?:plv_|utm_|gclid$|gbraid$|wbraid$|fbclid$|oppref$)/u.test(key))
				page.searchParams.delete(key);
		return page.href;
	} catch {
		return url;
	}
}

/** A page's copy as fetched, once a URL, within the report's pages. */
interface Fetched {
	url: string;
	copy: PageCopy | null;
	title?: string | null;
	description?: string | null;
	problem?: string;
}

async function pageCopy(
	url: string,
	hosts: ReadonlySet<string>,
	fetcher: Fetcher,
	budget: { used: number; max: number },
): Promise<Fetched> {
	let page: URL;
	try {
		page = new URL(url);
	} catch {
		return { url, copy: null, problem: "not a URL" };
	}
	const refused = refusalOf(page, hosts);
	if (refused) return { url: page.href, copy: null, problem: refused };
	const fetched = await fetchPage(fetcher, page.href, {
		agent: SEO_GOOGLEBOT_AGENT,
		hosts,
		budget,
	});
	if (fetched.failed || fetched.html === null)
		return {
			url: page.href,
			copy: null,
			problem: fetched.failed?.detail ?? `answered ${fetched.status ?? "nothing"}`,
		};
	if (fetched.status !== null && fetched.status >= 400)
		return { url: page.href, copy: null, problem: `answered ${fetched.status}` };
	const read = copyOfHtml(fetched.html);
	return { url: fetched.final, copy: read.copy, title: read.title, description: read.description };
}

/** A copy's fields' words, scored: the page's or a variant's. */
function scored(terms: readonly Term[], copy: PageCopy) {
	const result = scoreMatch(terms, copy);
	const said = (match: string) =>
		result.terms
			.filter((one) => one.match === match)
			.sort((a, b) => b.weight - a.weight)
			.slice(0, 10)
			.map((one) => ({
				text: one.text,
				source: one.source,
				...(one.unsaid.length > 0 ? { unsaid: one.unsaid } : {}),
			}));
	return {
		score: result.score,
		sources: result.sources,
		matched: said("matched"),
		partial: said("partial"),
		unmatched: said("unmatched"),
		missing_words: result.missing_words,
	};
}

const fieldsOf = (copy: PageCopy): Record<CopyField, string | null> => ({
	headline: copy.headline,
	subhead: copy.subhead,
	cta: copy.cta,
});

/** The match report: see the module's comment. */
export async function adMatchReport(
	body: unknown,
	answering: Answering,
	extras: AdMatchExtras,
): Promise<Json> {
	const parsed = v.safeParse(AdMatchRequest, body ?? {});
	if (!parsed.success) {
		const issue = parsed.issues[0];
		throw invalid("invalid_input", issue.message, v.getDotPath(issue) ?? undefined);
	}
	const input = parsed.output;
	const setting = settingOf({ timezone: input.timezone }, answering);
	const window = windowOf(
		{ from: input.date_from ?? "-28d", to: input.date_to },
		"-28d",
		setting.clock,
	);
	const zone = setting.zone.name;
	const from = dayIn(window.from.getTime(), zone);
	const to = dayIn(window.to.getTime() - 1, zone);
	const days = Math.max(1, Math.round((window.to.getTime() - window.from.getTime()) / DAY_MS));
	const tables = new Map((await extras.tables()).map((table) => [table.name, table.location]));
	if (!tables.has("ad_groups") || !(tables.has("ad_assets") || tables.has("ad_keywords"))) {
		throw conflict(
			"The match report reads the ad tables, which no read has made yet: connect an ad account (`ad_accounts`, a person's) and let its first daily read finish.",
		);
	}
	const scope: AdScope = {
		...(input.platform ? { platform: input.platform } : {}),
		...(input.campaign_id ? { campaign_ids: [input.campaign_id] } : {}),
		...(input.ad_group_ids ? { ad_group_ids: input.ad_group_ids } : {}),
	};
	const raw = async (sql: string | null): Promise<Row[]> =>
		sql === null
			? []
			: ((await answering.engine.run({ sql, reads: [], tables: [], source: "raw" } as QueryPlan))
					.rows as Row[]);
	const at = (name: string) => tables.get(name) ?? null;
	const [groups, campaigns, texts, keywords, terms, spend] = await Promise.all([
		raw(adGroupsSql(at("ad_groups") as string, scope)),
		raw(at("ad_campaigns") && adCampaignsSql(at("ad_campaigns") as string, scope)),
		raw(at("ad_assets") && adTextSql(at("ad_assets") as string, scope)),
		raw(at("ad_keywords") && adKeywordsSql(at("ad_keywords") as string, scope)),
		raw(
			at("ad_search_terms") && adSearchTermsSql(at("ad_search_terms") as string, scope, from, to),
		),
		raw(at("ad_metrics") && adSpendSql(at("ad_metrics") as string, from, to)),
	]);
	// Visits landed off a router's pages, by ad group: a question, metered as one.
	const [outcome] = await answerAll(
		[
			{
				build: (given: BuildOptions) => urlExpandedQuery({ window }, given),
				window,
			},
		],
		input.refresh === undefined ? {} : { refresh: input.refresh },
		setting,
		answering,
	);
	const expanded = (outcome && !outcome.dry ? outcome.answered.result.rows : []) as Row[];
	const channel = new Map(
		campaigns.map((row) => [`${row.platform}:${row.campaign_id}`, str(row.channel)]),
	);
	const spendOf = new Map<string, Row>();
	for (const row of spend) spendOf.set(`${row.platform}:${row.ad_group_id}`, row);
	const units: Unit[] = groups
		.filter((row) => str(row.ad_group_id) !== null && str(row.platform) !== null)
		.map((row) => {
			const key = `${row.platform}:${row.ad_group_id}`;
			const money = spendOf.get(key);
			return {
				platform: String(row.platform),
				campaign_id: str(row.campaign_id),
				ad_group_id: String(row.ad_group_id),
				kind: str(row.kind) ?? "ad_group",
				name: str(row.name),
				channel: channel.get(`${row.platform}:${row.campaign_id}`) ?? null,
				cost: num(money?.cost),
				clicks: num(money?.clicks),
				currency: str(money?.currency),
			};
		})
		.sort(
			(a, b) =>
				b.cost - a.cost ||
				b.clicks - a.clicks ||
				`${a.platform}:${a.ad_group_id}`.localeCompare(`${b.platform}:${b.ad_group_id}`),
		);
	const chosen = units.slice(0, input.groups ?? DEFAULT_GROUPS);
	const omitted =
		units.length > chosen.length
			? [
					{
						reason: "groups",
						detail: `${units.length - chosen.length} more groups, by spend: ask with \`groups\` or \`ad_group_ids\``,
					},
				]
			: [];

	// Each page fetched once, within the report's pages; each slot's live variants read once.
	let hosts: Set<string>;
	try {
		hosts = await extras.hosts();
	} catch {
		hosts = new Set();
	}
	const budget = { used: 0, max: PAGES_FETCHED * 3 };
	const fetched = new Map<string, Promise<Fetched>>();
	const fetchOnce = (asked: string) => {
		const url = landingOf(asked);
		if (!fetched.has(url)) {
			fetched.set(
				url,
				fetched.size >= PAGES_FETCHED
					? Promise.resolve({
							url,
							copy: null,
							problem: `the report fetches ${PAGES_FETCHED} pages at most`,
						})
					: pageCopy(url, hosts, extras.fetch, budget),
			);
		}
		return fetched.get(url) as Promise<Fetched>;
	};
	const [catalogue, listed, { flags }] = await Promise.all([
		deployedCatalogue(extras.flags),
		extras.flags.experiments({ op: "list" }),
		extras.flags.list(),
	]);
	const live = liveSlotVariants(listed.experiments, flags);

	const holdout = input.holdout_percentage ?? ROUTER_AD_HOLDOUT_DEFAULT;
	const evidence: Json[] = [];
	const windowSaid = { from: window.from.toISOString(), to: window.to.toISOString() };
	const results: Json[] = [];
	for (const unit of chosen) {
		const own = (row: Row) =>
			row.platform === unit.platform && str(row.ad_group_id) === unit.ad_group_id;
		const unitTexts = texts.filter(own);
		const unitKeywords = keywords.filter(
			(row) => own(row) && !["REMOVED", "PAUSED"].includes(String(row.status ?? "")),
		);
		// Performance Max's search terms are its campaign's: an asset group reads its campaign's.
		const unitTerms = terms
			.filter(
				(row) =>
					own(row) ||
					(unit.kind === "asset_group" &&
						row.platform === unit.platform &&
						str(row.ad_group_id) === null &&
						str(row.campaign_id) === unit.campaign_id),
			)
			.slice(0, input.search_terms ?? DEFAULT_SEARCH_TERMS);
		const scoredTerms: Term[] = [
			...unitTexts
				.filter((row) => row.field === "headline" || row.field === "primary_text")
				.map((row) => ({
					text: String(row.text),
					source: row.field === "headline" ? ("headline" as const) : ("primary_text" as const),
					weight: 1,
				})),
			...unitKeywords.map((row) => ({
				text: String(row.text),
				source: "keyword" as const,
				weight: 1,
			})),
			...unitTerms.map((row) => ({
				text: String(row.search_term),
				source: "search_term" as const,
				weight: Math.max(num(row.clicks), num(row.impressions) / 100, 0.1),
			})),
		];
		const finals = unitTexts
			.filter((row) => row.field === "final_url")
			.sort((a, b) => num(b.ads) - num(a.ads));
		const landing = input.page ?? str(finals[0]?.text);
		const notes: string[] = [];
		if (unit.kind === "asset_group")
			notes.push(
				"Performance Max: tailor at the asset group or campaign, never per ad; its search terms are its campaign's, as `{keyword}` is blank there",
			);
		if (unit.platform === "google")
			notes.push(
				"Final URL expansion (on by default with AI Max, and in Performance Max) can replace this page with another of the domain: count it in `url_expanded`, and exclude the routed page's siblings or turn expansion off for the campaign",
			);
		if (unit.platform === "openai")
			notes.push(
				"OpenAI's suffix names the ad and campaign: route by `$request.ad` (`ad_ads`' ids) or `$request.campaign`",
			);
		const page = landing === null ? null : await fetchOnce(landing);
		const path = (() => {
			try {
				return landing === null ? null : new URL(landing).pathname;
			} catch {
				return null;
			}
		})();
		const slots =
			path === null
				? []
				: Object.entries(catalogue?.routes ?? {})
						.filter(([route]) => routeMatches(route, path))
						.flatMap(([, keys]) => keys);
		const variants = live
			.filter((one) => slots.includes(one.slot) && one.router !== true)
			.slice(0, 10)
			.map((one) => {
				const read = copyOfProps((one.value as unknown as SlotValue | null)?.props ?? {});
				return {
					slot: one.slot,
					variant: one.variant,
					experiment_id: one.experiment_id,
					copy: fieldsOf(read.copy),
					...(read.unread.length > 0 ? { props_unread: read.unread } : {}),
					...scored(scoredTerms, read.copy),
				};
			});
		const pageScore = page?.copy ? scored(scoredTerms, page.copy) : null;
		const expandedRows = expanded.filter(
			(row) => row.platform === unit.platform && str(row.ad_group_id) === unit.ad_group_id,
		);
		const expandedCalls = expandedRows.reduce((sum, row) => sum + num(row.calls), 0);
		const urlExpanded = {
			calls: expandedCalls,
			visitors: expandedRows.reduce((sum, row) => sum + num(row.visitors), 0),
			pages: expandedRows
				.slice(0, 5)
				.map((row) => ({ path: str(row.path), calls: num(row.calls) })),
			...(expandedCalls > 0
				? {
						advice:
							"Visits tagged by this group's ads landed off the router's pages. In Google Ads, add those pages (or the routed page's siblings) as URL exclusions on the campaign, or turn final URL expansion off for it (turning off text customisation does too); Plovent never changes it.",
					}
				: {}),
		};
		const ratings = ratingsOf(unitKeywords);
		const data = {
			platform: unit.platform,
			campaign_id: unit.campaign_id,
			ad_group_id: unit.ad_group_id,
			kind: unit.kind,
		};
		const items: Json[] = [];
		if (pageScore) {
			const numbers = {
				score: pageScore.score,
				sources: pageScore.sources.map((one) => ({
					source: one.source,
					terms: one.terms,
					coverage: one.coverage,
				})),
				ratings: ratings
					? {
							landing_page_experience: ratings.landing_page_experience,
							ad_relevance: ratings.ad_relevance,
						}
					: null,
			};
			const item = {
				kind: "ad_match" as const,
				page: path,
				window: windowSaid,
				numbers,
				data: {
					...data,
					missing_words: pageScore.missing_words.slice(0, 10).map((one) => one.word),
				},
			};
			items.push({ id: await evidenceId(item), ...item, next: null });
		}
		if (expandedCalls > 0) {
			const item = {
				kind: "url_expanded" as const,
				page: path,
				window: windowSaid,
				numbers: { calls: expandedCalls, visitors: urlExpanded.visitors },
				data: { ...data, landed: urlExpanded.pages.map((one) => one.path) },
			};
			items.push({ id: await evidenceId(item), ...item, next: null });
		}
		evidence.push(...items);
		results.push({
			...data,
			name: unit.name,
			channel: unit.channel,
			spend: { cost: round(unit.cost, 6), clicks: unit.clicks, currency: unit.currency },
			routed_by: ROUTED_BY[unit.kind] ?? "$request.campaign",
			landing_page: landing,
			page:
				page === null
					? null
					: {
							url: page.url,
							...(page.copy
								? { copy: fieldsOf(page.copy), title: page.title, description: page.description }
								: {}),
							...(page.problem ? { problem: page.problem } : {}),
							fetched_as: "googlebot: Plovent's Worker shows it every experiment's control",
						},
			match: pageScore,
			variants,
			google_ratings: ratings,
			search_terms_read: unitTerms.length,
			url_expanded: urlExpanded,
			evidence_ids: items.map((one) => one.id),
			notes,
		});
	}
	// Routing units: each group alone, or clustered by campaign, by the holdout four weeks would give it.
	const expect = (clicks: number) =>
		round(((clicks / days) * 7 * ANALYSIS_WEEKS * holdout) / 100, 1);
	const clusterable = units.map((unit) => ({
		key: `${unit.platform}:${unit.ad_group_id}`,
		campaign: unit.campaign_id === null ? null : `${unit.platform}:${unit.campaign_id}`,
		held: expect(unit.clicks),
	}));
	const clusters = clusterUnits(clusterable);
	const inCluster = new Set(clusters.flatMap((one) => one.members));
	const byKey = new Map(units.map((unit) => [`${unit.platform}:${unit.ad_group_id}`, unit]));
	const conditionsOf = (members: readonly Unit[], campaign: string | null): Json[] => {
		const kinds = new Set(members.map((one) => one.kind));
		const property = kinds.size === 1 ? ROUTED_BY[[...kinds][0] as string] : undefined;
		const ids = members.map((one) => one.ad_group_id);
		return [
			...(property ? [{ key: property, value: ids.length === 1 ? ids[0] : ids }] : []),
			...(campaign !== null
				? [{ key: "$request.campaign", value: campaign.split(":").slice(1).join(":") }]
				: []),
		];
	};
	const routingUnits = [
		...clusterable
			.filter((one) => !inCluster.has(one.key))
			.slice(0, 50)
			.map((one) => {
				const unit = byKey.get(one.key) as Unit;
				return {
					key: one.key,
					kind: "alone",
					members: [one.key],
					expected_holdout_visitors: one.held,
					...(one.held < MIN_HOLDOUT_VISITORS ? { directional: true } : {}),
					conditions: conditionsOf([unit], one.campaign),
				};
			}),
		...clusters.map((cluster) => ({
			key: cluster.key,
			kind: cluster.campaign === null ? "rest" : "campaign",
			members: cluster.members,
			expected_holdout_visitors: round(cluster.held, 1),
			...(cluster.held < MIN_HOLDOUT_VISITORS ? { directional: true } : {}),
			conditions: conditionsOf(
				cluster.members.map((key) => byKey.get(key) as Unit),
				cluster.campaign,
			),
		})),
	];
	await keepEvidence(extras.flags, evidence, answering.now());
	return {
		kind: "ad_match" as const,
		diagnostic: DIAGNOSTIC,
		window: { from, to },
		scoring:
			"Each headline, keyword and search term (by its clicks) covered by the share of its stemmed words the page's headline, subhead and call to action say; a source's coverage weighted, the score their mean out of 10. Words lower-cased, accents off, English function words dropped, a light English suffix stripper.",
		unverified: [SUFFIX_UNVERIFIED],
		groups: results,
		routing: {
			holdout_percentage: holdout,
			min_holdout_visitors: MIN_HOLDOUT_VISITORS,
			weeks: ANALYSIS_WEEKS,
			rule: "A group whose holdout can expect the minimum over four whole weeks (by its clicks) is routed alone; smaller ones are pooled by campaign, and what is left into `rest`: a route each, its `conditions` as written",
			units: routingUnits,
		},
		evidence,
		omitted,
		meta: outcome ? outcomeMeta(outcome, setting.zone) : null,
	};
}

/** Every evidence item answered kept, as an opportunities pack keeps its own (§5.56). */
async function keepEvidence(store: FlagStore, items: readonly Json[], now: number): Promise<void> {
	if (!store.evidence || items.length === 0) return;
	await store.evidence({
		op: "put",
		records: items.map((item) => ({
			id: String(item.id),
			kind: String(item.kind),
			page: (item.page as string | null) ?? null,
			facts: item,
			at: now,
			seen: now,
		})),
	});
}

// ---------------------------------------------------------------------------
// A router's ads.

/** The ads a route's conditions name, where each is `exact`: null where one is not, or none names a kind. */
export function routeAdsOf(route: {
	key: string;
	conditions: ReadonlyArray<{
		key: string;
		operator?: string | null;
		value?: unknown;
		negation?: boolean | null;
	}>;
}): RouteAds {
	const ids = (property: string): string[] | null | false => {
		const found = route.conditions.filter((one) => one.key === property);
		if (found.length === 0) return null;
		const values: string[] = [];
		for (const one of found) {
			if ((one.operator ?? "exact") !== "exact" || one.negation) return false;
			const list = Array.isArray(one.value) ? one.value : [one.value];
			values.push(
				...list.filter((x) => typeof x === "string" || typeof x === "number").map(String),
			);
		}
		return values;
	};
	const campaign = ids("$request.campaign");
	const groups = [ids("$request.ad_group"), ids("$request.asset_group"), ids("$request.ad_set")];
	const ad = ids("$request.ad");
	if (campaign === false || ad === false || groups.some((one) => one === false))
		return { key: route.key, campaign_ids: null, group_ids: null, ad_ids: null };
	const named = groups.filter((one): one is string[] => Array.isArray(one));
	return {
		key: route.key,
		campaign_ids: campaign as string[] | null,
		group_ids: named.length === 0 ? null : named.flat(),
		ad_ids: ad as string[] | null,
	};
}

export interface RouterAds {
	/** The router's arms beside the spend of each route's ads, over the window; null where no ad is read. */
	arms(
		flag: string,
		window: { from: number; to: number },
		routes: readonly RouteAds[],
		zone: string,
		goal: string | null,
	): Promise<{ from: string; to: string; routes: RouteSpend[] } | null>;
}

/** What a router's results read of its ads: `adSessionsQuery` by arm, metered as a question, and `ad_metrics`' spend. */
export function routerAds(
	answering: Answering,
	tables: () => Promise<WarehouseTableRef[]>,
): RouterAds {
	return {
		async arms(flag, span, routes, zone, goal) {
			const window = { from: new Date(span.from), to: new Date(span.to) };
			const setting = settingOf({ timezone: zone }, answering);
			const [outcome] = await answerAll(
				[
					{
						build: (given: BuildOptions) =>
							adSessionsQuery(
								{ window, goal: goal ? { event: goal } : null, router: { flag } },
								given,
							),
						window,
					},
				],
				{},
				setting,
				answering,
			);
			if (!outcome || outcome.dry) return null;
			const from = dayIn(span.from, zone);
			const to = dayIn(span.to - 1, zone);
			const location = (await tables().catch(() => [])).find(
				(one) => one.name === "ad_metrics",
			)?.location;
			const spend = location
				? ((
						await answering.engine.run({
							sql: adSpendSql(location, from, to),
							reads: [],
							tables: [],
							source: "raw",
						} as QueryPlan)
					).rows as Row[])
				: null;
			return {
				from,
				to,
				routes: joinArmSpend(outcome.answered.result.rows as Row[], spend, routes),
			};
		},
	};
}
