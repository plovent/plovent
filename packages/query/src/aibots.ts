/**
 * AI bots, and the visits their assistants send back (API.md §5.49): who
 * reads a site on an AI company's behalf, as Cloudflare names the bots that
 * ask its zone for pages, and who comes to the site from one of that
 * company's assistants, as the site's own events say.
 *
 * Two catalogs join the two:
 * - **`AI_SOURCES`**, each source key PostHog's channel table types `AI`
 *   (`channel-definitions.json`, copied byte for byte and left so), with
 *   the company behind it. A session is sent back by an assistant where its
 *   first view's `utm_source`, else its referring domain, is one of those
 *   keys, looked up as the channel type looks sources up (`sourceKeySql`):
 *   `utm_source=chatgpt.com`, which ChatGPT adds to its links, or a referrer
 *   of `www.perplexity.ai`. That is the AI channel type's own test, whatever
 *   the project's own channel rules rename.
 * - **`AI_BOTS`**, the user agents of AI companies' verified bots, each with
 *   its company and what it reads for: an assistant fetching a page a person
 *   asked about (`assistant`), an AI search index (`search`), or a model's
 *   training data (`training`).
 *
 * A bot's purpose is Cloudflare's own where its verified bot category says
 * one (`purposeOf`): the categories before 2026-07-01, `AI Assistant`, `AI
 * Search` and `AI Crawler`, and the behaviours after, `Agent`, `Search` and
 * `Training`. The catalog's purpose stands in where the category says none.
 * A request is an AI bot's where its category is one of the AI ones, or its
 * user agent is in the catalog: `Search` alone is every search engine's
 * (Googlebot's, Bingbot's), whose visits come back as Organic Search, so a
 * bot it names counts only where the catalog knows it.
 *
 * Crawlers run no JavaScript, so a site's own capture never sees them:
 * their side is Cloudflare's alone. An assistant's visit sent back runs the
 * site's pages like any other, and is the site's.
 */

