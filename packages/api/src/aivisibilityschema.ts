/**
 * AI visibility (API.md §5.72): what its routes take, as the routes
 * (`aivisibility.ts`) validate it, and answer, for the OpenAPI document and
 * the app. Valibot alone, so the app reads its types without the reader
 * behind the routes.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

/** The answer engines a provider's key asks, by id. */
export const AI_ENGINE_ID = v.picklist([
	"claude-web-search",
	"openai-web-search",
	"perplexity-api",
	"chatgpt-app",
	"google-ai-overview",
	"google-ai-mode",
	"gemini-app",
]);

export const AI_PROVIDER = v.picklist(["anthropic", "openai", "perplexity", "dataforseo"]);

/** An API key as the provider's console shows it. */
const ApiKey = v.strictObject({
	api_key: v.pipe(v.string(), v.trim(), v.minLength(8), v.maxLength(400)),
});

/** DataForSEO's API login and password (its dashboard, API Access): not the account's own. */
const Login = v.strictObject({
	login: v.pipe(v.string(), v.trim(), v.minLength(3), v.maxLength(200)),
	password: v.pipe(v.string(), v.minLength(8), v.maxLength(200)),
});

const Credentials = v.union([ApiKey, Login]);

/** A model's id, as the provider names it: Anthropic's and OpenAI's alone take one. */
const Model = v.pipe(
	v.string(),
	v.trim(),
	v.regex(/^[a-z0-9][a-z0-9.\-_]{1,79}$/, "a model id, such as `claude-opus-5-5` or `gpt-6-luna`"),
);

const Engines = v.pipe(v.array(AI_ENGINE_ID), v.minLength(1), v.maxLength(7));

export const ConnectAiEngine = v.strictObject({
	credentials: Credentials,
	/** The engines it asks; all the provider's unless said. */
	engines: v.optional(Engines),
	model: v.optional(v.nullable(Model)),
});

export const ChangeAiEngine = v.strictObject({
	credentials: v.optional(Credentials),
	engines: v.optional(Engines),
	model: v.optional(v.nullable(Model)),
	paused: v.optional(v.boolean()),
});

/** A prompt, as a buyer would ask an assistant: no control characters. */
const PromptText = v.pipe(
	v.string(),
	v.trim(),
	v.minLength(3),
	v.maxLength(2000),
	// oxlint-disable-next-line no-control-regex -- control characters are what is refused.
	v.regex(/^[^\u0000-\u0008\u000b-\u001f\u007f]*$/u, "no control characters"),
);

export const NewAiPrompt = v.strictObject({ text: PromptText });

export const ChangeAiPrompt = v.strictObject({
	text: v.optional(PromptText),
	archived: v.optional(v.boolean()),
});

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Problem = describe(
	v.object({ code: v.string(), message: v.string(), fix: v.string() }),
	"Why the provider refused, and exactly what to do",
);

const AiProviderView = describe(
	v.object({
		provider: AI_PROVIDER,
		label: v.string(),
		credential: describe(
			v.object({ kind: v.picklist(["api_key", "login"]), hint: v.string() }),
			"The key's last four characters, or the login; never the key or the password",
		),
		engines: v.array(AI_ENGINE_ID),
		model: v.nullable(v.string()),
		status: v.picklist(["active", "paused"]),
		problem: v.nullable(Problem),
		created_at: v.number(),
		created_by: v.nullable(v.string()),
		updated_at: v.number(),
		last_check_at: v.nullable(v.number()),
	}),
	"A provider's key given: never the key",
);

const AiEngineView = describe(
	v.object({
		engine: AI_ENGINE_ID,
		provider: AI_PROVIDER,
		label: v.string(),
		model: v.string(),
		model_settable: v.boolean(),
		measured_usd: describe(
			v.number(),
			"What a check cost PostHog's measurements, in US dollars: a guide, the provider's bill is the owner's",
		),
		on: v.boolean(),
	}),
	"An answer engine, and whether a key turns it on",
);

const AiRun = describe(
	v.object({
		id: v.string(),
		trigger: v.picklist(["daily", "manual"]),
		day: v.string(),
		status: v.picklist(["running", "completed", "stopped", "failed"]),
		started_at: v.number(),
		updated_at: v.number(),
		finished_at: v.nullable(v.number()),
		created_by: v.nullable(v.string()),
		prompts: v.number(),
		engines: v.array(v.string()),
		checks: v.number(),
		failed: v.number(),
		spent_usd: v.number(),
		halted: describe(v.array(AI_PROVIDER), "Providers refused for good, asked no more by the run"),
		stopped: v.nullable(v.picklist(["budget", "no_engines", "disconnected"])),
		written: v.number(),
		error: v.nullable(Problem),
	}),
	"One day's run: each active prompt asked of each engine on, until the day's cap",
);

const AiPromptView = describe(
	v.object({
		id: v.string(),
		text: v.string(),
		archived: v.boolean(),
		agent_made: v.boolean(),
		created_at: v.number(),
		created_by: v.string(),
		updated_at: v.number(),
		last_checked_at: v.nullable(v.string()),
	}),
	"A prompt: a question a buyer might ask an answer engine",
);

