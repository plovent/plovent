/**
 * AI evaluations (API.md §5.43): the evaluations themselves, their folders,
 * PostHog's templates, Hog dry runs and one-off runs, as PostHog's API
 * answers them (products/ai_observability/backend/api/ at 019dfc5109:
 * evaluations.py's `EvaluationViewSet`, `EvaluationSerializer` and
 * `test_hog`; evaluation_runs.py; evaluation_directories.py). The active key
 * and the judge models are `providerkeys.ts`'s, beside the keys they choose
 * among.
 *
 * An evaluation is a document of the project's flags object. A write runs
 * PostHog's serializer — each field's check in its order, with DRF's
 * messages, then `validate` — and then the model's `save()`
 * (`saveEvaluationModel`), which coerces its status, checks and normalizes
 * its configs, compiles its Hog and each condition set. The definitions copy
 * ingest reads carries the enabled ones, so a write that changes one is
 * followed by `forget()`.
 *
 * Where plovent differs, by design:
 * - **Who runs a judge.** Besides PostHog's six providers on a key of the
 *   project's, `workers_ai` (the deployment's `AI` binding) and `ai_gateway`
 *   (AI Gateway's catalogue, paid with Unified Billing) need no key; Clef on
 *   Workers AI stands where PostHog's System One does, its numeric bounds
 *   required as System One's are. Enabling checks that the evaluation can
 *   run here: that the deployment runs evaluations at all, a key provider's
 *   `ok` key and `ENCRYPTION_KEY` to open it, the `AI` binding for Workers AI
 *   and for sentiment (Clef), a gateway for AI Gateway. A draft is kept
 *   regardless. A judge needs a model: PostHog's model-less configs are not
 *   built.
 * - **Unknown fields are refused** (§3.3), a condition's too, where PostHog
 *   drops them; a read-only one is named as such.
 * - **A one-off run is synchronous**: judged now, answered with the event it
 *   emitted, where PostHog starts a workflow and answers at once.
 * - **Not built**: access control, feature flags (numeric and categorical
 *   evaluations are on), the activity log, reports, the MCP slim list, and
 *   PostHog's telemetry.
 */

import {
	compileEvaluationHog,
	DailyCapReached,
	DEFAULT_WORKERS_AI_MODEL,
	EVALUATION_TARGETS,
	EVALUATION_TEMPLATES,
	EVALUATION_TEST_LOOKBACK_DAYS,
	EVALUATION_TYPES,
	EvaluationConfigError,
	type EvaluationStatusFields,
	type EvaluationTarget,
	type EvaluationType,
	EvaluationValidationError,
	evaluationUsesModelConfiguration,
	type GenerationEvent,
	generationHogSample,
	HogCompileError,
	type HogTestSample,
	isClefModel,
	isNonChatModel,
	type ModelConfiguration,
	OUTPUT_TYPES,
	type OutputType,
	PROVIDERS,
	runHogEvalOverRecentSessions,
	runHogEvalOverRecentTraces,
	SESSION_EVAL_DEFAULT_QUIET_PERIOD_SECONDS,
	SESSION_EVAL_MAX_QUIET_PERIOD_SECONDS,
	SESSION_EVAL_MIN_QUIET_PERIOD_SECONDS,
	type StatusReason,
	type StoredEvaluation,
	type StoredEvaluationConfig,
	type StoredEvaluationDirectory,
	type StoredProviderKey,
	saveEvaluationModel,
	TRACE_EVAL_DEFAULT_WINDOW_SECONDS,
	TRACE_EVAL_MAX_WINDOW_SECONDS,
	TRACE_EVAL_MIN_WINDOW_SECONDS,
	validateEvaluationConfigs,
	validateTargetConfig,
} from "@plovent/evaluations";
import type { EvaluationDoc, FlagStore } from "@plovent/flags";
import {
	type EventColumn,
	type EventColumnName,
	eventsList,
	type FilterNode,
	lateBuilt,
	readTime,
	type TimeWindow,
	Zone,
} from "@plovent/query";
import * as v from "valibot";
import { actionIdsIn, loadActions } from "./actions.ts";
import { eachRow } from "./aitraces.ts";
import { cohortIdsIn, loadCohorts } from "./cohorts.ts";
import {
	booleanField,
	charField,
	choiceField,
	DRF,
	objectBody,
	onlyFields,
	pythonType,
} from "./drf.ts";
import { ApiError, invalid, json, notConfigured, notFound } from "./errors.ts";
import { docRefused, type EvaluationRoute } from "./evaluationroutes.ts";
import { evaluationUnitReads } from "./evaluationunits.ts";
import { readFilters } from "./filters.ts";
import { groupTypesOf, namesGroupTypes } from "./groups.ts";
import { filterContextOf } from "./hogfunctions.ts";
import { problemOf } from "./issues.ts";
import { one, readParams } from "./params.ts";
import { buildOf, priced } from "./question.ts";
import { booleanParam, pageParams } from "./savedinsights.ts";
import { Filters } from "./schema.ts";
import { uuidOf } from "./surveys.ts";
import { iso } from "./time.ts";

const DAY_MS = 86_400_000;

/** Compiled Hog, as the evaluation runs it. */
type Bytecode = ReturnType<typeof compileEvaluationHog>;

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const sent = (body: Record<string, unknown>, key: string): boolean =>
	Object.hasOwn(body, key) && body[key] !== undefined;

const asEvaluation = (doc: EvaluationDoc): StoredEvaluation => doc as unknown as StoredEvaluation;

// ---- What the store keeps ---------------------------------------------------------------

/** An evaluation by id, a deleted one only where asked: PostHog's `get_object_or_404`, its message. */
async function storedEvaluation(
	store: FlagStore,
	id: string,
	deletedToo = false,
): Promise<StoredEvaluation> {
	const doc = await store.evaluationDoc("evaluation", id);
	const evaluation = doc ? asEvaluation(doc) : null;
	if (!evaluation || (evaluation.deleted && !deletedToo)) {
		// DRF's bare "Not found." points a caller at nothing; a name put where the id goes lands here too.
		throw notFound(
			`No evaluation '${id}' in this project. List the project's evaluations to look one up by name.`,
		);
	}
	return evaluation;
}

async function keyDoc(store: FlagStore, id: string): Promise<StoredProviderKey | null> {
	const doc = await store.evaluationDoc("llm_provider_key", id);
	return doc ? (doc as unknown as StoredProviderKey) : null;
}

/** The project's keys by id, for the names an evaluation's answer shows. */
async function keysOf(store: FlagStore): Promise<ReadonlyMap<string, StoredProviderKey>> {
	const docs = await store.evaluationDocs("llm_provider_key");
	return new Map(docs.map((doc) => [doc.id, doc as unknown as StoredProviderKey]));
}

/** One evaluation's keys: the one its model configuration pins, where it pins one. */
async function keysFor(
	store: FlagStore,
	evaluation: StoredEvaluation,
): Promise<ReadonlyMap<string, StoredProviderKey>> {
	const id = evaluation.model_configuration?.provider_key_id;
	const key = id ? await keyDoc(store, id) : null;
	return new Map(key ? [[key.id, key]] : []);
}

// ---- Answers ------------------------------------------------------------------------------

/**
 * An evaluation as PostHog's `EvaluationSerializer` answers it, its fields
 * in its order: the Hog's compiled bytecode inside `evaluation_config`, as
 * a JSON field answers what it holds; each condition set's own three
 * fields, as its nested serializer answers them, its compiled filters left
 * out; the model configuration with its key's name. `created_by` is the
 * token's id.
 */