import { sourceKeySql, sourcesOfType } from "./channels.ts";
import { literal } from "./dialect.ts";
import {
	type Built,
	built,
	overridesCte,
	overridesSince,
	PERSON,
	personJoins,
	personsNowCte,
	sideScans,
	someone,
	unique,
	weight,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { quantizeWindow } from "./catalog.ts";
import {
	CohortJoins,
	filterColumns,
	type FilterNode,
	filterProperties,
	filterSql,
	type RowContext,
} from "./filters.ts";
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import { sessionIdSql, sessionsCtes, sessionsWindow } from "./sessions.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";
import { firstWeight } from "./web.ts";

/** What an AI bot reads a page for. */
export type AiPurpose = "assistant" | "search" | "training";

export const AI_PURPOSES: readonly AiPurpose[] = ["assistant", "search", "training"];

/** The company behind an assistant that sends visits, and the assistant's name. */
export interface AiSource {
	operator: string;
	product: string;
}

/**
 * The company and assistant behind each of the channel table's `AI` source
 * keys. `aibots.test.ts` holds it to the table: every key named, and no
 * other, so a table copied anew from PostHog with a key more fails there.
 */
export const AI_SOURCES: Readonly<Record<string, AiSource>> = {
	"andisearch.com": { operator: "Andi", product: "Andi" },
	"ernie.baidu.com": { operator: "Baidu", product: "ERNIE Bot" },
	"yiyan.baidu.com": { operator: "Baidu", product: "ERNIE Bot" },
	"chatglm.cn": { operator: "Zhipu AI", product: "ChatGLM" },
	chatgpt: { operator: "OpenAI", product: "ChatGPT" },
	"chatgpt.com": { operator: "OpenAI", product: "ChatGPT" },
	"chat.openai.com": { operator: "OpenAI", product: "ChatGPT" },
	claude: { operator: "Anthropic", product: "Claude" },
	"claude.ai": { operator: "Anthropic", product: "Claude" },
	"copilot.cloud.microsoft": { operator: "Microsoft", product: "Copilot" },
	copilot: { operator: "Microsoft", product: "Copilot" },
	"copilot.microsoft.com": { operator: "Microsoft", product: "Copilot" },
	deepseek: { operator: "DeepSeek", product: "DeepSeek" },
	"chat.deepseek.com": { operator: "DeepSeek", product: "DeepSeek" },
	"deepseek.com": { operator: "DeepSeek", product: "DeepSeek" },
	"doubao.com": { operator: "ByteDance", product: "Doubao" },
	"duck.ai": { operator: "DuckDuckGo", product: "Duck.ai" },
	"chat.felo.ai": { operator: "Felo", product: "Felo" },
	"felo.ai": { operator: "Felo", product: "Felo" },
	gemini: { operator: "Google", product: "Gemini" },
	"gemini.google.com": { operator: "Google", product: "Gemini" },
	"chat.genspark.ai": { operator: "Genspark", product: "Genspark" },
	"genspark.ai": { operator: "Genspark", product: "Genspark" },
	"giga.chat": { operator: "Sber", product: "GigaChat" },
	grok: { operator: "xAI", product: "Grok" },
	"grok.com": { operator: "xAI", product: "Grok" },
	"iask.ai": { operator: "iAsk", product: "iAsk" },
	"kimi.com": { operator: "Moonshot AI", product: "Kimi" },
	"komo.ai": { operator: "Komo", product: "Komo" },
	"manus.im": { operator: "Manus", product: "Manus" },
	"meta.ai": { operator: "Meta", product: "Meta AI" },
	"chat.mistral.ai": { operator: "Mistral AI", product: "Le Chat" },
	"ai.perplexity.app": { operator: "Perplexity", product: "Perplexity" },
	"perplexity.ai": { operator: "Perplexity", product: "Perplexity" },
	"phind.com": { operator: "Phind", product: "Phind" },
	"hey.pi.ai": { operator: "Inflection AI", product: "Pi" },
	"poe.com": { operator: "Quora", product: "Poe" },
	"lumo.proton.me": { operator: "Proton", product: "Lumo" },
	"chat.qwen.ai": { operator: "Alibaba", product: "Qwen" },
	"sarvam.ai": { operator: "Sarvam AI", product: "Sarvam" },
	"t3.chat": { operator: "T3", product: "T3 Chat" },
	"hunyuan.tencent.com": { operator: "Tencent", product: "Hunyuan" },
	"yuanbao.tencent.com": { operator: "Tencent", product: "Yuanbao" },
	"venice.ai": { operator: "Venice", product: "Venice" },
	"xinghuo.xfyun.cn": { operator: "iFlytek", product: "Spark" },
	"you.com": { operator: "You.com", product: "You.com" },
};

/** An AI company's bot, as its user agent names it. */
export interface AiBot {
	/** What its user agent holds, in any case: `GPTBot`. */
	token: string;
	name: string;
	operator: string;
	/** What it reads for, where Cloudflare's category says nothing of it. */
	purpose: AiPurpose;
}

/**
 * AI companies' bots, from their own documentation of their user agents.
 * A longer token comes before one it holds, so `ChatGPT-User` is not taken
 * for anything shorter. Search engines' own crawlers are not here.
 */
export const AI_BOTS: readonly AiBot[] = [
	{ token: "ChatGPT-User", name: "ChatGPT-User", operator: "OpenAI", purpose: "assistant" },
	{ token: "OAI-SearchBot", name: "OAI-SearchBot", operator: "OpenAI", purpose: "search" },
	{ token: "GPTBot", name: "GPTBot", operator: "OpenAI", purpose: "training" },
	{ token: "Claude-User", name: "Claude-User", operator: "Anthropic", purpose: "assistant" },
	{ token: "Claude-SearchBot", name: "Claude-SearchBot", operator: "Anthropic", purpose: "search" },
	{ token: "ClaudeBot", name: "ClaudeBot", operator: "Anthropic", purpose: "training" },
	{ token: "anthropic-ai", name: "anthropic-ai", operator: "Anthropic", purpose: "training" },
	{
		token: "Perplexity-User",
		name: "Perplexity-User",
		operator: "Perplexity",
		purpose: "assistant",
	},
	{ token: "PerplexityBot", name: "PerplexityBot", operator: "Perplexity", purpose: "search" },
	{
		token: "Gemini-Deep-Research",
		name: "Gemini-Deep-Research",
		operator: "Google",
		purpose: "assistant",
	},
	{
		token: "Google-CloudVertexBot",
		name: "Google-CloudVertexBot",
		operator: "Google",
		purpose: "search",
	},
	{
		token: "meta-externalfetcher",
		name: "Meta-ExternalFetcher",
		operator: "Meta",
		purpose: "assistant",
	},
	{
		token: "meta-externalagent",
		name: "Meta-ExternalAgent",
		operator: "Meta",
		purpose: "training",
	},
	{ token: "FacebookBot", name: "FacebookBot", operator: "Meta", purpose: "training" },
	{ token: "MistralAI-User", name: "MistralAI-User", operator: "Mistral AI", purpose: "assistant" },
	{ token: "DuckAssistBot", name: "DuckAssistBot", operator: "DuckDuckGo", purpose: "assistant" },
	{
		token: "cohere-training-data-crawler",
		name: "cohere-training-data-crawler",
		operator: "Cohere",
		purpose: "training",
	},
	{ token: "cohere-ai", name: "cohere-ai", operator: "Cohere", purpose: "assistant" },
	{ token: "Bytespider", name: "Bytespider", operator: "ByteDance", purpose: "training" },
	{ token: "Amazonbot", name: "Amazonbot", operator: "Amazon", purpose: "training" },
	{ token: "CCBot", name: "CCBot", operator: "Common Crawl", purpose: "training" },
	{ token: "YouBot", name: "YouBot", operator: "You.com", purpose: "search" },
	{ token: "AI2Bot", name: "AI2Bot", operator: "Ai2", purpose: "training" },
	{ token: "Diffbot", name: "Diffbot", operator: "Diffbot", purpose: "training" },
];

/** The catalog's bot a user agent is, or null. */
export function botOf(userAgent: string | null | undefined): AiBot | null {
	if (!userAgent) return null;
	const agent = userAgent.toLowerCase();
	return AI_BOTS.find((bot) => agent.includes(bot.token.toLowerCase())) ?? null;
}

/** A category as compared: lower case, letters and digits alone, so `AI Crawler` is `aicrawler`. */
const folded = (category: string) => category.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Cloudflare's verified bot categories that say what an AI bot reads for:
 * the legacy three (still answered, and still in WAF rules), and the
 * behaviours of 2026-07-01 (developers.cloudflare.com/bots/reference/
 * verified-bot-categories, read 2026-11-04). `AI Search` became the
 * `Search` behaviour there. All but `search` name only AI bots.
 */
const CATEGORY_PURPOSES: Readonly<Record<string, AiPurpose>> = {
	aiassistant: "assistant",
	aisearch: "search",
	aicrawler: "training",
	agent: "assistant",
	training: "training",
	search: "search",
};

/** The categories that name AI bots alone: a bot in one counts though the catalog lacks it. */
const AI_ONLY = new Set(["aiassistant", "aisearch", "aicrawler", "agent", "training"]);

/** What a category says a bot reads for, or null where it says nothing of AI. */
export function purposeOf(category: string | null | undefined): AiPurpose | null {
	return category ? (CATEGORY_PURPOSES[folded(category)] ?? null) : null;
}

/** A request's bot, as the report counts it. */
export interface AiBotSeen {
	name: string;
	operator: string;
	purpose: AiPurpose;
}

/**
 * The name a verified bot's user agent gives itself, where the catalog
 * lacks it: the product after `compatible;`, as most bots write it
 * (`Mozilla/5.0 (compatible; Foo-Bot/1.0; +https://…)`), else its first.
 */
export function nameInUserAgent(userAgent: string): string {
	const compatible = /compatible;\s*([^/;)]+)/i.exec(userAgent)?.[1]?.trim();
	if (compatible) return compatible;
	const first = /^([^/\s;()]+)/.exec(userAgent.trim())?.[1];
	return first && first !== "Mozilla" ? first : "unnamed";
}

