/**
 * The answer engines and what their answers say of a site (API.md §5.72),
 * by behaviour from PostHog's `products/aeo/backend/test/test_engines.py`,
 * `test_dataforseo.py` and `test_page_urls.py` (MIT, read at 91bf421),
 * over recorded and made-up responses: no provider is ever called.
 */

import { describe, expect, it } from "vitest";
import type { CallDeps } from "./call.ts";
import {
	askDataForSeo,
	dataForSeoTask,
	encodeKeyword,
	locationCodeOf,
	MAX_OVERVIEW_CITED,
	parseAiOverview,
	parseLlmScraper,
} from "./dataforseo.ts";
import {
	anthropicRequest,
	askProviderEngine,
	type EngineCall,
	openaiBilledSearches,
	openaiRequest,
	openaiResponseError,
	parseAnthropic,
	parseOpenai,
	parsePerplexity,
	perplexityRequest,
} from "./engines.ts";
import {
	brandNames,
	citationFieldsOf,
	isOwnHost,
	namesBrand,
	pageUrl,
	snippetOf,
	uniqueUrls,
} from "./urls.ts";

const MARKET = { country: "GB", language: "en" };
const PROMPT = "What is the best privacy-first analytics tool?";

const call = (engine: EngineCall["engine"], extra: Partial<EngineCall> = {}): EngineCall => ({
	engine,
	prompt: PROMPT,
	market: MARKET,
	model: "claude-opus-5-5",
	credential: { api_key: "sk-secret-key-1234" },
	...extra,
});

/** A stand-in network: each call's answer in turn, and what was sent. */
function network(
	answers: Array<{
		status?: number;
		body?: unknown;
		throws?: Error;
		headers?: Record<string, string>;
	}>,
) {
	const sent: Array<{ url: string; body: unknown; headers: Record<string, string> }> = [];
	const waits: number[] = [];
	let on = true;
	const deps: CallDeps = {
		fetch: async (url, init) => {
			sent.push({
				url,
				body: JSON.parse(init?.body as string),
				headers: init?.headers as Record<string, string>,
			});
			const answer = answers[sent.length - 1] ?? answers.at(-1);
			if (!answer) throw new Error("no answer");
			if (answer.throws) throw answer.throws;
			return new Response(JSON.stringify(answer.body ?? {}), {
				status: answer.status ?? 200,
				headers: answer.headers ?? {},
			});
		},
		wait: async (ms) => void waits.push(ms),
		stillOn: async () => on,
	};
	return { deps, sent, waits, turnOff: () => (on = false) };
}

const timeout = () => Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });

describe("one page, whatever tracking parameters an engine added", () => {
	it("drops tracking parameters and keeps those that pick the content, in order", () => {
		expect(pageUrl("https://example.com/a?utm_source=openai")).toBe("https://example.com/a");
		expect(pageUrl("https://example.com/a?id=4&utm_medium=x&gclid=1&page=2#top")).toBe(
			"https://example.com/a?id=4&page=2#top",
		);
		expect(pageUrl("https://example.com/a?UTM_Source=chatgpt.com&srsltid=AfmB")).toBe(
			"https://example.com/a",
		);
		expect(pageUrl("https://example.com/trk=1/a")).toBe("https://example.com/trk=1/a");
	});

	it("is stable when applied again", () => {
		for (const url of [
			"https://example.com/a?utm_source=openai&x=1",
			"https://example.com/?",
			"https://example.com/a#utm_source=b",
		])
			expect(pageUrl(pageUrl(url))).toBe(pageUrl(url));
	});

	it("counts two variants of a page once, and only web links", () => {
		expect(
			uniqueUrls([
				"https://example.com/a?utm_source=openai",
				"https://example.com/a",
				"javascript:alert(1)",
				"https://user@evil.example/",
				"https://example.com\\@evil.example/",
			]),
		).toEqual(["https://example.com/a"]);
	});
});