export function evaluationJson(
	evaluation: StoredEvaluation,
	keys: ReadonlyMap<string, StoredProviderKey>,
): Record<string, unknown> {
	const model = evaluation.model_configuration;
	return {
		id: evaluation.id,
		name: evaluation.name,
		description: evaluation.description,
		directory_id: evaluation.directory_id,
		enabled: evaluation.enabled,
		status: evaluation.status,
		status_reason: evaluation.status_reason,
		status_reason_detail: evaluation.status_reason_detail,
		evaluation_type: evaluation.evaluation_type,
		evaluation_config: evaluation.evaluation_config,
		output_type: evaluation.output_type,
		output_config: evaluation.output_config,
		conditions: evaluation.conditions.map((condition) => ({
			id: condition.id,
			rollout_percentage: condition.rollout_percentage,
			properties: condition.properties,
		})),
		target: evaluation.target,
		target_config: evaluation.target_config,
		model_configuration: model && {
			provider: model.provider,
			model: model.model,
			provider_key_id: model.provider_key_id,
			provider_key_name: (model.provider_key_id && keys.get(model.provider_key_id)?.name) ?? null,
		},
		created_at: iso(evaluation.created_at),
		updated_at: iso(evaluation.updated_at),
		created_by: evaluation.created_by,
		deleted: evaluation.deleted,
	};
}

/** A folder as PostHog's `EvaluationDirectorySerializer` answers it: with how many live evaluations it holds. */
export function directoryJson(
	directory: StoredEvaluationDirectory,
	evaluationCount: number,
): Record<string, unknown> {
	return {
		id: directory.id,
		name: directory.name,
		created_at: iso(directory.created_at),
		updated_at: iso(directory.updated_at),
		created_by: directory.created_by,
		evaluation_count: evaluationCount,
	};
}

// ---- DRF's fields -------------------------------------------------------------------------

const required = (attr: string): ApiError => invalid("required", DRF.required, attr);

const notADict = (value: unknown, attr: string): ApiError =>
	invalid(
		"not_a_dict",
		`Expected a dictionary of items but got type "${pythonType(value)}".`,
		attr,
	);

const notAList = (value: unknown, attr: string): ApiError =>
	invalid("not_a_list", `Expected a list of items but got type "${pythonType(value)}".`, attr);

/** DRF's `JSONField`: any JSON, but not null. */
function jsonField(value: unknown, attr: string): unknown {
	if (value === null) throw invalid("null", DRF.null, attr);
	return value;
}

/** DRF's `DictField`: an object, not null. */
function dictField(value: unknown, attr: string): Record<string, unknown> {
	if (value === null) throw invalid("null", DRF.null, attr);
	if (!isObject(value)) throw notADict(value, attr);
	return value;
}

/** DRF's `FloatField` with its bounds, of JSON: a finite number. */
function floatField(value: unknown, attr: string, min: number, max: number): number {
	if (value === null) throw invalid("null", DRF.null, attr);
	if (typeof value !== "number" || !Number.isFinite(value))
		throw invalid("invalid", "A valid number is required.", attr);
	if (value < min)
		throw invalid("min_value", `Ensure this value is greater than or equal to ${min}.`, attr);
	if (value > max)
		throw invalid("max_value", `Ensure this value is less than or equal to ${max}.`, attr);
	return value;
}

/** DRF's `IntegerField` with its bounds, of JSON: a whole number. */
function integerField(value: unknown, attr: string, min: number, max: number): number {
	if (value === null) throw invalid("null", DRF.null, attr);
	if (typeof value !== "number" || !Number.isSafeInteger(value))
		throw invalid("invalid", DRF.integer, attr);
	if (value < min)
		throw invalid("min_value", `Ensure this value is greater than or equal to ${min}.`, attr);
	if (value > max)
		throw invalid("max_value", `Ensure this value is less than or equal to ${max}.`, attr);
	return value;
}

/** DRF's `UUIDField`: a UUID in any of the forms Python's `UUID` reads, written lower case with dashes. */
function uuidField(value: unknown, attr: string): string {
	if (value === null) throw invalid("null", DRF.null, attr);
	const id = typeof value === "string" ? uuidOf(value) : null;
	if (!id) throw invalid("invalid", "Must be a valid UUID.", attr);
	return id;
}

const DATETIME =
	/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:[.,](\d{1,6})\d*)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

/**
 * DRF's `DateTimeField` as Django's `parse_datetime` reads one: ISO 8601,
 * a date alone its midnight (as Python's `fromisoformat` takes it), in UTC
 * where it names no offset, as PostHog's server reads one; epoch ms.
 */
function dateTimeField(value: unknown, attr: string): number {
	const match = typeof value === "string" ? DATETIME.exec(value) : null;
	const fail = () =>
		invalid(
			"invalid",
			"Datetime has wrong format. Use one of these formats instead: YYYY-MM-DDThh:mm[:ss[.uuuuuu]][+HH:MM|-HH:MM|Z].",
			attr,
		);
	if (!match) throw fail();
	const [year, month, day, hour, minute, second] = match
		.slice(1, 7)
		.map((part) => Number(part ?? 0)) as [number, number, number, number, number, number];
	const fraction = match[7] ?? "0";
	const zone = match[8];
	let offsetMinutes = 0;
	if (zone && zone.toUpperCase() !== "Z") {
		const digits = zone.replace(":", "");
		const sign = digits.startsWith("-") ? -1 : 1;
		offsetMinutes = sign * (Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5) || "0"));
	}
	const wall = Date.UTC(
		year,
		month - 1,
		day,
		hour,
		minute,
		second,
		Math.trunc(Number(`0.${fraction}`) * 1000),
	);
	// What `Date.UTC` rolls over — the 31st of April, the 13th month, hour 25 — Python refuses.
	const check = new Date(wall);
	if (
		Number.isNaN(wall) ||
		check.getUTCFullYear() !== year ||
		check.getUTCMonth() !== month - 1 ||
		check.getUTCDate() !== day ||
		check.getUTCHours() !== hour ||
		check.getUTCMinutes() !== minute ||
		check.getUTCSeconds() !== second
	)
		throw fail();
	return wall - offsetMinutes * 60_000;
}

// ---- An evaluation's fields, as the serializer reads them -------------------------------------

/** What a write may send: PostHog's writable fields, in its serializer's order. */
const WRITABLE = [
	"name",
	"description",
	"directory_id",
	"enabled",
	"evaluation_type",
	"evaluation_config",
	"output_type",
	"output_config",
	"conditions",
	"target",
	"target_config",
	"model_configuration",
	"deleted",
] as const;

/** PostHog's read-only fields, named when sent. */
const READ_ONLY: Record<string, string> = Object.fromEntries(
	[
		"id",
		"status",
		"status_reason",
		"status_reason_detail",
		"created_at",
		"updated_at",
		"created_by",
		"user_access_level",
	].map((field) => [field, `\`${field}\` is read only: leave it out`]),
);

const CONDITION_FIELDS: ReadonlySet<string> = new Set(["id", "rollout_percentage", "properties"]);
const MODEL_CONFIGURATION_FIELDS: ReadonlySet<string> = new Set([
	"provider",
	"model",
	"provider_key_id",
]);

/** A write's fields, each checked and read. */
interface EvaluationFields {
	name?: string;
	description?: string;
	directory_id?: string | null;
	enabled?: boolean;
	evaluation_type?: EvaluationType;
	/** Any JSON until `validate` checks it against the type's model. */
	evaluation_config?: unknown;
	output_type?: OutputType;
	output_config?: Record<string, unknown>;
	conditions?: { id: string; rollout_percentage: number; properties: unknown[] }[];
	target?: EvaluationTarget;
	/** Any JSON until `validate` checks it against the target's settle models. */
	target_config?: unknown;
	model_configuration?: ModelConfiguration | null;
	deleted?: boolean;
}