/**
 * An AI bot's request, or null where it is none: by its verified bot
 * category and its user agent (above). One the catalog lacks is its own
 * company, `Other`, named as its user agent names itself.
 */
export function aiBotOf(category: string | null | undefined, userAgent: string): AiBotSeen | null {
	const bot = botOf(userAgent);
	const said = purposeOf(category);
	const only = category ? AI_ONLY.has(folded(category)) : false;
	if (!bot && !only) return null;
	const purpose = said ?? bot?.purpose;
	if (!purpose) return null;
	return bot
		? { name: bot.name, operator: bot.operator, purpose }
		: { name: nameInUserAgent(userAgent), operator: "Other", purpose };
}

// ---------------------------------------------------------------------------
// The visits sent back: the site's own sessions.

export interface AiReferralsQuery {
	window: TimeWindow;
	/** Event, person, cohort and session filters, as the web overview's. */
	filters?: FilterNode;
	person_properties?: "at_event" | "current";
	/**
	 * `page`: the sessions an assistant sent, by the host and path of their
	 * first view, the 500 most sent first (`readAiReferralPages`), for AI
	 * visibility's cited pages (API.md §5.72). By source unless set.
	 */
	by?: "source" | "page";
}

/** The most pages `by: "page"` answers. */
export const AI_REFERRAL_PAGES = 500;

