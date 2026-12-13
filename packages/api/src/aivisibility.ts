/**
 * AI visibility (API.md §5.72): whether the answer engines cite the
 * project's site when asked what a buyer would ask. Its prompts are kept in
 * the project's library; each day each active prompt is asked of each
 * engine turned on, with the owner's own keys, and each check is a row of
 * `ai_visibility_checks`, which SQL reads. Of prompts and answers, never of
 * visitors: nothing here joins a check to a person, a session or an event.
 *
 * - **Only on the owner's own keys**, each engine off until its provider's
 *   key is given: Anthropic, OpenAI, Perplexity, and DataForSEO's login for
 *   the ChatGPT app, Google's AI Overview and AI Mode and the Gemini app.
 *   A key is sealed with `ENCRYPTION_KEY`, bound to the project and the
 *   provider (`aiSealedFor`), never said back and never written to an
 *   error; giving one is a person's, never the agent template's.
 * - **Only the prompt and the market go out**: each prompt's text, the
 *   country and the language, to the providers whose keys are given.
 * - **Bounded by the owner**: `ai_visibility_prompts` active at once (25
 *   unless set, 100 at most) and `ai_visibility_daily_usd` a day (1 unless
 *   set), which a limited credential cannot change. An agent may add and
 *   archive prompts within the cap.
 * - **No call tests a key**: every call costs; a key refused is said on its
 *   provider at its first call, and its engines are asked no more that run.
 */

import { countedSiteHosts, type FlagStore } from "@plovent/flags";
import {
	isRefused,
	type LibraryClient,
	type StoredVisibilityPrompt,
	type Writer,
} from "@plovent/library";
import {
	aiReferralsQuery,
	aiVisibilityRowsSql,
	checkRowsOf,
	type QueryPlan,
	readAiReferralPages,
	summarizeAiVisibility,
} from "@plovent/query";
import type { SecretBox } from "@plovent/secrets";
import type { WarehouseTableRef } from "@plovent/sql";
import {
	AI_CHECKS_TABLE,
	AI_ENGINE_IDS,
	AI_ENGINES,
	AI_PROVIDER_LABELS,
	AI_PROVIDERS,
	type AiCredential,
	type AiCredentialHint,
	type AiEngineId,
	type AiProvider,
	type AiProviderConnection,
	type AiVisibilityClient,
	type AiVisibilityConfig,
	aiKeyHint,
	aiSealedFor,
	aiTableRefs,
	enginesOf,
} from "@plovent/warehouse/visibility";
import * as v from "valibot";
import {
	ChangeAiEngine,
	ChangeAiPrompt,
	ConnectAiEngine,
	NewAiPrompt,
} from "./aivisibilityschema.ts";
import { refusalError } from "./drf.ts";
import { ApiError, invalid, json, notConfigured, notFound } from "./errors.ts";
import { type Answering, buildOf, settingOf } from "./question.ts";
import type { AiVisibilityQuestion } from "./schema.ts";
import { siteHostsOf } from "./seocheck.ts";
import { settingsOf } from "./settings.ts";
import { windowOf } from "./time.ts";

/** The project's AI visibility, as the routes ask it. */
export type AiVisibilityStore = Pick<
	AiVisibilityClient,
	"status" | "connect" | "update" | "remove" | "runNow"
>;

export interface AiVisibilityDeps {
	store: AiVisibilityStore;
	/** What seals keys; null where `ENCRYPTION_KEY` is not set. */
	box: SecretBox | null;
	/** The catalog's namespace the table is in. */
	namespace: string;
}

/** What the routes are given. */
export interface AiVisibilityAsked {
	deps: AiVisibilityDeps | undefined;
	library: LibraryClient | undefined;
	project: string;
	caller: { id: string; template?: string };
	writer: Writer;
	/** What the run is given: the project's prompts, hosts, brand, market and cap. */
	config: () => Promise<AiVisibilityConfig | null>;
	settings: () => Promise<Readonly<Record<string, unknown>>>;
}

/** What is sent where, as every place keys are given says it. */
export const AI_VISIBILITY_NOTICE =
	"Each active prompt's text, with the country and language set, is sent once a day to each provider whose key is given (Anthropic, OpenAI, Perplexity, DataForSEO), and billed to that provider account of the owner's: nothing else of the project, its site or its visitors is sent.";

const NOT_BOUND =
	"AI visibility needs the ADS Durable Object and the AD_READS Workflow, which this deployment has not bound";

