/**
 * The answer engines asked with the owner's own key at their own provider
 * (API.md §5.72): Claude with Anthropic's web search tool, an OpenAI model
 * with the Responses API's `web_search`, and Perplexity's Sonar through its
 * Agent API. Each request carries the prompt, the market's country (and
 * Perplexity's answer language), and the engine's fixed switches: nothing
 * else.
 *
 * Read before writing, 2026-12-14: Anthropic's web search tool page and
 * the `claude-api` reference (`web_search_20260318`, `allowed_callers:
 * ["direct"]` so the answer's text carries `web_search_result_location`
 * citations, `user_location`, $10 per 1,000 searches, the server-side
 * fallback beta); OpenAI's web search guide and pricing (`web_search`,
 * `max_tool_calls`, `url_citation` annotations, $10 per 1,000 calls);
 * Perplexity's Agent API (`POST /v1/agent`, `perplexity/sonar` with the
 * `web_search` tool, Sonar Chat Completions' support having ended on
 * 2026-09-27, `search_results` numbered by `id`, `usage.cost.total_cost`).
 *
 * Parsing ported by behaviour from PostHog's `products/aeo/backend/engines.py`
 * (`parse_anthropic_citations`, `parse_openai_responses_citations`,
 * `openai_billed_searches`, `openai_response_error`,
 * `anthropic_truncated_error`) and `dataforseo.py` (`parse_llm_responses`'
 * markers), MIT, read at 91bf421 (2026-12-09).
 */

import type { SetupProblem } from "../ads/types.ts";
import {
	type CallDeps,
	isRecord,
	keyRefused,
	listOf,
	numberOf,
	postJson,
	providerError,
} from "./call.ts";
import { AI_ENGINES, type AiCredential, type AiEngineId, type AiMarket } from "./types.ts";

/** One engine's call: the prompt, the market, the model and the provider's key. */
export interface EngineCall {
	engine: AiEngineId;
	prompt: string;
	market: AiMarket;
	/** The model asked: the owner's where named, else the engine's own. */
	model: string;
	credential: AiCredential;
}

/** What an engine answered, read: never the request, never the key. */
export interface EngineAnswer {
	/** The answer's text, whole: only its first 300 characters are kept. */
	answer: string | null;
	/** What the answer cites, in order, as given. */
	cited_urls: string[];
	model: string;
	cost_usd: number | null;
	cost_source: "reported" | "estimated";
	searches: number | null;
	error: string | null;
	/** A refusal for good: the provider is asked no more by the run, and its connection says what to do. */
	halt?: SetupProblem;
}

/** The searches each engine may run for one prompt, as PostHog caps them. */
export const MAX_SEARCHES = 3;
/** Output tokens an answer may take: room for a long answer, and a reasoning model's tokens. */
const MAX_OUTPUT_TOKENS = 12_000;
/** A web search's price at Anthropic and at OpenAI: $10 per 1,000 (read 2026-12-14). */
const SEARCH_USD = 0.01;

/** Per million tokens, input and output, US dollars: list prices read 2026-12-14. */
type Price = readonly [input: number, output: number];

const ANTHROPIC_PRICES: ReadonlyArray<readonly [string, Price]> = [
	["claude-fable-5-2", [8, 40]],
	["claude-mythos-5-2", [8, 40]],
	["claude-fable-5-1", [10, 50]],
	["claude-mythos-5-1", [10, 50]],
	["claude-fable-5", [10, 50]],
	["claude-opus-5-5", [4, 20]],
	["claude-opus-5", [5, 25]],
	["claude-opus-4-8", [5, 25]],
	["claude-opus-4-7", [5, 25]],
	["claude-opus-4-6", [5, 25]],
	["claude-sonnet-5-5", [2, 10]],
	["claude-sonnet-5", [2, 10]],
	["claude-sonnet-4-6", [3, 15]],
	["claude-haiku-5-5", [0.1, 0.5]],
	["claude-haiku-4-5", [1, 5]],
];

const OPENAI_PRICES: ReadonlyArray<readonly [string, Price]> = [
	["gpt-6.3-astra", [8, 40]],
	["gpt-6.2-astra", [8, 40]],
	["gpt-6-astra", [10, 50]],
	["gpt-6.2-sol", [2, 10]],
	["gpt-6.1-sol", [2, 10]],
	["gpt-6-sol", [2, 10]],
	["gpt-6.1-terra", [1, 5]],
	["gpt-6-luna", [0.1, 0.5]],
];

