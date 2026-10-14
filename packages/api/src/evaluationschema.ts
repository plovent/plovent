/**
 * AI evaluations' shapes (API.md §5.43), for the OpenAPI document:
 * evaluations, their folders and backfills, the project's provider keys
 * and active key, the judge models and templates, Hog dry runs and one-off
 * runs, and scorers, as their routes answer them; and what each route
 * does, takes and answers, which `openapi.ts` lays into its paths.
 * PostHog's serializers' fields (products/ai_observability/backend/api/ at
 * 019dfc5109), each list as this API lists: `{<things>: […], has_more}`.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Instant = describe(v.string(), "ISO 8601");
const Json = v.record(v.string(), v.unknown());

const EvaluationType = v.picklist(["llm_judge", "hog", "sentiment"]);
const OutputType = v.picklist(["boolean", "numeric", "categorical", "sentiment"]);
const Target = v.picklist(["generation", "trace", "session"]);
const Provider = v.picklist([
	"openai",
	"anthropic",
	"gemini",
	"azure_openai",
	"openrouter",
	"openai_compatible",
	"workers_ai",
	"ai_gateway",
]);

export const ConditionSet = v.object({
	id: describe(v.string(), "Stable within the evaluation: at most 100 characters"),
	rollout_percentage: describe(
		v.number(),
		"0 to 100: the share of matching units sampled, by PostHog's md5 bucket of the generation's uuid, trace id or `$ai_session_id`; 100 unless sent",
	),
	properties: describe(
		v.array(Json),
		"Property filters (§5.2's event and person ones) every generation of the set must match",
	),
});

export const ModelConfiguration = v.object({
	provider: Provider,
	model: describe(
		v.string(),
		"At most 100 characters: `@cf/google/gemma-4-26b-a4b-it` on `workers_ai`",
	),
	provider_key_id: describe(
		v.nullable(v.string()),
		"A key of the project's of the same provider; null for the project's active key, or none on a keyless provider",
	),
	provider_key_name: v.optional(v.nullable(v.string())),
});

const evaluationFields = {
	name: describe(v.string(), "At most 400 characters"),
	description: v.string(),
	directory_id: describe(v.nullable(v.string()), "The folder it is in; null at the top"),
	enabled: describe(v.boolean(), "Whether it runs on new generations"),
	evaluation_type: EvaluationType,
	evaluation_config: describe(
		Json,
		'`{"prompt"}` for `llm_judge`; `{"source"}` for `hog`, its compiled `bytecode` answered beside; `{"source": "user_messages"}` for `sentiment`',
	),
	output_type: OutputType,
	output_config: describe(
		Json,
		"`boolean`: `allows_na`, `true_is_failure`; `numeric`: `min`, `max`, `step`, `allows_na`, `passing_rule {operator, threshold}`; `categorical`: `options [{key, label}]`, `selection_mode`, `allows_na`, `passing_rule {categories}`; `sentiment`: none",
	),
	conditions: describe(
		v.array(ConditionSet),
		"ORed between sets, ANDed within; with none it never runs",
	),
	target: describe(Target, "`generation` unless sent"),
	target_config: describe(
		Json,
		'For a trace or session: `{"strategy": "fixed_window", "window_seconds"}` or `{"strategy": "inactivity", "quiet_period_seconds", "max_age_seconds"}`; empty for a generation',
	),
	model_configuration: describe(
		v.nullable(ModelConfiguration),
		"An `llm_judge`'s provider and model; null for the other types",
	),
};

export const Evaluation = v.object({
	id: v.string(),
	...evaluationFields,
	status: describe(
		v.picklist(["active", "paused", "error"]),
		"`active` while enabled, `paused` when not, `error` when a run turned it off",
	),
	status_reason: describe(
		v.nullable(v.string()),
		"Why it is in `error`: `provider_key_required`, `provider_key_deleted`, `no_default_model`, `provider_key_invalid`, `provider_key_permission_denied`, `provider_key_quota_exceeded`, `provider_key_rate_limited`, `model_not_found`, `model_not_supported` or `hog_error`",
	),
	status_reason_detail: v.nullable(v.string()),
	created_at: Instant,
	updated_at: Instant,
	created_by: describe(v.nullable(v.string()), "The token that made it"),
	deleted: v.boolean(),
});

export const EvaluationRequest = v.object({
	name: evaluationFields.name,
	description: v.optional(v.string()),
	directory_id: v.optional(evaluationFields.directory_id),
	enabled: v.optional(v.boolean()),
	evaluation_type: EvaluationType,
	evaluation_config: v.optional(Json),
	output_type: OutputType,
	output_config: v.optional(Json),
	conditions: v.optional(v.array(ConditionSet)),
	target: v.optional(Target),
	target_config: v.optional(Json),
	model_configuration: v.optional(v.nullable(ModelConfiguration)),
});

export const EvaluationChange = v.object({
	...Object.fromEntries(
		Object.entries(EvaluationRequest.entries).map(([key, schema]) => [
			key,
			v.optional(schema as v.GenericSchema),
		]),
	),
	deleted: describe(v.optional(v.boolean()), "`true` deletes it; `false` brings it back"),
});

export const EvaluationList = v.object({
	evaluations: v.array(Evaluation),
	has_more: v.boolean(),
});

export const EvaluationDirectory = v.object({
	id: v.string(),
	name: describe(v.string(), "At most 400 characters, unique in the project in any case"),
	created_at: Instant,
	updated_at: Instant,
	created_by: v.nullable(v.string()),
	evaluation_count: describe(v.number(), "The evaluations in it, deleted ones left out"),
});

export const EvaluationDirectoryRequest = v.object({ name: v.string() });

export const EvaluationDirectoryList = v.object({
	directories: v.array(EvaluationDirectory),
});

export const LlmProviderKey = v.object({
	id: v.string(),
	provider: describe(
		v.picklist([
			"openai",
			"anthropic",
			"gemini",
			"azure_openai",
			"openrouter",
			"openai_compatible",
		]),
		"Fireworks, Together AI, MiniMax and Zeabur are `openai_compatible`, with their base URLs",
	),
	name: v.string(),
	state: describe(
		v.picklist(["unknown", "ok", "invalid", "error"]),
		"`ok` once the provider took it; a run's failure may move it",
	),
	error_message: v.nullable(v.string()),
	api_key_masked: describe(v.string(), "Its first four and last four characters: `sk-t...2345`"),
	azure_endpoint_display: v.nullable(v.string()),
	api_version_display: v.nullable(v.string()),
	base_url_display: v.nullable(v.string()),
	created_at: Instant,
	created_by: v.nullable(v.string()),
	last_used_at: v.nullable(v.string()),
});

export const LlmProviderKeyRequest = v.object({
	provider: LlmProviderKey.entries.provider,
	name: describe(v.string(), "At most 255 characters"),
	api_key: describe(v.string(), "Checked with the provider before it is kept, sealed"),
	azure_endpoint: v.optional(v.string()),
	api_version: v.optional(v.string()),
	base_url: v.optional(describe(v.string(), "A public HTTPS URL")),
	set_as_active: v.optional(
		describe(v.boolean(), "Make it the project's active key, the one keyless judges use"),
	),
});

export const LlmProviderKeyChange = v.object({
	provider: v.optional(
		describe(LlmProviderKey.entries.provider, "The key's own: a key's provider never changes"),
	),
	name: v.optional(v.string()),
	api_key: v.optional(v.string()),
	azure_endpoint: v.optional(v.string()),
	api_version: v.optional(v.string()),
	base_url: v.optional(v.string()),
});

export const LlmProviderKeyList = v.object({ llm_provider_keys: v.array(LlmProviderKey) });

export const LlmProviderKeyDependents = v.object({
	evaluations: v.array(v.object({ id: v.string(), name: v.string() })),
	alternative_keys: v.array(v.object({ id: v.string(), name: v.string(), provider: v.string() })),
});

export const LlmProviderKeyCheckRequest = v.object({
	provider: v.optional(describe(LlmProviderKey.entries.provider, "`openai` unless sent")),
	api_key: v.string(),
	azure_endpoint: v.optional(v.string()),
	api_version: v.optional(v.string()),
	base_url: v.optional(v.string()),
});

export const LlmProviderKeyCheck = v.object({
	state: LlmProviderKey.entries.state,
	error_message: v.nullable(v.string()),
	error_field: describe(v.nullable(v.string()), "The form field a failure belongs to"),
});

export const EvaluationConfig = v.object({
	active_provider_key: v.nullable(LlmProviderKey),
	created_at: Instant,
	updated_at: Instant,
});

export const EvaluationConfigChange = v.object({
	active_provider_key: describe(v.string(), "An `ok` key's id"),
});

export const LlmModelList = v.object({
	models: v.array(
		v.object({
			id: v.string(),
			name: v.string(),
			provider: v.string(),
			description: v.string(),
			is_recommended: v.boolean(),
		}),
	),
	providers: describe(
		v.array(
			v.object({
				provider: v.string(),
				model_count: v.number(),
				requires_provider_key: describe(
					v.boolean(),
					"Whether its models are listed only with a key of the project's",
				),
			}),
		),
		"Each provider listed, and how many of its models",
	),
});

export const EvaluationTemplateList = v.object({ templates: v.array(Json) });

export const TestHogRequest = v.object({
	source: describe(v.string(), "Hog returning a boolean, a finite number or category keys"),
	output_type: v.optional(v.picklist(["boolean", "numeric", "categorical"])),
	output_config: v.optional(Json),
	sample_count: v.optional(describe(v.number(), "1 to 10 recent units; 5 unless sent")),
	allows_na: v.optional(v.boolean()),
	conditions: v.optional(v.array(Json)),
	target: v.optional(Target),
	target_config: v.optional(Json),
});

export const TestHogAnswer = v.object({
	results: v.array(Json),
	message: v.optional(v.string()),
});

export const EvaluationRunRequest = v.object({
	evaluation_id: v.string(),
	target_event_id: describe(v.string(), "The generation's uuid"),
	timestamp: describe(v.string(), "The generation's time, near which it is read"),
	event: v.optional(describe(v.string(), "The event's name: `$ai_generation` unless sent")),
	distinct_id: v.optional(v.nullable(v.string())),
});

export const EvaluationRun = v.object({
	uuid: describe(v.string(), "The `$ai_evaluation` event's"),
	event: v.literal("$ai_evaluation"),
	properties: Json,
});

const BackfillCondition = v.object({
	properties: v.array(Json),
	rollout_percentage: v.number(),
});

export const EvaluationBackfill = v.object({
	id: v.string(),
	status: v.picklist(["running", "completed", "cancelled"]),
	target: describe(Target, "The evaluation's when the backfill began"),
	window_start: Instant,
	window_end: Instant,
	conditions: describe(v.array(BackfillCondition), "Frozen when it began"),
	rerun_existing: describe(
		v.boolean(),
		"Whether units judged already are judged again, their verdicts beside the earlier ones",
	),
	total_count: describe(v.number(), "The units the window held when it began"),
	dispatched_count: v.number(),
	skipped_count: v.number(),
	failed_count: v.number(),
	remaining_count: describe(v.nullable(v.number()), "Counted again when it ends; null before"),
	created_by: v.nullable(v.string()),
	created_at: Instant,
	finished_at: v.nullable(Instant),
});
export const EvaluationBackfillList = v.object({
	backfills: v.array(EvaluationBackfill),
	has_more: v.boolean(),
});
export const EvaluationBackfillRequest = v.object({
	window_start: describe(v.string(), "Within the last 30 days"),
	window_end: describe(
		v.string(),
		"In the past: 30 seconds ago at the latest, and past the settle horizon for a trace or session",
	),
	conditions: v.optional(
		describe(
			v.array(
				v.object({
					id: v.string(),
					rollout_percentage: v.optional(v.number()),
					properties: v.optional(v.array(Json)),
				}),
			),
			"The evaluation's own unless sent",
		),
	),
	rerun_existing: v.optional(v.boolean()),
});
export const EvaluationBackfillEstimate = v.object({
	total_units: v.number(),
	already_evaluated_units: v.number(),
	unit: Target,
	window_start: describe(Instant, "As the window was held to"),
	window_end: Instant,
});

const ScorerKind = v.picklist(["categorical", "numeric", "boolean"]);
const ScorerConfig = describe(
	Json,
	"By kind. `categorical`: `options [{key, label}]` (1 or more, keys unique, `^[a-z0-9]+(?:[_-][a-z0-9]+)*$` once stripped and lower-cased, at most 128; labels at most 256), `selection_mode` `single` or `multiple`, `min_selections`, `max_selections`, `passing_rule {categories}`. `numeric`: `min`, `max`, `step` above 0, `passing_rule {operator: gte | lte, threshold}`. `boolean`: `true_is_failure`, `true_label`, `false_label`",
);

export const ScoreDefinition = v.object({
	id: v.string(),
	name: describe(v.string(), "At most 255 characters"),
	description: v.string(),
	kind: describe(ScorerKind, "Fixed when it is made"),
	archived: v.boolean(),
	current_version: describe(v.number(), "From 1"),
	current_version_id: v.string(),
	config: ScorerConfig,
	created_by: describe(v.nullable(v.string()), "The token that made it"),
	created_at: Instant,
	updated_at: Instant,
});
export const ScoreDefinitionList = v.object({
	score_definitions: v.array(ScoreDefinition),
	has_more: v.boolean(),
});
export const ScoreDefinitionRequest = v.object({
	name: ScoreDefinition.entries.name,
	description: v.optional(v.nullable(v.string())),
	kind: ScorerKind,
	archived: v.optional(v.boolean()),
	config: ScorerConfig,
});
export const ScoreDefinitionChange = v.object({
	name: v.optional(ScoreDefinition.entries.name),
	description: v.optional(v.nullable(v.string())),
	archived: v.optional(v.boolean()),
});
export const ScoreDefinitionNewVersion = v.object({
	config: ScorerConfig,
	name: v.optional(ScoreDefinition.entries.name),
	description: v.optional(v.nullable(v.string())),
	base_version: v.optional(
		describe(v.number(), "The version read: refused (409) where another came after it"),
	),
});
export const ScoreDefinitionVersion = v.object({
	id: v.string(),
	definition_id: v.string(),
	version: v.number(),
	kind: ScorerKind,
	config: ScorerConfig,
	created_at: Instant,
	created_by: v.nullable(v.string()),
});
export const ScoreDefinitionVersionList = v.object({
	versions: v.array(ScoreDefinitionVersion),
	count: describe(v.number(), "Every version"),
	next_cursor: v.nullable(v.string()),
});

/** The components `openapi.ts` lists, by name. */
export const COMPONENTS = {
	ConditionSet,
	ModelConfiguration,
	Evaluation,
	EvaluationRequest,
	EvaluationChange,
	EvaluationList,
	EvaluationDirectory,
	EvaluationDirectoryRequest,
	EvaluationDirectoryList,
	LlmProviderKey,
	LlmProviderKeyRequest,
	LlmProviderKeyChange,
	LlmProviderKeyList,
	LlmProviderKeyDependents,
	LlmProviderKeyCheckRequest,
	LlmProviderKeyCheck,
	EvaluationConfig,
	EvaluationConfigChange,
	LlmModelList,
	EvaluationTemplateList,
	TestHogRequest,
	TestHogAnswer,
	EvaluationRunRequest,
	EvaluationRun,
	EvaluationBackfill,
	EvaluationBackfillList,
	EvaluationBackfillRequest,
	EvaluationBackfillEstimate,
	ScoreDefinition,
	ScoreDefinitionList,
	ScoreDefinitionRequest,
	ScoreDefinitionChange,
	ScoreDefinitionNewVersion,
	ScoreDefinitionVersion,
	ScoreDefinitionVersionList,
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string, schema?: Record<string, unknown>) => Doc;
	id: Doc;
}