/** A condition set (`EvaluationConditionSerializer`): its id, its share, and its property filters. */
function readConditions(value: unknown): NonNullable<EvaluationFields["conditions"]> {
	if (value === null) throw invalid("null", DRF.null, "conditions");
	if (!Array.isArray(value)) throw notAList(value, "conditions");
	return value.map((item, i) => {
		const at = `conditions[${i}]`;
		if (!isObject(item)) throw invalid("invalid", DRF.notObject(item), at);
		for (const key of Object.keys(item)) {
			if (!CONDITION_FIELDS.has(key))
				throw invalid("unknown_field", `a condition does not take \`${key}\``, `${at}.${key}`);
		}
		if (!sent(item, "id")) throw required(`${at}.id`);
		const id = charField(item.id, `${at}.id`, { max: 100 }) as string;
		// Every condition is sampled at 100% unless it says, a change's too (DRF skips the default there).
		const rollout = sent(item, "rollout_percentage")
			? floatField(item.rollout_percentage, `${at}.rollout_percentage`, 0, 100)
			: 100;
		let properties: unknown[] = [];
		if (sent(item, "properties")) {
			const given = item.properties;
			if (given === null) throw invalid("null", DRF.null, `${at}.properties`);
			if (!Array.isArray(given)) throw notAList(given, `${at}.properties`);
			given.forEach((property, j) => {
				if (!isObject(property)) throw notADict(property, `${at}.properties[${j}]`);
			});
			properties = given;
		}
		return { id, rollout_percentage: rollout, properties };
	});
}

/** A judge's provider and model (`ModelConfigurationSerializer`): both required, even in a change. */
function readModelConfiguration(value: unknown): ModelConfiguration | null {
	if (value === null) return null;
	if (!isObject(value)) throw invalid("invalid", DRF.notObject(value), "model_configuration");
	for (const key of Object.keys(value)) {
		if (key === "provider_key_name")
			throw invalid(
				"unknown_field",
				"`model_configuration.provider_key_name` is read only: leave it out",
				"model_configuration.provider_key_name",
			);
		if (!MODEL_CONFIGURATION_FIELDS.has(key))
			throw invalid(
				"unknown_field",
				`\`model_configuration\` does not take \`${key}\``,
				`model_configuration.${key}`,
			);
	}
	if (!sent(value, "provider")) throw required("model_configuration.provider");
	const provider = choiceField(value.provider, PROVIDERS, "model_configuration.provider");
	if (!sent(value, "model")) throw required("model_configuration.model");
	const model = charField(value.model, "model_configuration.model", { max: 100 }) as string;
	const keyId =
		sent(value, "provider_key_id") && value.provider_key_id !== null
			? uuidField(value.provider_key_id, "model_configuration.provider_key_id")
			: null;
	return { provider, model, provider_key_id: keyId };
}

/**
 * The fields sent, each read as PostHog's serializer reads it, in its
 * order: a new evaluation's required ones required, a change's only where
 * sent. A folder must be one of the project's.
 */
async function readEvaluationFields(
	raw: unknown,
	partial: boolean,
	store: FlagStore,
): Promise<EvaluationFields> {
	const body = objectBody(raw);
	onlyFields(body, WRITABLE, "an evaluation", READ_ONLY);
	const fields: EvaluationFields = {};
	if (sent(body, "name")) fields.name = charField(body.name, "name", { max: 400 }) as string;
	else if (!partial) throw required("name");
	if (sent(body, "description"))
		fields.description = charField(body.description, "description", {
			allowBlank: true,
		}) as string;
	if (sent(body, "directory_id")) {
		const value = body.directory_id;
		if (value === null) fields.directory_id = null;
		else if (typeof value !== "string")
			throw invalid("incorrect_type", DRF.pkType(value), "directory_id");
		else if (!(await store.evaluationDoc("evaluation_directory", value)))
			throw invalid(
				"does_not_exist",
				`Invalid pk "${value}" - object does not exist.`,
				"directory_id",
			);
		else fields.directory_id = value;
	}
	if (sent(body, "enabled")) fields.enabled = booleanField(body.enabled, "enabled") as boolean;
	if (sent(body, "evaluation_type"))
		fields.evaluation_type = choiceField(body.evaluation_type, EVALUATION_TYPES, "evaluation_type");
	else if (!partial) throw required("evaluation_type");
	if (sent(body, "evaluation_config"))
		fields.evaluation_config = jsonField(body.evaluation_config, "evaluation_config");
	if (sent(body, "output_type"))
		fields.output_type = choiceField(body.output_type, OUTPUT_TYPES, "output_type");
	else if (!partial) throw required("output_type");
	if (sent(body, "output_config"))
		fields.output_config = dictField(body.output_config, "output_config");
	if (sent(body, "conditions")) fields.conditions = readConditions(body.conditions);
	if (sent(body, "target")) fields.target = choiceField(body.target, EVALUATION_TARGETS, "target");
	if (sent(body, "target_config"))
		fields.target_config = jsonField(body.target_config, "target_config");
	if (sent(body, "model_configuration"))
		fields.model_configuration = readModelConfiguration(body.model_configuration);
	if (sent(body, "deleted")) fields.deleted = booleanField(body.deleted, "deleted") as boolean;
	return fields;
}

// ---- The serializer's `validate` ----------------------------------------------------------

/** Output types fixed once made, numeric and categorical results reading by their own rules. */
const FIXED_OUTPUT_TYPES: ReadonlySet<string> = new Set(["numeric", "categorical"]);

/** Whether a judge runs on Clef, which takes PostHog's System One mapping and its rules. */
const onClef = (configuration: ModelConfiguration | null | undefined): boolean =>
	configuration?.provider === "workers_ai" && isClefModel(configuration.model);

/** What Clef answers, as System One does: a verdict, a score, categories. */
const CLEF_OUTPUT_TYPES: ReadonlySet<string> = new Set(["boolean", "categorical", "numeric"]);

/** The model configuration an evaluation will have after a write: what it sends, else what it has. */
function effectiveModelConfiguration(
	data: EvaluationFields,
	current: StoredEvaluation | null,
): ModelConfiguration | null {
	if ("model_configuration" in data) return data.model_configuration ?? null;
	return current?.model_configuration ?? null;
}

/**
 * The judge must write text (`_validate_chat_model`): an OpenRouter model
 * that cannot fails every run. And here, a Workers AI model is one of its
 * catalogue's, `@cf/…`: any text generation model is taken as named.
 */
async function validateChatModel(
	route: EvaluationRoute,
	data: EvaluationFields,
	current: StoredEvaluation | null,
): Promise<void> {
	const configuration = effectiveModelConfiguration(data, current);
	if (!configuration) return;
	const { provider, model } = configuration;
	if (provider === "workers_ai" && !model.startsWith("@cf/"))
		throw invalid(
			"invalid",
			`A Workers AI model is named \`@cf/…\`, as the default judge, \`${DEFAULT_WORKERS_AI_MODEL}\`, is; \`${model}\` is not one.`,
			"model_configuration",
		);
	// Without a transport there is no catalogue to read: open, as PostHog's is when it cannot read it.
	const transport = route.deps?.transport;
	if (provider === "openrouter" && transport && (await isNonChatModel(model, transport)))
		throw invalid(
			"invalid",
			`'${model}' does not support chat completions, so it cannot be an LLM judge. Choose a chat model.`,
			"model_configuration",
		);
}

const KEEP_DISABLED = "Keep the evaluation with `enabled: false` until then.";

/** The key a judge will run on (`_effective_provider_key`): the one it pins, else the project's active key of its provider. */
async function effectiveKey(
	store: FlagStore,
	configuration: ModelConfiguration,
): Promise<StoredProviderKey | null> {
	if (configuration.provider_key_id) return keyDoc(store, configuration.provider_key_id);
	const settings = (await store.evaluationDoc(
		"evaluation_config",
		"config",
	)) as unknown as StoredEvaluationConfig | null;
	const activeId = settings?.active_provider_key_id;
	if (!activeId) return null;
	const active = await keyDoc(store, activeId);
	return active && active.provider === configuration.provider ? active : null;
}

/**
 * Whether an evaluation being turned on can run here (`_validate_can_run`):
 * PostHog's checks of a judge's key, and plovent's of what each kind runs
 * on. Refused otherwise, so a 200 is not followed by a first run that turns
 * it off again.
 */