/** A model's price: its own, else the dearest of its provider's, so a cap still binds. */
function priceOf(model: string, table: ReadonlyArray<readonly [string, Price]>): Price {
	let found: Price | null = null;
	let length = 0;
	for (const [name, price] of table) {
		if ((model === name || model.startsWith(`${name}-`)) && name.length > length) {
			found = price;
			length = name.length;
		}
	}
	if (found) return found;
	return table.reduce<Price>(
		(dearest, [, price]) => (price[1] > dearest[1] ? price : dearest),
		[0, 0],
	);
}

const tokensCost = (price: Price, input: number, output: number) =>
	(input * price[0] + output * price[1]) / 1_000_000;

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

function failed(call: EngineCall, error: string, extra: Partial<EngineAnswer> = {}): EngineAnswer {
	return {
		answer: null,
		cited_urls: [],
		model: call.model,
		cost_usd: null,
		cost_source: "estimated",
		searches: null,
		error,
		...extra,
	};
}

// ---- Anthropic ----------------------------------------------------------------------

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

/** Models that take the web search tool with dynamic filtering, `output_config.effort` and refusal fallbacks. */
const CURRENT_CLAUDE =
	/^claude-(?:opus-5|opus-4-[6-9]|sonnet-5|sonnet-4-6|haiku-5|fable-5|mythos-5)/;
/** Models whose refusals the API's server-side fallback can answer (the `claude-api` reference, 2026-12-14). */
const FALLBACK_CLAUDE = /^claude-(?:opus-5|sonnet-5-5|fable-5)/;

/** The Messages request for one prompt: the prompt, the market's country, the tool's fixed limits. */
export function anthropicRequest(call: EngineCall): Record<string, unknown> {
	const current = CURRENT_CLAUDE.test(call.model);
	return {
		model: call.model,
		max_tokens: MAX_OUTPUT_TOKENS,
		messages: [{ role: "user", content: call.prompt }],
		tools: [
			{
				type: current ? "web_search_20260318" : "web_search_20250305",
				name: "web_search",
				max_uses: MAX_SEARCHES,
				// Called directly, not from code execution: the answer's text then carries its citations.
				allowed_callers: ["direct"],
				user_location: { type: "approximate", country: call.market.country },
			},
		],
		// A buyer's question answered with a few searches: low effort keeps a check's cost down.
		...(current ? { output_config: { effort: "low" } } : {}),
		...(FALLBACK_CLAUDE.test(call.model) ? { fallbacks: "default" } : {}),
	};
}

/** A Messages response's answer, the URLs its text cites, and its searches. */
export function parseAnthropic(body: unknown): {
	answer: string;
	cited_urls: string[];
	searches: number;
} {
	const parts: string[] = [];
	const cited: string[] = [];
	let searches = 0;
	for (const block of listOf(isRecord(body) ? body.content : null)) {
		if (!isRecord(block)) continue;
		if (block.type === "text") {
			parts.push(textOf(block.text));
			for (const citation of listOf(block.citations)) {
				if (isRecord(citation) && typeof citation.url === "string" && citation.url)
					cited.push(citation.url);
			}
		} else if (block.type === "server_tool_use" && block.name === "web_search") {
			searches++;
		}
	}
	const usage = isRecord(body) && isRecord(body.usage) ? body.usage : {};
	const server = isRecord(usage.server_tool_use) ? usage.server_tool_use : {};
	return {
		answer: parts.join(""),
		cited_urls: cited,
		searches: numberOf(server.web_search_requests) ?? searches,
	};
}

