/**
 * The answer engines asked through DataForSEO's live endpoints with the
 * owner's own DataForSEO login (API.md §5.72): the ChatGPT app, Google's AI
 * Overview, Google's AI Mode and the Gemini app, each run by DataForSEO on
 * the consumer surface and answered with the sources it cites.
 *
 * - **Only the prompt and the market go out**: `keyword` (with `%` and `+`
 *   encoded, as DataForSEO decodes them), `location_code` and
 *   `language_code`, and the engine's fixed switches. No `tag`, no
 *   identifier of the project.
 * - **Live, one task a call**: a live task answers within about two
 *   minutes; the standard queue can take 45.
 * - **Statuses** (DataForSEO answers HTTP 200 with its own code): 20000 is
 *   an answer; 40202 (too many a minute), 40209 (too many at once) and the
 *   transient 40101, 50000, 50301 and 50401, and HTTP 429, are tried again
 *   with a backoff, three attempts at most; 40203 (the daily cost limit set
 *   in DataForSEO's dashboard) and a login or balance refused stop every
 *   DataForSEO engine for the run. A timed-out call is never sent again.
 * - **Cost** is DataForSEO's own, `cost` on the task, as reported.
 *
 * Endpoints, switches and parsers ported by behaviour from PostHog's
 * `products/aeo/backend/dataforseo.py`, MIT, read at 91bf421 (2026-12-09);
 * fields checked against DataForSEO's documentation for the ChatGPT LLM
 * Scraper and Google AI Mode live endpoints, read 2026-12-14.
 */

import type { SetupProblem } from "../ads/types.ts";
import { type CallDeps, isRecord, listOf, numberOf, postJson } from "./call.ts";
import type { EngineAnswer, EngineCall } from "./engines.ts";
import { isWebLink } from "./urls.ts";
import type { AiEngineId } from "./types.ts";

const BASE = "https://api.dataforseo.com";
const STATUS_OK = 20000;
/** Throttling and transient failures, which DataForSEO bills nothing for. */
const RETRYABLE = new Set([40101, 40202, 40209, 50000, 50301, 50401]);
/** The daily cost limit set in DataForSEO's dashboard: a hard stop. */
export const DAILY_LIMIT_STATUS = 40203;
/** A login refused, or no balance left: hard stops too. */
const REFUSED = new Set([40100, 40104, 40200, 40201, 40210]);

interface Endpoint {
	path: string;
	switches: Record<string, boolean>;
	/** The longest prompt it takes, in characters. */
	max_chars: number;
	parse: (result: Record<string, unknown>) => { answer: string; cited_urls: string[] };
	/** Whether a result without an answer fails the check; Google shows no AI Overview for many searches. */
	answer_required: boolean;
	/** Organic search bills five times for a keyword with a search operator such as `site:`. */
	refuse_operators: boolean;
}

// Bounded so a marker without its closing bracket costs a fixed scan.
const MARKDOWN_IMAGE = /!\[[^\]\n]{0,1000}\]\([^)\s]{0,4000}\)/g;
const BLANK_LINES = /\n{3,}/g;

/** The answer without its images, which carry no brand or citation. */
export function answerMarkdown(markdown: unknown): string {
	if (typeof markdown !== "string") return "";
	return markdown.slice(0, 120_000).replace(MARKDOWN_IMAGE, "").replace(BLANK_LINES, "\n\n").trim();
}

/** The `url` of each entry of a DataForSEO list, in order: web links alone. */
export function sourceUrls(entries: unknown): string[] {
	return listOf(entries)
		.map((entry) => (isRecord(entry) && typeof entry.url === "string" ? entry.url : ""))
		.filter((url) => url !== "" && isWebLink(url));
}

/** An LLM Scraper result: `sources` are what the answer cites. */
export function parseLlmScraper(result: Record<string, unknown>) {
	return { answer: answerMarkdown(result.markdown), cited_urls: sourceUrls(result.sources) };
}

const HIGHLIGHT = /\s*`?\s*\[Highlight (?:start|end)\]\s*`?\s*/g;
// Google hides some sources behind an opaque redirect: counting one would cite google.com for the page.
const GOOGLE_HOST = /^google\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/;

/** False for a Google `/url` or `/goto` redirect, and for a link that does not parse. */
export function isCitedPage(url: string): boolean {
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
		return !(GOOGLE_HOST.test(host) && ["/url", "/goto"].includes(parsed.pathname.toLowerCase()));
	} catch {
		return false;
	}
}

/** The most pages an AI Overview's answer keeps, in reading order. */
export const MAX_OVERVIEW_CITED = 50;

/**
 * A Google result's `ai_overview` items: each element's `references`, its
 * components' when expanded, then the item's own, in reading order; Google
 * redirects dropped, the first 50 kept.
 */