async function validateCanRun(
	route: EvaluationRoute,
	evaluationType: EvaluationType,
	configuration: ModelConfiguration | null,
): Promise<void> {
	const deps = route.deps;
	if (!deps?.queued)
		throw invalid(
			"invalid",
			`This deployment does not run evaluations yet: it needs the EVALUATIONS_QUEUE queue bound. ${KEEP_DISABLED}`,
			"enabled",
		);
	if (evaluationType === "sentiment") {
		if (!deps.transport.ai)
			throw invalid(
				"invalid",
				`Sentiment runs on Workers AI's Clef, through the deployment's AI binding, which it has not bound. ${KEEP_DISABLED}`,
				"enabled",
			);
		return;
	}
	if (!evaluationUsesModelConfiguration(evaluationType)) return;
	// A judge needs a model here; `validate` refused one without, so this is PostHog's keyless refusal.
	if (!configuration)
		throw invalid("invalid", "Add a provider API key to enable this evaluation.", "enabled");
	if (configuration.provider === "workers_ai" || configuration.provider === "ai_gateway") {
		const what =
			configuration.provider === "workers_ai" ? "A Workers AI judge" : "AI Gateway's catalogue";
		if (!deps.transport.ai)
			throw invalid(
				"invalid",
				`${what} runs on the deployment's AI binding, which it has not bound. ${KEEP_DISABLED}`,
				"enabled",
			);
		if (configuration.provider === "ai_gateway" && !deps.transport.gateway)
			throw invalid(
				"invalid",
				`AI Gateway's catalogue runs through the gateway AI_GATEWAY names, which this deployment has not set. ${KEEP_DISABLED}`,
				"enabled",
			);
		return;
	}
	const key = await effectiveKey(route.store, configuration);
	if (!key)
		throw invalid("invalid", "Add a provider API key to enable this evaluation.", "enabled");
	if (key.state !== "ok")
		throw invalid(
			"invalid",
			"Attach a working provider API key to enable this evaluation.",
			"enabled",
		);
	if (!deps.box)
		throw invalid(
			"invalid",
			`Provider keys are sealed with ENCRYPTION_KEY, which this deployment has not set, so the judge could not open its key. ${KEEP_DISABLED}`,
			"enabled",
		);
}

/**
 * The serializer's `validate`, in its order: the output type fixed once
 * numeric or categorical; a model configuration only on a judge, and on a
 * judge always; a judge's model one that writes text; the configs checked
 * against the type's models, a change's output config merged over the
 * one kept; Clef's numeric bounds; sentiment only on generations; the
 * target's settle config, reseeded when the target changes; and, where it
 * is turned on, that it can run.
 */
async function validateEvaluation(
	route: EvaluationRoute,
	data: EvaluationFields,
	current: StoredEvaluation | null,
): Promise<EvaluationFields> {
	const evaluationType = (data.evaluation_type ?? current?.evaluation_type) as EvaluationType;
	const outputType = (data.output_type ?? current?.output_type) as OutputType;
	if (
		current &&
		outputType !== current.output_type &&
		(FIXED_OUTPUT_TYPES.has(outputType) || FIXED_OUTPUT_TYPES.has(current.output_type))
	)
		throw invalid("invalid", "Create a new evaluation to change its output type.", "output_type");
	const configuration = effectiveModelConfiguration(data, current);
	if (onClef(configuration) && !CLEF_OUTPUT_TYPES.has(outputType))
		throw invalid(
			"invalid",
			"Select a model that supports this evaluation output type.",
			"model_configuration",
		);
	if (!evaluationUsesModelConfiguration(evaluationType) && configuration !== null)
		throw invalid(
			"invalid",
			"This evaluation type does not use model configuration.",
			"model_configuration",
		);
	if (evaluationUsesModelConfiguration(evaluationType) && configuration === null) {
		const existingUses =
			current !== null && evaluationUsesModelConfiguration(current.evaluation_type);
		const newlyRequires = current === null || !existingUses;
		const clearsExisting =
			current !== null && current.model_configuration !== null && "model_configuration" in data;
		if (newlyRequires || clearsExisting)
			throw invalid(
				"invalid",
				"Select a provider and model for this LLM judge evaluation.",
				"model_configuration",
			);
	}
	if (data.model_configuration || data.enabled) await validateChatModel(route, data, current);
	const checksConfigs =
		current === null ||
		"evaluation_type" in data ||
		"output_type" in data ||
		"evaluation_config" in data ||
		"output_config" in data;
	if (checksConfigs) {
		const evaluationConfig =
			"evaluation_config" in data ? data.evaluation_config : (current?.evaluation_config ?? {});
		let outputConfig: unknown =
			"output_config" in data ? data.output_config : (current?.output_config ?? {});
		// A change's output config is merged over the one kept, so it may send one setting alone.
		if (current && data.output_config)
			outputConfig = { ...current.output_config, ...data.output_config };
		try {
			[data.evaluation_config, data.output_config] = validateEvaluationConfigs(
				evaluationType,
				outputType,
				evaluationConfig,
				outputConfig,
			);
		} catch (error) {
			if (error instanceof EvaluationConfigError) throw invalid("invalid", error.message, "config");
			throw error;
		}
	}
	if (onClef(configuration) && outputType === "numeric") {
		const config = data.output_config ?? current?.output_config ?? {};
		const { min, max } = config as { min?: number | null; max?: number | null };
		if (min === undefined || min === null || max === undefined || max === null || min >= max)
			throw invalid(
				"invalid",
				"Clef numeric evaluations require a minimum score below the maximum score.",
				"output_config",
			);
	}
	// Sentiment reads one generation's messages: a trace or a session has no one generation to read.
	const target = data.target ?? current?.target ?? "generation";
	if (evaluationType === "sentiment" && target !== "generation")
		throw invalid(
			"invalid",
			"Sentiment evaluations can only target each generation. Choose the 'generation' target.",
			"target",
		);
	if ("target" in data || "target_config" in data) {
		const stored = current?.target ?? null;
		const settled = data.target ?? stored ?? "generation";
		// Across a change of target the old one's strategy is not carried over: the new one's defaults are.
		const config =
			"target_config" in data
				? data.target_config
				: settled !== stored
					? {}
					: (current?.target_config ?? {});
		try {
			data.target_config = validateTargetConfig(settled, config);
		} catch (error) {
			if (error instanceof EvaluationConfigError)
				throw invalid("invalid", error.message, "target_config");
			throw error;
		}
	}
	// Made enabled, or turned back on (`_validate_re_enable`). PostHog's re-enable also asks a
	// `model_not_found` or `no_default_model` evaluation for a model, which only a model-less
	// judge lacks: here every judge has one, and `validateCanRun` refuses one without first.
	if (data.enabled && (current === null || !current.enabled))
		await validateCanRun(route, evaluationType, configuration);
	return data;
}

/**
 * A model configuration as kept (`_create_or_update_model_configuration`):
 * the key it pins must be the project's, of the same provider.
 */
async function modelConfigurationOf(
	store: FlagStore,
	configuration: ModelConfiguration | null,
): Promise<ModelConfiguration | null> {
	if (!configuration?.provider_key_id) return configuration;
	const key = await keyDoc(store, configuration.provider_key_id);
	if (!key)
		throw invalid("invalid", "Provider key not found", "model_configuration.provider_key_id");
	if (key.provider !== configuration.provider)
		throw invalid(
			"invalid",
			`Provider '${configuration.provider}' does not match key provider '${key.provider}'`,
			"model_configuration.provider",
		);
	return configuration;
}

/**
 * An evaluation saved as PostHog's model saves one, and kept: refused where
 * another write changed it since it was read; the definitions copy
 * dropped, as it carries the enabled ones.
 */