/** The AI source keys, in the table's order. */
export const AI_SOURCE_KEYS: readonly string[] = sourcesOfType("AI");

/**
 * The sessions begun in the window, by the AI source that sent each, null
 * for the rest, as the web overview counts sessions: each credited to the
 * window by its first event, its page and screen views those that pass the
 * filters, its visitors each once. One row a source, and one for the rest;
 * `readAiReferrals` reads them.
 */
export function aiReferralsQuery(input: AiReferralsQuery, given: BuildOptions): QueryPlan {
	const query: AiReferralsQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b: Built = built(given);
	const { catalog, dialect, lag } = b;
	const current =
		query.person_properties === "current" &&
		filterProperties(query.filters).some((property) => property.type === "person");
	const joins = new CohortJoins(PERSON, b);
	const grouped = groupTypesOf(filterProperties(query.filters));
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		joins,
		session: "s.",
		groups: groupAliases(grouped),
	};
	const columns = new Set([
		"project_id",
		"person_key",
		"timestamp",
		"event",
		"session_id",
		"__ingest_ts",
		"sample_interval",
	]);
	for (const column of filterColumns(query.filters, row)) columns.add(column);
	const iso = (at: Date) => `TIMESTAMP '${at.toISOString().replace("T", " ").replace("Z", "")}'`;
	const within = (column: string) =>
		`(${column} >= ${iso(query.window.from)} AND ${column} < ${iso(query.window.to)})`;
	// The channel type, only where a filter reads it: three more stages, and SQL of some size.
	const channel = filterProperties(query.filters).some(
		(p) => p.type === "session" && p.key === "$channel_type",
	);
	const sessions = sessionsCtes(query.window, b, channel ? { channel } : {});
	const eventsScan: Scan = {
		table: "events",
		columns: unique([...columns]),
		...windowScanOf(query.window, lag, b.late),
	};
	const since = overridesSince([eventsScan]);
	const ctes = [overridesCte(b, since)];
	if (current) ctes.push(personsNowCte(b));
	ctes.push(...sessions.ctes);
	// Its first view's own UTM source, as the channel type normalizes it, then its referrer as sent.
	const utm = "lower(nullif(nullif(ch_s, ''), 'null'))";
	ctes.push(`sai0 AS (
    SELECT *, coalesce(${sourceKeySql(utm, AI_SOURCE_KEYS)}, ${sourceKeySql("ch_r", AI_SOURCE_KEYS)}) AS ai_source
    FROM sessions
)`);
	// Its company, so one who came from two of a company's sources is its visitor once.
	const operators = Object.entries(AI_SOURCES).map(
		([key, { operator }]) => `WHEN ${literal(key)} THEN ${literal(operator)}`,
	);
	ctes.push(
		`sai AS (SELECT *, CASE ai_source ${operators.join(" ")} END AS ai_operator FROM sai0)`,
	);
	const where = [
		windowSql(query.window, b, "e."),
		within("e.timestamp"),
		sessionIdSql("e.session_id", b),
		"e.event IN ('$pageview', '$screen')",
	];
	if (query.filters) where.push(filterSql(query.filters, row));
	const byPage = query.by === "page";
	ctes.push(`aev AS (
    SELECT ${PERSON} AS person, s.sid AS sid, s.start_ts AS start_ts, s.ai_source AS ai_source,
        s.ai_operator AS ai_operator, ${weight("e")} AS w${byPage ? ",\n        s.entry_hostname AS entry_host, s.entry_pathname AS entry_path" : ""}
    FROM ${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
    JOIN sai s ON s.sid = lower(e.session_id)
    WHERE ${where.join("\n      AND ")}
)`);
	ctes.push(`aper AS (
    SELECT sid, min(person) AS person, min(start_ts) AS start_ts, min(ai_source) AS ai_source,
        min(ai_operator) AS ai_operator, min(w) AS w, count(*) AS views${byPage ? ",\n        min(entry_host) AS entry_host, min(entry_path) AS entry_path" : ""}
    FROM aev
    GROUP BY sid
)`);
	ctes.push(`aranked AS (
    SELECT *, ${firstWeight("person", ["ai_source"])} AS visitor_w,
        ${firstWeight("person", ["ai_operator"])} AS operator_w,
        ${firstWeight("CASE WHEN ai_source IS NOT NULL THEN person END")} AS ai_w
    FROM aper
    WHERE ${within("start_ts")}
)`);
	// Visitors three ways, each summed over rows: a source's, its company's, and any assistant's.
	const sql = byPage
		? `SELECT entry_host, entry_path, sum(w) AS sessions, sum(views * w) AS views
FROM aranked
WHERE ai_source IS NOT NULL
GROUP BY entry_host, entry_path
ORDER BY sessions DESC, entry_host, entry_path
LIMIT ${AI_REFERRAL_PAGES}`
		: `SELECT ai_source, sum(w) AS sessions, coalesce(sum(visitor_w), 0) AS visitors,
    coalesce(sum(operator_w), 0) AS operator_visitors, coalesce(sum(ai_w), 0) AS ai_visitors,
    sum(views * w) AS views
FROM aranked
GROUP BY ai_source`;
	const scans = [eventsScan, sessions.scan];
	const all = [
		...scans,
		...sideScans(1, current ? 1 : 0, since),
		...joins.scans(),
		...groupScans(grouped),
	];
	return {
		sql: `WITH ${ctes.join(",\n")}\n${sql}`,
		reads: unique([...eventsScan.columns, ...sessions.scan.columns]),
		tables: unique(all.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans: all,
	};
}