export function parseAiOverview(result: Record<string, unknown>) {
	const texts: string[] = [];
	const cited: string[] = [];
	for (const item of listOf(result.items)) {
		if (!isRecord(item) || item.type !== "ai_overview") continue;
		const text = answerMarkdown(item.markdown)
			.replace(HIGHLIGHT, " ")
			.replace(/[ \t]{2,}/g, " ");
		if (text.trim()) texts.push(text.trim());
		for (const element of listOf(item.items)) {
			if (!isRecord(element)) continue;
			cited.push(...sourceUrls(element.references));
			for (const component of listOf(element.components)) {
				if (isRecord(component)) cited.push(...sourceUrls(component.references));
			}
		}
		cited.push(...sourceUrls(item.references));
	}
	const kept: string[] = [];
	for (const url of cited) {
		if (!isCitedPage(url) || kept.includes(url)) continue;
		kept.push(url);
		if (kept.length === MAX_OVERVIEW_CITED) break;
	}
	return { answer: texts.join("\n\n"), cited_urls: kept };
}

const ENDPOINTS: Partial<Record<AiEngineId, Endpoint>> = {
	"chatgpt-app": {
		path: "/v3/ai_optimization/chat_gpt/llm_scraper/live/advanced",
		// Without it ChatGPT may answer from training data, and that answer cites nothing.
		switches: { force_web_search: true },
		max_chars: 2000,
		parse: parseLlmScraper,
		answer_required: true,
		refuse_operators: false,
	},
	"google-ai-mode": {
		path: "/v3/serp/google/ai_mode/live/advanced",
		switches: {},
		max_chars: 700,
		parse: parseAiOverview,
		answer_required: true,
		refuse_operators: true,
	},
	"gemini-app": {
		path: "/v3/ai_optimization/gemini/llm_scraper/live/advanced",
		switches: {},
		max_chars: 2000,
		parse: parseLlmScraper,
		answer_required: true,
		refuse_operators: false,
	},
	"google-ai-overview": {
		path: "/v3/serp/google/organic/live/advanced",
		// Without it the result holds only overviews Google served from its cache.
		switches: { load_async_ai_overview: true },
		max_chars: 700,
		parse: parseAiOverview,
		answer_required: false,
		refuse_operators: true,
	},
};

/** The live endpoint an engine posts to. */
export const dataForSeoPath = (engine: AiEngineId) => ENDPOINTS[engine]?.path ?? null;

// An operator with its operand attached, such as `site:example.com` (PostHog's `_SEARCH_OPERATOR`).
const SEARCH_OPERATOR =
	/\b(?:allinanchor|allinpostauthor|allintext|allintitle|allinurl):|\b(?:after|around|before|blogurl|cache|daterange|define|definition|ext|filetype|id|inanchor|info|inpostauthor|inposttitle|intext|intitle|inurl|link|loc|location|map|movie|related|site|source|stocks|weather):(?=\S)/i;

/** DataForSEO decodes the keyword: a literal `%` or `+` is sent encoded, or the prompt changes. */
export const encodeKeyword = (prompt: string) =>
	prompt.replaceAll("%", "%25").replaceAll("+", "%2B");

/**
 * Google's location codes for countries are 2000 and the country's ISO
 * 3166-1 numeric code (2840 for the United States), as DataForSEO takes
 * them in `location_code`.
 */
const ISO_NUMERIC: Readonly<Record<string, number>> = {
	AE: 784,
	AR: 32,
	AT: 40,
	AU: 36,
	BD: 50,
	BE: 56,
	BG: 100,
	BR: 76,
	CA: 124,
	CH: 756,
	CL: 152,
	CN: 156,
	CO: 170,
	CZ: 203,
	DE: 276,
	DK: 208,
	EE: 233,
	EG: 818,
	ES: 724,
	FI: 246,
	FR: 250,
	GB: 826,
	GR: 300,
	HK: 344,
	HR: 191,
	HU: 348,
	ID: 360,
	IE: 372,
	IL: 376,
	IN: 356,
	IS: 352,
	IT: 380,
	JP: 392,
	KE: 404,
	KR: 410,
	LT: 440,
	LU: 442,
	LV: 428,
	MA: 504,
	MX: 484,
	MY: 458,
	NG: 566,
	NL: 528,
	NO: 578,
	NZ: 554,
	PE: 604,
	PH: 608,
	PK: 586,
	PL: 616,
	PT: 620,
	RO: 642,
	SA: 682,
	SE: 752,
	SG: 702,
	SI: 705,
	SK: 703,
	TH: 764,
	TR: 792,
	TW: 158,
	UA: 804,
	US: 840,
	VN: 704,
	ZA: 710,
};

/** The countries DataForSEO's engines are asked from. */
export const DATAFORSEO_COUNTRIES = Object.keys(ISO_NUMERIC).sort();

/** A country's `location_code`; null for one not in the list. */
export function locationCodeOf(country: string): number | null {
	const numeric = ISO_NUMERIC[country.toUpperCase()];
	return numeric === undefined ? null : 2000 + numeric;
}