describe("what citations say of the site", () => {
	it("is cited where any citation is on an own host or under one, at its first place", () => {
		const fields = citationFieldsOf(
			[
				"https://review.example/best?utm_source=openai",
				"https://docs.example.com/start",
				"https://www.example.com/pricing",
				"https://review.example/other",
			],
			["www.example.com"],
		);
		expect(fields).toMatchObject({ cited: true, own_best_position: 2 });
		expect(fields.citations[0]).toEqual({
			url: "https://review.example/best",
			host: "review.example",
			position: 1,
			own: false,
		});
		expect(fields.domains).toEqual(["review.example", "docs.example.com", "example.com"]);
	});

	it("is not cited by a host that only ends in an own host's name", () => {
		expect(isOwnHost("notexample.com", ["example.com"])).toBe(false);
		expect(citationFieldsOf(["https://notexample.com/"], ["example.com"])).toMatchObject({
			cited: false,
			own_best_position: null,
		});
	});

	it("names the brand by a host's registrable name, the host, or the brand name set, as a word", () => {
		const names = brandNames(["docs.cashx.co.uk"], "Plovent");
		expect(names).toEqual(["cashx", "docs.cashx.co.uk", "plovent"]);
		expect(namesBrand("Try CashX for this.", names)).toBe(true);
		expect(namesBrand("Plovent's dashboards", names)).toBe(true);
		expect(namesBrand("cashxpress is different", names)).toBe(false);
		expect(namesBrand(null, names)).toBe(false);
	});

	it("keeps the answer's first 300 characters, invisible characters dropped", () => {
		expect(snippetOf(`​${"a".repeat(400)}`)).toBe("a".repeat(300));
		expect(snippetOf("  ")).toBeNull();
	});
});

describe("only the prompt and the market are sent", () => {
	it("to Anthropic: the prompt, the country, and the tool's fixed limits", () => {
		const body = anthropicRequest(call("claude-web-search"));
		expect(body).toEqual({
			model: "claude-opus-5-5",
			max_tokens: 12000,
			messages: [{ role: "user", content: PROMPT }],
			tools: [
				{
					type: "web_search_20260318",
					name: "web_search",
					max_uses: 3,
					allowed_callers: ["direct"],
					user_location: { type: "approximate", country: "GB" },
				},
			],
			output_config: { effort: "low" },
			fallbacks: "default",
		});
	});

	it("to OpenAI: the prompt, the country, three searches at most", () => {
		expect(openaiRequest(call("openai-web-search", { model: "gpt-6-luna" }))).toEqual({
			model: "gpt-6-luna",
			input: PROMPT,
			tools: [{ type: "web_search", user_location: { type: "approximate", country: "GB" } }],
			max_tool_calls: 3,
			max_output_tokens: 12000,
		});
	});

	it("to Perplexity: Sonar with web search, the country and the language", () => {
		const body = perplexityRequest(call("perplexity-api"));
		expect(body).toMatchObject({
			model: "perplexity/sonar",
			input: PROMPT,
			tools: [{ type: "web_search", user_location: { country: "GB" } }],
			language_preference: "en",
		});
		expect(Object.keys(body).sort()).toEqual([
			"input",
			"instructions",
			"language_preference",
			"max_output_tokens",
			"max_steps",
			"model",
			"tools",
		]);
	});

	it("to DataForSEO: the keyword, the location and the language, and the engine's switches; no tag", () => {
		expect(dataForSeoTask(call("chatgpt-app", { prompt: "100% free + open" }))).toEqual({
			keyword: "100%25 free %2B open",
			location_code: 2826,
			language_code: "en",
			force_web_search: true,
		});
		expect(dataForSeoTask(call("google-ai-overview"))).toEqual({
			keyword: PROMPT,
			location_code: 2826,
			language_code: "en",
			load_async_ai_overview: true,
		});
		expect(encodeKeyword("a%b+c")).toBe("a%25b%2Bc");
		expect(locationCodeOf("us")).toBe(2840);
		expect(locationCodeOf("XX")).toBeNull();
	});
});

