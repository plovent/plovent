/**
 * AI bots and the visits their assistants send back: the catalogs held to
 * the channel table, Cloudflare's categories old and new read, and the
 * referral question run through DuckDB.
 */

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
	AI_SOURCE_KEYS,
	AI_SOURCES,
	aiBotOf,
	aiReferralsQuery,
	type AiReferrals,
	type BotRequests,
	botOf,
	joinAiBots,
	purposeOf,
	readAiReferralPages,
	readAiReferrals,
} from "./aibots.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { type Made, madeEngine, sessionId } from "./made.fixture.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

describe("the catalogs", () => {
	it("names the company behind every AI source PostHog's channel table has, and no other", () => {
		expect(AI_SOURCE_KEYS.length).toBeGreaterThan(40);
		expect(Object.keys(AI_SOURCES).toSorted()).toEqual([...AI_SOURCE_KEYS].toSorted());
	});

	it("takes the most specific user agent token first", () => {
		const agent = (token: string) =>
			`Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ${token}/1.0; +https://example.com/bot)`;
		expect(botOf(agent("ChatGPT-User"))?.name).toBe("ChatGPT-User");
		expect(botOf(agent("GPTBot"))?.name).toBe("GPTBot");
		expect(botOf(agent("OAI-SearchBot"))?.purpose).toBe("search");
		expect(botOf(agent("Claude-User"))?.operator).toBe("Anthropic");
		expect(botOf(agent("claudebot"))?.name).toBe("ClaudeBot");
		expect(botOf(agent("Perplexity-User"))?.purpose).toBe("assistant");
		expect(botOf(agent("PerplexityBot"))?.purpose).toBe("search");
		expect(botOf(agent("Googlebot"))).toBeNull();
	});

	it("reads Cloudflare's categories from before 2026-07-01 and after, however they are written", () => {
		expect(purposeOf("AI Assistant")).toBe("assistant");
		expect(purposeOf("AI Crawler")).toBe("training");
		expect(purposeOf("AI Search")).toBe("search");
		expect(purposeOf("Agent")).toBe("assistant");
		expect(purposeOf("Training")).toBe("training");
		expect(purposeOf("Search")).toBe("search");
		expect(purposeOf("AI_CRAWLER")).toBe("training");
		expect(purposeOf("Search Engine Crawler")).toBeNull();
		expect(purposeOf("Monitoring & Analytics")).toBeNull();
		expect(purposeOf("")).toBeNull();
	});

	it("counts a bot by its category first, its user agent naming it", () => {
		const gpt = "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)";
		expect(aiBotOf("AI Crawler", gpt)).toEqual({
			name: "GPTBot",
			operator: "OpenAI",
			purpose: "training",
		});
		// Cloudflare's category over the catalog's.
		expect(aiBotOf("Agent", gpt)?.purpose).toBe("assistant");
		// The catalog's where the category says nothing of AI.
		expect(aiBotOf("Archiver", "CCBot/2.0 (https://commoncrawl.org/faq/)")).toMatchObject({
			operator: "Common Crawl",
			purpose: "training",
		});
		// An AI category names a bot the catalog lacks.
		expect(aiBotOf("AI Crawler", "Mozilla/5.0 (compatible; NewAIBot/0.1)")).toEqual({
			name: "NewAIBot",
			operator: "Other",
			purpose: "training",
		});
		// `Search` alone is every search engine's: only the catalog's count.
		expect(aiBotOf("Search", "Mozilla/5.0 (compatible; Googlebot/2.1)")).toBeNull();
		expect(aiBotOf("Search", "Mozilla/5.0 (compatible; OAI-SearchBot/1.0)")?.operator).toBe(
			"OpenAI",
		);
		expect(aiBotOf("Search Engine Crawler", "Mozilla/5.0 (compatible; bingbot/2.0)")).toBeNull();
	});
});