function depsOf(asked: AiVisibilityAsked): AiVisibilityDeps {
	if (!asked.deps) throw notConfigured(NOT_BOUND);
	return asked.deps;
}

function libraryOf(asked: AiVisibilityAsked): LibraryClient {
	if (!asked.library)
		throw notConfigured(
			"AI visibility's prompts are kept in the LIBRARY Durable Object, which this deployment has not bound",
		);
	return asked.library;
}

/** Giving, changing and removing a key are a person's: never the agent template's (§3.2). */
function keyWriter(caller: { template?: string }): void {
	if (caller.template === "agent") {
		throw new ApiError(403, {
			type: "permission_denied",
			code: "agent_ai_visibility",
			detail:
				"`agent` is an agent's template, and an answer engine's key is a person's to give, billed to their own account: give it with a credential of full access or `project:write`",
		});
	}
}

function boxOf(deps: AiVisibilityDeps): SecretBox {
	if (!deps.box)
		throw notConfigured(
			"answer engines' keys are kept sealed with ENCRYPTION_KEY, which this deployment has not set: 32 random bytes in base64, `wrangler secret put ENCRYPTION_KEY`",
		);
	return deps.box;
}

function parsed<T extends v.GenericSchema>(schema: T, body: unknown): v.InferOutput<T> {
	const out = v.safeParse(schema, body ?? {});
	if (!out.success) {
		const issue = out.issues[0];
		// Never the value given: it may be a key.
		throw invalid(
			"invalid_input",
			issue.message.replace(/".*"/u, "the value"),
			v.getDotPath(issue) ?? undefined,
		);
	}
	return out.output;
}

function providerOf(id: string): AiProvider {
	if (!(AI_PROVIDERS as readonly string[]).includes(id))
		throw notFound(`there is no answer engine provider ${id}: ${AI_PROVIDERS.join(", ")}`);
	return id as AiProvider;
}

/** The engines sent, each the provider's; refused where one is another's. */
function enginesFor(provider: AiProvider, engines: readonly AiEngineId[] | undefined) {
	if (!engines) return undefined;
	const own = enginesOf(provider);
	const other = engines.find((one) => !own.includes(one));
	if (other)
		throw invalid(
			"invalid_value",
			`${other} is not asked with a ${AI_PROVIDER_LABELS[provider]} key: its engines are ${own.join(", ")}`,
			"engines",
		);
	return engines;
}

/** A model, only where the provider's engines take one. */
function modelFor(provider: AiProvider, model: string | null | undefined) {
	if (model === undefined || model === null) return model;
	if (!enginesOf(provider).some((engine) => AI_ENGINES[engine].model_settable))
		throw invalid(
			"invalid_value",
			`${AI_PROVIDER_LABELS[provider]}'s engines are asked with their own model`,
			"model",
		);
	return model;
}

/** The credential as the provider takes it, and its hint. */
function credentialOf(
	provider: AiProvider,
	given: v.InferOutput<typeof ConnectAiEngine>["credentials"],
): { credential: AiCredential; hint: AiCredentialHint } {
	if (provider === "dataforseo") {
		if (!("login" in given))
			throw invalid(
				"invalid_input",
				"DataForSEO takes its API login and password (its dashboard, API Access): `credentials: {login, password}`",
				"credentials",
			);
		return {
			credential: { login: given.login, password: given.password },
			hint: { kind: "login", hint: given.login },
		};
	}
	if (!("api_key" in given))
		throw invalid(
			"invalid_input",
			`${AI_PROVIDER_LABELS[provider]} takes an API key: \`credentials: {api_key}\``,
			"credentials",
		);
	return {
		credential: { api_key: given.api_key },
		hint: { kind: "api_key", hint: aiKeyHint(given.api_key) },
	};
}

const providerView = (connection: AiProviderConnection) => ({
	...connection,
	label: AI_PROVIDER_LABELS[connection.provider],
});

// ---- The routes ---------------------------------------------------------------------