describe("Anthropic's answers", () => {
	const body = {
		model: "claude-opus-5-5",
		stop_reason: "end_turn",
		content: [
			{ type: "text", text: "Let me look." },
			{ type: "server_tool_use", name: "web_search", input: { query: "privacy analytics" } },
			{
				type: "web_search_tool_result",
				content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
			},
			{
				type: "text",
				text: " Plovent is one.",
				citations: [
					{ type: "web_search_result_location", url: "https://plovent.com/?utm_source=claude" },
					{ type: "web_search_result_location", url: "https://review.example/x" },
				],
			},
		],
		usage: {
			input_tokens: 10_000,
			output_tokens: 1_000,
			server_tool_use: { web_search_requests: 2 },
		},
	};

	it("cite what the text's citations name; an errored search's result is skipped", () => {
		expect(parseAnthropic(body)).toEqual({
			answer: "Let me look. Plovent is one.",
			cited_urls: ["https://plovent.com/?utm_source=claude", "https://review.example/x"],
			searches: 2,
		});
	});

	it("are costed from their usage at list prices, searches at a cent each", async () => {
		const { deps, sent } = network([{ body }]);
		const answer = await askProviderEngine(call("claude-web-search"), deps);
		expect(answer).toMatchObject({ error: null, cost_source: "estimated", searches: 2 });
		// 10,000 input at $4 and 1,000 output at $20 a million, and two searches.
		expect(answer.cost_usd).toBeCloseTo(0.04 + 0.02 + 0.02, 6);
		expect(sent[0]?.headers["x-api-key"]).toBe("sk-secret-key-1234");
	});

	it("cut off before citing anything is a failed check, not an answer citing nothing", async () => {
		const { deps } = network([
			{ body: { ...body, stop_reason: "max_tokens", content: [{ type: "text", text: "Partly" }] } },
		]);
		expect((await askProviderEngine(call("claude-web-search"), deps)).error).toBe(
			"max_tokens_response: truncated before citing",
		);
	});

	it("a refused key stops the provider for the run, and never says the key", async () => {
		const { deps } = network([
			{
				status: 401,
				body: { error: { type: "authentication_error", message: "invalid x-api-key" } },
			},
		]);
		const answer = await askProviderEngine(call("claude-web-search"), deps);
		expect(answer.halt?.code).toBe("key_refused");
		expect(JSON.stringify(answer)).not.toContain("sk-secret-key-1234");
	});
});

describe("OpenAI's answers", () => {
	const body = {
		model: "gpt-6-luna",
		status: "completed",
		output: [
			{ type: "web_search_call", status: "completed", action: { type: "search", query: "q" } },
			{
				type: "message",
				content: [
					{
						type: "output_text",
						text: "Try Plovent.",
						annotations: [
							{ type: "url_citation", url: "https://plovent.com/docs?utm_source=openai" },
						],
					},
				],
			},
		],
		usage: { input_tokens: 2_000, output_tokens: 500 },
	};

	it("cite their `url_citation` annotations, tracking parameters dropped where the check is made", () => {
		expect(parseOpenai(body)).toEqual({
			answer: "Try Plovent.",
			cited_urls: ["https://plovent.com/docs?utm_source=openai"],
		});
		expect(citationFieldsOf(parseOpenai(body).cited_urls, ["plovent.com"]).citations[0]?.url).toBe(
			"https://plovent.com/docs",
		);
	});

	it("count the billed searches, not a search `max_tool_calls` stopped", () => {
		expect(openaiBilledSearches(body)).toBe(1);
		expect(
			openaiBilledSearches({
				output: [
					{ type: "web_search_call", status: "completed" },
					{ type: "web_search_call", status: "searching" },
				],
			}),
		).toBe(1);
		expect(openaiBilledSearches({ tool_usage: { web_search: { num_requests: 4 } } })).toBe(4);
	});

	it("not completed and with no answer text did not answer", () => {
		expect(
			openaiResponseError({
				status: "incomplete",
				incomplete_details: { reason: "max_output_tokens" },
			}),
		).toBe("incomplete_response: max_output_tokens");
		expect(openaiResponseError(body)).toBeNull();
	});
});