async function askAnthropic(call: EngineCall, deps: CallDeps): Promise<EngineAnswer> {
	if (!("api_key" in call.credential)) return failed(call, "no_key: Anthropic takes an API key");
	const sent = await postJson(
		ANTHROPIC_URL,
		{
			"x-api-key": call.credential.api_key,
			"anthropic-version": "2023-06-01",
			"anthropic-beta": "server-side-fallback-2026-07-01",
		},
		anthropicRequest(call),
		deps,
		// Too many requests and overloaded: neither is run nor billed.
		(status) => status === 429 || status === 529,
	);
	if (!sent.ok) return failed(call, sent.error);
	const { status, body } = sent;
	if (status === 401 || status === 403)
		return failed(call, providerError("anthropic", status, body), {
			halt: keyRefused("Anthropic", status),
		});
	if (status !== 200 || !isRecord(body))
		return failed(call, providerError("anthropic", status, body));
	const model = typeof body.model === "string" && body.model ? body.model : call.model;
	const parsed = parseAnthropic(body);
	const usage = isRecord(body.usage) ? body.usage : {};
	const input =
		(numberOf(usage.input_tokens) ?? 0) +
		(numberOf(usage.cache_creation_input_tokens) ?? 0) +
		(numberOf(usage.cache_read_input_tokens) ?? 0);
	const cost =
		tokensCost(priceOf(model, ANTHROPIC_PRICES), input, numberOf(usage.output_tokens) ?? 0) +
		parsed.searches * SEARCH_USD;
	const answered = {
		model,
		cost_usd: cost,
		cost_source: "estimated" as const,
		searches: parsed.searches,
	};
	if (body.stop_reason === "refusal")
		return failed(call, "refusal: the model declined to answer", answered);
	// Cut off before citing anything: it did not finish answering, which is no answer, not "not cited".
	if (body.stop_reason === "max_tokens" && parsed.cited_urls.length === 0)
		return failed(call, "max_tokens_response: truncated before citing", answered);
	if (!parsed.answer.trim())
		return failed(call, "no_answer: the reply holds no answer text", answered);
	return { answer: parsed.answer, cited_urls: parsed.cited_urls, error: null, ...answered };
}

// ---- OpenAI -----------------------------------------------------------------------

const OPENAI_URL = "https://api.openai.com/v1/responses";

/** The Responses request for one prompt: the prompt, the market's country, three searches at most. */
export function openaiRequest(call: EngineCall): Record<string, unknown> {
	return {
		model: call.model,
		input: call.prompt,
		tools: [
			{ type: "web_search", user_location: { type: "approximate", country: call.market.country } },
		],
		// The same search budget as Claude's `max_uses`, so the two engines' citation rates compare.
		max_tool_calls: MAX_SEARCHES,
		max_output_tokens: MAX_OUTPUT_TOKENS,
	};
}

/**
 * How many searches OpenAI billed: `tool_usage.web_search.num_requests`
 * where it says, else the completed `web_search_call` items (one left
 * `searching` by `max_tool_calls` never ran).
 */
export function openaiBilledSearches(body: unknown): number {
	if (!isRecord(body)) return 0;
	const usage = isRecord(body.tool_usage) ? body.tool_usage : null;
	const search = usage && isRecord(usage.web_search) ? usage.web_search : null;
	const counted = search ? search.num_requests : undefined;
	if (typeof counted === "number" && Number.isInteger(counted)) return counted;
	return listOf(body.output).filter(
		(item) => isRecord(item) && item.type === "web_search_call" && item.status === "completed",
	).length;
}

/** A Responses body's answer and the URLs its `url_citation` annotations cite. */
export function parseOpenai(body: unknown): { answer: string; cited_urls: string[] } {
	const parts: string[] = [];
	const cited: string[] = [];
	for (const item of listOf(isRecord(body) ? body.output : null)) {
		if (!isRecord(item) || item.type !== "message") continue;
		for (const content of listOf(item.content)) {
			if (!isRecord(content) || content.type !== "output_text") continue;
			parts.push(textOf(content.text));
			for (const annotation of listOf(content.annotations)) {
				if (
					isRecord(annotation) &&
					annotation.type === "url_citation" &&
					typeof annotation.url === "string" &&
					annotation.url
				)
					cited.push(annotation.url);
			}
		}
	}
	return { answer: parts.join(""), cited_urls: cited };
}

/**
 * A Responses body that is not completed and holds no answer text did not
 * answer (a budget spent, failed, cancelled): a failed check, not an
 * answer citing nothing.
 */