/** One AI source's visits sent back. */
export interface AiReferral {
	/** The channel table's key: `chatgpt.com`. */
	source: string;
	operator: string;
	product: string;
	/** Sessions it sent, begun in the window. */
	sessions: number;
	visitors: number;
	views: number;
	/** Its share of its company's visitors: summed over the company's sources, each visitor once. */
	operator_visitors: number;
}

export interface AiReferrals {
	/** Each source that sent a session, most sessions first. */
	sources: AiReferral[];
	/** Every session begun in the window, from anywhere: what the sources' are a share of. */
	sessions: number;
	/** The visitors any assistant sent, each once. */
	visitors: number;
}

const numberOf = (value: unknown) => {
	const n = Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};

/** `aiReferralsQuery`'s rows, read. */
export function readAiReferrals(rows: ReadonlyArray<Record<string, unknown>>): AiReferrals {
	let sessions = 0;
	let visitors = 0;
	const sources: AiReferral[] = [];
	for (const row of rows) {
		sessions += numberOf(row.sessions);
		visitors += numberOf(row.ai_visitors);
		const key = row.ai_source;
		if (typeof key !== "string") continue;
		const known = AI_SOURCES[key] ?? { operator: "Other", product: key };
		sources.push({
			source: key,
			...known,
			sessions: numberOf(row.sessions),
			visitors: numberOf(row.visitors),
			views: numberOf(row.views),
			operator_visitors: numberOf(row.operator_visitors),
		});
	}
	sources.sort((a, b) => b.sessions - a.sessions || a.source.localeCompare(b.source));
	return { sources, sessions, visitors };
}

/** One page's visits an assistant sent: sessions whose first view was it. */
export interface AiReferralPage {
	host: string;
	path: string;
	sessions: number;
	views: number;
}

/** `aiReferralsQuery`'s rows `by: "page"`, read: the most sent first. */
export function readAiReferralPages(
	rows: ReadonlyArray<Record<string, unknown>>,
): AiReferralPage[] {
	return rows
		.filter((row) => typeof row.entry_path === "string")
		.map((row) => ({
			host: typeof row.entry_host === "string" ? row.entry_host : "",
			path: row.entry_path as string,
			sessions: numberOf(row.sessions),
			views: numberOf(row.views),
		}))
		.sort((a, b) => b.sessions - a.sessions || a.path.localeCompare(b.path));
}

// ---------------------------------------------------------------------------
// The visits sent back, and what they did: conversion by channel.

export interface AiConversionsQuery {
	window: TimeWindow;
	/** The goal: a session converted where it holds this event. */
	goal: { event: string };
	/** Event, person, cohort and session filters, as the web overview's. */
	filters?: FilterNode;
	person_properties?: "at_event" | "current";
}

/**
 * The sessions begun in the window, by their channel type (the project's
 * own rules first, then PostHog's) and the AI source that sent each (null
 * for the rest, as `aiReferralsQuery` tells them), each with whether it
 * converted: held the goal's event, each event once however often it was
 * stored, weighted by its sampling. Only `$pageview`, `$screen` and the
 * goal's event are read, by name. One row a channel and source;
 * `readAiConversions` reads them.
 */