async function keep(
	route: EvaluationRoute,
	evaluation: StoredEvaluation,
	loaded: StoredEvaluation | null,
): Promise<StoredEvaluation> {
	let saved: StoredEvaluation;
	try {
		saved = saveEvaluationModel(
			evaluation,
			loaded
				? { isNew: false, loaded, filters: await filterContextOf(route.store) }
				: { isNew: true, filters: await filterContextOf(route.store) },
		);
	} catch (error) {
		if (error instanceof EvaluationValidationError)
			throw invalid("invalid", error.message, error.attr ?? undefined);
		throw error;
	}
	const written = await route.store.putEvaluationDoc(
		"evaluation",
		saved as unknown as EvaluationDoc,
		loaded ? { ifUpdatedAt: loaded.updated_at } : {},
	);
	if ("refused" in written) throw docRefused(written.refused);
	await route.forget();
	return saved;
}

// ---- Evaluations ----------------------------------------------------------------------------

const LIST_PARAMS = [
	"search",
	"enabled",
	"evaluation_type",
	"directory_id",
	"directory_id__isnull",
	"id__in",
	"order_by",
	"limit",
	"offset",
];

const ORDERINGS = ["created_at", "updated_at", "name"] as const;
type Ordering = { field: (typeof ORDERINGS)[number]; descending: boolean };

/** `order_by` (`OrderingFilter`): fields, comma-separated, `-` first for descending. */
function orderingOf(text: string | undefined): Ordering[] | null {
	if (text === undefined) return null;
	return text.split(",").map((part) => {
		const descending = part.startsWith("-");
		const field = (descending ? part.slice(1) : part) as Ordering["field"];
		if (!ORDERINGS.includes(field))
			throw invalid(
				"invalid_value",
				"`order_by` must be `created_at`, `updated_at` or `name`, each with `-` first for descending, comma-separated",
				"order_by",
			);
		return { field, descending };
	});
}

function compareBy(orderings: readonly Ordering[]) {
	return (a: StoredEvaluation, b: StoredEvaluation): number => {
		for (const { field, descending } of orderings) {
			const x = a[field];
			const y = b[field];
			const order = x < y ? -1 : x > y ? 1 : 0;
			if (order !== 0) return descending ? -order : order;
		}
		// Ties by id, so a page's rows do not move between pages.
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	};
}

/**
 * `GET /v0/evaluations`: the project's evaluations, deleted ones never,
 * newest first unless `order_by` says (`EvaluationFilter`), a page at a
 * time.
 */
export async function listEvaluations(route: EvaluationRoute): Promise<Response> {
	const params = readParams(route.url, LIST_PARAMS);
	const search = one(params, "search")?.trim().toLowerCase();
	const enabled = booleanParam(params, "enabled");
	const evaluationType = one(params, "evaluation_type");
	if (
		evaluationType !== undefined &&
		!(EVALUATION_TYPES as readonly string[]).includes(evaluationType)
	)
		throw invalid(
			"invalid_value",
			"`evaluation_type` must be `llm_judge`, `hog` or `sentiment`",
			"evaluation_type",
		);
	const directoryText = one(params, "directory_id");
	const directory = directoryText === undefined ? undefined : uuidOf(directoryText);
	if (directory === null)
		throw invalid("invalid_value", "`directory_id` must be a folder's id, a UUID", "directory_id");
	const topLevel = booleanParam(params, "directory_id__isnull");
	const idsText = one(params, "id__in", 40_000);
	const ids =
		idsText === undefined
			? undefined
			: new Set(
					idsText.split(",").map((text) => {
						const id = uuidOf(text);
						if (!id)
							throw invalid(
								"invalid_value",
								"`id__in` must be evaluations' ids, UUIDs, comma-separated",
								"id__in",
							);
						return id;
					}),
				);
	const ordering = orderingOf(one(params, "order_by"));
	const { limit, offset } = pageParams(params);
	const all = (await route.store.evaluationDocs("evaluation")).map(asEvaluation);
	const found = all
		.filter((evaluation) => !evaluation.deleted)
		.filter(
			(evaluation) =>
				!search ||
				evaluation.name.toLowerCase().includes(search) ||
				evaluation.description.toLowerCase().includes(search),
		)
		.filter((evaluation) => enabled === undefined || evaluation.enabled === enabled)
		.filter(
			(evaluation) => evaluationType === undefined || evaluation.evaluation_type === evaluationType,
		)
		.filter((evaluation) => directory === undefined || evaluation.directory_id === directory)
		.filter(
			(evaluation) => topLevel === undefined || (evaluation.directory_id === null) === topLevel,
		)
		.filter((evaluation) => ids === undefined || ids.has(evaluation.id))
		.sort(compareBy(ordering ?? [{ field: "created_at", descending: true }]));
	const keys = await keysOf(route.store);
	return json({
		evaluations: found
			.slice(offset, offset + limit)
			.map((evaluation) => evaluationJson(evaluation, keys)),
		has_more: found.length > offset + limit,
	});
}

/** `POST /v0/evaluations`: checked as PostHog's serializer checks one, saved as its model saves one. 201. */
export async function createEvaluation(route: EvaluationRoute): Promise<Response> {
	const fields = await readEvaluationFields(await route.body(), false, route.store);
	const data = await validateEvaluation(route, fields, null);
	const modelConfiguration = await modelConfigurationOf(
		route.store,
		data.model_configuration ?? null,
	);
	const made: StoredEvaluation = {
		id: route.newId(),
		name: data.name as string,
		description: data.description ?? "",
		directory_id: data.directory_id ?? null,
		enabled: data.enabled ?? false,
		status: "paused",
		status_reason: null,
		status_reason_detail: null,
		evaluation_type: data.evaluation_type as EvaluationType,
		evaluation_config: (data.evaluation_config ?? {}) as Record<string, unknown>,
		output_type: data.output_type as OutputType,
		output_config: data.output_config ?? {},
		conditions: data.conditions ?? [],
		target: data.target ?? "generation",
		target_config: (data.target_config ?? {}) as Record<string, unknown>,
		model_configuration: modelConfiguration,
		created_at: route.now,
		updated_at: route.now,
		created_by: route.by,
		deleted: data.deleted ?? false,
	};
	const saved = await keep(route, made, null);
	return json(evaluationJson(saved, await keysFor(route.store, saved)), 201);
}

/** `GET /v0/evaluations/{id}`. */
export async function evaluation(route: EvaluationRoute): Promise<Response> {
	const found = await storedEvaluation(route.store, route.id);
	return json(evaluationJson(found, await keysFor(route.store, found)));
}

/**
 * `PATCH /v0/evaluations/{id}`: a change, a deleted evaluation's too, so
 * `deleted: false` brings one back; `deleted: true` deletes it, softly.
 */
export async function updateEvaluation(route: EvaluationRoute): Promise<Response> {
	const current = await storedEvaluation(route.store, route.id, true);
	const fields = await readEvaluationFields(await route.body(), true, route.store);
	const data = await validateEvaluation(route, fields, current);
	const modelConfiguration =
		"model_configuration" in data
			? await modelConfigurationOf(route.store, data.model_configuration ?? null)
			: current.model_configuration;
	const changed: StoredEvaluation = {
		...current,
		...(data.name === undefined ? {} : { name: data.name }),
		...(data.description === undefined ? {} : { description: data.description }),
		...(data.directory_id === undefined ? {} : { directory_id: data.directory_id }),
		...(data.enabled === undefined ? {} : { enabled: data.enabled }),
		...(data.evaluation_type === undefined ? {} : { evaluation_type: data.evaluation_type }),
		...(data.evaluation_config === undefined
			? {}
			: { evaluation_config: data.evaluation_config as Record<string, unknown> }),
		...(data.output_type === undefined ? {} : { output_type: data.output_type }),
		...(data.output_config === undefined ? {} : { output_config: data.output_config }),
		...(data.conditions === undefined ? {} : { conditions: data.conditions }),
		...(data.target === undefined ? {} : { target: data.target }),
		...(data.target_config === undefined
			? {}
			: { target_config: data.target_config as Record<string, unknown> }),
		...(data.deleted === undefined ? {} : { deleted: data.deleted }),
		model_configuration: modelConfiguration,
		updated_at: Math.max(route.now, current.updated_at),
	};
	const saved = await keep(route, changed, current);
	return json(evaluationJson(saved, await keysFor(route.store, saved)));
}