export function openaiResponseError(body: unknown): string | null {
	if (!isRecord(body)) return "invalid_response: the body is not an object";
	const status = body.status;
	if (status === undefined || status === null || status === "completed") return null;
	if (parseOpenai(body).answer.trim()) return null;
	const details = isRecord(body.incomplete_details)
		? body.incomplete_details
		: isRecord(body.error)
			? body.error
			: null;
	const reason = details ? (details.reason ?? details.message) : null;
	return `${typeof status === "string" ? status : "unknown"}_response: ${typeof reason === "string" ? reason : "unknown"}`;
}

async function askOpenai(call: EngineCall, deps: CallDeps): Promise<EngineAnswer> {
	if (!("api_key" in call.credential)) return failed(call, "no_key: OpenAI takes an API key");
	const sent = await postJson(
		OPENAI_URL,
		{ authorization: `Bearer ${call.credential.api_key}` },
		openaiRequest(call),
		deps,
		// Throttled, but not out of quota: a spent quota is not tried again.
		(status, body) =>
			status === 429 &&
			!(isRecord(body) && isRecord(body.error) && body.error.code === "insufficient_quota"),
	);
	if (!sent.ok) return failed(call, sent.error);
	const { status, body } = sent;
	if (status === 401 || status === 403)
		return failed(call, providerError("openai", status, body), {
			halt: keyRefused("OpenAI", status),
		});
	if (
		status === 429 &&
		isRecord(body) &&
		isRecord(body.error) &&
		body.error.code === "insufficient_quota"
	)
		return failed(call, providerError("openai", status, body), {
			halt: {
				code: "quota_spent",
				message: "OpenAI says the account's quota is spent",
				fix: "Add credit or raise the limit in OpenAI's billing settings; the engine is asked again on the next run.",
			},
		});
	if (status !== 200 || !isRecord(body)) return failed(call, providerError("openai", status, body));
	const model = typeof body.model === "string" && body.model ? body.model : call.model;
	// Counted before the error check: a response that stopped mid-search was billed for each search it ran.
	const searches = openaiBilledSearches(body);
	const usage = isRecord(body.usage) ? body.usage : {};
	const cost =
		tokensCost(
			priceOf(model, OPENAI_PRICES),
			numberOf(usage.input_tokens) ?? 0,
			numberOf(usage.output_tokens) ?? 0,
		) +
		searches * SEARCH_USD;
	const answered = { model, cost_usd: cost, cost_source: "estimated" as const, searches };
	const error = openaiResponseError(body);
	if (error) return failed(call, error, answered);
	const parsed = parseOpenai(body);
	if (!parsed.answer.trim())
		return failed(call, "no_answer: the reply holds no answer text", answered);
	return { answer: parsed.answer, cited_urls: parsed.cited_urls, error: null, ...answered };
}

// ---- Perplexity -------------------------------------------------------------------

const PERPLEXITY_URL = "https://api.perplexity.ai/v1/agent";

/**
 * Perplexity's own instruction for numbered citations (its Agent API
 * migration guide, read 2026-12-14): each `[n]` then names the search
 * result whose `id` is n. Fixed: it names nothing of the project.
 */
export const PERPLEXITY_INSTRUCTIONS =
	"Base every factual statement on the numbered web search results provided. After each sentence that uses information from those results, cite the exact source number(s) in square brackets right after the statement, like [1] or [1][2], with no space before the bracket. Cite only a source that actually contains that information, do not invent source numbers, and do not add a separate references section.";

/** The Agent API request for one prompt: Sonar with web search, the market's country and language. */
export function perplexityRequest(call: EngineCall): Record<string, unknown> {
	return {
		model: AI_ENGINES["perplexity-api"].model,
		input: call.prompt,
		instructions: PERPLEXITY_INSTRUCTIONS,
		tools: [{ type: "web_search", user_location: { country: call.market.country } }],
		language_preference: call.market.language,
		max_steps: MAX_SEARCHES,
		max_output_tokens: MAX_OUTPUT_TOKENS,
	};
}