/** The whole task for one prompt: the prompt, the market and the engine's fixed switches. */
export function dataForSeoTask(call: EngineCall): Record<string, unknown> | null {
	const endpoint = ENDPOINTS[call.engine];
	const location = locationCodeOf(call.market.country);
	if (!endpoint || location === null) return null;
	return {
		keyword: encodeKeyword(call.prompt),
		location_code: location,
		language_code: call.market.language,
		...endpoint.switches,
	};
}

/** The status that decides a call: the envelope's where it failed as a whole, else the task's. */
function statusOf(body: unknown): { code: number | null; task: Record<string, unknown> } {
	const envelope = isRecord(body) ? body : {};
	const first = listOf(envelope.tasks)[0];
	const task = isRecord(first) ? first : {};
	const source = envelope.status_code !== STATUS_OK ? envelope : task;
	const code = source.status_code;
	return { code: typeof code === "number" && Number.isInteger(code) ? code : null, task };
}

const costOf = (body: unknown, task: Record<string, unknown>) =>
	numberOf(task.cost) ?? (isRecord(body) ? numberOf(body.cost) : null);

const HALTS: Record<"limit" | "refused", SetupProblem> = {
	limit: {
		code: "daily_limit",
		message: "DataForSEO's daily cost limit, set in its dashboard, is reached (status 40203)",
		fix: "Nothing, or raise the limit in DataForSEO's dashboard: its engines are asked again on the next run.",
	},
	refused: {
		code: "key_refused",
		message: "DataForSEO refused the login, or the account's balance is spent",
		fix: "Check the API login and password (DataForSEO's dashboard, API Access) and the balance, then give them again on the Connections page.",
	},
};

/** Asks one engine through DataForSEO's live endpoint. Never throws: a failure is the answer's `error`. */
export async function askDataForSeo(call: EngineCall, deps: CallDeps): Promise<EngineAnswer> {
	const endpoint = ENDPOINTS[call.engine];
	const fail = (error: string, extra: Partial<EngineAnswer> = {}): EngineAnswer => ({
		answer: null,
		cited_urls: [],
		model: call.model,
		cost_usd: null,
		cost_source: "reported",
		searches: null,
		error,
		...extra,
	});
	if (!endpoint) return fail(`unknown_engine: ${call.engine} is not a DataForSEO engine`);
	if (!("login" in call.credential))
		return fail("no_login: DataForSEO takes a login and a password");
	const task = dataForSeoTask(call);
	if (!task)
		return fail(
			`unsupported_market: DataForSEO's engines are asked from ${DATAFORSEO_COUNTRIES.join(", ")}`,
		);
	const chars = String(task.keyword).length;
	if (chars > endpoint.max_chars)
		return fail(
			`prompt_too_long: ${chars} characters, this engine takes up to ${endpoint.max_chars}`,
		);
	if (endpoint.refuse_operators && SEARCH_OPERATOR.test(call.prompt))
		return fail(
			"search_operator: this engine does not run prompts with search operators such as site:",
		);
	try {
		const sent = await postJson(
			BASE + endpoint.path,
			{ authorization: `Basic ${btoa(`${call.credential.login}:${call.credential.password}`)}` },
			[task],
			deps,
			// Only a 429 says the task was not taken: any 5xx may follow a task that ran and was billed.
			(status, body) =>
				status === 429 || (status === 200 && RETRYABLE.has(statusOf(body).code ?? 0)),
		);
		if (!sent.ok) return fail(sent.error);
		const { status, body } = sent;
		const { code, task: answered } = statusOf(body);
		const cost = costOf(body, answered);
		if (code === DAILY_LIMIT_STATUS)
			return fail(`dataforseo_${code}`, { cost_usd: cost, halt: HALTS.limit });
		if (status === 401 || status === 402 || (code !== null && REFUSED.has(code)))
			return fail(`dataforseo_${code ?? `http_${status}`}`, {
				cost_usd: cost,
				halt: HALTS.refused,
			});
		if (status !== 200) return fail(`dataforseo_http_${status}`, { cost_usd: cost });
		// The code alone: the provider's message can quote the request, which holds the prompt.
		if (code !== STATUS_OK) return fail(`dataforseo_${code ?? "unknown"}`, { cost_usd: cost });
		const first = listOf(answered.result)[0];
		const result = isRecord(first) ? first : {};
		if (!endpoint.answer_required && !Array.isArray(result.items))
			return fail("no_result: the result holds no search results", { cost_usd: cost });
		const parsed = endpoint.parse(result);
		if (endpoint.answer_required && !parsed.answer)
			return fail("no_answer: the result holds no answer", { cost_usd: cost });
		const named = result.model ?? result.model_name;
		return {
			// Google showing no AI Overview is an answer of nothing, not a failure.
			answer: parsed.answer || null,
			cited_urls: parsed.cited_urls,
			model: typeof named === "string" && named ? named.slice(0, 128) : call.model,
			cost_usd: cost,
			cost_source: "reported",
			searches: null,
			error: null,
		};
	} catch (error) {
		return fail(`failed: ${error instanceof Error ? error.name : "error"}`);
	}
}