// ---- Hog dry runs ---------------------------------------------------------------------------

const TEST_HOG_FIELDS = [
	"output_type",
	"output_config",
	"source",
	"sample_count",
	"allows_na",
	"conditions",
	"target",
	"target_config",
];

/** What a Hog evaluation can answer: sentiment is no Hog's. */
const HOG_OUTPUT_TYPES = ["boolean", "numeric", "categorical"] as const;

/** A condition sent with a dry run: a set as an evaluation keeps it, its compiled filters too. */
const TEST_CONDITION_FIELDS: ReadonlySet<string> = new Set([
	"id",
	"rollout_percentage",
	"properties",
	"bytecode",
	"bytecode_error",
]);

/** A trace's or session's settle config may come along as the evaluation holds it: what a preview does not read is passed over. */
const TEST_TARGET_FIELDS: ReadonlySet<string> = new Set([
	"window_seconds",
	"quiet_period_seconds",
	"strategy",
	"max_age_seconds",
]);

/** A dry run's request, as `TestHogRequestSerializer` reads it and its `validate` settles it. */
export interface TestHogRequest {
	source: string;
	output_type: (typeof HOG_OUTPUT_TYPES)[number];
	/** Checked as a Hog evaluation's, `allows_na` in it. */
	output_config: Record<string, unknown>;
	sample_count: number;
	allows_na: boolean;
	conditions: Record<string, unknown>[];
	target: EvaluationTarget;
	target_config: { window_seconds: number; quiet_period_seconds: number };
}

function readTestHog(raw: unknown): TestHogRequest {
	const body = objectBody(raw);
	onlyFields(body, TEST_HOG_FIELDS, "a Hog test");
	const outputType = sent(body, "output_type")
		? choiceField(body.output_type, HOG_OUTPUT_TYPES, "output_type")
		: "boolean";
	const outputConfig = sent(body, "output_config")
		? dictField(body.output_config, "output_config")
		: {};
	if (!sent(body, "source")) throw required("source");
	const source = charField(body.source, "source") as string;
	const sampleCount = sent(body, "sample_count")
		? integerField(body.sample_count, "sample_count", 1, 10)
		: 5;
	const allowsNa = sent(body, "allows_na")
		? (booleanField(body.allows_na, "allows_na") as boolean)
		: false;
	let conditions: Record<string, unknown>[] = [];
	if (sent(body, "conditions")) {
		const given = body.conditions;
		if (given === null) throw invalid("null", DRF.null, "conditions");
		if (!Array.isArray(given)) throw notAList(given, "conditions");
		conditions = given.map((item, i) => {
			if (!isObject(item)) throw notADict(item, `conditions[${i}]`);
			for (const key of Object.keys(item)) {
				if (!TEST_CONDITION_FIELDS.has(key))
					throw invalid(
						"unknown_field",
						`a condition does not take \`${key}\``,
						`conditions[${i}].${key}`,
					);
			}
			return item;
		});
	}
	const target = sent(body, "target")
		? choiceField(body.target, EVALUATION_TARGETS, "target")
		: "generation";
	const targetConfig = {
		window_seconds: TRACE_EVAL_DEFAULT_WINDOW_SECONDS,
		quiet_period_seconds: SESSION_EVAL_DEFAULT_QUIET_PERIOD_SECONDS,
	};
	if (sent(body, "target_config")) {
		const given = body.target_config;
		if (given === null) throw invalid("null", DRF.null, "target_config");
		if (!isObject(given)) throw invalid("invalid", DRF.notObject(given), "target_config");
		for (const key of Object.keys(given)) {
			if (!TEST_TARGET_FIELDS.has(key))
				throw invalid(
					"unknown_field",
					`\`target_config\` does not take \`${key}\``,
					`target_config.${key}`,
				);
		}
		if (sent(given, "window_seconds"))
			targetConfig.window_seconds = integerField(
				given.window_seconds,
				"target_config.window_seconds",
				TRACE_EVAL_MIN_WINDOW_SECONDS,
				TRACE_EVAL_MAX_WINDOW_SECONDS,
			);
		if (sent(given, "quiet_period_seconds"))
			targetConfig.quiet_period_seconds = integerField(
				given.quiet_period_seconds,
				"target_config.quiet_period_seconds",
				SESSION_EVAL_MIN_QUIET_PERIOD_SECONDS,
				SESSION_EVAL_MAX_QUIET_PERIOD_SECONDS,
			);
	}
	// `validate`: the output config checked as a Hog evaluation's, the request's `allows_na` under it.
	let output: Record<string, unknown>;
	try {
		[, output] = validateEvaluationConfigs(
			"hog",
			outputType,
			{ source },
			{ allows_na: allowsNa, ...outputConfig },
		);
	} catch (error) {
		if (error instanceof EvaluationConfigError)
			throw invalid("invalid", error.message, "output_config");
		throw error;
	}
	return {
		source,
		output_type: outputType,
		output_config: output,
		sample_count: sampleCount,
		allows_na: output.allows_na === true,
		conditions,
		target,
		target_config: targetConfig,
	};
}

/** Whole units only (`_humanize_seconds`): it reads back the quiet period just set, so "24 hours", not "1440 minutes". */
export function humanizeSeconds(seconds: number): string {
	if (seconds >= 3600 && seconds % 3600 === 0) {
		const hours = seconds / 3600;
		return hours === 1 ? `${hours} hour` : `${hours} hours`;
	}
	if (seconds >= 60) {
		const minutes = Math.floor(seconds / 60);
		return minutes === 1 ? `${minutes} minute` : `${minutes} minutes`;
	}
	return seconds === 1 ? `${seconds} second` : `${seconds} seconds`;
}

/**
 * What a dry run with nothing to run on says, by target. A session's says
 * which quiet period came up empty: at a long one there may be no settled
 * session yet, which is an answer, not a failure.
 */
export function noSamplesMessage(
	target: EvaluationTarget,
	targetConfig: TestHogRequest["target_config"],
): string {
	if (target === "session")
		return `No sessions have been quiet for ${humanizeSeconds(targetConfig.quiet_period_seconds)} in the last ${EVALUATION_TEST_LOOKBACK_DAYS} days, so there is nothing to preview yet.`;
	if (target === "trace")
		return `No recent AI traces found in the last ${EVALUATION_TEST_LOOKBACK_DAYS} days`;
	return `No recent AI events found in the last ${EVALUATION_TEST_LOOKBACK_DAYS} days`;
}

/**
 * A condition's property filters as a question's, with the cohorts,
 * actions and group types they name; the sets ORed, each set's filters
 * ANDed (`build_condition_filter`). A set with no filters matches every
 * generation, and so does no set at all: no filter.
 */
async function conditionsFilter(
	route: EvaluationRoute,
	conditions: readonly Record<string, unknown>[],
	clock: {
		now: number;
		weekStart: ReturnType<EvaluationRoute["answering"]>["weekStart"];
		zone: Zone;
	},
): Promise<FilterNode | undefined> {
	if (conditions.length === 0) return undefined;
	const parsed = v.safeParse(ConditionFilters, {
		conditions: conditions.map((condition) => ({ properties: condition.properties ?? [] })),
	});
	if (!parsed.success) throw problemOf(parsed.issues, "a condition");
	const named = parsed.output.conditions.map((condition) => condition.properties);
	const actionIds = actionIdsIn(named);
	const actions = actionIds.length > 0 ? await loadActions(actionIds, route.store) : undefined;
	const steps = [...(actions?.values() ?? [])];
	const cohortIds = cohortIdsIn([...named, ...steps]);
	const cohorts = cohortIds.length > 0 ? await loadCohorts(cohortIds, route.store) : undefined;
	const definitions = [...(cohorts?.values() ?? [])].map((cohort) => cohort.definition);
	const groupTypes =
		namesGroupTypes(named) || namesGroupTypes(steps) || namesGroupTypes(definitions)
			? groupTypesOf(await route.store.listGroupTypes())
			: undefined;
	// Every set is read, so each filter is refused where it is wrong, before any is found to match all.
	const sets: FilterNode[] = [];
	let matchesAll = false;
	for (const [i, condition] of parsed.output.conditions.entries()) {
		const node = readFilters(condition.properties, `conditions[${i}].properties`, clock, {
			cohorts,
			actions,
			groupTypes,
		});
		if (node) sets.push(node);
		else matchesAll = true;
	}
	if (matchesAll) return undefined;
	return sets.length === 1 ? sets[0] : { any: sets };
}

