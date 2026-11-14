/**
 * The channel type, through DuckDB, held to PostHog's cases in
 * `posthog/hogql/database/schema/test/test_channel_type.py` at 6e7cc9f. Each
 * case's inputs are what a session gives: the first page's UTM tags, its
 * referring domain, and whether it had a gclid or fbclid, empty values
 * dropped.
 */

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
	CHANNEL_TYPES,
	type ChannelCondition,
	channelStages,
	customChannelSql,
	defaultChannelType,
} from "./channels.ts";
import { checkDialect, DIALECTS, literal } from "./dialect.ts";
import { datafusion, duckRows, hasUv } from "./engines.fixture.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

interface Given {
	source?: string;
	medium?: string;
	campaign?: string;
	referrer?: string;
	gclid?: boolean;
	fbclid?: boolean;
	gad?: string;
}

const text = (value: string | undefined) =>
	value === undefined ? "CAST(NULL AS VARCHAR)" : literal(value);
const flag = (value: boolean | undefined) => (value ? "TRUE" : "FALSE");

/** Each case a row of its own, through the three stages, in its order. */
function sqlOf(cases: Given[], dialect = DIALECTS.duckdb, from = ""): string {
	const rows = cases
		.map(
			(given, i) =>
				`SELECT ${i} AS i, ${text(given.source)} AS s, ${text(given.medium)} AS m, ${text(given.campaign)} AS c, ${text(given.referrer)} AS r, ${flag(given.gclid)} AS g, ${flag(given.fbclid)} AS f, ${text(given.gad)} AS a${from}`,
		)
		.join(" UNION ALL ");
	const [normal, kinds, channel] = channelStages(
		{
			source: "s",
			medium: "m",
			campaign: "c",
			referring_domain: "r",
			has_gclid: "g",
			has_fbclid: "f",
			gad_source: "a",
		},
		dialect,
	);
	return `WITH given AS (${rows}),
one AS (SELECT i, ${(normal as string[]).join(", ")} FROM given),
two AS (SELECT *, ${(kinds as string[]).join(", ")} FROM one)
SELECT i, ${(channel as string[]).join(", ")} FROM two ORDER BY i`;
}