describe("the report", () => {
	const referrals: AiReferrals = {
		sessions: 100,
		visitors: 9,
		sources: [
			{
				source: "chatgpt.com",
				operator: "OpenAI",
				product: "ChatGPT",
				sessions: 8,
				visitors: 6,
				views: 20,
				operator_visitors: 6,
			},
			{
				source: "chat.openai.com",
				operator: "OpenAI",
				product: "ChatGPT",
				sessions: 2,
				visitors: 2,
				views: 2,
				operator_visitors: 1,
			},
			{
				source: "gemini.google.com",
				operator: "Google",
				product: "Gemini",
				sessions: 2,
				visitors: 2,
				views: 3,
				operator_visitors: 2,
			},
		],
	};
	const bots: BotRequests[] = [
		{ category: "AI Crawler", user_agent: "GPTBot/1.2", requests: 500, html_pages: 400 },
		{ category: "Training", user_agent: "GPTBot/1.2", requests: 100, html_pages: 0 },
		{ category: "AI Assistant", user_agent: "ChatGPT-User/1.0", requests: 30, html_pages: 20 },
		{ category: "AI Crawler", user_agent: "ClaudeBot/1.0", requests: 300, html_pages: 250 },
		{
			category: "Search Engine Crawler",
			user_agent: "Googlebot/2.1",
			requests: 900,
			html_pages: 800,
		},
	];

	it("joins Cloudflare's requests and the visits sent back by company", () => {
		const report = joinAiBots(referrals, bots);
		expect(report.rows.map((row) => row.operator)).toEqual(["OpenAI", "Anthropic", "Google"]);
		const openai = report.rows[0];
		expect(openai?.requests).toEqual({ assistant: 30, search: 0, training: 600, total: 630 });
		expect(openai?.html_pages).toEqual({ assistant: 20, search: 0, training: 400, total: 420 });
		expect(openai?.visits).toBe(10);
		expect(openai?.visitors).toBe(7);
		expect(openai?.reads_per_visit).toBe(42);
		expect(openai?.bots[0]).toEqual({
			name: "GPTBot",
			purpose: "training",
			categories: ["AI Crawler", "Training"],
			requests: 600,
			html_pages: 400,
		});
		// A company that reads and sends nothing back has no ratio; one that sends without reading, 0.
		expect(report.rows[1]?.reads_per_visit).toBeNull();
		expect(report.rows[2]?.reads_per_visit).toBe(0);
		expect(report.total).toEqual({
			requests: { assistant: 30, search: 0, training: 900, total: 930 },
			html_pages: { assistant: 20, search: 0, training: 650, total: 670 },
			visits: 12,
			visitors: 9,
			reads_per_visit: 55.83,
		});
		expect(report.sessions).toBe(100);
	});

	it("is the visits sent back alone where Cloudflare was not read", () => {
		const report = joinAiBots(referrals, null);
		expect(report.rows.map((row) => [row.operator, row.requests, row.visits])).toEqual([
			["OpenAI", null, 10],
			["Google", null, 2],
		]);
		expect(report.total.reads_per_visit).toBeNull();
	});
});