const ConditionFilters = v.object({
	conditions: v.array(v.object({ properties: Filters })),
});

const GENERATION_COLUMNS: readonly EventColumn[] = (
	["uuid", "event", "timestamp", "distinct_id", "properties"] as const
).map((name): EventColumn => ({ kind: "column", name: name as EventColumnName }));

/**
 * Generations as a run reads them, newest first, priced and metered as a
 * question's read is: their properties as the SDK sent them, their time as
 * ingest writes it (`toISOString`), each event once.
 */
async function readGenerations(
	route: EvaluationRoute,
	read: {
		window: TimeWindow;
		events: readonly string[];
		limit: number;
		filters?: FilterNode | undefined;
		distinctId?: string | null;
	},
): Promise<GenerationEvent[]> {
	const answering = route.answering();
	const plan = await lateBuilt(
		(given) =>
			eventsList(
				{
					window: read.window,
					events: read.events,
					columns: GENERATION_COLUMNS,
					order: "desc",
					// An event stored twice comes as two rows: read enough that the sample is still full.
					limit: read.limit * 2,
					...(read.filters ? { filters: read.filters } : {}),
					...(read.distinctId ? { distinct_id: read.distinctId } : {}),
				},
				given,
			),
		buildOf(answering),
		answering.late_index,
	);
	await priced(plan, {}, { max_bytes: answering.maxBytes }, answering);
	const generations: GenerationEvent[] = [];
	const seen = new Set<string>();
	await eachRow(plan, answering, (row) => {
		const uuid = String(row.c0);
		// An event stored twice is one generation.
		if (seen.has(uuid) || generations.length === read.limit) return;
		seen.add(uuid);
		const at = readTime(row.c2);
		let properties: Record<string, unknown> = {};
		if (typeof row.c4 === "string") {
			const parsedProperties: unknown = JSON.parse(row.c4);
			if (isObject(parsedProperties)) properties = parsedProperties;
		} else if (isObject(row.c4)) properties = row.c4;
		generations.push({
			uuid,
			event: String(row.c1),
			distinct_id: row.c3 === null || row.c3 === undefined ? "" : String(row.c3),
			timestamp: at === null ? "" : new Date(at).toISOString(),
			properties,
		});
	});
	return generations;
}

/**
 * A trace's or a session's dry run: given the request, its compiled code
 * and its conditions' filter, the answer, as `_test_hog_over_traces` and
 * `_test_hog_over_sessions` make it — recent traces whose window has
 * passed, or sessions quiet for the period asked, at most
 * `SESSION_TEST_HOG_MAX_SAMPLES` of them, each read whole as a run reads it
 * (`evaluationunits.ts`); `noSamplesMessage` where there are none.
 */
export async function testHogOverUnits(
	route: EvaluationRoute,
	request: TestHogRequest,
	bytecode: Bytecode,
	filter: FilterNode | undefined,
): Promise<Response> {
	const answering = route.answering();
	const reads = evaluationUnitReads(answering);
	const results =
		request.target === "session"
			? await runHogEvalOverRecentSessions(request, bytecode, filter, reads, answering.now())
			: await runHogEvalOverRecentTraces(request, bytecode, filter, reads, answering.now());
	return results.length === 0
		? json({ results: [], message: noSamplesMessage(request.target, request.target_config) })
		: json({ results });
}

/**
 * `POST /v0/evaluations/test_hog`: Hog run over recent generations (or a
 * trace's, a session's), as the evaluation would run on them, saving and
 * emitting nothing (`test_hog`).
 */
export async function testEvaluationHog(route: EvaluationRoute): Promise<Response> {
	const request = readTestHog(await route.body());
	let bytecode: Bytecode;
	try {
		bytecode = compileEvaluationHog(request.source);
	} catch (error) {
		if (error instanceof HogCompileError)
			throw invalid("invalid", `Compilation error: ${error.message}`, "source");
		throw invalid("invalid", "Compilation failed due to an unexpected error", "source");
	}
	const answering = route.answering();
	const clock = {
		now: answering.now(),
		weekStart: answering.weekStart,
		zone: Zone.of(answering.zone),
	};
	const filter = await conditionsFilter(route, request.conditions, clock);
	if (request.target !== "generation") return testHogOverUnits(route, request, bytecode, filter);
	const generations = await readGenerations(route, {
		window: {
			from: new Date(clock.now - EVALUATION_TEST_LOOKBACK_DAYS * DAY_MS),
			to: new Date(clock.now + 1),
		},
		events: ["$ai_generation"],
		limit: request.sample_count,
		filters: filter,
	});
	if (generations.length === 0)
		return json({ results: [], message: noSamplesMessage("generation", request.target_config) });
	const results: HogTestSample[] = generations.map((generation) =>
		generationHogSample(bytecode, generation, {
			allowsNa: request.allows_na,
			outputType: request.output_type,
			outputConfig: request.output_config,
		}),
	);
	return json({ results });
}

// ---- One-off runs ---------------------------------------------------------------------------

const RUN_FIELDS = ["evaluation_id", "target_event_id", "timestamp", "event", "distinct_id"];

/** PostHog's names for why an evaluation is off (`EvaluationStatusReason`'s labels). */
const STATUS_REASON_LABELS: Readonly<Record<StatusReason, string>> = {
	provider_key_required: "No provider API key configured",
	provider_key_deleted: "Provider API key was deleted",
	no_default_model: "No default model available for the selected provider",
	provider_key_invalid: "Provider API key is invalid",
	provider_key_permission_denied: "Provider API key lacks model access",
	provider_key_quota_exceeded: "Provider API key quota exceeded",
	provider_key_rate_limited: "Provider API key is rate limited",
	model_not_found: "Model not found",
	model_not_supported: "Model does not support chat completions",
	hog_error: "Hog evaluation code failed",
};

/** `required: true` UUID fields, in order. */
function requiredUuid(body: Record<string, unknown>, name: string): string {
	if (!sent(body, name)) throw required(name);
	return uuidField(body[name], name);
}

/**
 * `POST /v0/evaluation_runs`: one generation judged now by an evaluation,
 * enabled or not, read by its uuid on its day, and the `$ai_evaluation` it
 * emitted answered. Only a generation evaluation runs on one generation.
 */