/** `GET /v0/ai_visibility`. */
export async function aiVisibility(asked: AiVisibilityAsked) {
	const deps = depsOf(asked);
	const [state, stored, prompts] = await Promise.all([
		deps.store.status(),
		asked.settings(),
		asked.library ? asked.library.listVisibilityPrompts() : Promise.resolve([]),
	]);
	const settings = settingsOf(stored);
	const on = new Set(
		state.providers.filter((one) => one.status === "active").flatMap((one) => one.engines),
	);
	const status =
		on.size === 0 ? "no_engines" : prompts.length === 0 ? "no_prompts" : ("on" as const);
	return json({
		status,
		notice: AI_VISIBILITY_NOTICE,
		settings: {
			prompts: settings.ai_visibility_prompts,
			daily_usd: settings.ai_visibility_daily_usd,
			brand: settings.ai_visibility_brand,
			country: settings.ai_visibility_country,
			language: settings.ai_visibility_language,
		},
		providers: state.providers.map(providerView),
		engines: AI_ENGINE_IDS.map((engine) => ({
			engine,
			provider: AI_ENGINES[engine].provider,
			label: AI_ENGINES[engine].label,
			model:
				state.providers.find((one) => one.provider === AI_ENGINES[engine].provider)?.model ??
				AI_ENGINES[engine].model,
			model_settable: AI_ENGINES[engine].model_settable,
			measured_usd: AI_ENGINES[engine].measured_usd,
			on: on.has(engine),
		})),
		today: state.today,
		prompts: {
			active: Math.min(prompts.length, settings.ai_visibility_prompts),
			cap: settings.ai_visibility_prompts,
		},
		runs: state.runs,
		table: state.table
			? { name: AI_CHECKS_TABLE.name, description: AI_CHECKS_TABLE.description }
			: null,
	});
}

/** `POST /v0/ai_visibility/engines/{id}`: the provider's key sealed and kept, its engines on from the next run. */
export async function connectAiEngine(asked: AiVisibilityAsked, id: string, body: unknown) {
	keyWriter(asked.caller);
	const provider = providerOf(id);
	const deps = depsOf(asked);
	const box = boxOf(deps);
	const input = parsed(ConnectAiEngine, body);
	const engines = enginesFor(provider, input.engines) ?? enginesOf(provider);
	const model = modelFor(provider, input.model) ?? null;
	const { credential, hint } = credentialOf(provider, input.credentials);
	const sealed = await box.seal(credential, aiSealedFor(asked.project, provider));
	const connection = await deps.store.connect(
		{ provider, credential: hint, engines: [...engines], model, by: asked.caller.id },
		sealed,
	);
	return json({ provider: providerView(connection) });
}

/** `PATCH /v0/ai_visibility/engines/{id}`. */
export async function updateAiEngine(asked: AiVisibilityAsked, id: string, body: unknown) {
	keyWriter(asked.caller);
	const provider = providerOf(id);
	const deps = depsOf(asked);
	const input = parsed(ChangeAiEngine, body);
	const engines = enginesFor(provider, input.engines);
	const model = modelFor(provider, input.model);
	let sealed: string | undefined;
	let hint: AiCredentialHint | undefined;
	if (input.credentials) {
		const given = credentialOf(provider, input.credentials);
		hint = given.hint;
		sealed = await boxOf(deps).seal(given.credential, aiSealedFor(asked.project, provider));
	}
	const updated = await deps.store.update(
		provider,
		{
			...(engines ? { engines: [...engines] } : {}),
			...(model !== undefined ? { model } : {}),
			...(input.paused !== undefined ? { paused: input.paused } : {}),
			...(hint ? { credential: hint } : {}),
		},
		sealed,
	);
	if (!updated) throw notFound(`no ${AI_PROVIDER_LABELS[provider]} key is given`);
	return json({ provider: providerView(updated) });
}

/** `DELETE /v0/ai_visibility/engines/{id}`: the key gone, its engines asked no more from their next call. */
export async function removeAiEngine(asked: AiVisibilityAsked, id: string) {
	keyWriter(asked.caller);
	const provider = providerOf(id);
	const removed = await depsOf(asked).store.remove(provider);
	if (!removed) throw notFound(`no ${AI_PROVIDER_LABELS[provider]} key is given`);
	return json({ provider: providerView(removed) });
}

/** `POST /v0/ai_visibility/run`: a run now, where none runs and the day's four by hand allow one. */
export async function runAiVisibility(asked: AiVisibilityAsked) {
	keyWriter(asked.caller);
	const deps = depsOf(asked);
	const tick = await deps.store.runNow(await asked.config(), asked.caller.id);
	if (tick.started === null) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: `run_${tick.reason}`,
			detail: tick.detail,
		});
	}
	return json({ run: tick.started }, 202);
}

const promptView = (prompt: StoredVisibilityPrompt, checked: Record<string, string>) => ({
	...prompt,
	last_checked_at: checked[prompt.id] ?? null,
});