export function aiConversionsQuery(input: AiConversionsQuery, given: BuildOptions): QueryPlan {
	const query: AiConversionsQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b: Built = built(given);
	const { catalog, dialect, lag } = b;
	const read = sessionsWindow(query.window);
	const current =
		query.person_properties === "current" &&
		filterProperties(query.filters).some((property) => property.type === "person");
	const joins = new CohortJoins(PERSON, b);
	const grouped = groupTypesOf(filterProperties(query.filters));
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		joins,
		session: "s.",
		groups: groupAliases(grouped),
	};
	const columns = new Set([
		"project_id",
		"person_key",
		"timestamp",
		"event",
		"event_id",
		"session_id",
		"__ingest_ts",
		"sample_interval",
	]);
	for (const column of filterColumns(query.filters, row)) columns.add(column);
	const names = unique(["$pageview", "$screen", query.goal.event]);
	const eventsScan: Scan = {
		table: "events",
		columns: unique([...columns]),
		...windowScanOf(read, lag, b.late),
		names,
	};
	const sessions = sessionsCtes(query.window, b, { channel: true, weighted: true });
	const since = overridesSince([eventsScan, sessions.scan]);
	const iso = (at: Date) => `TIMESTAMP '${at.toISOString().replace("T", " ").replace("Z", "")}'`;
	const utm = "lower(nullif(nullif(ch_s, ''), 'null'))";
	const where = [
		windowSql(read, b, "e."),
		sessionIdSql("e.session_id", b),
		`e.event IN (${names.map(literal).join(", ")})`,
		...(query.filters ? [filterSql(query.filters, row)] : []),
	];
	const ctes = [
		overridesCte(b, since),
		...(current ? [personsNowCte(b)] : []),
		...sessions.ctes,
		// Every column of a session, as `aiReferralsQuery`'s `sai`: a session filter reads any as `s.`.
		`cai AS (
    SELECT *,
        coalesce(${sourceKeySql(utm, AI_SOURCE_KEYS)}, ${sourceKeySql("ch_r", AI_SOURCE_KEYS)}) AS ai_source
    FROM sessions
    WHERE start_ts >= ${iso(query.window.from)} AND start_ts < ${iso(query.window.to)}
)`,
		`cev AS (
    SELECT lower(e.session_id) AS sid, e.event_id AS id,
        CASE WHEN ${someone("e")} THEN ${PERSON} END AS person,
        CASE WHEN e.event = ${literal(query.goal.event)} THEN 1 ELSE 0 END AS goal,
        CASE WHEN e.event IN ('$pageview', '$screen') THEN 1 ELSE 0 END AS viewed,
        ${weight("e")} AS w
    FROM ${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
    JOIN cai s ON s.sid = lower(e.session_id)
    WHERE ${where.join("\n      AND ")}
)`,
		// Each event once, however often it was stored.
		`con AS (
    SELECT sid, id, min(person) AS person, max(goal) AS goal, max(viewed) AS viewed, min(w) AS w
    FROM cev
    GROUP BY sid, id
)`,
		// A session counted where a view of it passes the filters, as the web overview counts one.
		`csa AS (
    SELECT sid, min(w) AS w, max(goal) AS converted
    FROM con
    GROUP BY sid
    HAVING max(viewed) = 1
)`,
	];
	const sql = `WITH ${ctes.join(",\n")}
SELECT coalesce(s.channel_type, '') AS channel, s.ai_source AS ai_source,
    CAST(sum(a.w) AS DOUBLE) AS sessions, CAST(sum(a.converted * a.w) AS DOUBLE) AS conversions
FROM cai s
JOIN csa a ON a.sid = s.sid
GROUP BY coalesce(s.channel_type, ''), s.ai_source
ORDER BY channel, ai_source`;
	const all = [
		eventsScan,
		sessions.scan,
		...sideScans(1, current ? 1 : 0, since),
		...joins.scans(),
		...groupScans(grouped),
	];
	return {
		sql,
		reads: unique([...eventsScan.columns, ...sessions.scan.columns]),
		tables: unique(all.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans: all,
	};
}