export async function runEvaluation(route: EvaluationRoute): Promise<Response> {
	const runNow = route.deps?.runNow;
	if (!runNow)
		throw notConfigured(
			"running an evaluation now needs the evaluations' runner, which this deployment has not set up",
		);
	const body = objectBody(await route.body());
	onlyFields(body, RUN_FIELDS, "an evaluation run");
	const evaluationId = requiredUuid(body, "evaluation_id");
	const targetEventId = requiredUuid(body, "target_event_id");
	if (!sent(body, "timestamp")) throw required("timestamp");
	const timestamp = dateTimeField(body.timestamp, "timestamp");
	const event = sent(body, "event") ? (charField(body.event, "event") as string) : "$ai_generation";
	const distinctId = sent(body, "distinct_id")
		? charField(body.distinct_id, "distinct_id", { allowNull: true })
		: null;
	const doc = await route.store.evaluationDoc("evaluation", evaluationId);
	const found = doc ? asEvaluation(doc) : null;
	if (!found || found.deleted) throw notFound(`Evaluation ${evaluationId} not found`);
	if (found.target !== "generation")
		throw invalid(
			"evaluation_target_mismatch",
			`This evaluation runs on the whole ${found.target}, so it can't be re-run against a single generation.`,
		);
	// The event's UTC day, as PostHog's `toDate(timestamp) = toDate(…)` reads it.
	const day = Math.floor(timestamp / DAY_MS) * DAY_MS;
	const [generation] = await readGenerations(route, {
		window: { from: new Date(day), to: new Date(day + DAY_MS) },
		events: [event],
		limit: 1,
		filters: { type: "event_metadata", key: "event_id", operator: "exact", value: [targetEventId] },
		distinctId,
	});
	if (!generation) throw notFound(`Event ${targetEventId} not found`);
	let emitted: Awaited<ReturnType<typeof runNow>>;
	try {
		emitted = await runNow(route.project.id, found, generation, route.newId());
	} catch (error) {
		if (error instanceof DailyCapReached)
			throw new ApiError(429, {
				type: "throttled_error",
				code: "daily_cap_reached",
				detail: error.message,
				extra: { cap: error.cap },
			});
		throw error;
	}
	if (!emitted) {
		// The run found what no retry fixes — a key, a model, the Hog — and turned the evaluation off.
		const after = await route.store.evaluationDoc("evaluation", evaluationId);
		const status = (after ?? {}) as Partial<EvaluationStatusFields>;
		const reason = status.status_reason ?? null;
		const why = reason ? STATUS_REASON_LABELS[reason] : "it cannot run";
		throw new ApiError(422, {
			type: "invalid_request",
			code: "evaluation_disabled",
			detail: `The run turned this evaluation off: ${why}${status.status_reason_detail ? ` (${status.status_reason_detail})` : ""}. Fix that, then enable it again.`,
			extra: {
				status_reason: reason,
				status_reason_detail: status.status_reason_detail ?? null,
			},
		});
	}
	return json({ uuid: emitted.uuid, event: "$ai_evaluation", properties: emitted.properties });
}

// ---- Folders --------------------------------------------------------------------------------

const asDirectory = (doc: EvaluationDoc): StoredEvaluationDirectory =>
	doc as unknown as StoredEvaluationDirectory;

const noDirectory = (id: string) => notFound(`there is no evaluation folder with the id ${id}`);

const TAKEN_NAME = "A directory with this name already exists.";

/** A folder's name (`validate_name`): trimmed, not blank, at most 400 characters, unique in any case. */
async function directoryName(
	store: FlagStore,
	value: unknown,
	except: string | null,
): Promise<string> {
	const name = charField(value, "name", { max: 400 }) as string;
	const lowered = name.toLowerCase();
	const taken = (await store.evaluationDocs("evaluation_directory"))
		.map(asDirectory)
		.some((directory) => directory.id !== except && directory.name.toLowerCase() === lowered);
	if (taken) throw invalid("invalid", TAKEN_NAME, "name");
	return name;
}

/** Live evaluations by folder: what each folder's `evaluation_count` counts. */
async function countsByDirectory(store: FlagStore): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	for (const doc of await store.evaluationDocs("evaluation")) {
		const evaluation = asEvaluation(doc);
		if (evaluation.deleted || !evaluation.directory_id) continue;
		counts.set(evaluation.directory_id, (counts.get(evaluation.directory_id) ?? 0) + 1);
	}
	return counts;
}

/** Keeps a folder, its name unique in any case: the object's refusal is the same 400 as the check's. */
async function keepDirectory(
	route: EvaluationRoute,
	directory: StoredEvaluationDirectory,
	ifUpdatedAt?: number,
): Promise<void> {
	const written = await route.store.putEvaluationDoc(
		"evaluation_directory",
		directory as unknown as EvaluationDoc,
		{ unique: directory.name.toLowerCase(), ...(ifUpdatedAt === undefined ? {} : { ifUpdatedAt }) },
	);
	if ("refused" in written) {
		if (written.refused.detail === "That name is already taken.")
			throw invalid("invalid", TAKEN_NAME, "name");
		throw docRefused(written.refused);
	}
}

/** `GET /v0/evaluation_directories`: every folder, by name, with its live evaluations counted. */
export async function listEvaluationDirectories(route: EvaluationRoute): Promise<Response> {
	readParams(route.url, []);
	const counts = await countsByDirectory(route.store);
	const directories = (await route.store.evaluationDocs("evaluation_directory"))
		.map(asDirectory)
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
	return json({
		directories: directories.map((directory) =>
			directoryJson(directory, counts.get(directory.id) ?? 0),
		),
	});
}

/** `POST /v0/evaluation_directories`. 201. */
export async function createEvaluationDirectory(route: EvaluationRoute): Promise<Response> {
	const body = objectBody(await route.body());
	onlyFields(body, ["name"], "a folder", {
		id: "`id` is read only: leave it out",
		created_at: "`created_at` is read only: leave it out",
		updated_at: "`updated_at` is read only: leave it out",
		created_by: "`created_by` is read only: leave it out",
		evaluation_count: "`evaluation_count` is read only: leave it out",
	});
	if (!sent(body, "name")) throw required("name");
	const directory: StoredEvaluationDirectory = {
		id: route.newId(),
		name: await directoryName(route.store, body.name, null),
		created_at: route.now,
		created_by: route.by,
		updated_at: route.now,
	};
	await keepDirectory(route, directory);
	return json(directoryJson(directory, 0), 201);
}

async function storedDirectory(store: FlagStore, id: string): Promise<StoredEvaluationDirectory> {
	const doc = await store.evaluationDoc("evaluation_directory", id);
	if (!doc) throw noDirectory(id);
	return asDirectory(doc);
}

/** `PATCH /v0/evaluation_directories/{id}`: its name. */
export async function updateEvaluationDirectory(route: EvaluationRoute): Promise<Response> {
	const current = await storedDirectory(route.store, route.id);
	const body = objectBody(await route.body());
	onlyFields(body, ["name"], "a folder", {
		evaluation_count: "`evaluation_count` is read only: leave it out",
	});
	const directory: StoredEvaluationDirectory = {
		...current,
		...(sent(body, "name")
			? { name: await directoryName(route.store, body.name, current.id) }
			: {}),
		updated_at: Math.max(route.now, current.updated_at),
	};
	await keepDirectory(route, directory, current.updated_at);
	const counts = await countsByDirectory(route.store);
	return json(directoryJson(directory, counts.get(directory.id) ?? 0));
}

/**
 * `DELETE /v0/evaluation_directories/{id}`: the folder goes, and every
 * evaluation in it — a deleted one's too — moves to the top level, its
 * change time now. 204.
 */
export async function deleteEvaluationDirectory(route: EvaluationRoute): Promise<Response> {
	const directory = await storedDirectory(route.store, route.id);
	let moved = 0;
	for (const doc of await route.store.evaluationDocs("evaluation")) {
		const evaluation = asEvaluation(doc);
		if (evaluation.directory_id !== directory.id) continue;
		const written = await route.store.putEvaluationDoc(
			"evaluation",
			{
				...evaluation,
				directory_id: null,
				updated_at: Math.max(route.now, evaluation.updated_at),
			} as unknown as EvaluationDoc,
			{ ifUpdatedAt: evaluation.updated_at },
		);
		if ("refused" in written) throw docRefused(written.refused);
		moved++;
	}
	await route.store.deleteEvaluationDoc("evaluation_directory", directory.id);
	if (moved > 0) await route.forget();
	return new Response(null, { status: 204 });
}

// ---- Templates ------------------------------------------------------------------------------

/** `GET /v0/evaluation_templates`: PostHog's eight, to start from. */
export async function listEvaluationTemplates(route: EvaluationRoute): Promise<Response> {
	readParams(route.url, []);
	return json({ templates: EVALUATION_TEMPLATES });
}

export { evaluationConfig, listLlmModels, updateEvaluationConfig } from "./providerkeys.ts";