/** `GET /v0/ai_visibility/prompts`. */
export async function listAiPrompts(asked: AiVisibilityAsked, url: URL) {
	const library = libraryOf(asked);
	const archived = url.searchParams.get("archived") === "true";
	const [prompts, active, stored, state] = await Promise.all([
		library.listVisibilityPrompts(archived),
		archived ? library.listVisibilityPrompts(false) : Promise.resolve(null),
		asked.settings(),
		asked.deps ? asked.deps.store.status().catch(() => null) : Promise.resolve(null),
	]);
	const checked = state?.checked ?? {};
	return json({
		results: prompts.map((prompt) => promptView(prompt, checked)),
		active: (active ?? prompts).length,
		cap: settingsOf(stored).ai_visibility_prompts,
	});
}

/** `POST /v0/ai_visibility/prompts`: within the cap, one active prompt a text. */
export async function createAiPrompt(asked: AiVisibilityAsked, id: string, body: unknown) {
	const library = libraryOf(asked);
	const input = parsed(NewAiPrompt, body);
	const cap = settingsOf(await asked.settings()).ai_visibility_prompts;
	const outcome = await library.createVisibilityPrompt({
		id,
		text: input.text,
		cap,
		...asked.writer,
	});
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return json({ prompt: promptView(outcome.prompt, {}) }, 201);
}

/** `PATCH /v0/ai_visibility/prompts/{id}`: archived, brought back within the cap, or its text. */
export async function updateAiPrompt(asked: AiVisibilityAsked, id: string, body: unknown) {
	const library = libraryOf(asked);
	const input = parsed(ChangeAiPrompt, body);
	const cap = settingsOf(await asked.settings()).ai_visibility_prompts;
	const outcome = await library.updateVisibilityPrompt(id, {
		...(input.text !== undefined ? { text: input.text } : {}),
		...(input.archived !== undefined ? { archived: input.archived } : {}),
		cap,
		...asked.writer,
	});
	if (outcome === null) throw notFound(`there is no prompt ${id}`);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return json({ prompt: promptView(outcome.prompt, {}) });
}

// ---- What a run is given ------------------------------------------------------------

/**
 * What the hourly cron and a run by hand give the project's AI visibility:
 * its active prompts (oldest first, up to `ai_visibility_prompts`), its own
 * hosts (as the site audit's), brand, market and the day's cap; null where
 * the library or the settings are not bound.
 */
export async function aiVisibilityConfigOf(
	library: Pick<LibraryClient, "listVisibilityPrompts"> | undefined,
	flags: Pick<FlagStore, "projectSettings" | "siteHostsSeen"> | undefined,
	cloudflareHosts: string | undefined,
	now: number,
): Promise<AiVisibilityConfig | null> {
	if (!library || !flags) return null;
	const settings = settingsOf(await flags.projectSettings());
	const named = settings.site_hosts;
	const learned =
		named.length === 0 && !cloudflareHosts?.trim()
			? countedSiteHosts(await flags.siteHostsSeen(), now).map((row) => row.host)
			: [];
	const hosts = siteHostsOf(named, cloudflareHosts, learned).hosts;
	const prompts = (await library.listVisibilityPrompts(false))
		.slice(0, settings.ai_visibility_prompts)
		.map((prompt) => ({ id: prompt.id, text: prompt.text }));
	return {
		prompts,
		hosts,
		brand: settings.ai_visibility_brand,
		market: { country: settings.ai_visibility_country, language: settings.ai_visibility_language },
		daily_usd: settings.ai_visibility_daily_usd,
	};
}

// ---- The question -------------------------------------------------------------------

/** What `ai_visibility` reads: the project's state and the table, once made. */
export interface AiVisibilityReader {
	status(): Promise<{ table: boolean; providers: AiProviderConnection[] }>;
	tables(): Promise<readonly WarehouseTableRef[]>;
}

export function aiVisibilityReaderOf(deps: AiVisibilityDeps, project: string): AiVisibilityReader {
	return {
		status: () => deps.store.status(),
		tables: () => aiVisibilitySqlTables(deps, project),
	};
}

/** The project's AI visibility table SQL may read, once made. */
export async function aiVisibilitySqlTables(
	deps: AiVisibilityDeps | undefined,
	project: string,
): Promise<WarehouseTableRef[]> {
	if (!deps) return [];
	const state = await deps.store.status().catch(() => null);
	return aiTableRefs(deps.namespace, project, state?.table === true);
}