// "[1]", "[2][5]" or "[web:3]": a result's id. A bracketed number before "(" is a Markdown link, and
// before ":" a reference definition, so neither is a marker (PostHog's `_CITATION_MARKER`).
const MARKER = /\[(?:web:)?(\d{1,3})\](?![(:])/g;

/**
 * An Agent API response's answer, and what it cites: the search results
 * its markers point at, by `id`, in the order first cited. An answer
 * without markers cites nothing (the results are what it read); with no
 * search results, the text's own `annotations` are its citations.
 */
export function parsePerplexity(body: unknown): {
	answer: string;
	cited_urls: string[];
	searches: number | null;
} {
	const texts: string[] = [];
	const annotated: string[] = [];
	const results = new Map<number, string>();
	for (const item of listOf(isRecord(body) ? body.output : null)) {
		if (!isRecord(item)) continue;
		if (item.type === "search_results") {
			for (const [index, result] of listOf(item.results).entries()) {
				if (!isRecord(result) || typeof result.url !== "string") continue;
				const id = numberOf(result.id) ?? index + 1;
				if (!results.has(id)) results.set(id, result.url);
			}
		} else if (item.type === "message") {
			for (const content of listOf(item.content)) {
				if (!isRecord(content) || content.type !== "output_text") continue;
				texts.push(textOf(content.text));
				for (const annotation of listOf(content.annotations)) {
					if (isRecord(annotation) && typeof annotation.url === "string" && annotation.url)
						annotated.push(annotation.url);
				}
			}
		}
	}
	const answer = texts.join("").trim();
	const cited =
		results.size > 0
			? [...answer.matchAll(MARKER)]
					.map((match) => results.get(Number(match[1])))
					.filter((url): url is string => url !== undefined)
			: annotated;
	const usage = isRecord(body) && isRecord(body.usage) ? body.usage : {};
	const details = isRecord(usage.tool_calls_details) ? usage.tool_calls_details : {};
	const web = isRecord(details.search_web) ? details.search_web : {};
	return { answer, cited_urls: cited, searches: numberOf(web.invocation) };
}

async function askPerplexity(call: EngineCall, deps: CallDeps): Promise<EngineAnswer> {
	if (!("api_key" in call.credential)) return failed(call, "no_key: Perplexity takes an API key");
	const sent = await postJson(
		PERPLEXITY_URL,
		{ authorization: `Bearer ${call.credential.api_key}` },
		perplexityRequest(call),
		deps,
		(status) => status === 429,
	);
	if (!sent.ok) return failed(call, sent.error);
	const { status, body } = sent;
	if (status === 401 || status === 403)
		return failed(call, providerError("perplexity", status, body), {
			halt: keyRefused("Perplexity", status),
		});
	if (status !== 200 || !isRecord(body))
		return failed(call, providerError("perplexity", status, body));
	const usage = isRecord(body.usage) ? body.usage : {};
	const reported = isRecord(usage.cost) ? numberOf(usage.cost.total_cost) : null;
	const parsed = parsePerplexity(body);
	const model = typeof body.model === "string" && body.model ? body.model : call.model;
	// Sonar's list price (read 2026-12-14): $0.25 and $2.50 a million tokens, $2.50 per 1,000 searches.
	const estimated =
		tokensCost([0.25, 2.5], numberOf(usage.input_tokens) ?? 0, numberOf(usage.output_tokens) ?? 0) +
		(parsed.searches ?? 1) * 0.0025;
	const answered = {
		model,
		cost_usd: reported ?? estimated,
		cost_source: reported === null ? ("estimated" as const) : ("reported" as const),
		searches: parsed.searches,
	};
	if (body.status !== undefined && body.status !== "completed" && !parsed.answer)
		return failed(
			call,
			`${typeof body.status === "string" ? body.status : "unknown"}_response: no answer`,
			answered,
		);
	if (!parsed.answer) return failed(call, "no_answer: the reply holds no answer text", answered);
	return { answer: parsed.answer, cited_urls: parsed.cited_urls, error: null, ...answered };
}

// ---- One engine ---------------------------------------------------------------------

/** Asks one engine at its own provider. Never throws: a failure is the answer's `error`. */
export async function askProviderEngine(call: EngineCall, deps: CallDeps): Promise<EngineAnswer> {
	try {
		if (call.engine === "claude-web-search") return await askAnthropic(call, deps);
		if (call.engine === "openai-web-search") return await askOpenai(call, deps);
		if (call.engine === "perplexity-api") return await askPerplexity(call, deps);
		return failed(call, `unknown_engine: ${call.engine} is not asked at its own provider`);
	} catch (error) {
		return failed(call, `failed: ${error instanceof Error ? error.name : "error"}`);
	}
}