/** A rate of sessions converted, with its Wilson 95% interval; null where there were none. */
export interface ConversionRate {
	sessions: number;
	conversions: number;
	rate: number | null;
	/** Wilson's 95% interval, on the sessions as counted (a sampled one standing for its weight). */
	interval: [number, number] | null;
}

/** How the visits sent back converted, against every other session. */
export interface AiConversions {
	goal: { event: string; source: string };
	/** Sessions an assistant sent (the AI channel type's own test). */
	ai: ConversionRate;
	/** Every other session. */
	rest: ConversionRate;
	/** `ai.rate` over `rest.rate`, to two places; null where either is none or `rest`'s is 0. */
	ratio: number | null;
	/** Each channel type's, most sessions first: the project's own rules may name the AI one otherwise. */
	channels: Array<ConversionRate & { channel: string }>;
	/** Each AI source's, most sessions first. */
	sources: Array<ConversionRate & { source: string; operator: string; product: string }>;
}

const round = (x: number, places: number) => Math.round(x * 10 ** places) / 10 ** places;

/** A rate and its Wilson 95% interval, to four places. */
export function conversionRate(sessions: number, conversions: number): ConversionRate {
	if (!(sessions > 0)) return { sessions, conversions, rate: null, interval: null };
	const p = Math.min(1, Math.max(0, conversions / sessions));
	const z = 1.959963984540054;
	const z2 = z * z;
	const centre = (p + z2 / (2 * sessions)) / (1 + z2 / sessions);
	const half =
		(z * Math.sqrt((p * (1 - p)) / sessions + z2 / (4 * sessions * sessions))) /
		(1 + z2 / sessions);
	return {
		sessions,
		conversions,
		rate: round(p, 4),
		interval: [round(Math.max(0, centre - half), 4), round(Math.min(1, centre + half), 4)],
	};
}

/** `aiConversionsQuery`'s rows, read. */
export function readAiConversions(
	rows: ReadonlyArray<Record<string, unknown>>,
	goal: AiConversions["goal"],
): AiConversions {
	const channels = new Map<string, { sessions: number; conversions: number }>();
	const sources = new Map<string, { sessions: number; conversions: number }>();
	const ai = { sessions: 0, conversions: 0 };
	const rest = { sessions: 0, conversions: 0 };
	const add = (into: { sessions: number; conversions: number }, s: number, c: number) => {
		into.sessions += s;
		into.conversions += c;
	};
	for (const row of rows) {
		const s = numberOf(row.sessions);
		const c = numberOf(row.conversions);
		const channel = typeof row.channel === "string" ? row.channel : "";
		const channelOf = channels.get(channel) ?? { sessions: 0, conversions: 0 };
		add(channelOf, s, c);
		channels.set(channel, channelOf);
		if (typeof row.ai_source === "string") {
			add(ai, s, c);
			const sourceOf = sources.get(row.ai_source) ?? { sessions: 0, conversions: 0 };
			add(sourceOf, s, c);
			sources.set(row.ai_source, sourceOf);
		} else add(rest, s, c);
	}
	const aiRate = conversionRate(ai.sessions, ai.conversions);
	const restRate = conversionRate(rest.sessions, rest.conversions);
	return {
		goal,
		ai: aiRate,
		rest: restRate,
		ratio:
			aiRate.rate !== null && restRate.rate !== null && restRate.rate > 0
				? round(aiRate.rate / restRate.rate, 2)
				: null,
		channels: [...channels]
			.map(([channel, n]) => ({ channel, ...conversionRate(n.sessions, n.conversions) }))
			.sort((a, b) => b.sessions - a.sessions || a.channel.localeCompare(b.channel)),
		sources: [...sources]
			.map(([source, n]) => ({
				source,
				...(AI_SOURCES[source] ?? { operator: "Other", product: source }),
				...conversionRate(n.sessions, n.conversions),
			}))
			.sort((a, b) => b.sessions - a.sessions || a.source.localeCompare(b.source)),
	};
}

// ---------------------------------------------------------------------------
// The report: both sides, by company.

/** Requests a verified bot made of the zones, as Cloudflare counts them. */
export interface BotRequests {
	/** Its verified bot category, as Cloudflare names it. */
	category: string | null;
	user_agent: string;
	/** Every request it made. */
	requests: number;
	/** Those answered 200 with HTML: pages read. */
	html_pages: number;
}

/** A count by what it was for, and in all. */
export type ByPurpose = Record<AiPurpose | "total", number>;

const byPurpose = (): ByPurpose => ({ assistant: 0, search: 0, training: 0, total: 0 });