describe("Perplexity's answers", () => {
	it("cite only the search results their markers point at, by id, in the order first cited", () => {
		const parsed = parsePerplexity({
			output: [
				{
					type: "search_results",
					results: [
						{ id: 1, url: "https://a.example/" },
						{ id: 2, url: "https://b.example/" },
						{ id: 3, url: "https://c.example/" },
					],
				},
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "First [3][1]. Then [web:1]. A link [2](https://x) and a definition [2]: none. Out of range [9].",
						},
					],
				},
			],
			usage: { tool_calls_details: { search_web: { invocation: 1 } } },
		});
		expect(parsed.cited_urls).toEqual([
			"https://c.example/",
			"https://a.example/",
			"https://a.example/",
		]);
		expect(uniqueUrls(parsed.cited_urls)).toEqual(["https://c.example/", "https://a.example/"]);
		expect(parsed.searches).toBe(1);
	});

	it("without markers, cite nothing: the results are what it read", () => {
		expect(
			parsePerplexity({
				output: [
					{ type: "search_results", results: [{ id: 1, url: "https://a.example/" }] },
					{ type: "message", content: [{ type: "output_text", text: "No markers." }] },
				],
			}).cited_urls,
		).toEqual([]);
	});

	it("are costed as Perplexity reports", async () => {
		const { deps } = network([
			{
				body: {
					status: "completed",
					model: "perplexity/sonar",
					output: [{ type: "message", content: [{ type: "output_text", text: "Answer." }] }],
					usage: {
						input_tokens: 1,
						output_tokens: 1,
						cost: { total_cost: 0.0061, currency: "USD" },
					},
				},
			},
		]);
		expect(await askProviderEngine(call("perplexity-api"), deps)).toMatchObject({
			cost_usd: 0.0061,
			cost_source: "reported",
			error: null,
		});
	});
});

describe("a call", () => {
	it("that timed out is never sent again: it may have been billed", async () => {
		const { deps, sent } = network([{ throws: timeout() }, { body: {} }]);
		const answer = await askProviderEngine(call("claude-web-search"), deps);
		expect(answer.error).toMatch(/^timeout/);
		expect(sent).toHaveLength(1);
	});

	it("throttled is tried again after a wait, three attempts at most", async () => {
		const { deps, sent, waits } = network([
			{ status: 429, body: {}, headers: { "retry-after": "2" } },
			{ status: 429, body: {} },
			{ status: 429, body: {} },
		]);
		const answer = await askProviderEngine(
			call("openai-web-search", { model: "gpt-6-luna" }),
			deps,
		);
		expect(sent).toHaveLength(3);
		expect(waits).toEqual([2_000, 20_000]);
		expect(answer.error).toMatch(/^openai_http_429/);
	});

	it("of an engine turned off while it waits to be tried again sends nothing more", async () => {
		const net = network([{ status: 429, body: {} }, { body: {} }]);
		const deps = { ...net.deps, wait: async () => void net.turnOff() };
		const answer = await askProviderEngine(call("perplexity-api"), deps);
		expect(answer.error).toMatch(/^engine_turned_off/);
		expect(net.sent).toHaveLength(1);
	});
});

