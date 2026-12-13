/**
 * AI visibility (API.md §5.72): a project's prompts asked each day of the
 * answer engines its owner turned on, each with the owner's own key, and
 * whether each answer cites the site. What an engine is, what a provider's
 * connection keeps, what a run and a check are.
 *
 * - **On the owner's keys only.** A deployment is its owner's: no Plovent
 *   account pays for an engine's call. Each engine is off until its
 *   provider's key is given, sealed with `ENCRYPTION_KEY` bound to the
 *   project and the provider, never said back.
 * - **Only the prompt and the market go out**: a country and a language
 *   the owner picks, and the engine's fixed switches. No project, person or
 *   event is named to any provider.
 * - **Of pages and answers, never visitors**: nothing here joins an answer
 *   to a person, a session or an event.
 */

import type { AdReadParams, SetupProblem } from "../ads/types.ts";

/** Who answers an engine's calls, with whose key. */
export type AiProvider = "anthropic" | "openai" | "perplexity" | "dataforseo";

export const AI_PROVIDERS: readonly AiProvider[] = [
	"anthropic",
	"openai",
	"perplexity",
	"dataforseo",
];

/** Each provider as the owner knows it. */
export const AI_PROVIDER_LABELS: Readonly<Record<AiProvider, string>> = {
	anthropic: "Anthropic",
	openai: "OpenAI",
	perplexity: "Perplexity",
	dataforseo: "DataForSEO",
};

/** An engine asked, by PostHog's ids for the same surfaces. */
export type AiEngineId =
	| "claude-web-search"
	| "openai-web-search"
	| "perplexity-api"
	| "chatgpt-app"
	| "google-ai-overview"
	| "google-ai-mode"
	| "gemini-app";

export interface AiEngineSpec {
	provider: AiProvider;
	label: string;
	/** The model asked unless the owner names another; DataForSEO's surfaces name their own. */
	model: string;
	/** Whether the owner may name another model. */
	model_settable: boolean;
	/**
	 * What a check cost PostHog, measured (PostHog's AEO README and
	 * `checkCosts.ts`, read 2026-12-13): what the day's cap counts a check
	 * at where its provider reports no cost and none can be worked out.
	 */
	measured_usd: number;
}

export const AI_ENGINES: Readonly<Record<AiEngineId, AiEngineSpec>> = {
	"claude-web-search": {
		provider: "anthropic",
		label: "Claude with web search",
		model: "claude-opus-5-5",
		model_settable: true,
		measured_usd: 0.083,
	},
	"openai-web-search": {
		provider: "openai",
		label: "OpenAI with web search",
		model: "gpt-6-luna",
		model_settable: true,
		measured_usd: 0.034,
	},
	"perplexity-api": {
		provider: "perplexity",
		label: "Perplexity Sonar",
		model: "perplexity/sonar",
		model_settable: false,
		measured_usd: 0.006,
	},
	"chatgpt-app": {
		provider: "dataforseo",
		label: "ChatGPT app",
		model: "chatgpt",
		model_settable: false,
		measured_usd: 0.004,
	},
	"google-ai-overview": {
		provider: "dataforseo",
		label: "Google AI Overview",
		model: "google-ai-overview",
		model_settable: false,
		measured_usd: 0.004,
	},
	"google-ai-mode": {
		provider: "dataforseo",
		label: "Google AI Mode",
		model: "google-ai-mode",
		model_settable: false,
		measured_usd: 0.004,
	},
	"gemini-app": {
		provider: "dataforseo",
		label: "Gemini app",
		model: "gemini",
		model_settable: false,
		measured_usd: 0.004,
	},
};

/** The engines, in the order a run asks them. */
export const AI_ENGINE_IDS = Object.keys(AI_ENGINES) as AiEngineId[];

export const isAiEngine = (value: unknown): value is AiEngineId =>
	typeof value === "string" && Object.hasOwn(AI_ENGINES, value);

/** A provider's engines. */
export const enginesOf = (provider: AiProvider): AiEngineId[] =>
	AI_ENGINE_IDS.filter((id) => AI_ENGINES[id].provider === provider);

/** A provider's key as kept sealed. */
export type AiCredential = { api_key: string } | { login: string; password: string };

/** How a provider's key is shown: its last four characters, or DataForSEO's login. */
export interface AiCredentialHint {
	kind: "api_key" | "login";
	hint: string;
}

/** A provider connected to a project: never the key, which is sealed apart. */
export interface AiProviderConnection {
	provider: AiProvider;
	credential: AiCredentialHint;
	/** Its engines turned on; one of them for every provider but DataForSEO. */
	engines: AiEngineId[];
	/** The model asked, where the owner named one; null for the engine's own. */
	model: string | null;
	/** `paused`: none of its engines is asked until it is on again. */
	status: "active" | "paused";
	created_at: number;
	created_by: string | null;
	updated_at: number;
	/** What the provider last refused for good (a key refused, a spending limit reached); cleared by a check answered. */
	problem: SetupProblem | null;
	last_check_at: number | null;
}

/** What a provider's connection is sealed to: the project and the provider, so it opens nowhere else. */
export const aiSealedFor = (project: string, provider: AiProvider) =>
	`ai-visibility:${project}:${provider}`;

/** A key as the connection shows it: its last four characters. */
export const aiKeyHint = (key: string) => `…${key.slice(-4)}`;

/** One prompt as a run asks it. */
export interface AiPrompt {
	id: string;
	text: string;
}