export interface AiBotsRow {
	operator: string;
	/** Null where Cloudflare's side was not read. */
	requests: ByPurpose | null;
	html_pages: ByPurpose | null;
	/** Sessions its assistants sent, begun in the window. */
	visits: number;
	visitors: number;
	/** HTML pages its bots read for each visit sent back: null where none was, or a side is missing. */
	reads_per_visit: number | null;
	bots: Array<{
		name: string;
		purpose: AiPurpose;
		/** The categories Cloudflare gave its requests. */
		categories: string[];
		requests: number;
		html_pages: number;
	}>;
	sources: Array<{
		source: string;
		product: string;
		visits: number;
		visitors: number;
		views: number;
	}>;
}

export interface AiBotsReport {
	rows: AiBotsRow[];
	total: Omit<AiBotsRow, "operator" | "bots" | "sources">;
	/** Every session begun in the window, from anywhere. */
	sessions: number;
}

/** Pages read for each visit, to two places. */
function ratio(pages: number, visits: number): number | null {
	return visits > 0 ? Math.round((pages / visits) * 100) / 100 : null;
}

/**
 * Both sides joined by company: Cloudflare's requests by AI bots, where
 * `bots` is given (null where they were not read), and the visits the
 * company's assistants sent back. A company with either has a row: most
 * pages read first, then most visits. Pages read for each visit only where
 * `ratios`: where both sides are of the same days.
 */
export function joinAiBots(
	referrals: AiReferrals,
	bots: readonly BotRequests[] | null,
	{ ratios = true }: { ratios?: boolean } = {},
): AiBotsReport {
	const rows = new Map<string, AiBotsRow>();
	const rowOf = (operator: string) => {
		let row = rows.get(operator);
		if (!row) {
			row = {
				operator,
				requests: bots ? byPurpose() : null,
				html_pages: bots ? byPurpose() : null,
				visits: 0,
				visitors: 0,
				reads_per_visit: null,
				bots: [],
				sources: [],
			};
			rows.set(operator, row);
		}
		return row;
	};
	for (const asked of bots ?? []) {
		const seen = aiBotOf(asked.category, asked.user_agent);
		if (!seen) continue;
		const row = rowOf(seen.operator);
		for (const [into, n] of [
			[row.requests, asked.requests],
			[row.html_pages, asked.html_pages],
		] as const) {
			if (!into) continue;
			into[seen.purpose] += n;
			into.total += n;
		}
		let bot = row.bots.find((one) => one.name === seen.name && one.purpose === seen.purpose);
		if (!bot) {
			bot = { name: seen.name, purpose: seen.purpose, categories: [], requests: 0, html_pages: 0 };
			row.bots.push(bot);
		}
		bot.requests += asked.requests;
		bot.html_pages += asked.html_pages;
		if (asked.category && !bot.categories.includes(asked.category)) {
			bot.categories.push(asked.category);
		}
	}
	for (const source of referrals.sources) {
		const row = rowOf(source.operator);
		row.visits += source.sessions;
		row.visitors += source.operator_visitors;
		row.sources.push({
			source: source.source,
			product: source.product,
			visits: source.sessions,
			visitors: source.visitors,
			views: source.views,
		});
	}
	const total: AiBotsReport["total"] = {
		requests: bots ? byPurpose() : null,
		html_pages: bots ? byPurpose() : null,
		visits: 0,
		visitors: referrals.visitors,
		reads_per_visit: null,
	};
	for (const row of rows.values()) {
		row.bots.sort((a, b) => b.html_pages - a.html_pages || b.requests - a.requests);
		row.reads_per_visit = ratios && row.html_pages ? ratio(row.html_pages.total, row.visits) : null;
		total.visits += row.visits;
		for (const purpose of [...AI_PURPOSES, "total"] as const) {
			if (total.requests && row.requests) total.requests[purpose] += row.requests[purpose];
			if (total.html_pages && row.html_pages) total.html_pages[purpose] += row.html_pages[purpose];
		}
	}
	total.reads_per_visit =
		ratios && total.html_pages ? ratio(total.html_pages.total, total.visits) : null;
	return {
		rows: [...rows.values()].sort(
			(a, b) =>
				(b.html_pages?.total ?? 0) - (a.html_pages?.total ?? 0) ||
				b.visits - a.visits ||
				a.operator.localeCompare(b.operator),
		),
		total,
		sessions: referrals.sessions,
	};
}