describe("DataForSEO", () => {
	const ok = (result: unknown, cost = 0.004) => ({
		status_code: 20000,
		cost,
		tasks: [{ status_code: 20000, cost, result: [result] }],
	});
	const login = { login: "owner@example.com", password: "pw" };

	it("retries its throttling statuses with a backoff, then answers", async () => {
		const { deps, sent, waits } = network([
			{ body: { status_code: 20000, tasks: [{ status_code: 40202 }] } },
			{ body: { status_code: 40209 } },
			{
				body: ok({ markdown: "ChatGPT says Plovent.", sources: [{ url: "https://plovent.com/" }] }),
			},
		]);
		const answer = await askDataForSeo(
			call("chatgpt-app", { credential: login, model: "chatgpt" }),
			deps,
		);
		expect(sent).toHaveLength(3);
		expect(waits).toEqual([10_000, 20_000]);
		expect(answer).toMatchObject({
			error: null,
			cited_urls: ["https://plovent.com/"],
			cost_usd: 0.004,
			cost_source: "reported",
		});
		expect(sent[0]?.headers.authorization).toBe(`Basic ${btoa("owner@example.com:pw")}`);
		expect(sent[0]?.url).toBe(
			"https://api.dataforseo.com/v3/ai_optimization/chat_gpt/llm_scraper/live/advanced",
		);
	});

	it("stops at its daily cost limit, 40203, and asks no more for the run", async () => {
		const { deps, sent } = network([
			{ body: { status_code: 20000, tasks: [{ status_code: 40203 }] } },
		]);
		const answer = await askDataForSeo(
			call("gemini-app", { credential: login, model: "gemini" }),
			deps,
		);
		expect(sent).toHaveLength(1);
		expect(answer).toMatchObject({ error: "dataforseo_40203", halt: { code: "daily_limit" } });
	});

	it("refuses a search operator on Google's engines, and a prompt too long, before any call", async () => {
		const { deps, sent } = network([{ body: {} }]);
		expect(
			(
				await askDataForSeo(
					call("google-ai-mode", { credential: login, prompt: "site:example.com best" }),
					deps,
				)
			).error,
		).toMatch(/^search_operator/);
		expect(
			(
				await askDataForSeo(
					call("google-ai-overview", { credential: login, prompt: "x".repeat(701) }),
					deps,
				)
			).error,
		).toMatch(/^prompt_too_long/);
		expect(sent).toHaveLength(0);
	});

	it("an AI Overview cites its components' pages, drops Google's redirects, keeps the first fifty", () => {
		const references = (urls: string[]) => urls.map((url) => ({ url }));
		const parsed = parseAiOverview({
			items: [
				{ type: "organic", url: "https://organic.example/" },
				{
					type: "ai_overview",
					markdown: "Plovent ` [Highlight start] counts [Highlight end] ` pages.",
					items: [
						{
							references: references(["https://www.google.com/url?q=x", "https://a.example/"]),
							components: [{ references: references(["https://b.example/"]) }],
						},
						"malformed",
					],
					references: references(Array.from({ length: 60 }, (_, i) => `https://many.example/${i}`)),
				},
			],
		});
		expect(parsed.answer).toBe("Plovent counts pages.");
		expect(parsed.cited_urls.slice(0, 3)).toEqual([
			"https://a.example/",
			"https://b.example/",
			"https://many.example/0",
		]);
		expect(parsed.cited_urls).toHaveLength(MAX_OVERVIEW_CITED);
		expect(parsed.cited_urls.some((url) => url.includes("google.com"))).toBe(false);
	});

	it("Google showing no AI Overview is an answer of nothing; a result with no search results is a failure", async () => {
		const none = network([{ body: ok({ items: [{ type: "organic" }] }, 0.002) }]);
		expect(
			await askDataForSeo(call("google-ai-overview", { credential: login }), none.deps),
		).toMatchObject({ error: null, answer: null, cited_urls: [], cost_usd: 0.002 });
		const broken = network([{ body: ok({}) }]);
		expect(
			(await askDataForSeo(call("google-ai-overview", { credential: login }), broken.deps)).error,
		).toMatch(/^no_result/);
	});

	it("only web links count as sources, and images are dropped from the answer", () => {
		expect(
			parseLlmScraper({
				markdown: "Hi ![logo](https://img.example/a.png)\n\n\n\nthere",
				sources: [{ url: "ftp://x.example/" }, { url: "https://ok.example/" }, {}],
			}),
		).toEqual({ answer: "Hi \n\nthere", cited_urls: ["https://ok.example/"] });
	});
});