const AiVisibilityStatus = describe(
	v.object({
		status: describe(
			v.picklist(["on", "no_engines", "no_prompts", "not_configured"]),
			"`on`: a prompt is active and an engine is on; `no_engines`: no provider's key is given; `no_prompts`: none is active",
		),
		notice: describe(
			v.string(),
			"What is sent where: each prompt's text, the country and the language, to the providers whose keys are given, billed to the owner's own accounts",
		),
		settings: v.object({
			prompts: v.number(),
			daily_usd: v.number(),
			brand: v.nullable(v.string()),
			country: v.string(),
			language: v.string(),
		}),
		providers: v.array(AiProviderView),
		engines: v.array(AiEngineView),
		today: v.object({ day: v.string(), spent_usd: v.number(), calls: v.number() }),
		prompts: v.object({ active: v.number(), cap: v.number() }),
		runs: v.array(AiRun),
		table: v.nullable(v.object({ name: v.string(), description: v.string() })),
	}),
	"The project's AI visibility: its engines, settings, the day's spending and runs",
);

export const COMPONENTS = {
	AiVisibilityStatus,
	AiVisibilityProvider: describe(
		v.object({ provider: AiProviderView }),
		"The provider's key kept: never the key",
	),
	AiVisibilityRunStarted: describe(v.object({ run: AiRun }), "The run started"),
	AiVisibilityPrompts: describe(
		v.object({
			results: v.array(AiPromptView),
			active: v.number(),
			cap: v.number(),
		}),
		"The prompts, oldest first, and how many may be active",
	),
	AiVisibilityPrompt: describe(v.object({ prompt: AiPromptView }), "The prompt"),
	ConnectAiEngine: describe(
		ConnectAiEngine,
		"A provider's key (`api_key`; DataForSEO's API `login` and `password`), the engines it asks (all the provider's unless said) and, for Anthropic and OpenAI, the model",
	),
	ChangeAiEngine: describe(ChangeAiEngine, "Engines, model, paused or not, a new key"),
	NewAiPrompt: describe(NewAiPrompt, "The prompt, as a buyer would ask an assistant"),
	ChangeAiPrompt: describe(ChangeAiPrompt, "Its text, or archived (asked no more) or back"),
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string) => Doc;
}

type AiOperation = Extract<
	OperationId,
	| "aiVisibility"
	| "connectAiEngine"
	| "updateAiEngine"
	| "removeAiEngine"
	| "runAiVisibility"
	| "listAiVisibilityPrompts"
	| "createAiVisibilityPrompt"
	| "updateAiVisibilityPrompt"
>;

export function aiVisibilityDocs(h: DocHelpers): Record<AiOperation, Doc> {
	const { answer, body, failures, query } = h;
	return {
		aiVisibility: {
			summary:
				"The project's AI visibility (§5.72): its answer engines and keys given, settings, the day's spending, the last runs, and the `ai_visibility_checks` table SQL reads",
			responses: {
				"200": answer("Its state", "AiVisibilityStatus"),
				...failures(401, 403, 404),
			},
		},
		connectAiEngine: {
			summary:
				"Give a provider's key (§5.72; `{id}` is `anthropic`, `openai`, `perplexity` or `dataforseo`): sealed, never said back, its engines asked from the next run; a person's, never the agent template's. No call is made to test it: a key refused is said on the provider at its first call",
			requestBody: { required: true, ...body("ConnectAiEngine") },
			responses: {
				"200": answer("The provider's key kept", "AiVisibilityProvider"),
				...failures(400, 401, 403, 404),
			},
		},
		updateAiEngine: {
			summary:
				"Change a provider's engines or model, pause or resume it, or give it a new key (§5.72): an engine turned off is asked no more from its next call",
			requestBody: { required: true, ...body("ChangeAiEngine") },
			responses: {
				"200": answer("The provider", "AiVisibilityProvider"),
				...failures(400, 401, 403, 404),
			},
		},
		removeAiEngine: {
			summary:
				"Remove a provider's key (§5.72): its engines asked no more from their next call; the checks kept",
			responses: {
				"200": answer("The provider as it was", "AiVisibilityProvider"),
				...failures(401, 403, 404),
			},
		},
		runAiVisibility: {
			summary:
				"Run AI visibility's checks now (§5.72), where none runs and the day's four by hand allow it: the day's cap still holds",
			responses: {
				"202": answer("The run started", "AiVisibilityRunStarted"),
				...failures(401, 403, 404, 409),
			},
		},
		listAiVisibilityPrompts: {
			summary: "AI visibility's prompts (§5.72), oldest first: the active ones, or all",
			parameters: [query("archived", "`true` for the archived ones too")],
			responses: {
				"200": answer("The prompts", "AiVisibilityPrompts"),
				...failures(401, 403, 404),
			},
		},
		createAiVisibilityPrompt: {
			summary:
				"Add a prompt (§5.72), asked of each engine on from the next run: refused 409 past `ai_visibility_prompts` or where an active prompt asks the same",
			requestBody: { required: true, ...body("NewAiPrompt") },
			responses: {
				"201": answer("The prompt", "AiVisibilityPrompt"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		updateAiVisibilityPrompt: {
			summary:
				"Change a prompt's text, or archive it (asked no more; its checks kept) or bring it back within the cap (§5.72)",
			requestBody: { required: true, ...body("ChangeAiPrompt") },
			responses: {
				"200": answer("The prompt", "AiVisibilityPrompt"),
				...failures(400, 401, 403, 404, 409),
			},
		},
	};
}