describe.skipIf(!hasDuckDb())("the visits sent back", () => {
	const window = { from: new Date("2026-10-01T00:00:00Z"), to: new Date("2026-10-08T00:00:00Z") };
	const view = (
		person: string,
		at: string,
		session: string,
		properties: Record<string, unknown> = {},
	): Made => ({
		person,
		event: "$pageview",
		at,
		session,
		properties: { $current_url: "https://example.com/a", ...properties },
	});

	async function referred(events: Made[]) {
		const query = { window };
		expect(checkDialect(aiReferralsQuery(query, { project: "test" }).sql)).toEqual([]);
		const { engine, done } = madeEngine(events);
		try {
			const plan = aiReferralsQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
			});
			return readAiReferrals((await engine.run(plan)).rows);
		} finally {
			done();
		}
	}

	it("by page, counts the sessions an assistant sent by their first view's page, the rest left out", async () => {
		const query = { window, by: "page" as const };
		expect(checkDialect(aiReferralsQuery(query, { project: "test" }).sql)).toEqual([]);
		const s = (n: number) => sessionId(n, "2026-10-02");
		const { engine, done } = madeEngine([
			view("p1", "2026-10-02 10:00:00", s(1), {
				$referring_domain: "chatgpt.com",
				$current_url: "https://example.com/pricing?utm_source=chatgpt.com",
			}),
			view("p1", "2026-10-02 10:01:00", s(1), { $current_url: "https://example.com/docs" }),
			view("p2", "2026-10-02 11:00:00", s(2), {
				$referring_domain: "perplexity.ai",
				$current_url: "https://example.com/pricing",
			}),
			view("p3", "2026-10-02 12:00:00", s(3), {
				$referring_domain: "claude.ai",
				$current_url: "https://example.com/blog/x",
			}),
			// Not an assistant's: left out.
			view("p4", "2026-10-02 13:00:00", s(4), { $referring_domain: "google.com" }),
		]);
		try {
			const plan = aiReferralsQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
			});
			expect(readAiReferralPages((await engine.run(plan)).rows)).toEqual([
				{ host: "example.com", path: "/pricing", sessions: 2, views: 3 },
				{ host: "example.com", path: "/blog/x", sessions: 1, views: 1 },
			]);
		} finally {
			done();
		}
	});

	it("credits each session to the assistant its first view came from, UTM source before referrer", async () => {
		const s = (n: number) => sessionId(n, "2026-10-02");
		const read = await referred([
			// ChatGPT's own tag, though the referrer is none.
			view("p1", "2026-10-02 10:00:00", s(1), {
				utm_source: "ChatGPT.com",
				$referring_domain: "$direct",
			}),
			view("p1", "2026-10-02 10:01:00", s(1)),
			// A subdomain, cut to the table's key.
			view("p2", "2026-10-03 10:00:00", s(2), { $referring_domain: "www.perplexity.ai" }),
			// The same person from ChatGPT's old domain: OpenAI's visitor once.
			view("p1", "2026-10-04 10:00:00", s(3), { $referring_domain: "chat.openai.com" }),
			// Only the first view says where a session came from.
			view("p3", "2026-10-04 11:00:00", s(4), { $referring_domain: "news.ycombinator.com" }),
			view("p3", "2026-10-04 11:01:00", s(4), { $referring_domain: "claude.ai" }),
			// Begun before the window: not counted.
			view("p4", "2026-09-30 23:59:00", sessionId(5, "2026-09-30"), {
				$referring_domain: "claude.ai",
			}),
			view("p4", "2026-10-01 00:01:00", sessionId(5, "2026-09-30")),
		]);
		expect(read.sessions).toBe(4);
		expect(read.visitors).toBe(2);
		expect(
			read.sources.map(({ source, operator, product, sessions, visitors, views }) => ({
				source,
				operator,
				product,
				sessions,
				visitors,
				views,
			})),
		).toEqual([
			{
				source: "chat.openai.com",
				operator: "OpenAI",
				product: "ChatGPT",
				sessions: 1,
				visitors: 1,
				views: 1,
			},
			{
				source: "chatgpt.com",
				operator: "OpenAI",
				product: "ChatGPT",
				sessions: 1,
				visitors: 1,
				views: 2,
			},
			{
				source: "perplexity.ai",
				operator: "Perplexity",
				product: "Perplexity",
				sessions: 1,
				visitors: 1,
				views: 1,
			},
		]);
		// p1 came from both of OpenAI's: its visitor once, on whichever row.
		const openai = read.sources.filter((source) => source.operator === "OpenAI");
		expect(openai.reduce((sum, source) => sum + source.operator_visitors, 0)).toBe(1);
	});

	it("counts a sampled visitor's sessions as many as they stand for", async () => {
		const read = await referred([
			{
				...view("p1", "2026-10-02 10:00:00", sessionId(1, "2026-10-02"), {
					$referring_domain: "gemini.google.com",
				}),
				sample_interval: 4,
			},
		]);
		expect(read.sources[0]).toMatchObject({
			source: "gemini.google.com",
			sessions: 4,
			visitors: 4,
		});
		expect(read.visitors).toBe(4);
	});
});