const dayIn = (ms: number, zone: string) =>
	new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date(ms));

const runOf = (answering: Answering) => async (sql: string) =>
	(await answering.engine.run({ sql, reads: [], tables: [], source: "raw" } as QueryPlan)).rows;

type Status = "ok" | "no_checks" | "not_configured";

/**
 * `ai_visibility`: each engine's citation rate by day, each prompt's, the
 * other domains most cited, and the site's own pages cited beside the
 * sessions an assistant sent them and the search crawls of them.
 */
export async function askAiVisibility(
	question: AiVisibilityQuestion,
	answering: Answering,
): Promise<unknown> {
	const setting = settingOf(question, answering);
	const window = windowOf(question.window, "-28d", setting.clock);
	const meta = {
		window: { from: window.from.toISOString(), to: window.to.toISOString() },
		timezone: setting.zone.name,
	};
	if (question.dry_run) return { kind: "ai_visibility", results: null, meta };
	// Checks are dated by their UTC day.
	const days = {
		from: dayIn(window.from.getTime(), "UTC"),
		to: dayIn(Math.max(window.from.getTime(), window.to.getTime() - 1), "UTC"),
	};
	const said = (status: Status, detail: string | null, more: object = {}) => ({
		kind: "ai_visibility",
		results: {
			status,
			detail,
			days,
			totals: null,
			engines: [],
			daily: [],
			prompts: [],
			domains: [],
			pages: [],
			table: null,
			...more,
		},
		meta,
	});
	const reader = answering.aiVisibility;
	if (!reader) return said("not_configured", NOT_BOUND);
	const location = new Map((await reader.tables()).map((one) => [one.name, one.location])).get(
		AI_CHECKS_TABLE.name,
	);
	if (location === undefined) {
		const state = await reader.status();
		return said(
			"no_checks",
			state.providers.length === 0
				? "No answer engine's key is given: give one on the Connections page, or with POST /v0/ai_visibility/engines/{provider}"
				: "No check is written yet: the day's run starts from 06:00 UTC, and writes its checks as it ends",
		);
	}
	const read = checkRowsOf(await runOf(answering)(aiVisibilityRowsSql(location, days))).filter(
		(row) =>
			(question.engine === undefined || row.engine === question.engine) &&
			(question.prompt_id === undefined || row.prompt_id === question.prompt_id),
	);
	const summary = summarizeAiVisibility(read);
	// The site's pages cited, beside the sessions assistants sent them and their search crawls.
	const [referred, crawled] = await Promise.all([
		summary.pages.length === 0
			? Promise.resolve(null)
			: answering.engine
					.run(aiReferralsQuery({ window, by: "page" }, buildOf(answering)))
					.then((result) => readAiReferralPages(result.rows))
					.catch(() => null),
		summary.pages.length === 0 || !answering.crawls
			? Promise.resolve(null)
			: answering
					.crawls(window, setting.zone.name)
					.then((one) => (one.status === "ok" || one.status === "partial" ? one.paths : null))
					.catch(() => null),
	]);
	const bare = (host: string) =>
		host
			.toLowerCase()
			.replace(/^www\./, "")
			.replace(/:\d+$/, "");
	const keyOf = (host: string, path: string) => `${bare(host)} ${path}`;
	const sessions = new Map(
		(referred ?? []).map((row) => [keyOf(row.host, row.path), row.sessions]),
	);
	const crawls = new Map<string, number>();
	for (const row of crawled ?? [])
		crawls.set(
			keyOf(row.host, row.path),
			(crawls.get(keyOf(row.host, row.path)) ?? 0) + row.requests,
		);
	return {
		kind: "ai_visibility",
		results: {
			status: read.length === 0 ? "no_checks" : "ok",
			detail: read.length === 0 ? "No check was made in these days" : null,
			days,
			...summary,
			engines: summary.engines.map((one) => ({
				...one,
				label: AI_ENGINES[one.engine as AiEngineId]?.label ?? one.engine,
			})),
			pages: summary.pages.map((page) => ({
				...page,
				ai_sessions: referred === null ? null : (sessions.get(keyOf(page.host, page.path)) ?? 0),
				search_crawls: crawled === null ? null : (crawls.get(keyOf(page.host, page.path)) ?? 0),
			})),
			table: AI_CHECKS_TABLE.name,
		},
		meta,
	};
}