function channels(cases: Given[]): string[] {
	const out = execFileSync("duckdb", ["-json"], {
		input: `${sqlOf(cases)};`,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	return (JSON.parse(out) as Array<{ channel_type: string }>).map((row) => row.channel_type);
}

const CASES: Array<[string, Given, string]> = [
	["test_direct", { referrer: "$direct" }, "Direct"],
	[
		"test_direct_empty_string",
		{ referrer: "$direct", source: "", medium: "", campaign: "", gad: "" },
		"Direct",
	],
	[
		"test_direct_null_string",
		{ referrer: "$direct", source: "null", medium: "null", campaign: "null", gad: "null" },
		"Direct",
	],
	["test_cross_network", { referrer: "$direct", campaign: "cross-network" }, "Cross Network"],
	["test_paid_shopping_domain", { referrer: "www.ebay.co.uk", medium: "ppc" }, "Paid Shopping"],
	["test_paid_shopping_source", { source: "ebay", medium: "ppc" }, "Paid Shopping"],
	["test_paid_shopping_campaign", { campaign: "shopping", medium: "ppc" }, "Paid Shopping"],
	["test_paid_search", { referrer: "www.google.co.uk", gclid: true }, "Paid Search"],
	["test_paid_search_source", { source: "yahoo", medium: "ppc" }, "Paid Search"],
	["test_paid_video", { referrer: "youtube.com", medium: "cpc" }, "Paid Video"],
	["test_paid_video_source", { source: "youtube.com", medium: "cpc" }, "Paid Video"],
	["test_organic_video", { referrer: "youtube.com" }, "Organic Video"],
	["test_ai, a stripped referrer", { referrer: "$direct", source: "chatgpt" }, "AI"],
	["test_ai, chatgpt.com", { referrer: "chatgpt.com" }, "AI"],
	["test_ai, claude.ai", { referrer: "claude.ai" }, "AI"],
	["test_ai, perplexity.ai", { referrer: "perplexity.ai" }, "AI"],
	[
		"test_direct_with_red_herring_utm_tags_is_direct",
		{ referrer: "$direct", source: "what", medium: "who", campaign: "slim shady" },
		"Direct",
	],
	["test_no_info_is_unknown", {}, "Unknown"],
	["test_unknown_domain_is_referral", { referrer: "some-unknown-domain.example.com" }, "Referral"],
	[
		"test_doesnt_fail_on_numbers",
		{ referrer: "example.com", source: "123", medium: "123", campaign: "123" },
		"Referral",
	],
	["test_empty_session", {}, "Unknown"],
	["test_empty_string_session", { source: "", medium: "", campaign: "", gad: "" }, "Unknown"],
	[
		"test_yahoo_search_for_shoes",
		{
			source: "bing",
			medium: "cpc",
			campaign: "Bing购物_GB_ROI_31148户外运动_兜底_通投_CHERIE_0812",
			referrer: "uk.search.yahoo.com",
		},
		"Paid Search",
	],
	[
		"test_chrome_google_search_for_shoes",
		{ referrer: "$direct", gad: "1", gclid: true },
		"Paid Search",
	],
	[
		"test_firefox_google_search_for_shoes",
		{
			source: "google",
			medium: "pmax",
			campaign: "PMax // UK // Lifestyle Shoes",
			referrer: "$direct",
			gad: "1",
		},
		"Paid Search",
	],
	[
		"test_daily_mail_ad_click",
		{ referrer: "2bb5cd7f10ba63d8b55ecfac1a3948db.safeframe.googlesyndication.com", gclid: true },
		"Paid Unknown",
	],
	["test_google_organic", { referrer: "www.google.com" }, "Organic Search"],
	["test_youtube_organic", { referrer: "www.youtube.com" }, "Organic Video"],
	["test_youtube_sidebar_ad", { referrer: "www.youtube.com", gclid: true }, "Paid Video"],
	[
		"test_facebook_sidebar_ad",
		{
			source: "facebook",
			medium: "cpc",
			campaign: "120201466136570051",
			referrer: "l.facebook.com",
			fbclid: true,
		},
		"Paid Social",
	],
	[
		"test_facebook_feed_ad",
		{
			source: "facebook",
			medium: "paid",
			campaign: "UK_EN_TOF_Purchase_BAU_ABO_NoScale_19.05.23",
			referrer: "l.facebook.com",
			fbclid: true,
		},
		"Paid Social",
	],
	[
		"test_facebook_feed_organic_link",
		{ referrer: "l.facebook.com", fbclid: true },
		"Organic Social",
	],
	[
		"test_bing_ad_click, chrome",
		{
			source: "bing",
			medium: "cpc",
			campaign:
				"BNG:MRP:EU:GB:LO:ENG:SEAU:PLA:SLR:MXO:NEW:MN:BRUNELLO-CUCINELLI:LV0:LV1:LV2:XXX:14:EMPTY:",
			referrer: "www.bing.com",
		},
		"Paid Search",
	],
	[
		"test_bing_ad_click, firefox",
		{ source: "bing", medium: "cpc", campaign: "8 - Shopping - Clothing", referrer: "$direct" },
		"Paid Search",
	],
	["test_bing_organic_click", { referrer: "www.bing.com" }, "Organic Search"],
	["test_duckduckgo_organic_click", { referrer: "duckduckgo.com" }, "Organic Search"],
	[
		"test_duckduckgo_paid_click",
		{
			source: "bing",
			medium: "cpc",
			campaign: "0725_WJJ_UK_KW_web-app-purchase-offline|web-purchase-offline_UK高花费词9533",
			referrer: "duckduckgo.com",
		},
		"Paid Search",
	],
	["test_fbclid_only", { referrer: "$direct", fbclid: true }, "Organic Social"],
	[
		"test_zendesk_ticket_14945",
		{ source: "Facebook", medium: "Paid", campaign: "Foo", gad: "" },
		"Paid Social",
	],
	[
		"test_zendesk_ticket_14945, email",
		{ source: "substack", medium: "email", referrer: "bing.com" },
		"Email",
	],
	[
		"test_zendesk_ticket_14945, affiliate",
		{ source: "Foo", medium: "affiliate", referrer: "bing.com" },
		"Affiliate",
	],
	[
		"test_zendesk_ticket_14945, partnership",
		{ source: "Foo", medium: "partnership", referrer: "foo.com" },
		"Affiliate",
	],
	[
		"test_hacker_news, the referrer",
		{
			source: "",
			medium: "in-product",
			campaign: "empty-state-docs-link",
			referrer: "news.ycombinator.com",
			gad: "",
		},
		"Organic Social",
	],
	[
		"test_hacker_news, the source",
		{
			source: "news.ycombinator.com",
			medium: "in-product",
			campaign: "empty-state-docs-link",
			referrer: "$direct",
			gad: "",
		},
		"Organic Social",
	],
	[
		"test_google_plus, the source",
		{ source: "plus.google.com", referrer: "$direct" },
		"Organic Social",
	],
	["test_google_plus, the referrer", { referrer: "plus.google.com" }, "Organic Social"],
	["test_gmail_app", { referrer: "com.google.android.gm" }, "Email"],
];

describe("the channel type", () => {
	it("is SQL Basin SQL runs, of a size it takes", () => {
		const sql = sqlOf(
			[{ referrer: "www.google.co.uk", gclid: true }],
			DIALECTS.r2sql,
			" FROM events",
		);
		expect(checkDialect(sql)).toEqual([]);
		expect(sql.length).toBeLessThan(100_000);
	});

	it("names only PostHog's channels, and Display", () => {
		const named = new Set<string>([...CHANNEL_TYPES, "Display"]);
		for (const [, , channel] of CASES) expect(named.has(channel)).toBe(true);
	});

	it.skipIf(!hasDuckDb())("is PostHog's, case by case", () => {
		const got = channels(CASES.map(([, given]) => given));
		expect(Object.fromEntries(CASES.map(([name], i) => [name, got[i]]))).toEqual(
			Object.fromEntries(CASES.map(([name, , channel]) => [name, channel])),
		);
	});
});

/** A case as `defaultChannelType` takes it. */
const givenOf = (given: Given) => ({
	source: given.source ?? null,
	medium: given.medium ?? null,
	campaign: given.campaign ?? null,
	referring_domain: given.referrer ?? null,
	has_gclid: given.gclid === true,
	has_fbclid: given.fbclid === true,
	gad_source: given.gad ?? null,
});

describe("the channel type as values (`defaultChannelType`)", () => {
	it("is PostHog's, case by case", () => {
		expect(
			Object.fromEntries(CASES.map(([name, given]) => [name, defaultChannelType(givenOf(given))])),
		).toEqual(Object.fromEntries(CASES.map(([name, , channel]) => [name, channel])));
	});

	/**
	 * Every combination of a spread of each input, through both: the SQL is
	 * the one held to PostHog's cases, so the two are one classification.
	 * Sources and referrers reach each kind as given, cut at two labels and
	 * at three, and none; mediums each type, paid and not.
	 */
	it.skipIf(!hasDuckDb())(
		"gives what the SQL gives, for every combination of a spread of inputs",
		() => {
			const sources = [undefined, "", "null", "Google", "facebook", "news.ycombinator.com", "what"];
			const mediums = [undefined, "cpc", "Paid-social", "email", "banner", "push", "who"];
			const campaigns = [undefined, "Cross-Network", "shop_now", "video-q4"];
			const referrers = [
				undefined,
				"$direct",
				"www.google.co.uk",
				"uk.search.yahoo.com",
				"m.youtube.com",
				"chatgpt.com",
				"example.com",
				"com.google.android.gm",
			];
			const flags: Array<Pick<Given, "gclid" | "fbclid" | "gad">> = [
				{},
				{ gclid: true },
				{ fbclid: true },
				{ gad: "1" },
				{ gad: "2", fbclid: true },
			];
			const cases: Given[] = [];
			for (const source of sources)
				for (const medium of mediums)
					for (const campaign of campaigns)
						for (const referrer of referrers)
							for (const more of flags) {
								cases.push({
									...(source === undefined ? {} : { source }),
									...(medium === undefined ? {} : { medium }),
									...(campaign === undefined ? {} : { campaign }),
									...(referrer === undefined ? {} : { referrer }),
									...more,
								});
							}
			const sql = channels(cases);
			const values = cases.map((given) => defaultChannelType(givenOf(given)));
			const differing = cases.filter((_, i) => sql[i] !== values[i]);
			expect(differing).toEqual([]);
			// The spread reaches most of the types, so agreeing is no accident of a few.
			expect(new Set(values).size).toBeGreaterThan(14);
		},
	);
});

/**
 * A project's own rules, operator by operator, in both engines: a missing
 * value fails a positive operator and passes a negative one, as PostHog's
 * `ifNull`s have it, a list holds for any of its values and its negation
 * for none, text matches literally, and `.` matches a line break.
 */
describe.skipIf(!hasDuckDb() || !hasUv())("a project's own rules' operators", () => {
	const xs = ["Alpha", "beta", null, "x%y", "one\ntwo"];
	const CONDITIONS: Array<[ChannelCondition["op"], ChannelCondition["value"], boolean[]]> = [
		["exact", "Alpha", [true, false, false, false, false]],
		["exact", ["Alpha", "beta"], [true, true, false, false, false]],
		["is_not", "Alpha", [false, true, true, true, true]],
		["is_not", ["Alpha", "beta"], [false, false, true, true, true]],
		["is_set", null, [true, true, false, true, true]],
		["is_not_set", null, [false, false, true, false, false]],
		["icontains", "ALP", [true, false, false, false, false]],
		["icontains", "%", [false, false, false, true, false]],
		["icontains", ["alp", "ET"], [true, true, false, false, false]],
		["not_icontains", ["alp", "bet"], [false, false, true, true, true]],
		["regex", "^one.two$", [false, false, false, false, true]],
		["regex", ["^A", "^b"], [true, true, false, false, false]],
		["not_regex", ["^A", "^b"], [false, false, true, true, true]],
	];
	const rows = xs
		.map((x, i) => `SELECT ${i} AS i, ${x === null ? "CAST(NULL AS VARCHAR)" : literal(x)} AS x`)
		.join(" UNION ALL ");
	const sqlOfCondition = (
		op: ChannelCondition["op"],
		value: ChannelCondition["value"],
		dialect = DIALECTS.duckdb,
	) => {
		const hit = customChannelSql(
			{
				rules: [{ channel_type: "hit", combiner: "AND", items: [{ key: "url", op, value }] }],
				fields: {
					utm_source: "x",
					utm_medium: "x",
					utm_campaign: "x",
					referring_domain: "x",
					url: "x",
					hostname: "x",
					pathname: "x",
				},
			},
			dialect,
		);
		return `SELECT i, coalesce(${hit}, 'miss') AS got FROM (${rows}) t ORDER BY i`;
	};

	it("holds in DuckDB and DataFusion alike", () => {
		for (const [op, value, expected] of CONDITIONS) {
			const want = expected.map((hit) => (hit ? "hit" : "miss"));
			const named = `${op} ${JSON.stringify(value)}`;
			const duck = duckRows(sqlOfCondition(op, value));
			expect(
				duck.map((row) => row.got),
				named,
			).toEqual(want);
			const fusion = datafusion(sqlOfCondition(op, value, DIALECTS.r2sql));
			expect(
				fusion.map((row) => row.got),
				named,
			).toEqual(want);
		}
	});

	it("leaves out a condition with no value, as PostHog does", () => {
		const sql = sqlOfCondition("exact", []);
		expect(duckRows(sql).map((row) => row.got)).toEqual(xs.map(() => "hit"));
	});
});