type EvaluationOperation = Extract<
	OperationId,
	| "listEvaluations"
	| "createEvaluation"
	| "testEvaluationHog"
	| "evaluation"
	| "updateEvaluation"
	| "listEvaluationBackfills"
	| "createEvaluationBackfill"
	| "estimateEvaluationBackfill"
	| "evaluationBackfill"
	| "cancelEvaluationBackfill"
	| "runEvaluation"
	| "listEvaluationDirectories"
	| "createEvaluationDirectory"
	| "updateEvaluationDirectory"
	| "deleteEvaluationDirectory"
	| "evaluationConfig"
	| "updateEvaluationConfig"
	| "listLlmModels"
	| "listEvaluationTemplates"
	| "listLlmProviderKeys"
	| "createLlmProviderKey"
	| "llmProviderKey"
	| "updateLlmProviderKey"
	| "deleteLlmProviderKey"
	| "validateLlmProviderKey"
	| "llmProviderKeyDependents"
	| "checkLlmProviderKey"
	| "listScoreDefinitions"
	| "createScoreDefinition"
	| "scoreDefinition"
	| "updateScoreDefinition"
	| "newScoreDefinitionVersion"
	| "scoreDefinitionVersions"
	| "scoreDefinitionVersion"
>;

/** What each AI evaluations route does, takes and answers. */
export function evaluationDocs(h: DocHelpers): Record<EvaluationOperation, Doc> {
	const { answer, body, failures, query, id } = h;
	const backfill = { name: "backfill", in: "path", required: true, schema: { type: "string" } };
	const version = { name: "version", in: "path", required: true, schema: { type: "string" } };
	return {
		listEvaluations: {
			summary: "The project's evaluations, newest first, PostHog's filters: deleted ones are gone",
			parameters: [
				query("search", "Text in the name or description, any case"),
				query("enabled", "`true` or `false`", { type: "boolean" }),
				query("evaluation_type", "`llm_judge`, `hog` or `sentiment`"),
				query("directory_id", "Only those in this folder"),
				query("directory_id__isnull", "`true` for those at the top", { type: "boolean" }),
				query("id__in", "Only these ids, comma-separated"),
				query("order_by", "`created_at`, `updated_at` or `name`, `-` first for descending"),
				query("limit", "1 to 1000; default 100", { type: "integer", minimum: 1, maximum: 1000 }),
				query("offset", "How many to pass over", { type: "integer", minimum: 0 }),
			],
			responses: {
				"200": answer("The evaluations", "EvaluationList"),
				...failures(400, 401, 403, 404),
			},
		},
		createEvaluation: {
			summary:
				"Make an evaluation: an LLM judge, Hog code or a sentiment classifier, run on each sampled generation its conditions match, or its whole trace or session once settled. It starts off unless `enabled`",
			requestBody: { required: true, ...body("EvaluationRequest") },
			responses: {
				"201": answer("The evaluation", "Evaluation"),
				...failures(400, 401, 403, 404, 413),
			},
		},
		testEvaluationHog: {
			summary:
				"Run Hog over 1 to 10 recent generations, traces or sessions, saving nothing and emitting nothing. Needs `llm_analytics:read` too",
			requestBody: { required: true, ...body("TestHogRequest") },
			responses: {
				"200": answer("Each sample's result", "TestHogAnswer"),
				...failures(400, 401, 403, 404, 422, 429, 502),
			},
		},
		evaluation: {
			summary: "An evaluation, by id",
			parameters: [id],
			responses: {
				"200": answer("The evaluation", "Evaluation"),
				...failures(401, 403, 404),
			},
		},
		updateEvaluation: {
			summary:
				"Change an evaluation; `deleted: true` deletes it, softly. There is no DELETE (405), as in PostHog",
			parameters: [id],
			requestBody: { required: true, ...body("EvaluationChange") },
			responses: {
				"200": answer("The evaluation, changed", "Evaluation"),
				...failures(400, 401, 403, 404, 409, 413),
			},
		},
		listEvaluationBackfills: {
			summary: "An evaluation's backfills, newest first",
			parameters: [
				id,
				query("limit", "1 to 1000; default 100", { type: "integer", minimum: 1, maximum: 1000 }),
				query("offset", "How many to pass over", { type: "integer", minimum: 0 }),
			],
			responses: {
				"200": answer("The backfills", "EvaluationBackfillList"),
				...failures(400, 401, 403, 404),
			},
		},
		createEvaluationBackfill: {
			summary:
				"Rerun an enabled evaluation over the last 30 days' generations its conditions match, frozen as they are now. Needs `llm_analytics:read` too",
			parameters: [id],
			requestBody: { required: true, ...body("EvaluationBackfillRequest") },
			responses: {
				"201": answer("The backfill", "EvaluationBackfill"),
				...failures(400, 401, 403, 404, 422, 429, 502),
			},
		},
		estimateEvaluationBackfill: {
			summary:
				"How many units a backfill over the window would run, without starting it. Needs `llm_analytics:read` too",
			parameters: [id],
			requestBody: { required: true, ...body("EvaluationBackfillRequest") },
			responses: {
				"200": answer("The estimate", "EvaluationBackfillEstimate"),
				...failures(400, 401, 403, 404, 422, 429, 502),
			},
		},
		evaluationBackfill: {
			summary: "One of an evaluation's backfills",
			parameters: [id, backfill],
			responses: {
				"200": answer("The backfill", "EvaluationBackfill"),
				...failures(401, 403, 404),
			},
		},
		cancelEvaluationBackfill: {
			summary: "Stop a backfill; what it queued already still runs",
			parameters: [id, backfill],
			responses: {
				"200": answer("The backfill, cancelled, or as it ended", "EvaluationBackfill"),
				...failures(401, 403, 404),
			},
		},
		runEvaluation: {
			summary:
				"Judge one generation now, read by its uuid near its time, and answer the `$ai_evaluation` it emits. Needs `llm_analytics:read` too",
			requestBody: { required: true, ...body("EvaluationRunRequest") },
			responses: {
				"200": answer("The event emitted", "EvaluationRun"),
				...failures(400, 401, 403, 404, 422, 429, 502),
			},
		},
		listEvaluationDirectories: {
			summary: "The project's evaluation folders, by name",
			responses: {
				"200": answer("The folders", "EvaluationDirectoryList"),
				...failures(400, 401, 403, 404),
			},
		},
		createEvaluationDirectory: {
			summary: "Make a folder",
			requestBody: { required: true, ...body("EvaluationDirectoryRequest") },
			responses: {
				"201": answer("The folder", "EvaluationDirectory"),
				...failures(400, 401, 403, 404),
			},
		},
		updateEvaluationDirectory: {
			summary: "Rename a folder",
			parameters: [id],
			requestBody: { required: true, ...body("EvaluationDirectoryRequest") },
			responses: {
				"200": answer("The folder", "EvaluationDirectory"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		deleteEvaluationDirectory: {
			summary: "Delete a folder: its evaluations move to the top",
			parameters: [id],
			responses: { "204": { description: "Deleted" }, ...failures(401, 403, 404, 409) },
		},
		evaluationConfig: {
			summary: "The project's evaluation settings: its active provider key",
			responses: {
				"200": answer("The settings", "EvaluationConfig"),
				...failures(401, 403, 404),
			},
		},
		updateEvaluationConfig: {
			summary: "Set the active provider key: an `ok` key the judges with no key of their own use",
			requestBody: { required: true, ...body("EvaluationConfigChange") },
			responses: {
				"200": answer("The settings", "EvaluationConfig"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		listLlmModels: {
			summary:
				"The models a judge may use: Workers AI's curated judges, and a provider's with a key of the project's",
			parameters: [
				query("provider", "One provider's: any of the eight"),
				query("key_id", "The models this key of the project's reaches, from its provider"),
			],
			responses: {
				"200": answer("The models", "LlmModelList"),
				...failures(400, 401, 403, 404),
			},
		},
		listEvaluationTemplates: {
			summary: "PostHog's evaluation templates, to start from",
			responses: {
				"200": answer("The templates", "EvaluationTemplateList"),
				...failures(400, 401, 403),
			},
		},
		listLlmProviderKeys: {
			summary: "The project's provider keys, newest first, masked",
			responses: {
				"200": answer("The keys", "LlmProviderKeyList"),
				...failures(401, 403, 404),
			},
		},
		createLlmProviderKey: {
			summary:
				"Keep a provider key: checked with the provider by a live call, then sealed with ENCRYPTION_KEY. Making it the active key needs `evaluation:write` too",
			requestBody: { required: true, ...body("LlmProviderKeyRequest") },
			responses: {
				"201": answer("The key, masked", "LlmProviderKey"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		llmProviderKey: {
			summary: "A provider key, masked",
			parameters: [id],
			responses: {
				"200": answer("The key", "LlmProviderKey"),
				...failures(401, 403, 404),
			},
		},
		updateLlmProviderKey: {
			summary: "Rename a key, or replace it: a new key is checked before it is kept",
			parameters: [id],
			requestBody: { required: true, ...body("LlmProviderKeyChange") },
			responses: {
				"200": answer("The key", "LlmProviderKey"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		deleteLlmProviderKey: {
			summary:
				"Delete a key; `?replacement_key_id=` moves its evaluations to another of the provider's, else the enabled ones go to `error`. The active key, or one evaluations run on, needs `evaluation:write` too",
			parameters: [id, query("replacement_key_id", "Another key of the same provider")],
			responses: { "204": { description: "Deleted" }, ...failures(400, 401, 403, 404, 409) },
		},
		validateLlmProviderKey: {
			summary: "Check a kept key with its provider again, by a live call, and keep its state",
			parameters: [id],
			responses: {
				"200": answer("The key", "LlmProviderKey"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		llmProviderKeyDependents: {
			summary: "The evaluations a key runs, and the provider's other `ok` keys to move them to",
			parameters: [id],
			responses: {
				"200": answer("Its evaluations and alternatives", "LlmProviderKeyDependents"),
				...failures(401, 403, 404),
			},
		},
		checkLlmProviderKey: {
			summary: "Check a key with its provider without keeping it",
			requestBody: { required: true, ...body("LlmProviderKeyCheckRequest") },
			responses: {
				"200": answer("Its state", "LlmProviderKeyCheck"),
				...failures(400, 401, 403),
			},
		},
		listScoreDefinitions: {
			summary: "The project's scorers, with their current versions",
			parameters: [
				query("search", "Text in the name or description"),
				query("kind", "`categorical`, `numeric` or `boolean`"),
				query("archived", "`true` or `false`", { type: "boolean" }),
				query(
					"order_by",
					"`name`, `kind`, `created_at`, `updated_at` or `current_version`, comma-separated, `-` first for descending",
				),
				query("limit", "1 to 1000; default 100", { type: "integer", minimum: 1, maximum: 1000 }),
				query("offset", "How many to pass over", { type: "integer", minimum: 0 }),
			],
			responses: {
				"200": answer("The scorers", "ScoreDefinitionList"),
				...failures(400, 401, 403, 404),
			},
		},
		createScoreDefinition: {
			summary: "Make a scorer: its first version",
			requestBody: { required: true, ...body("ScoreDefinitionRequest") },
			responses: {
				"201": answer("The scorer", "ScoreDefinition"),
				...failures(400, 401, 403, 404, 413),
			},
		},
		scoreDefinition: {
			summary: "A scorer, by id",
			parameters: [id],
			responses: {
				"200": answer("The scorer", "ScoreDefinition"),
				...failures(401, 403, 404),
			},
		},
		updateScoreDefinition: {
			summary: "Rename, describe or archive a scorer: its config changes only by a new version",
			parameters: [id],
			requestBody: { required: true, ...body("ScoreDefinitionChange") },
			responses: {
				"200": answer("The scorer", "ScoreDefinition"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		newScoreDefinitionVersion: {
			summary: "A new version of a scorer's config: refused (409) where `base_version` is stale",
			parameters: [id],
			requestBody: { required: true, ...body("ScoreDefinitionNewVersion") },
			responses: {
				"200": answer("The scorer", "ScoreDefinition"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		scoreDefinitionVersions: {
			summary: "A scorer's versions, newest first",
			parameters: [
				id,
				query("limit", "1 to 100; default 50", { type: "integer", minimum: 1, maximum: 100 }),
				query("cursor", "The `next_cursor` of the page before"),
			],
			responses: {
				"200": answer("The versions", "ScoreDefinitionVersionList"),
				...failures(400, 401, 403, 404),
			},
		},
		scoreDefinitionVersion: {
			summary: "One version of a scorer, by the version's id",
			parameters: [id, version],
			responses: {
				"200": answer("The version", "ScoreDefinitionVersion"),
				...failures(400, 401, 403, 404),
			},
		},
	};
}