/** Where the answers are asked from: a country (ISO 3166-1 alpha-2) and a language (ISO 639-1). */
export interface AiMarket {
	country: string;
	language: string;
}

/**
 * What the hourly cron gives the project's AI visibility: its active
 * prompts (at most its cap), its own hosts, its brand name, its market and
 * its day's spending cap. Null, or no prompts: nothing runs.
 */
export interface AiVisibilityConfig {
	prompts: AiPrompt[];
	hosts: string[];
	brand: string | null;
	market: AiMarket;
	/** The most a UTC day's calls may cost, in US dollars. */
	daily_usd: number;
}

/** One citation: the URL as cited, tracking parameters dropped, its host and its place, from 1. */
export interface AiCitation {
	url: string;
	host: string;
	position: number;
	/** On one of the project's own hosts. */
	own: boolean;
}

/** One check: one prompt asked of one engine once, as its row holds it. */
export interface AiCheck {
	check_id: string;
	run: string;
	/** The UTC day it was asked, `YYYY-MM-DD`. */
	date: string;
	checked_at: number;
	prompt_id: string;
	prompt: string;
	engine: AiEngineId;
	provider: AiProvider;
	model: string;
	country: string;
	language: string;
	/** Whether any citation is on one of the project's own hosts. */
	cited: boolean;
	/** The place of the first citation on one of the project's own hosts; null where none. */
	own_best_position: number | null;
	citations: AiCitation[];
	/** The hosts cited, each once, in the order first cited. */
	domains: string[];
	/** Whether the answer's text names the brand: a host's registrable name, or the brand name set. */
	brand_named: boolean;
	/** The answer's first 300 characters; no more of it is kept. */
	answer_snippet: string | null;
	/** What the call cost, in US dollars: as the provider reported it, else worked out (`cost_source`). */
	cost_usd: number;
	cost_source: "reported" | "estimated";
	/** Searches the engine ran, where it said. */
	searches: number | null;
	/** Why it has no answer; null for an answer, cited or not. */
	error: string | null;
}

export type AiRunStatus = "running" | "completed" | "stopped" | "failed";

/** Why a run stopped before asking every prompt of every engine. */
export type AiStop = "budget" | "no_engines" | "disconnected";

/** One day's run: every active prompt of every engine turned on, least recently checked first. */
export interface AiVisibilityRun {
	id: string;
	trigger: "daily" | "manual";
	day: string;
	status: AiRunStatus;
	started_at: number;
	/** When it last said something: a run silent two hours is taken as lost. */
	updated_at: number;
	finished_at: number | null;
	created_by: string | null;
	/** The prompts it was to ask, in order, and the engines. */
	prompts: number;
	engines: AiEngineId[];
	/** Checks recorded, and of them those that failed. */
	checks: number;
	failed: number;
	/** What its calls cost, in US dollars. */
	spent_usd: number;
	/** Providers that refused for good during the run: asked no more by it. */
	halted: AiProvider[];
	stopped: AiStop | null;
	/** Rows written to `ai_visibility_checks`. */
	written: number;
	error: SetupProblem | null;
}

/** What an AI visibility run's Workflow is started with: the ad reads' Workflow, told which. */
export interface AiVisibilityReadParams extends AdReadParams {
	account: "ai_visibility";
	source: "ai_visibility";
}

const HOUR = 3_600_000;

/** The UTC hour from which the day's run starts, once. */
export const AI_VISIBILITY_HOUR_UTC = 6;
/** A run silent this long is taken as lost. */
export const AI_RUN_LOST_MS = 2 * HOUR;
/** The most runs started by hand a UTC day. */
export const AI_MANUAL_RUNS_A_DAY = 4;
/** Active prompts a project keeps unless set (`ai_visibility_prompts`), and the most it may. */
export const AI_PROMPTS_DEFAULT = 25;
export const AI_PROMPTS_MAX = 100;
/** The day's spending cap unless set (`ai_visibility_daily_usd`), in US dollars, and the most it may be. */
export const AI_DAILY_USD_DEFAULT = 1;
export const AI_DAILY_USD_MAX = 1000;
/** The longest prompt kept: DataForSEO's LLM scrapers take 2,000 characters. */
export const AI_PROMPT_MAX_CHARS = 2000;
/** The answer's characters a check keeps. */
export const AI_SNIPPET_CHARS = 300;
/** The most citations a check keeps, in order. */
export const AI_MAX_CITATIONS = 40;

/** The active-prompt cap a project's setting says: 25 unless set, between 1 and 100. */
export function aiPromptsCapOf(value: unknown): number {
	return typeof value === "number" &&
		Number.isInteger(value) &&
		value >= 1 &&
		value <= AI_PROMPTS_MAX
		? value
		: AI_PROMPTS_DEFAULT;
}

/** The day's spending cap a project's setting says, in US dollars: 1 unless set, 0 to 1,000. */
export function aiDailyUsdOf(value: unknown): number {
	return typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 0 &&
		value <= AI_DAILY_USD_MAX
		? value
		: AI_DAILY_USD_DEFAULT;
}

/** A run's id, unique across projects as a Workflow instance's must be: the project's tag, the day, its trigger and its number that day. */
export const aiRunId = (
	projectTag: string,
	day: string,
	trigger: AiVisibilityRun["trigger"],
	n: number,
) => `aiv_${projectTag}_${day.replaceAll("-", "")}_${trigger[0]}${n}`;
