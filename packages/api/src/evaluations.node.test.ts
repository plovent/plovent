/**
 * AI evaluations' API (API.md §5.43), held to PostHog's tests of it at
 * `019dfc5109` (products/ai_observability/backend/api/test/:
 * test_evaluations.py, test_evaluation_runs.py, test_evaluation_directories.py)
 * through `handleApi`, a `MemoryFlagStore` and the admin token, and DuckDB for
 * what a Hog dry run and a one-off run read. Each test is named after
 * PostHog's, a parameterized one's rows after their values. An evaluation a
 * test makes with `Evaluation.objects.create` is saved as the model saves one
 * (`saveEvaluationModel`) and written to the store; a provider key, and the
 * project's active key, are written as documents of theirs, as PostHog's
 * tests write the rows. Below PostHog's, plovent's own, each `plovent:`.
 *
 * Cases: test_evaluations.py has 153 (101 functions), 120 ported;
 * test_evaluation_runs.py 12, 6 ported; test_evaluation_directories.py 7, 6
 * ported.
 *
 * Asserted as PostHog asserts, but where plovent differs by design:
 * - Errors are this API's: `attr` a path (`model_configuration.provider` for
 *   PostHog's `model_configuration__provider`), a dry run's refusals too
 *   (PostHog answers those `{"error": …}`); a list is
 *   `{evaluations, has_more}`, the folders `{directories}` (PostHog's is a
 *   bare list); `created_by` is the token's id, `admin`.
 * - A judge needs a model: one PostHog's tests make without is made with
 *   their default, openai's `gpt-5-mini`; PostHog's model-less configs are not
 *   built.
 * - Providers and keys are plovent's (PROVIDERS): PostHog's six on a key, and
 *   `workers_ai` and `ai_gateway` on none. Clef on Workers AI stands where
 *   System One does, its rules System One's: the `system_one` rows run on
 *   `@cf/cloudflare/clef`, with no key, and a categorical row's evaluation
 *   has its options, which the model needs to save one.
 * - Enabling checks what the evaluation runs on here (plovent's own, tested
 *   below PostHog's): the deployment runs evaluations, a key provider's `ok`
 *   key and ENCRYPTION_KEY, the AI binding for Workers AI and sentiment, a
 *   gateway for AI Gateway. Every test's deployment has them, unless it says.
 * - A condition's unknown key is refused, not dropped (§3.3):
 *   `test_unknown_condition_keys_are_dropped_and_rollout_percentage_defaults_to_100`
 *   asserts the refusal, and the default without the typo.
 * - A one-off run is synchronous: it answers the event the run emitted (200),
 *   where PostHog answers a workflow started (202).
 * - An event's time is written as ingest writes a generation's, with its
 *   milliseconds: `2026-07-20T12:34:56.000Z` where PostHog's mocked row says
 *   `2026-07-20T12:34:56Z`.
 * - A compile error says the compiler's message, where PostHog's prints its
 *   DRF error's dict.
 * - A dry run reads generations up to now; PostHog's has no upper bound.
 *
 * Left out:
 * - Access control: TestEvaluationsAccessControl (9),
 *   `test_create_requires_access_to_requested_evaluation`,
 *   `test_specific_evaluation_access_does_not_authorize_directory_changes`.
 * - Feature flags: `test_creation_requires_feature_flag` (2); numeric and
 *   categorical evaluations are on. Its sibling,
 *   `test_existing_evaluation_remains_editable_when_flag_is_off`, still pins
 *   an edit, and is ported.
 * - Reports: `test_passing_rule_controls_report_creation_and_scheduling` (6),
 *   `test_edit_does_not_create_report_for_existing_evaluation` (3),
 *   `test_evaluation_rollback_when_auto_report_fails`; the report halves of
 *   the creation tests. The first's last step, a numeric evaluation refused
 *   a boolean output, is `plovent: keeps a numeric evaluation numeric`.
 * - The MCP slim list: `test_mcp_list_returns_slim_payload`.
 * - Telemetry: the dry run's reported pass and fail counts, and the run's
 *   ClickHouse query tags (`test_create_evaluation_run_tags_clickhouse_query`).
 * - Django and Postgres: `test_db_constraint_blocks_model_config_on_non_judge_eval`
 *   (the model's own check is `evaluation.test.ts`'s), and the OpenAPI field
 *   schema's branches (TestTargetConfigFieldSchema, 2).
 * - Temporal: the workflow id prefixes (4).
 * - Model-less configs: the `null_config` row of
 *   `test_blocks_enabling_keyless_eval_without_key` and
 *   `test_active_team_key_enables_null_config_eval`;
 *   `test_unhealthy_active_key_blocks_null_config_eval` runs on an explicit
 *   config, which reaches the same key.
 * - System One's connection key: `test_system_one_requires_explicit_key` (3);
 *   Clef needs none.
 * - Trace and session previews, which need their units read (a later
 *   workstream): the `trace` and `session` rows of
 *   `test_test_hog_previews_every_target`, and
 *   `test_test_hog_trace_target_evaluates_whole_traces`.
 *   `test_session_preview_says_why_a_sample_is_empty` and
 *   `test_test_hog_trace_target_no_traces` pin what such a preview says with
 *   nothing to run on (`noSamplesMessage`). The previews themselves read
 *   units as a run reads them (`evaluationunits.ts`), held to PostHog's
 *   `run_hog_eval_over_recent_traces` and `_sessions` cases in `trace.test.ts`
 *   and `session.test.ts`; here, plovent's own, the route answers them.
 */

import { execFileSync } from "node:child_process";
import {
	clearNonChatModelCache,
	DailyCapReached,
	DEFAULT_WORKERS_AI_MODEL,
	type GenerationEvent,
	type ModelTransport,
	type StatusReason,
	type StoredEvaluation,
	type StoredProviderKey,
	saveEvaluationModel,
	setEvaluationStatus,
} from "@plovent/evaluations";
import { type EvaluationDoc, MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG, type QueryEngine } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { secretBox } from "@plovent/secrets";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import type { EvaluationsDeps } from "./evaluationroutes.ts";
import { humanizeSeconds, noSamplesMessage } from "./evaluations.ts";
import { filterContextOf } from "./hogfunctions.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const DUCKDB = hasDuckDb();
const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));
/** PostHog's dry run test's generation time, and a now a day after it. */
const EVENT_TIMESTAMP = "2026-07-20T12:34:56Z";
const NOW = Date.parse("2026-07-21T00:00:00Z");

const DEFAULT_MODEL_CONFIGURATION = {
	provider: "openai",
	model: "gpt-5-mini",
	provider_key_id: null,
} as const;

/** OpenRouter's catalogue as a test's fetch answers it: one decision model that writes no text. */
const CATALOGUE = {
	data: [
		{ id: "typesafe/jev-1.13", architecture: { output_modalities: ["decision"] } },
		{ id: "openai/gpt-4o", architecture: { output_modalities: ["text"] } },
	],
};

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

beforeEach(() => clearNonChatModelCache());

type Json = Record<string, unknown>;

interface Answer {
	status: number;
	body: Json & { detail?: string; attr?: string; code?: string; type?: string };
}

type EvaluationFields = Partial<StoredEvaluation> &
	Pick<StoredEvaluation, "name" | "evaluation_type" | "output_type">;

interface RunCall {
	project: string;
	evaluation: StoredEvaluation;
	generation: GenerationEvent;
	runId: string;
}

/** A project as PostHog's test team is, asked through the API, its deployment running evaluations unless said. */
async function project(
	options: { deps?: Partial<EvaluationsDeps> | null; flagsCache?: Cache } = {},
) {
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: NOW };
	const events: Made[] = [];
	let engine: { engine: QueryEngine; count: number } | null = null;
	const box = await secretBox(KEY);
	const transport: ModelTransport = {
		fetch: async (url) =>
			url.includes("/models?output_modalities=all")
				? Response.json(CATALOGUE)
				: new Response("{}", { status: 404 }),
		ai: { run: async () => ({}) },
		now: () => clock.now,
	};
	const runs: RunCall[] = [];
	const ran: {
		next: (call: RunCall) => Promise<{ uuid: string; properties: Json } | null>;
	} = {
		next: async () => ({
			uuid: "0199c0de-0000-7000-8000-0000000000ee",
			properties: { $ai_evaluation_result: true },
		}),
	};
	const deps: EvaluationsDeps | null =
		options.deps === null
			? null
			: {
					box,
					transport,
					queued: true,
					dailyRuns: 10_000,
					runNow: async (project, evaluation, generation, runId) => {
						const call = { project, evaluation, generation, runId };
						runs.push(call);
						return ran.next(call);
					},
					...options.deps,
				};
	const engineOf = () => {
		if (!engine || engine.count !== events.length) {
			const fresh = madeEngine(events);
			cleanups.push(fresh.done);
			engine = { engine: fresh.engine, count: events.length };
		}
		return engine.engine;
	};
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		authorized = true,
	): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: {
					...(authorized ? { authorization: `Bearer ${ADMIN}` } : {}),
					"content-type": "application/json",
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{
				tokens,
				flags,
				now: () => clock.now,
				...(deps ? { evaluations: deps } : {}),
				...(options.flagsCache ? { flagsCache: options.flagsCache } : {}),
				...(DUCKDB
					? { engine: engineOf(), build: { catalog: LOCAL_CATALOG, dialect: "duckdb" } }
					: {}),
			},
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: text ? (JSON.parse(text) as Json) : {} };
	};
	/** `Evaluation.objects.create`: saved as the model saves one; a judge with PostHog's default model unless given one. */
	const create = async (fields: EvaluationFields): Promise<StoredEvaluation> => {
		const evaluation: StoredEvaluation = {
			id: crypto.randomUUID(),
			description: "",
			directory_id: null,
			enabled: false,
			status: "paused",
			status_reason: null,
			status_reason_detail: null,
			evaluation_config: {},
			output_config: {},
			conditions: [],
			target: "generation",
			target_config: {},
			model_configuration:
				fields.evaluation_type === "llm_judge" ? { ...DEFAULT_MODEL_CONFIGURATION } : null,
			created_at: clock.now,
			updated_at: clock.now,
			created_by: "admin",
			deleted: false,
			...fields,
		};
		const saved = saveEvaluationModel(evaluation, {
			isNew: true,
			filters: await filterContextOf(flags),
		});
		await flags.putEvaluationDoc("evaluation", saved as unknown as EvaluationDoc);
		return saved;
	};
	/** `set_status`, as PostHog's errored-evaluation helper calls it. */
	const errored = async (evaluation: StoredEvaluation, reason: StatusReason) => {
		const saved = setEvaluationStatus(
			evaluation,
			{ status: "error", reason },
			await filterContextOf(flags),
		);
		await flags.putEvaluationDoc("evaluation", saved as unknown as EvaluationDoc);
		return saved;
	};
	/** `Evaluation.objects.filter(id=…).update(…)`: written past the model. */
	const update = async (id: string, fields: Partial<StoredEvaluation>) => {
		const doc = await flags.evaluationDoc("evaluation", id);
		await flags.putEvaluationDoc("evaluation", { ...doc, ...fields } as EvaluationDoc);
	};
	const stored = async (id: string) =>
		(await flags.evaluationDoc("evaluation", id)) as unknown as StoredEvaluation | null;
	const evaluations = async () =>
		(await flags.evaluationDocs("evaluation")) as unknown as StoredEvaluation[];
	/** `LLMProviderKey.objects.create`. */
	const key = async (
		fields: Partial<StoredProviderKey> & Pick<StoredProviderKey, "provider" | "state">,
	) => {
		const made: StoredProviderKey = {
			id: crypto.randomUUID(),
			name: "Key",
			error_message: null,
			encrypted_config: "sealed",
			api_key_masked: "sk-t...test",
			azure_endpoint: null,
			api_version: null,
			base_url: null,
			created_at: clock.now,
			created_by: "admin",
			last_used_at: null,
			updated_at: clock.now,
			...fields,
		};
		await flags.putEvaluationDoc("llm_provider_key", made as unknown as EvaluationDoc);
		return made;
	};
	/** `EvaluationConfig.objects.create(active_provider_key=…)`. */
	const activeKey = async (id: string) => {
		await flags.putEvaluationDoc("evaluation_config", {
			id: "config",
			active_provider_key_id: id,
			created_at: clock.now,
			updated_at: clock.now,
		});
	};
	/** `EvaluationDirectory.objects.create`. */
	const directory = async (name: string) => {
		const made = {
			id: crypto.randomUUID(),
			name,
			created_at: clock.now,
			created_by: "admin",
			updated_at: clock.now,
		};
		await flags.putEvaluationDoc("evaluation_directory", made, { unique: name.toLowerCase() });
		return made;
	};
	/** An `$ai_generation` stored, as the made fixture writes events. */
	const generation = (made: Partial<Made> & { properties?: Json } = {}) => {
		events.push({ person: "user-1", event: "$ai_generation", at: EVENT_TIMESTAMP, ...made });
	};
	return {
		flags,
		clock,
		events,
		runs,
		ran,
		call,
		create,
		errored,
		update,
		stored,
		evaluations,
		key,
		activeKey,
		directory,
		generation,
	};
}

type Project = Awaited<ReturnType<typeof project>>;

const results = (answer: Answer) => answer.body.results as Json[];

/** DRF's messages for the fields whose refusals share a code with another's. */
const FIELD_DETAILS: Record<string, string> = {
	enabled: "Must be a valid boolean.",
	"model_configuration.provider_key_id": "Must be a valid UUID.",
};

describe("TestNumericEvaluationSerializer", () => {
	it.each([
		["min", 0],
		["passing_rule", { operator: "gte", threshold: 7 }],
	])("test_boolean_patch_rejects_numeric_settings %s", async (key, value) => {
		const p = await project();
		const made = await p.create({
			name: "Hog",
			evaluation_type: "hog",
			evaluation_config: { source: "return true;" },
			output_type: "boolean",
			output_config: {},
		});
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
			output_config: { [key]: value },
		});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("config");
		expect(answer.body.detail).toContain(key);
	});

	it.skipIf(!DUCKDB)("test_preview_validates_numeric_config", async () => {
		const p = await project();
		p.generation();
		const preview = (outputConfig: Json) =>
			p.call("POST", "/v0/evaluations/test_hog", {
				source: "return null;",
				output_type: "numeric",
				output_config: outputConfig,
			});
		// `allows_na` is read from the output config: a null answer is N/A, not an error.
		const allowed = await preview({ min: 0, allows_na: true });
		expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
		expect(results(allowed)[0]).toMatchObject({ result: null, score: null, error: null });
		const refused = await preview({ min: 0 });
		expect(results(refused)[0]?.error).toBe("Numeric evaluations must return a finite number");
	});

	it.skipIf(!DUCKDB)("test_preview_validates_categorical_config", async () => {
		const p = await project();
		p.generation();
		const answer = await p.call("POST", "/v0/evaluations/test_hog", {
			source: "return [];",
			output_type: "categorical",
			output_config: {
				options: [{ key: "resolved", label: "Resolved" }],
				selection_mode: "multiple",
				allows_na: true,
			},
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		// A multiple selection may answer none: the config was taken as sent.
		expect(results(answer)[0]).toMatchObject({ categories: [], result: null, error: null });
	});

	it.each([
		["min above max", { min: 10, max: 0 }],
		["a list", []],
		["a string", "invalid"],
		["a number", 1],
		["a boolean", true],
		["null", null],
	])("test_preview_rejects_invalid_numeric_config %s", async (_name, outputConfig) => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations/test_hog", {
			source: "return 0;",
			output_type: "numeric",
			output_config: outputConfig,
		});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("output_config");
	});

	it("test_patch_can_clear_rule_without_clearing_bounds", async () => {
		const p = await project();
		const made = await p.create({
			name: "Score",
			evaluation_type: "hog",
			evaluation_config: { source: "return 0;" },
			output_type: "numeric",
			output_config: { min: 0, max: 10, passing_rule: { operator: "gte", threshold: 7 } },
		});
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
			output_config: { passing_rule: null },
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(answer.body.output_config).toEqual({ min: 0, max: 10, allows_na: false });
	});

	it("test_existing_boolean_cannot_change_to_numeric", async () => {
		const p = await project();
		const made = await p.create({
			name: "Hog",
			evaluation_type: "hog",
			evaluation_config: { source: "return true;" },
			output_type: "boolean",
		});
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, { output_type: "numeric" });
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({
			attr: "output_type",
			detail: "Create a new evaluation to change its output type.",
		});
	});
});

const CLEF = {
	provider: "workers_ai",
	model: "@cf/cloudflare/clef",
	provider_key_id: null,
} as const;

describe("TestModelConfigurationSerializer", () => {
	it.each([
		["boolean", {}],
		["categorical", { options: [{ key: "resolved", label: "Resolved" }] }],
		["numeric", { min: 0, max: 10 }],
	] as const)("test_system_one_supports_evaluation_output_types %s", async (outputType, config) => {
		const p = await project();
		const made = await p.create({
			name: "Judge",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Score quality" },
			output_type: outputType,
			output_config: config,
		});
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
			model_configuration: CLEF,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(answer.body.model_configuration).toMatchObject(CLEF);
	});

	it.each([[{}], [{ min: 0 }], [{ max: 10 }], [{ min: 1, max: 1 }]])(
		"test_system_one_requires_numeric_bounds_on_model_change %j",
		async (config) => {
			const p = await project();
			const made = await p.create({
				name: "Judge",
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Score quality" },
				output_type: "numeric",
				output_config: config,
			});
			const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
				model_configuration: CLEF,
			});
			expect(answer.status).toBe(400);
			expect(answer.body.attr).toBe("output_config");
			expect(answer.body.detail).toContain("minimum score below the maximum");
		},
	);

	it.each([
		["system_one", CLEF, false],
		["openai", { provider: "openai", model: "custom-model", provider_key_id: null }, true],
	] as const)(
		"test_clearing_numeric_bounds_depends_on_provider %s",
		async (_name, configuration, valid) => {
			const p = await project();
			const made = await p.create({
				name: "Judge",
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Score quality" },
				output_type: "numeric",
				output_config: { min: 0, max: 10 },
				model_configuration: { ...configuration },
			});
			const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
				output_config: { max: null },
			});
			if (valid) {
				expect(answer.status, JSON.stringify(answer.body)).toBe(200);
				expect((answer.body.output_config as Json).min).toBe(0);
			} else {
				expect(answer.status).toBe(400);
				expect(answer.body.attr).toBe("output_config");
			}
		},
	);

	it.each([
		["missing_provider", { model: "gpt-5-mini" }, "provider"],
		["missing_model", { provider: "openai" }, "model"],
	])("test_partial_update_requires_complete_configuration %s", async (_name, data, missing) => {
		const p = await project();
		const made = await p.create({
			name: "Judge",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Test" },
			output_type: "boolean",
		});
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
			model_configuration: data,
		});
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr: `model_configuration.${missing}`, code: "required" });
	});
});

/** A judge's request, as PostHog's tests post one. */
const judgeRequest = (fields: Json = {}): Json => ({
	name: "Test Evaluation",
	evaluation_type: "llm_judge",
	model_configuration: DEFAULT_MODEL_CONFIGURATION,
	evaluation_config: { prompt: "Test prompt" },
	output_type: "boolean",
	output_config: {},
	conditions: [{ id: "test-condition", rollout_percentage: 50, properties: [] }],
	...fields,
});

const createdJudge = (p: Project) =>
	p.create({
		name: "Judge",
		evaluation_type: "llm_judge",
		evaluation_config: { prompt: "Test" },
		output_type: "boolean",
		created_by: "admin",
	});

describe("TestEvaluationConfigsApi", () => {
	it.each([
		["numeric", { min: 0, max: 10 }],
		["categorical", { options: [{ key: "resolved", label: "Resolved" }] }],
	] as const)(
		"test_existing_evaluation_remains_editable_when_flag_is_off %s",
		async (outputType, config) => {
			const p = await project();
			const made = await p.create({
				name: "Existing score",
				evaluation_type: "hog",
				evaluation_config: { source: "return 0;" },
				output_type: outputType,
				output_config: config,
			});
			const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, { name: "Renamed score" });
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			expect((await p.stored(made.id))?.name).toBe("Renamed score");
		},
	);

	it("test_unauthenticated_user_cannot_access_evaluation_configs", async () => {
		const p = await project();
		const answer = await p.call("GET", "/v0/evaluations", undefined, false);
		expect(answer.status).toBe(401);
	});

	it.each([
		["openai", DEFAULT_MODEL_CONFIGURATION],
		["system_one", CLEF],
	] as const)("test_can_create_evaluation_config %s", async (provider, configuration) => {
		const p = await project();
		if (provider === "openai") {
			const key = await p.key({ provider: "openai", name: "Active Key", state: "ok" });
			await p.activeKey(key.id);
		}
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({
				description: "Test Description",
				enabled: true,
				model_configuration: configuration,
			}),
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		const kept = await p.evaluations();
		expect(kept).toHaveLength(1);
		const evaluation = kept[0] as StoredEvaluation;
		expect(evaluation).toMatchObject({
			name: "Test Evaluation",
			description: "Test Description",
			enabled: true,
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Test prompt" },
			output_type: "boolean",
			output_config: { allows_na: false, true_is_failure: false },
			created_by: "admin",
			deleted: false,
		});
		expect(evaluation.conditions).toHaveLength(1);
		expect(evaluation.conditions[0]?.id).toBe("test-condition");
	});

	it.each([
		["allows_na", { allows_na: false }, { allows_na: false, true_is_failure: true }],
		["true_is_failure", { true_is_failure: false }, { allows_na: true, true_is_failure: false }],
	])(
		"test_partial_update_preserves_other_output_config_fields %s",
		async (_field, outputConfig, expected) => {
			const p = await project();
			const made = await p.create({
				name: "Boolean evaluation",
				evaluation_type: "hog",
				evaluation_config: { source: "return true" },
				output_type: "boolean",
				output_config: { allows_na: true, true_is_failure: true },
			});
			const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
				output_config: outputConfig,
			});
			expect(answer.status).toBe(200);
			expect(answer.body.output_config).toEqual(expected);
		},
	);

	it("test_target_defaults_to_generation", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({ name: "Default target" }),
		);
		expect(answer.status).toBe(201);
		expect(answer.body.target).toBe("generation");
	});

	it("test_can_create_trace_target_evaluation", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({ name: "Trace target", target: "trace" }),
		);
		expect(answer.status).toBe(201);
		expect(answer.body.target).toBe("trace");
		const evaluation = await p.stored(answer.body.id as string);
		expect(evaluation?.target).toBe("trace");
		expect(evaluation?.target_config).toEqual({
			strategy: "fixed_window",
			window_seconds: 30 * 60,
		});
	});

	it.each([
		[
			"trace",
			"session",
			{ strategy: "inactivity", quiet_period_seconds: 3600, max_age_seconds: 86400 },
		],
		["session", "trace", { strategy: "fixed_window", window_seconds: 1800 }],
	] as const)(
		"test_changing_target_reseeds_the_settle_config %s to %s",
		async (from, to, expected) => {
			const p = await project();
			const made = await p.create({
				name: `switch ${from} to ${to}`,
				evaluation_type: "hog",
				evaluation_config: { source: "return true" },
				output_type: "boolean",
				target: from,
			});
			const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, { target: to });
			expect(answer.status).toBe(200);
			expect(answer.body.target_config).toEqual(expected);
		},
	);

	it("test_changing_target_still_honors_an_explicit_settle_config", async () => {
		const p = await project();
		const made = await p.create({
			name: "switch with explicit config",
			evaluation_type: "hog",
			evaluation_config: { source: "return true" },
			output_type: "boolean",
			target: "trace",
		});
		const config = { strategy: "inactivity", quiet_period_seconds: 120, max_age_seconds: 3600 };
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
			target: "session",
			target_config: config,
		});
		expect(answer.status).toBe(200);
		expect(answer.body.target_config).toEqual(config);
	});

	it("test_trace_target_accepts_custom_window", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({ target: "trace", target_config: { window_seconds: 120 } }),
		);
		expect(answer.status).toBe(201);
		expect(answer.body.target_config).toEqual({ strategy: "fixed_window", window_seconds: 120 });
	});

	it("test_rejects_window_below_minimum", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({ target: "trace", target_config: { window_seconds: 5 } }),
		);
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("target_config");
	});

	it("test_generation_target_strips_window_config", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({ target: "generation", target_config: { window_seconds: 120 } }),
		);
		expect(answer.status).toBe(201);
		expect(answer.body.target_config).toEqual({});
	});

	it("test_rejects_unknown_window_config_key", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({ target: "trace", target_config: { window_seconds: 120, unexpected: true } }),
		);
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("target_config");
	});

	const hogRequest = (fields: Json = {}): Json => ({
		name: "Inactivity eval",
		evaluation_type: "hog",
		evaluation_config: { source: "return true" },
		output_type: "boolean",
		...fields,
	});

	it("test_create_trace_evaluation_with_inactivity_strategy", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			hogRequest({
				target: "trace",
				target_config: { strategy: "inactivity", quiet_period_seconds: 120 },
			}),
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		expect(answer.body.target_config).toEqual({
			strategy: "inactivity",
			quiet_period_seconds: 120,
			max_age_seconds: 7200,
		});
	});

	it("test_inactivity_strategy_rejects_max_age_below_quiet_period", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			hogRequest({
				target: "trace",
				target_config: { strategy: "inactivity", quiet_period_seconds: 600, max_age_seconds: 300 },
			}),
		);
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("target_config");
	});

	it("test_switching_strategy_replaces_settle_config", async () => {
		const p = await project();
		const made = await p.create({
			name: "Trace target",
			evaluation_type: "hog",
			evaluation_config: { source: "return true" },
			output_type: "boolean",
			target: "trace",
			target_config: { strategy: "fixed_window", window_seconds: 30 * 60 },
		});
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
			target_config: { strategy: "inactivity" },
		});
		expect(answer.status).toBe(200);
		expect(answer.body.target_config).toEqual({
			strategy: "inactivity",
			quiet_period_seconds: 300,
			max_age_seconds: 7200,
		});
	});

	it("test_rejects_invalid_target", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations", judgeRequest({ target: "bogus" }));
		expect(answer.status).toBe(400);
	});

	it("test_can_create_sentiment_evaluation_with_default_report", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations", {
			name: "Sentiment Evaluation",
			enabled: true,
			evaluation_type: "sentiment",
			evaluation_config: {},
			output_type: "sentiment",
			output_config: {},
			conditions: [{ id: "test-condition", rollout_percentage: 50, properties: [] }],
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		const evaluation = await p.stored(answer.body.id as string);
		expect(evaluation).toMatchObject({
			evaluation_type: "sentiment",
			evaluation_config: { source: "user_messages" },
			output_type: "sentiment",
			output_config: {},
		});
	});

	it("test_rejects_sentiment_evaluation_with_trace_target", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations", {
			name: "Sentiment over a trace",
			evaluation_type: "sentiment",
			evaluation_config: {},
			output_type: "sentiment",
			output_config: {},
			conditions: [{ id: "test-condition", rollout_percentage: 50, properties: [] }],
			target: "trace",
		});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("target");
		expect(await p.evaluations()).toHaveLength(0);
	});

	it("test_rejects_sentiment_evaluation_with_session_target", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations", {
			name: "Session sentiment",
			evaluation_type: "sentiment",
			output_type: "sentiment",
			evaluation_config: { source: "user_messages" },
			target: "session",
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(400);
		expect(answer.body.attr).toBe("target");
	});

	it("test_accepts_session_target_with_session_sized_settle_config", async () => {
		const p = await project();
		const config = { strategy: "inactivity", quiet_period_seconds: 86400, max_age_seconds: 604800 };
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			hogRequest({ name: "Session goal", target: "session", target_config: config }),
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		expect(answer.body.target_config).toEqual(config);
	});

	// The documented range is the union of both targets', so the server is the gate.
	it("test_rejects_session_sized_settle_config_on_trace_target", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			hogRequest({
				name: "Trace goal",
				target: "trace",
				target_config: { strategy: "inactivity", quiet_period_seconds: 86400 },
			}),
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(400);
		expect(answer.body.attr).toBe("target_config");
	});

	it.skipIf(!DUCKDB)("test_test_hog_previews_every_target generation", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations/test_hog", {
			source: "return true",
			target: "generation",
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(answer.body).toHaveProperty("results");
	});

	// A session preview is not built yet; what it says with nothing to run on is.
	it("test_session_preview_says_why_a_sample_is_empty", () => {
		const message = noSamplesMessage("session", {
			window_seconds: 1800,
			quiet_period_seconds: 86400,
		});
		expect(message).toContain("24 hours");
	});

	it("test_sentiment_evaluation_rejects_model_configuration", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations", {
			name: "Sentiment Evaluation",
			enabled: true,
			evaluation_type: "sentiment",
			evaluation_config: {},
			output_type: "sentiment",
			output_config: {},
			model_configuration: DEFAULT_MODEL_CONFIGURATION,
			conditions: [{ id: "test-condition", rollout_percentage: 50, properties: [] }],
		});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("model_configuration");
	});

	it.each([
		["decision_model", "typesafe/jev-1.13", 400],
		["chat_model", "openai/gpt-4o", 201],
	])(
		"test_llm_judge_creation_rejects_openrouter_non_chat_model %s",
		async (_name, model, expected) => {
			const p = await project();
			const answer = await p.call("POST", "/v0/evaluations", {
				name: "OpenRouter judge",
				enabled: false,
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Test" },
				output_type: "boolean",
				model_configuration: { provider: "openrouter", model },
			});
			expect(answer.status, JSON.stringify(answer.body)).toBe(expected);
			if (expected === 400) expect(answer.body.attr).toBe("model_configuration");
		},
	);

	it.each([
		["omitted", false],
		["null", true],
	])("test_llm_judge_creation_requires_model_configuration %s", async (_name, sendNull) => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations", {
			name: "Judge without model",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Test" },
			output_type: "boolean",
			...(sendNull ? { model_configuration: null } : {}),
		});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("model_configuration");
		expect(await p.evaluations()).toHaveLength(0);
	});

	it("test_configured_llm_judge_rejects_clearing_model_configuration", async () => {
		const p = await project();
		const made = await createdJudge(p);
		const renamed = await p.call("PATCH", `/v0/evaluations/${made.id}`, { name: "Renamed" });
		expect(renamed.status).toBe(200);
		expect((await p.stored(made.id))?.model_configuration).toEqual(DEFAULT_MODEL_CONFIGURATION);
		const cleared = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
			model_configuration: null,
		});
		expect(cleared.status).toBe(400);
		expect(cleared.body.attr).toBe("model_configuration");
		expect((await p.stored(made.id))?.model_configuration).toEqual(DEFAULT_MODEL_CONFIGURATION);
	});

	it.each([
		["omitted", {}, "model_configuration"],
		["incomplete", { model_configuration: { provider: "openai" } }, "model_configuration.model"],
	])(
		"test_switching_existing_evaluation_to_llm_judge_requires_model_configuration %s",
		async (_name, extra, attr) => {
			const p = await project();
			const made = await p.create({
				name: "Hog evaluation",
				evaluation_type: "hog",
				evaluation_config: { source: "return true" },
				output_type: "boolean",
			});
			const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Test" },
				...extra,
			});
			expect(answer.status).toBe(400);
			expect(answer.body.attr).toBe(attr);
			expect((await p.stored(made.id))?.evaluation_type).toBe("hog");
		},
	);

	it.each([
		["hog", "boolean", { source: "return true" }],
		["sentiment", "sentiment", { source: "user_messages" }],
	] as const)(
		"test_switching_llm_judge_type_clears_model_configuration %s",
		async (evaluationType, outputType, config) => {
			const p = await project();
			const made = await createdJudge(p);
			const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
				evaluation_type: evaluationType,
				evaluation_config: config,
				output_type: outputType,
				output_config: {},
				model_configuration: null,
			});
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			const evaluation = await p.stored(made.id);
			expect(evaluation?.evaluation_type).toBe(evaluationType);
			expect(evaluation?.output_type).toBe(outputType);
			expect(evaluation?.evaluation_config.source).toBe(config.source);
			expect(evaluation?.model_configuration).toBeNull();
		},
	);

	it.each([
		["sentiment_boolean", "sentiment", "boolean", {}],
		["llm_judge_sentiment", "llm_judge", "sentiment", { prompt: "Test prompt" }],
	])(
		"test_rejects_unsupported_evaluation_output_type_combinations %s",
		async (_name, evaluationType, outputType, config) => {
			const p = await project();
			const answer = await p.call("POST", "/v0/evaluations", {
				name: "Unsupported Evaluation",
				enabled: true,
				evaluation_type: evaluationType,
				evaluation_config: config,
				output_type: outputType,
				output_config: {},
				conditions: [{ id: "test-condition", rollout_percentage: 50, properties: [] }],
				...(evaluationType === "llm_judge"
					? { model_configuration: DEFAULT_MODEL_CONFIGURATION }
					: {}),
			});
			expect(answer.status).toBe(400);
			expect(answer.body.attr).toBe("config");
			expect(await p.evaluations()).toHaveLength(0);
		},
	);

	it("test_can_retrieve_list_of_evaluation_configs", async () => {
		const p = await project();
		await p.create({
			name: "Evaluation 1",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Prompt 1" },
			output_type: "boolean",
			conditions: [{ id: "c1", rollout_percentage: 100, properties: [] }],
		});
		await p.create({
			name: "Evaluation 2",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Prompt 2" },
			output_type: "boolean",
		});
		const answer = await p.call("GET", "/v0/evaluations");
		expect(answer.status).toBe(200);
		const listed = answer.body.evaluations as Json[];
		expect(listed).toHaveLength(2);
		expect(listed.map((evaluation) => evaluation.name).sort()).toEqual([
			"Evaluation 1",
			"Evaluation 2",
		]);
		const first = listed.find((evaluation) => evaluation.name === "Evaluation 1") as Json;
		for (const field of ["evaluation_config", "conditions", "output_config", "model_configuration"])
			expect(first).toHaveProperty(field);
		expect(first.evaluation_config).toEqual({ prompt: "Prompt 1" });
	});

	// Ids sort the reverse of creation, so a walk keeping the order rows were found in fails here.
	it("test_list_pagination_stays_stable_when_created_at_ties", async () => {
		const p = await project();
		const ids = [3, 2, 1, 0].map((index) => `0199c0de-0000-7000-8000-00000000000${index}`);
		for (const [index, id] of ids.entries()) {
			await p.create({
				id,
				name: `Evaluation ${index}`,
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Prompt" },
				output_type: "boolean",
			});
		}
		const paged: string[] = [];
		for (let offset = 0; offset < ids.length; offset += 2) {
			const answer = await p.call("GET", `/v0/evaluations?limit=2&offset=${offset}`);
			expect(answer.status).toBe(200);
			paged.push(...(answer.body.evaluations as Json[]).map((evaluation) => String(evaluation.id)));
		}
		expect(paged).toEqual([...ids].sort());
	});

	it("test_can_filter_evaluations_by_evaluation_type", async () => {
		const p = await project();
		await p.create({
			name: "Judge evaluation",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Prompt" },
			output_type: "boolean",
		});
		await p.create({
			name: "Sentiment evaluation",
			evaluation_type: "sentiment",
			evaluation_config: { source: "user_messages" },
			output_type: "sentiment",
		});
		const answer = await p.call("GET", "/v0/evaluations?evaluation_type=sentiment");
		expect(answer.status).toBe(200);
		expect((answer.body.evaluations as Json[]).map((evaluation) => evaluation.name)).toEqual([
			"Sentiment evaluation",
		]);
	});

	it("test_can_get_single_evaluation_config", async () => {
		const p = await project();
		const made = await p.create({
			name: "Test Evaluation",
			description: "Test Description",
			enabled: true,
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Test prompt" },
			output_type: "boolean",
			conditions: [{ id: "test", rollout_percentage: 100, properties: [] }],
		});
		const answer = await p.call("GET", `/v0/evaluations/${made.id}`);
		expect(answer.status).toBe(200);
		expect(answer.body).toMatchObject({
			name: "Test Evaluation",
			description: "Test Description",
			enabled: true,
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Test prompt" },
		});
	});

	it("test_can_edit_evaluation_config", async () => {
		const p = await project();
		const made = await p.create({
			name: "Original Name",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Original prompt" },
			output_type: "boolean",
		});
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
			name: "Updated Name",
			description: "Updated Description",
			enabled: false,
			evaluation_config: { prompt: "Updated prompt" },
		});
		expect(answer.status).toBe(200);
		expect(await p.stored(made.id)).toMatchObject({
			name: "Updated Name",
			description: "Updated Description",
			enabled: false,
			evaluation_config: { prompt: "Updated prompt" },
		});
	});

	it("test_delete_method_returns_405", async () => {
		const p = await project();
		const made = await createdJudge(p);
		const answer = await p.call("DELETE", `/v0/evaluations/${made.id}`);
		expect(answer.status).toBe(405);
	});

	it("test_can_search_evaluation_configs", async () => {
		const p = await project();
		for (const [name, description] of [
			["Accuracy Evaluation", "Tests accuracy"],
			["Performance Evaluation", "Tests performance"],
		] as const) {
			await p.create({
				name,
				description,
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Test prompt" },
				output_type: "boolean",
			});
		}
		// By name, then by description.
		for (const [search, expected] of [
			["accuracy", "Accuracy Evaluation"],
			["performance", "Performance Evaluation"],
		]) {
			const answer = await p.call("GET", `/v0/evaluations?search=${search}`);
			expect(answer.status).toBe(200);
			expect((answer.body.evaluations as Json[]).map((evaluation) => evaluation.name)).toEqual([
				expected,
			]);
		}
	});

	it("test_can_filter_by_enabled_status", async () => {
		const p = await project();
		for (const [name, enabled] of [
			["Enabled Evaluation", true],
			["Disabled Evaluation", false],
		] as const) {
			await p.create({
				name,
				enabled,
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Test prompt" },
				output_type: "boolean",
			});
		}
		for (const [enabled, expected] of [
			["true", "Enabled Evaluation"],
			["false", "Disabled Evaluation"],
		]) {
			const answer = await p.call("GET", `/v0/evaluations?enabled=${enabled}`);
			expect(answer.status).toBe(200);
			expect((answer.body.evaluations as Json[]).map((evaluation) => evaluation.name)).toEqual([
				expected,
			]);
		}
	});

	// Another project's evaluations are its own flags object's: this project's API never reads them.
	it("test_cannot_access_other_teams_evaluation_configs", async () => {
		const p = await project();
		const other = await project();
		const theirs = await other.create({
			name: "Other Team Evaluation",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Test prompt" },
			output_type: "boolean",
		});
		expect((await p.call("GET", `/v0/evaluations/${theirs.id}`)).status).toBe(404);
		const listed = await p.call("GET", "/v0/evaluations");
		expect(listed.status).toBe(200);
		expect(listed.body.evaluations).toEqual([]);
	});

	it.each([
		["unknown_uuid", "019f5632-6df1-0000-5093-46d18b1bc987"],
		// An agent holding the evaluation's name, not its id, puts the name where the id goes.
		["name_in_the_id_slot", "answer-faithfulness"],
	])("test_retrieving_a_missing_evaluation_says_how_to_find_a_real_id %s", async (_name, id) => {
		const p = await project();
		const answer = await p.call("GET", `/v0/evaluations/${id}`);
		expect(answer.status).toBe(404);
		expect(answer.body.detail).toContain(id);
		expect(answer.body.detail?.toLowerCase()).toContain("list the project's evaluations");
	});

	it("test_validation_requires_required_fields", async () => {
		const p = await project();
		const { name: _name, ...withoutName } = judgeRequest();
		const noName = await p.call("POST", "/v0/evaluations", withoutName);
		expect(noName.status).toBe(400);
		expect(noName.body.attr).toBe("name");
		const noType = await p.call("POST", "/v0/evaluations", {
			name: "Test Evaluation",
			evaluation_config: { prompt: "Test prompt" },
			output_type: "boolean",
			output_config: {},
		});
		expect(noType.status).toBe(400);
		expect(noType.body.attr).toBe("evaluation_type");
		const emptyConfig = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({ evaluation_config: {}, conditions: [] }),
		);
		expect(emptyConfig.status).toBe(400);
		expect(emptyConfig.body.attr).toBe("config");
	});

	// Hog that does not compile passes the config's check, a non-empty source, and fails the model's save.
	it("test_invalid_hog_source_returns_400_not_500", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations", {
			name: "Bad Hog Eval",
			evaluation_type: "hog",
			evaluation_config: { source: "return |" },
			output_type: "boolean",
			output_config: {},
		});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("evaluation_config");
		expect(await p.evaluations()).toHaveLength(0);
	});

	it("test_deleted_evaluation_configs_not_returned", async () => {
		const p = await project();
		const made = await p.create({
			name: "Deleted Evaluation",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Test prompt" },
			output_type: "boolean",
			deleted: true,
		});
		const listed = await p.call("GET", "/v0/evaluations");
		expect(listed.status).toBe(200);
		expect(listed.body.evaluations).toEqual([]);
		expect((await p.call("GET", `/v0/evaluations/${made.id}`)).status).toBe(404);
	});

	it("test_conditions_with_property_filters", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({
				name: "Test with Properties",
				evaluation_config: { prompt: "Evaluate this" },
				conditions: [
					{
						id: "cond-1",
						rollout_percentage: 50,
						properties: [
							{ key: "$ai_model_name", value: "gpt-4", operator: "exact", type: "event" },
						],
					},
					{
						id: "cond-2",
						rollout_percentage: 100,
						properties: [
							{ key: "custom_property", value: "test_value", operator: "exact", type: "event" },
						],
					},
				],
			}),
		);
		expect(answer.status).toBe(201);
		const conditions = answer.body.conditions as Array<{
			rollout_percentage: number;
			properties: Json[];
		}>;
		expect(conditions).toHaveLength(2);
		expect(conditions[0]?.rollout_percentage).toBe(50);
		expect(conditions[0]?.properties).toHaveLength(1);
		expect(conditions[0]?.properties[0]?.key).toBe("$ai_model_name");
	});

	// PostHog drops an unknown key (MCP sent `sampling_rate`); plovent refuses it, naming it (§3.3).
	it("test_unknown_condition_keys_are_dropped_and_rollout_percentage_defaults_to_100", async () => {
		const p = await project();
		const typo = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({
				name: "Typo eval",
				conditions: [{ id: "cond-1", sampling_rate: 100, properties: [] }],
			}),
		);
		expect(typo.status).toBe(400);
		expect(typo.body).toMatchObject({ code: "unknown_field", attr: "conditions[0].sampling_rate" });
		const made = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({ name: "Typo eval", conditions: [{ id: "cond-1", properties: [] }] }),
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const condition = (made.body.conditions as Json[])[0];
		expect(condition).not.toHaveProperty("sampling_rate");
		expect(condition?.rollout_percentage).toBe(100);
		expect((await p.stored(made.body.id as string))?.conditions[0]?.rollout_percentage).toBe(100);
		const read = await p.call("GET", `/v0/evaluations/${made.body.id as string}`);
		expect((read.body.conditions as Json[])[0]?.rollout_percentage).toBe(100);
	});

	it.each([[-1], [101], [150]])(
		"test_rollout_percentage_out_of_range_rejected %i",
		async (rollout) => {
			const p = await project();
			const answer = await p.call(
				"POST",
				"/v0/evaluations",
				judgeRequest({
					conditions: [{ id: "cond-1", rollout_percentage: rollout, properties: [] }],
				}),
			);
			expect(answer.status).toBe(400);
			expect(answer.body.attr).toBe("conditions[0].rollout_percentage");
		},
	);

	it.each([[0], [100]])("test_rollout_percentage_boundaries_accepted %i", async (rollout) => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({ conditions: [{ id: "cond-1", rollout_percentage: rollout, properties: [] }] }),
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		expect((answer.body.conditions as Json[])[0]?.rollout_percentage).toBe(rollout);
	});

	it.each([[["a", "b"]], ["trace"], [5]])(
		"test_non_dict_target_config_returns_400 %j",
		async (config) => {
			const p = await project();
			const answer = await p.call("POST", "/v0/evaluations", {
				name: "Bad config eval",
				evaluation_type: "hog",
				evaluation_config: { source: "return true" },
				output_type: "boolean",
				target: "trace",
				target_config: config,
			});
			expect(answer.status).toBe(400);
			expect(answer.body.attr).toBe("target_config");
		},
	);
});

describe.skipIf(!DUCKDB)("TestTestHogEndpoint", () => {
	/** PostHog's mocked row: a generation asking 2+2, answered 4. */
	const generations = (p: Project, count: number) => {
		for (let i = 0; i < count; i++)
			p.generation({
				id: `0199c0de-0000-7000-8000-0000000001${String(i).padStart(2, "0")}`,
				properties: { $ai_model: "gpt-5-mini", $ai_input: "What is 2+2?", $ai_output: "4" },
			});
	};

	it.each([
		["no rule", null],
		["gte 0", { operator: "gte", threshold: 0 }],
		["gte 1", { operator: "gte", threshold: 1 }],
		["lte 1", { operator: "lte", threshold: 1 }],
	])("test_numeric_preview_does_not_coerce_score_to_boolean %s", async (_name, rule) => {
		const p = await project();
		generations(p, 1);
		const answer = await p.call("POST", "/v0/evaluations/test_hog", {
			source: "return 0;",
			output_type: "numeric",
			output_config: { min: 0, passing_rule: rule },
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(results(answer)[0]).toMatchObject({ score: 0, result: null, error: null });
	});

	it("test_test_hog_loads_ai_input_and_output", async () => {
		const p = await project();
		generations(p, 2);
		const answer = await p.call("POST", "/v0/evaluations/test_hog", {
			source:
				"return evaluation_events.1.output_text == '4' and evaluation_events.1.timestamp == '2026-07-20T12:34:56.000Z'",
			sample_count: 2,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const found = results(answer);
		expect(found).toHaveLength(2);
		for (const result of found) {
			expect(result).toHaveProperty("event_uuid");
			expect(result.sample_id).toBe(result.event_uuid);
			expect(result).toMatchObject({
				sample_type: "generation",
				result: true,
				error: null,
				input_preview: "What is 2+2?",
				output_preview: "4",
			});
			expect(result).toHaveProperty("reasoning");
		}
	});

	it("test_test_hog_compilation_error", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations/test_hog", {
			source: "this is not valid hog {{{{",
		});
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("Compilation error");
	});

	it.each([
		["an empty source", { source: "" }],
		["a list for the output config", { source: "return 0;", output_config: [] }],
	])("test_test_hog_invalid_request_rejected %s", async (_name, payload) => {
		const p = await project();
		expect((await p.call("POST", "/v0/evaluations/test_hog", payload)).status).toBe(400);
	});

	it("test_test_hog_no_events", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations/test_hog", { source: "return true" });
		expect(answer.status).toBe(200);
		expect(answer.body.results).toEqual([]);
		expect(answer.body).toHaveProperty("message");
	});

	it("test_test_hog_handles_runtime_error", async () => {
		const p = await project();
		generations(p, 1);
		const answer = await p.call("POST", "/v0/evaluations/test_hog", { source: "return 42" });
		expect(answer.status).toBe(200);
		const found = results(answer);
		expect(found).toHaveLength(1);
		expect(found[0]?.result).toBeNull();
		expect(found[0]?.error).toContain("Must return boolean");
	});

	it("test_test_hog_uses_null_safe_comparisons", async () => {
		const p = await project();
		generations(p, 1);
		const answer = await p.call("POST", "/v0/evaluations/test_hog", {
			source: "return properties.missing <= 1.0",
		});
		expect(answer.status).toBe(200);
		const found = results(answer);
		expect(found).toHaveLength(1);
		expect(found[0]?.result).toBe(false);
		expect(found[0]?.error).toBeNull();
	});

	// A trace preview is not built yet; what it says with nothing to run on is.
	it("test_test_hog_trace_target_no_traces", () => {
		expect(
			noSamplesMessage("trace", { window_seconds: 1800, quiet_period_seconds: 3600 }),
		).toContain("traces");
	});
});

describe("TestEnableBlockingWhenKeyRequired", () => {
	const keyless = (p: Project) =>
		p.create({
			name: "Keyless Eval",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "test" },
			output_type: "boolean",
			enabled: false,
		});
	const enable = (p: Project, id: string) =>
		p.call("PATCH", `/v0/evaluations/${id}`, { enabled: true });

	it("test_blocks_enabling_keyless_eval_without_key explicit_config", async () => {
		const p = await project();
		const made = await keyless(p);
		const answer = await enable(p, made.id);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("Add a provider API key");
		expect((await p.stored(made.id))?.enabled).toBe(false);
	});

	// A config with no pinned key runs on the project's active key of its provider.
	it("test_active_team_key_enables_explicit_keyless_eval", async () => {
		const p = await project();
		const key = await p.key({ provider: "openai", name: "Active Key", state: "ok" });
		await p.activeKey(key.id);
		const made = await keyless(p);
		const answer = await enable(p, made.id);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect((await p.stored(made.id))?.enabled).toBe(true);
	});

	it("test_unhealthy_active_key_blocks_null_config_eval", async () => {
		const p = await project();
		const key = await p.key({ provider: "openai", name: "Active Key", state: "invalid" });
		await p.activeKey(key.id);
		const made = await keyless(p);
		const answer = await enable(p, made.id);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("working provider API key");
		expect((await p.stored(made.id))?.enabled).toBe(false);
	});

	it("test_blocks_creating_enabled_keyless_eval_without_key", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({
				name: "Doomed Eval",
				enabled: true,
				conditions: [{ id: "cond-1", rollout_percentage: 100, properties: [] }],
			}),
		);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("Add a provider API key");
		expect(await p.evaluations()).toHaveLength(0);
	});

	it("test_allows_enabling_hog_eval_without_key", async () => {
		const p = await project();
		const made = await p.create({
			name: "Hog Eval",
			evaluation_type: "hog",
			evaluation_config: { source: "return true" },
			output_type: "boolean",
			conditions: [{ id: "cond-1", rollout_percentage: 100, properties: [] }],
		});
		const answer = await enable(p, made.id);
		expect(answer.status).toBe(200);
		expect((await p.stored(made.id))?.enabled).toBe(true);
	});

	it("test_allows_enabling_byok_eval", async () => {
		const p = await project();
		const key = await p.key({ provider: "openai", state: "ok" });
		const made = await p.create({
			name: "BYOK Eval",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "test" },
			output_type: "boolean",
			model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: key.id },
		});
		const answer = await enable(p, made.id);
		expect(answer.status).toBe(200);
		expect((await p.stored(made.id))?.enabled).toBe(true);
	});

	it("test_rejects_enabling_llm_judge_eval_with_unusable_byok_key", async () => {
		const p = await project();
		const key = await p.key({ provider: "openai", state: "invalid" });
		const made = await p.create({
			name: "Invalid BYOK Eval",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "test" },
			output_type: "boolean",
			model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: key.id },
		});
		const answer = await enable(p, made.id);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("working provider API key");
		expect((await p.stored(made.id))?.enabled).toBe(false);
	});
});

describe("TestReEnableValidatesRootCauseResolved", () => {
	/** `_create_errored_eval`: a judge, then `set_status("error", reason)`. */
	const erroredEval = async (
		p: Project,
		reason: StatusReason,
		{
			model = "gpt-5-mini",
			keyId = null,
			provider = "openai",
		}: { model?: string; keyId?: string | null; provider?: "openai" | "openrouter" } = {},
	) => {
		const made = await p.create({
			name: "Errored",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "?" },
			output_type: "boolean",
			model_configuration: { provider, model, provider_key_id: keyId },
		});
		return p.errored(made, reason);
	};
	const enable = (p: Project, id: string, extra: Json = {}) =>
		p.call("PATCH", `/v0/evaluations/${id}`, { enabled: true, ...extra });

	it("test_rejects_re_enable_when_provider_key_required_and_no_key", async () => {
		const p = await project();
		const made = await erroredEval(p, "provider_key_required");
		const answer = await enable(p, made.id);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("provider API key");
		expect((await p.stored(made.id))?.enabled).toBe(false);
	});

	it("test_allows_re_enable_when_provider_key_required_and_byok_key_attached", async () => {
		const p = await project();
		const key = await p.key({ provider: "openai", state: "ok" });
		const made = await erroredEval(p, "provider_key_required", { keyId: key.id });
		const answer = await enable(p, made.id);
		expect(answer.status).toBe(200);
		expect(await p.stored(made.id)).toMatchObject({ enabled: true, status_reason: null });
	});

	it.each([
		["provider_key_deleted"],
		["provider_key_invalid"],
		["provider_key_permission_denied"],
		["provider_key_quota_exceeded"],
		["provider_key_rate_limited"],
	] as const)("test_rejects_re_enable_when_provider_key_still_missing %s", async (reason) => {
		const p = await project();
		const made = await erroredEval(p, reason);
		const answer = await enable(p, made.id);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("provider API key");
	});

	it.each([
		["provider_key_invalid", "invalid"],
		["provider_key_permission_denied", "error"],
		["provider_key_quota_exceeded", "error"],
		["provider_key_rate_limited", "error"],
	] as const)(
		"test_rejects_re_enable_when_provider_key_is_still_not_usable %s",
		async (reason, state) => {
			const p = await project();
			const key = await p.key({ provider: "openai", state });
			const made = await erroredEval(p, reason, { keyId: key.id });
			const answer = await enable(p, made.id);
			expect(answer.status).toBe(400);
			expect(answer.body.detail).toContain("working provider API key");
		},
	);

	it("test_allows_re_enable_when_model_not_found_with_existing_model_config", async () => {
		const p = await project();
		const key = await p.key({ provider: "openai", state: "ok" });
		const made = await erroredEval(p, "model_not_found", { keyId: key.id });
		const answer = await enable(p, made.id);
		expect(answer.status).toBe(200);
		expect(await p.stored(made.id)).toMatchObject({ enabled: true, status_reason: null });
	});

	it("test_rejects_re_enable_when_model_still_not_supported", async () => {
		const p = await project();
		const key = await p.key({ provider: "openrouter", state: "ok" });
		const made = await erroredEval(p, "model_not_supported", {
			model: "typesafe/jev-1.13",
			keyId: key.id,
			provider: "openrouter",
		});
		const answer = await enable(p, made.id);
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("model_configuration");
		expect((await p.stored(made.id))?.enabled).toBe(false);
	});

	it("test_allows_re_enable_when_model_not_found_with_new_model", async () => {
		const p = await project();
		const key = await p.key({ provider: "openai", state: "ok" });
		const made = await erroredEval(p, "model_not_found", { model: "missing-model" });
		const answer = await enable(p, made.id, {
			model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: key.id },
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(await p.stored(made.id)).toMatchObject({ enabled: true, status_reason: null });
	});

	it("test_allows_re_enable_when_provider_key_attached", async () => {
		const p = await project();
		const key = await p.key({ provider: "openai", state: "ok" });
		const made = await erroredEval(p, "provider_key_deleted", { keyId: key.id });
		const answer = await enable(p, made.id);
		expect(answer.status).toBe(200);
		expect(await p.stored(made.id)).toMatchObject({ enabled: true, status_reason: null });
	});
});

describe("TestEvaluationRunViewSet", () => {
	const judge = (p: Project) =>
		p.create({
			name: "Test Evaluation",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Is this response accurate?" },
			output_type: "boolean",
			enabled: true,
		});

	it.skipIf(!DUCKDB)("test_create_evaluation_run_success", async () => {
		const p = await project();
		const evaluation = await judge(p);
		const target = "0199c0de-0000-7000-8000-0000000000aa";
		p.generation({
			id: target,
			person: "test_user",
			at: "2026-07-20T10:00:00.000Z",
			properties: { $ai_input: "test input", $ai_output: "test output" },
		});
		const answer = await p.call("POST", "/v0/evaluation_runs", {
			evaluation_id: evaluation.id,
			target_event_id: target,
			timestamp: "2026-07-20T10:00:00.000000",
			event: "$ai_generation",
			distinct_id: "d-test_user",
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(answer.body).toEqual({
			uuid: "0199c0de-0000-7000-8000-0000000000ee",
			event: "$ai_evaluation",
			properties: { $ai_evaluation_result: true },
		});
		// The run was made with the generation as read: its properties as the SDK sent them.
		expect(p.runs).toHaveLength(1);
		const [run] = p.runs;
		expect(run?.project).toBe("test");
		expect(run?.evaluation.id).toBe(evaluation.id);
		expect(run?.generation).toEqual({
			uuid: target,
			event: "$ai_generation",
			distinct_id: "d-test_user",
			timestamp: "2026-07-20T10:00:00.000Z",
			properties: { $ai_input: "test input", $ai_output: "test output" },
		});
	});

	it("test_create_evaluation_run_invalid_evaluation", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluation_runs", {
			evaluation_id: crypto.randomUUID(),
			target_event_id: crypto.randomUUID(),
			timestamp: "2026-07-20T10:00:00",
			event: "$ai_generation",
		});
		expect(answer.status).toBe(404);
	});

	// A run of one generation under a trace's or session's evaluation would count where no one sees it.
	it.each([["trace"], ["session"]] as const)(
		"test_create_evaluation_run_refuses_aggregate_targets %s",
		async (target) => {
			const p = await project();
			const aggregate = await p.create({
				name: `${target} target`,
				evaluation_type: "hog",
				evaluation_config: { source: "return true" },
				output_type: "boolean",
				target,
			});
			const answer = await p.call("POST", "/v0/evaluation_runs", {
				evaluation_id: aggregate.id,
				target_event_id: crypto.randomUUID(),
				timestamp: "2026-07-20T10:00:00",
				event: "$ai_generation",
			});
			expect(answer.status).toBe(400);
			expect(answer.body.detail).toContain(target);
			// Callers match on the code: a rename breaks them.
			expect(answer.body.code).toBe("evaluation_target_mismatch");
		},
	);

	it("test_create_evaluation_run_missing_params", async () => {
		const p = await project();
		const evaluation = await judge(p);
		const answer = await p.call("POST", "/v0/evaluation_runs", { evaluation_id: evaluation.id });
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr: "target_event_id", type: "validation_error" });
	});

	it("test_create_evaluation_run_different_team", async () => {
		const p = await project();
		const other = await project();
		const theirs = await judge(other);
		const answer = await p.call("POST", "/v0/evaluation_runs", {
			evaluation_id: theirs.id,
			target_event_id: crypto.randomUUID(),
			timestamp: "2026-07-20T10:00:00",
			event: "$ai_generation",
			distinct_id: "test_user",
		});
		expect(answer.status).toBe(404);
	});
});

describe("TestEvaluationDirectoriesApi", () => {
	const correctness = (p: Project, name = "Correctness") =>
		p.create({
			name,
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Check correctness" },
			output_type: "boolean",
		});

	it("test_names_are_trimmed_and_unique_ignoring_case", async () => {
		const p = await project();
		const created = await p.call("POST", "/v0/evaluation_directories", { name: "  Quality  " });
		const duplicate = await p.call("POST", "/v0/evaluation_directories", { name: "quality" });
		expect(created.status).toBe(201);
		expect(created.body.name).toBe("Quality");
		expect(duplicate.status).toBe(400);
		expect(await p.flags.evaluationDocs("evaluation_directory")).toHaveLength(1);
	});

	it("test_evaluation_can_move_into_a_directory_and_back_to_the_top_level", async () => {
		const p = await project();
		const directory = await p.directory("Quality");
		const evaluation = await correctness(p);
		const moved = await p.call("PATCH", `/v0/evaluations/${evaluation.id}`, {
			directory_id: directory.id,
		});
		const back = await p.call("PATCH", `/v0/evaluations/${evaluation.id}`, { directory_id: null });
		expect(moved.status).toBe(200);
		expect(moved.body.directory_id).toBe(directory.id);
		expect(back.status).toBe(200);
		expect(back.body.directory_id).toBeNull();
	});

	it("test_evaluation_cannot_move_to_another_teams_directory", async () => {
		const p = await project();
		const other = await project();
		const theirs = await other.directory("Other directory");
		const evaluation = await correctness(p);
		const answer = await p.call("PATCH", `/v0/evaluations/${evaluation.id}`, {
			directory_id: theirs.id,
		});
		expect(answer.status).toBe(400);
		expect((await p.stored(evaluation.id))?.directory_id).toBeNull();
	});

	// Another project's evaluations are not in this one's object to count.
	it("test_list_counts_only_the_teams_non_deleted_evaluations_and_keeps_empty_directories", async () => {
		const p = await project();
		const empty = await p.directory("Empty");
		const deletedOnly = await p.directory("Deleted only");
		const mixed = await p.directory("Mixed");
		const active = await correctness(p, "Active");
		const deleted = await correctness(p, "Deleted");
		const onlyDeleted = await correctness(p, "Only deleted");
		await p.update(active.id, { directory_id: mixed.id });
		await p.update(deleted.id, { directory_id: mixed.id, deleted: true });
		await p.update(onlyDeleted.id, { directory_id: deletedOnly.id, deleted: true });
		const answer = await p.call("GET", "/v0/evaluation_directories");
		expect(answer.status).toBe(200);
		const counts = Object.fromEntries(
			(answer.body.directories as Json[]).map((directory) => [
				directory.id,
				directory.evaluation_count,
			]),
		);
		expect(counts).toEqual({ [empty.id]: 0, [deletedOnly.id]: 0, [mixed.id]: 1 });
	});

	it("test_deleting_a_directory_moves_its_evaluations_to_the_top_level", async () => {
		const p = await project();
		const directory = await p.directory("Quality");
		const active = await correctness(p, "Active");
		const deleted = await correctness(p, "Deleted");
		await p.update(active.id, { directory_id: directory.id });
		await p.update(deleted.id, { directory_id: directory.id, deleted: true });
		const before = (await p.stored(active.id))?.updated_at ?? 0;
		p.clock.now += 1000;
		const listed = await p.call("GET", "/v0/evaluation_directories");
		const answer = await p.call("DELETE", `/v0/evaluation_directories/${directory.id}`);
		expect(listed.status).toBe(200);
		expect((listed.body.directories as Json[])[0]?.evaluation_count).toBe(1);
		expect(answer.status).toBe(204);
		expect(await p.flags.evaluationDoc("evaluation_directory", directory.id)).toBeNull();
		for (const id of [active.id, deleted.id]) expect((await p.stored(id))?.directory_id).toBeNull();
		expect((await p.stored(active.id))?.updated_at).toBeGreaterThan(before);
	});

	it("test_evaluations_can_be_filtered_to_the_top_level", async () => {
		const p = await project();
		const directory = await p.directory("Quality");
		const topLevel = await correctness(p, "Top level");
		const inDirectory = await correctness(p, "In directory");
		await p.update(inDirectory.id, { directory_id: directory.id });
		const answer = await p.call("GET", "/v0/evaluations?directory_id__isnull=true");
		expect(answer.status).toBe(200);
		expect((answer.body.evaluations as Json[]).map((evaluation) => evaluation.id)).toEqual([
			topLevel.id,
		]);
	});
});

// ---- plovent's own --------------------------------------------------------------------

describe("plovent: an evaluation's answer", () => {
	it("is PostHog's serializer's fields in its order, a key's name beside its id, conditions without their bytecode", async () => {
		const p = await project();
		const key = await p.key({ provider: "openai", name: "Team key", state: "ok" });
		const created = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({
				model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: key.id },
			}),
		);
		expect(created.status, JSON.stringify(created.body)).toBe(201);
		expect(Object.keys(created.body)).toEqual([
			"id",
			"name",
			"description",
			"directory_id",
			"enabled",
			"status",
			"status_reason",
			"status_reason_detail",
			"evaluation_type",
			"evaluation_config",
			"output_type",
			"output_config",
			"conditions",
			"target",
			"target_config",
			"model_configuration",
			"created_at",
			"updated_at",
			"created_by",
			"deleted",
		]);
		expect(created.body).toMatchObject({
			status: "paused",
			created_by: "admin",
			created_at: "2026-07-21T00:00:00Z",
			model_configuration: {
				provider: "openai",
				model: "gpt-5-mini",
				provider_key_id: key.id,
				provider_key_name: "Team key",
			},
		});
		expect(created.body.conditions).toEqual([
			{ id: "test-condition", rollout_percentage: 50, properties: [] },
		]);
		// The compiled condition is kept for ingest, not answered.
		const kept = await p.stored(created.body.id as string);
		expect(kept?.conditions[0]).toHaveProperty("bytecode");
		// Without a pinned key there is no key's name.
		const unpinned = await p.call("POST", "/v0/evaluations", judgeRequest());
		expect(unpinned.body.model_configuration).toEqual({
			...DEFAULT_MODEL_CONFIGURATION,
			provider_key_name: null,
		});
	});

	it("answers a Hog evaluation's compiled code inside its config", async () => {
		const p = await project();
		const created = await p.call("POST", "/v0/evaluations", {
			name: "Hog",
			evaluation_type: "hog",
			evaluation_config: { source: "return true" },
			output_type: "boolean",
		});
		expect(created.status).toBe(201);
		expect(created.body.evaluation_config).toMatchObject({
			source: "return true",
			bytecode: expect.any(Array),
		});
	});
});

describe("plovent: what a write takes", () => {
	it.each([
		["a read-only field", { status: "active" }, "status", "`status` is read only: leave it out"],
		[
			"an unknown field",
			{ evaluation_typ: "hog" },
			"evaluation_typ",
			"an evaluation does not take `evaluation_typ`",
		],
		[
			"a key's name",
			{ model_configuration: { ...DEFAULT_MODEL_CONFIGURATION, provider_key_name: "Key" } },
			"model_configuration.provider_key_name",
			"`model_configuration.provider_key_name` is read only: leave it out",
		],
		[
			"a model setting it does not take",
			{ model_configuration: { ...DEFAULT_MODEL_CONFIGURATION, temperature: 0 } },
			"model_configuration.temperature",
			"`model_configuration` does not take `temperature`",
		],
		[
			"a condition's key it does not take",
			{ conditions: [{ id: "c", sampling_rate: 100, properties: [] }] },
			"conditions[0].sampling_rate",
			"a condition does not take `sampling_rate`",
		],
	])("refuses %s", async (_name, extra, attr, detail) => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations", judgeRequest(extra));
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ code: "unknown_field", attr, detail });
	});

	// Each field is read as its DRF field reads it, in the serializer's order, the first refusal answered.
	it.each([
		["a name over 400 characters", { name: "x".repeat(401) }, "name", "max_length"],
		["a blank name", { name: "  " }, "name", "blank"],
		["no output type", { output_type: undefined }, "output_type", "required"],
		["an unknown output type", { output_type: "score" }, "output_type", "invalid_choice"],
		["a null evaluation config", { evaluation_config: null }, "evaluation_config", "null"],
		["a list for the output config", { output_config: [] }, "output_config", "not_a_dict"],
		["a null output config", { output_config: null }, "output_config", "null"],
		["conditions that are no list", { conditions: {} }, "conditions", "not_a_list"],
		["a condition that is no object", { conditions: ["c"] }, "conditions[0]", "invalid"],
		[
			"a condition without its id",
			{ conditions: [{ properties: [] }] },
			"conditions[0].id",
			"required",
		],
		[
			"a condition id over 100 characters",
			{ conditions: [{ id: "c".repeat(101) }] },
			"conditions[0].id",
			"max_length",
		],
		[
			"a share that is no number",
			{ conditions: [{ id: "c", rollout_percentage: "50" }] },
			"conditions[0].rollout_percentage",
			"invalid",
		],
		[
			"a condition's filters that are no list",
			{ conditions: [{ id: "c", properties: {} }] },
			"conditions[0].properties",
			"not_a_list",
		],
		[
			"a condition's filter that is no object",
			{ conditions: [{ id: "c", properties: ["x"] }] },
			"conditions[0].properties[0]",
			"not_a_dict",
		],
		["a null settle config", { target: "trace", target_config: null }, "target_config", "null"],
		[
			"a model configuration that is no object",
			{ model_configuration: "openai" },
			"model_configuration",
			"invalid",
		],
		[
			"an unknown provider",
			{ model_configuration: { provider: "acme", model: "m" } },
			"model_configuration.provider",
			"invalid_choice",
		],
		[
			"a model name over 100 characters",
			{ model_configuration: { provider: "openai", model: "m".repeat(101) } },
			"model_configuration.model",
			"max_length",
		],
		[
			"a key id that is no UUID",
			{ model_configuration: { ...DEFAULT_MODEL_CONFIGURATION, provider_key_id: "key-1" } },
			"model_configuration.provider_key_id",
			"invalid",
		],
		["a folder id that is no string", { directory_id: 5 }, "directory_id", "incorrect_type"],
		[
			"a folder that is not the project's",
			{ directory_id: crypto.randomUUID() },
			"directory_id",
			"does_not_exist",
		],
		["`enabled` that is no boolean", { enabled: 0 }, "enabled", "invalid"],
		["`deleted` that is no boolean", { deleted: 1 }, "deleted", "invalid"],
	])("refuses %s, naming the field", async (_name, extra, attr, code) => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations", judgeRequest(extra));
		expect(answer.status, JSON.stringify(answer.body)).toBe(400);
		expect(answer.body).toMatchObject({ type: "validation_error", attr, code });
		const detail = FIELD_DETAILS[attr];
		if (detail) expect(answer.body.detail).toBe(detail);
		expect(await p.evaluations()).toHaveLength(0);
	});

	it("keeps a blank description, and reads a settle config Python finds empty as none", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({ description: "", target: "trace", target_config: [] }),
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		expect(answer.body).toMatchObject({
			description: "",
			target_config: { strategy: "fixed_window", window_seconds: 1800 },
		});
	});

	it("names a pinned key that is not the project's, or of another provider", async () => {
		const p = await project();
		const missing = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({
				model_configuration: {
					provider: "openai",
					model: "gpt-5-mini",
					provider_key_id: crypto.randomUUID(),
				},
			}),
		);
		expect(missing.body).toMatchObject({
			attr: "model_configuration.provider_key_id",
			detail: "Provider key not found",
		});
		const key = await p.key({ provider: "anthropic", state: "ok" });
		const mismatched = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({
				model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: key.id },
			}),
		);
		expect(mismatched.body).toMatchObject({
			attr: "model_configuration.provider",
			detail: "Provider 'openai' does not match key provider 'anthropic'",
		});
	});

	it("takes a Workers AI judge's model only from its catalogue's names", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({
				model_configuration: { provider: "workers_ai", model: "gpt-5-mini", provider_key_id: null },
			}),
		);
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({
			attr: "model_configuration",
			detail:
				"A Workers AI model is named `@cf/…`, as the default judge, `@cf/google/gemma-4-26b-a4b-it`, is; `gpt-5-mini` is not one.",
		});
		expect(DEFAULT_WORKERS_AI_MODEL).toBe("@cf/google/gemma-4-26b-a4b-it");
	});

	// System One's rule: it answers verdicts, scores and categories, so a sentiment judge on it is refused first.
	it("refuses Clef for an output it does not answer, before the configs", async () => {
		const p = await project();
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({ output_type: "sentiment", model_configuration: CLEF }),
		);
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({
			attr: "model_configuration",
			detail: "Select a model that supports this evaluation output type.",
		});
	});

	// PostHog's report test ends on it: a numeric evaluation cannot turn boolean either.
	it("keeps a numeric evaluation numeric", async () => {
		const p = await project();
		const made = await p.create({
			name: "Score",
			evaluation_type: "hog",
			evaluation_config: { source: "return 0;" },
			output_type: "numeric",
			output_config: { min: 0, max: 10 },
		});
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, { output_type: "boolean" });
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({
			attr: "output_type",
			detail: "Create a new evaluation to change its output type.",
		});
	});

	it("refuses a model on a sentiment evaluation before reading its configs", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations", {
			name: "Sentiment",
			evaluation_type: "sentiment",
			output_type: "boolean",
			model_configuration: DEFAULT_MODEL_CONFIGURATION,
		});
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({
			attr: "model_configuration",
			detail: "This evaluation type does not use model configuration.",
		});
	});

	it("brings a deleted evaluation back with `deleted: false`", async () => {
		const p = await project();
		const made = await createdJudge(p);
		const deleted = await p.call("PATCH", `/v0/evaluations/${made.id}`, { deleted: true });
		expect(deleted.body.deleted).toBe(true);
		expect((await p.call("GET", `/v0/evaluations/${made.id}`)).status).toBe(404);
		const back = await p.call("PATCH", `/v0/evaluations/${made.id}`, { deleted: false });
		expect(back.status).toBe(200);
		expect((await p.call("GET", `/v0/evaluations/${made.id}`)).status).toBe(200);
	});

	it("answers a missing evaluation's change with a 404", async () => {
		const p = await project();
		const answer = await p.call("PATCH", `/v0/evaluations/${crypto.randomUUID()}`, { name: "x" });
		expect(answer.status).toBe(404);
	});

	// The serializer re-checks a judge's model only where the model or `enabled` is sent.
	it("renames a judge whose model no longer writes text", async () => {
		const p = await project();
		const made = await p.create({
			name: "Decision judge",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Test" },
			output_type: "boolean",
			model_configuration: {
				provider: "openrouter",
				model: "typesafe/jev-1.13",
				provider_key_id: null,
			},
		});
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, { name: "Renamed" });
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	});

	// The serializer checks configs only where one is sent; the model's save checks them on every save.
	it("leaves a kept config a change does not send to the model's own check", async () => {
		const p = await project();
		const made = await p.create({
			name: "Score",
			evaluation_type: "hog",
			evaluation_config: { source: "return 0;" },
			output_type: "numeric",
			output_config: { min: 0, max: 10 },
		});
		await p.update(made.id, { output_config: { min: 10, max: 0 } });
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, { name: "Renamed" });
		expect(answer.status).toBe(400);
		expect(answer.body.attr ?? null).toBeNull();
	});

	it("lists in `order_by`'s order, ties by id, and by ids and folder", async () => {
		const p = await project();
		const directory = await p.directory("Folder");
		const b = await p.create({
			name: "B",
			evaluation_type: "hog",
			evaluation_config: { source: "return true" },
			output_type: "boolean",
		});
		p.clock.now += 1000;
		const a = await p.create({
			name: "A",
			evaluation_type: "hog",
			evaluation_config: { source: "return true" },
			output_type: "boolean",
			directory_id: directory.id,
		});
		p.clock.now += 1000;
		await p.call("PATCH", `/v0/evaluations/${b.id}`, { description: "touched" });
		const names = async (query: string) =>
			((await p.call("GET", `/v0/evaluations${query}`)).body.evaluations as Json[]).map(
				(evaluation) => evaluation.name,
			);
		expect(await names("")).toEqual(["A", "B"]);
		expect(await names("?order_by=created_at")).toEqual(["B", "A"]);
		expect(await names("?order_by=-updated_at")).toEqual(["B", "A"]);
		expect(await names("?order_by=-name")).toEqual(["B", "A"]);
		expect(await names("?order_by=name")).toEqual(["A", "B"]);
		expect(await names(`?id__in=${b.id}`)).toEqual(["B"]);
		expect(await names(`?id__in=${a.id},${b.id.toUpperCase()}`)).toEqual(["A", "B"]);
		expect(await names(`?directory_id=${directory.id}`)).toEqual(["A"]);
		expect(await names("?directory_id__isnull=false")).toEqual(["A"]);
		expect(await names("?search=TOUCHED")).toEqual(["B"]);
	});

	it("breaks ties by id, whatever order the store reads them in", async () => {
		const p = await project();
		const ids = [0, 1, 2, 3].map((index) => `0199c0de-0000-7000-8000-00000000001${index}`);
		for (const id of ids) {
			p.clock.now += 1000;
			await p.create({
				id,
				name: id,
				evaluation_type: "hog",
				evaluation_config: { source: "return true" },
				output_type: "boolean",
			});
			await p.update(id, { created_at: NOW });
		}
		const answer = await p.call("GET", "/v0/evaluations");
		expect((answer.body.evaluations as Json[]).map((evaluation) => evaluation.id)).toEqual(ids);
	});

	it("pages a list, saying whether there is more", async () => {
		const p = await project();
		for (const name of ["One", "Two", "Three"]) {
			await p.create({
				name,
				evaluation_type: "hog",
				evaluation_config: { source: "return true" },
				output_type: "boolean",
			});
		}
		const first = await p.call("GET", "/v0/evaluations?limit=2");
		const last = await p.call("GET", "/v0/evaluations?limit=2&offset=2");
		expect(first.body.has_more).toBe(true);
		expect((first.body.evaluations as Json[]).length).toBe(2);
		expect(last.body.has_more).toBe(false);
		expect((last.body.evaluations as Json[]).length).toBe(1);
	});

	it.each([
		["?order_by=bogus", "order_by"],
		["?order_by=name,-colour", "order_by"],
		["?enabled=maybe", "enabled"],
		["?evaluation_type=judge", "evaluation_type"],
		["?directory_id=folder", "directory_id"],
		["?id__in=one", "id__in"],
		["?limit=0", "limit"],
		["?colour=red", "colour"],
	])("refuses a list's `%s`", async (query, attr) => {
		const p = await project();
		const answer = await p.call("GET", `/v0/evaluations${query}`);
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe(attr);
	});
});

describe("plovent: turning an evaluation on where it can run", () => {
	const NO_AI: ModelTransport = { fetch: async () => new Response("{}") };
	const sentiment = {
		name: "Sentiment",
		evaluation_type: "sentiment",
		output_type: "sentiment",
		enabled: true,
	};
	const hog = {
		name: "Hog",
		evaluation_type: "hog",
		evaluation_config: { source: "return true" },
		output_type: "boolean",
		enabled: true,
	};
	const judgeOn = (provider: string, model: string) =>
		judgeRequest({
			enabled: true,
			model_configuration: { provider, model, provider_key_id: null },
		});

	it.each([
		["a deployment not running evaluations", null, hog, "EVALUATIONS_QUEUE"],
		["one with no queue", { queued: false }, hog, "EVALUATIONS_QUEUE"],
		["sentiment without the AI binding", { transport: NO_AI }, sentiment, "Clef"],
		[
			"a Workers AI judge without the AI binding",
			{ transport: NO_AI },
			judgeOn("workers_ai", DEFAULT_WORKERS_AI_MODEL),
			"A Workers AI judge runs on the deployment's AI binding",
		],
		[
			"AI Gateway's catalogue without the AI binding",
			{ transport: { ...NO_AI, gateway: { id: "gw" } } },
			judgeOn("ai_gateway", "openai/gpt-5-mini"),
			"AI Gateway's catalogue runs on the deployment's AI binding",
		],
		[
			"AI Gateway's catalogue without a gateway",
			{},
			judgeOn("ai_gateway", "openai/gpt-5-mini"),
			"AI_GATEWAY",
		],
	] as const)("refuses %s, and keeps it as a draft", async (_name, deps, request, named) => {
		const p = await project({ deps });
		const answer = await p.call("POST", "/v0/evaluations", request);
		expect(answer.status, JSON.stringify(answer.body)).toBe(400);
		expect(answer.body.attr).toBe("enabled");
		expect(answer.body.detail).toContain(named);
		const draft = await p.call("POST", "/v0/evaluations", { ...request, enabled: false });
		expect(draft.status, JSON.stringify(draft.body)).toBe(201);
		// Turning the draft on is refused alike.
		const on = await p.call("PATCH", `/v0/evaluations/${draft.body.id as string}`, {
			enabled: true,
		});
		expect(on.body.detail).toContain(named);
	});

	it("runs AI Gateway's catalogue with a gateway", async () => {
		const p = await project({
			deps: {
				transport: {
					fetch: async () => new Response("{}"),
					ai: { run: async () => ({}) },
					gateway: { id: "gw" },
				},
			},
		});
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeOn("ai_gateway", "openai/gpt-5-mini"),
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
	});

	it("refuses a key provider's judge where no ENCRYPTION_KEY can open its key", async () => {
		const p = await project({ deps: { box: null } });
		const key = await p.key({ provider: "openai", state: "ok" });
		const answer = await p.call(
			"POST",
			"/v0/evaluations",
			judgeRequest({
				enabled: true,
				model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: key.id },
			}),
		);
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr: "enabled" });
		expect(answer.body.detail).toContain("ENCRYPTION_KEY");
	});

	it("takes the project's active key only for its own provider", async () => {
		const p = await project();
		const key = await p.key({ provider: "anthropic", state: "ok" });
		await p.activeKey(key.id);
		const answer = await p.call("POST", "/v0/evaluations", judgeRequest({ enabled: true }));
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({
			attr: "enabled",
			detail: "Add a provider API key to enable this evaluation.",
		});
	});

	// Only turning one on is checked: an evaluation already on is not refused for saying so again.
	it("does not re-check an evaluation already on", async () => {
		const p = await project();
		const made = await p.create({
			name: "On",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Test" },
			output_type: "boolean",
			enabled: true,
		});
		const answer = await p.call("PATCH", `/v0/evaluations/${made.id}`, {
			enabled: true,
			name: "Still on",
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	});
});

describe("plovent: changes over newer ones, and the definitions copy", () => {
	it("refuses a change made over a newer one, an evaluation's or a folder's", async () => {
		const p = await project();
		const made = await createdJudge(p);
		const folder = await p.directory("Quality");
		// Each read sees the document as it was a second before its last change.
		const read = p.flags.evaluationDoc.bind(p.flags);
		p.flags.evaluationDoc = async (kind: Parameters<typeof read>[0], id: string) => {
			const doc = await read(kind, id);
			return doc ? { ...doc, updated_at: doc.updated_at - 1000 } : doc;
		};
		const evaluation = await p.call("PATCH", `/v0/evaluations/${made.id}`, { name: "Renamed" });
		const directory = await p.call("PATCH", `/v0/evaluation_directories/${folder.id}`, {
			name: "Speed",
		});
		expect([evaluation.status, directory.status]).toEqual([409, 409]);
		expect(evaluation.body.detail).toBe(
			"This was changed since you loaded it. Reload it and apply your changes again.",
		);
	});

	// Ingest reads the enabled evaluations from that copy: each change to one drops it, nothing else does.
	it("drops the definitions copy after each change to an evaluation", async () => {
		let dropped = 0;
		const flagsCache = {
			delete: async () => {
				dropped++;
				return true;
			},
		} as unknown as Cache;
		const p = await project({ flagsCache });
		const created = await p.call("POST", "/v0/evaluations", judgeRequest());
		await p.call("PATCH", `/v0/evaluations/${created.body.id as string}`, { name: "Renamed" });
		expect(dropped).toBe(2);
		const empty = await p.call("POST", "/v0/evaluation_directories", { name: "Empty" });
		const full = await p.call("POST", "/v0/evaluation_directories", { name: "Full" });
		await p.call("DELETE", `/v0/evaluation_directories/${empty.body.id as string}`);
		expect(dropped).toBe(2);
		await p.update(created.body.id as string, { directory_id: full.body.id as string });
		await p.call("DELETE", `/v0/evaluation_directories/${full.body.id as string}`);
		expect(dropped).toBe(3);
	});
});

describe("plovent: dry runs", () => {
	it.skipIf(!DUCKDB)(
		"answers a trace's or session's preview with nothing to run on, saying why",
		async () => {
			const p = await project();
			for (const target of ["trace", "session"] as const) {
				const answer = await p.call("POST", "/v0/evaluations/test_hog", {
					source: "return true",
					target,
				});
				expect(answer.status).toBe(200);
				expect(answer.body).toEqual({
					results: [],
					message: noSamplesMessage(target, { window_seconds: 1800, quiet_period_seconds: 3600 }),
				});
			}
		},
	);

	it.skipIf(!DUCKDB)("runs Hog over a recent trace whose window has passed", async () => {
		const p = await project();
		// An hour before now: past the trace's 30-minute window.
		p.generation({
			id: "0199c0de-0000-7000-8000-000000000401",
			at: "2026-07-20T23:00:00Z",
			properties: {
				$ai_trace_id: "trace-401",
				$ai_input: [{ role: "user", content: "hi" }],
				$ai_output_choices: [{ role: "assistant", content: "hello" }],
			},
		});
		const answer = await p.call("POST", "/v0/evaluations/test_hog", {
			source: "return length(evaluation_events) == 1",
			target: "trace",
		});
		expect(answer.status).toBe(200);
		expect(answer.body).toMatchObject({
			results: [{ sample_type: "trace", sample_id: "trace-401", result: true, error: null }],
		});
	});

	it.each([
		["no source", { source: undefined }, "source", "required"],
		["a blank source", { source: "  " }, "source", "blank"],
		["a sample of none", { sample_count: 0 }, "sample_count", "min_value"],
		["a sample of eleven", { sample_count: 11 }, "sample_count", "max_value"],
		["a sample that is no whole number", { sample_count: 2.5 }, "sample_count", "invalid"],
		["a sentiment output", { output_type: "sentiment" }, "output_type", "invalid_choice"],
		["`allows_na` that is no boolean", { allows_na: "yes" }, "allows_na", "invalid"],
		["conditions that are no list", { conditions: "c" }, "conditions", "not_a_list"],
		["a condition that is no object", { conditions: ["c"] }, "conditions[0]", "not_a_dict"],
		[
			"a condition's key it does not take",
			{ conditions: [{ id: "c", sampling_rate: 1 }] },
			"conditions[0].sampling_rate",
			"unknown_field",
		],
		[
			"a window under ten seconds",
			{ target: "trace", target_config: { window_seconds: 9 } },
			"target_config.window_seconds",
			"min_value",
		],
		[
			"a window over two hours",
			{ target_config: { window_seconds: 7201 } },
			"target_config.window_seconds",
			"max_value",
		],
		[
			"a quiet period under ten seconds",
			{ target_config: { quiet_period_seconds: 9 } },
			"target_config.quiet_period_seconds",
			"min_value",
		],
		[
			"a quiet period over a day",
			{ target_config: { quiet_period_seconds: 86401 } },
			"target_config.quiet_period_seconds",
			"max_value",
		],
		[
			"a settle setting it does not take",
			{ target_config: { window: 60 } },
			"target_config.window",
			"unknown_field",
		],
		["a null settle config", { target_config: null }, "target_config", "null"],
		["a settle config that is no object", { target_config: [] }, "target_config", "invalid"],
		["a field it does not take", { evaluation_id: "x" }, "evaluation_id", "unknown_field"],
	])("refuses a dry run's %s", async (_name, body, attr, code) => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations/test_hog", {
			source: "return true",
			...body,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(400);
		expect(answer.body).toMatchObject({ attr, code });
	});

	it.skipIf(!DUCKDB)("takes a trace's settle config as the evaluation keeps it", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations/test_hog", {
			source: "return true",
			target: "trace",
			target_config: { strategy: "inactivity", quiet_period_seconds: 120, max_age_seconds: 3600 },
			conditions: [
				{ id: "c", rollout_percentage: 50, properties: [], bytecode: [], bytecode_error: null },
			],
		});
		expect(answer.status).toBe(200);
	});

	it.skipIf(!DUCKDB)(
		"reads the last 7 days' generations, newest first, those the conditions match",
		async () => {
			const p = await project();
			const at = (id: string, when: string, model: string) =>
				p.generation({ id, at: when, properties: { $ai_model: model, $ai_output: id } });
			at("0199c0de-0000-7000-8000-000000000301", "2026-07-14T01:00:00Z", "gpt-4");
			at("0199c0de-0000-7000-8000-000000000302", "2026-07-20T11:00:00Z", "claude");
			at("0199c0de-0000-7000-8000-000000000303", "2026-07-20T12:00:00Z", "gpt-4");
			// Seven days and an hour back.
			at("0199c0de-0000-7000-8000-000000000304", "2026-07-13T23:00:00Z", "gpt-4");
			p.events.push({
				person: "user-1",
				event: "$ai_span",
				at: "2026-07-20T12:30:00Z",
				id: "0199c0de-0000-7000-8000-000000000305",
			});
			const sampled = async (body: Json) =>
				results(
					await p.call("POST", "/v0/evaluations/test_hog", { source: "return true", ...body }),
				).map((result) => result.event_uuid);
			// Generations only, the newest first.
			expect(await sampled({})).toEqual([
				"0199c0de-0000-7000-8000-000000000303",
				"0199c0de-0000-7000-8000-000000000302",
				"0199c0de-0000-7000-8000-000000000301",
			]);
			expect(await sampled({ sample_count: 1 })).toEqual(["0199c0de-0000-7000-8000-000000000303"]);
			const gpt4 = [{ key: "$ai_model", value: "gpt-4", operator: "exact", type: "event" }];
			expect(await sampled({ conditions: [{ id: "c", properties: gpt4 }] })).toEqual([
				"0199c0de-0000-7000-8000-000000000303",
				"0199c0de-0000-7000-8000-000000000301",
			]);
			// A set's filters are ANDed.
			const claude = [{ key: "$ai_model", value: "claude", operator: "exact", type: "event" }];
			expect(
				await sampled({ conditions: [{ id: "c", properties: [...gpt4, ...claude] }] }),
			).toEqual([]);
			// The sets are ORed: one with no filters matches every generation.
			expect(
				await sampled({
					conditions: [
						{ id: "c", properties: gpt4 },
						{ id: "d", properties: [] },
					],
				}),
			).toHaveLength(3);
			expect(
				await sampled({
					conditions: [
						{ id: "c", properties: gpt4 },
						{ id: "d", properties: claude },
					],
				}),
			).toHaveLength(3);
		},
	);

	it.skipIf(!DUCKDB)(
		"samples five unless asked, each event stored twice once, none dated after now",
		async () => {
			const p = await project();
			const id = (n: number) => `0199c0de-0000-7000-8000-00000000040${n}`;
			for (let n = 1; n <= 6; n++) p.generation({ id: id(n), at: `2026-07-20T0${n}:00:00Z` });
			p.generation({ id: id(6), at: "2026-07-20T06:00:00Z" });
			p.generation({ id: id(5), at: "2026-07-20T05:00:00Z" });
			p.generation({ id: id(7), at: "2026-07-21T00:00:01Z" });
			const answer = await p.call("POST", "/v0/evaluations/test_hog", { source: "return true" });
			expect(results(answer).map((result) => result.event_uuid)).toEqual([
				id(6),
				id(5),
				id(4),
				id(3),
				id(2),
			]);
		},
	);

	it.skipIf(!DUCKDB)(
		"takes `allows_na` beside the output config, the config's own first",
		async () => {
			const p = await project();
			p.generation();
			const preview = (body: Json) =>
				p.call("POST", "/v0/evaluations/test_hog", {
					source: "return null;",
					output_type: "numeric",
					...body,
				});
			const beside = await preview({ allows_na: true, output_config: { min: 0 } });
			expect(results(beside)[0]).toMatchObject({ result: null, score: null, error: null });
			const overridden = await preview({
				allows_na: true,
				output_config: { min: 0, allows_na: false },
			});
			expect(results(overridden)[0]?.error).toBe("Numeric evaluations must return a finite number");
		},
	);

	it("refuses a condition's filter it cannot read, naming where", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluations/test_hog", {
			source: "return true",
			conditions: [
				{ id: "c", properties: [] },
				{
					id: "d",
					properties: [{ key: "$ai_model", value: "x", operator: "nope", type: "event" }],
				},
			],
		});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("conditions[1].properties[0].operator");
		// A session property is a filter of questions that read sessions, which a dry run does not.
		const session = await p.call("POST", "/v0/evaluations/test_hog", {
			source: "return true",
			conditions: [
				{ id: "c", properties: [] },
				{
					id: "d",
					properties: [{ key: "$channel_type", value: "x", operator: "exact", type: "session" }],
				},
			],
		});
		expect(session.status).toBe(400);
		expect(session.body.attr).toBe("conditions[1].properties[0].type");
	});

	it.each([
		[1, "1 second"],
		[45, "45 seconds"],
		[60, "1 minute"],
		[90, "1 minute"],
		[1800, "30 minutes"],
		[3600, "1 hour"],
		[5400, "90 minutes"],
		[7200, "2 hours"],
		[86400, "24 hours"],
	])("humanizes %i seconds as %s", (seconds, text) => {
		expect(humanizeSeconds(seconds)).toBe(text);
	});

	it("says what each target found nothing of", () => {
		const config = { window_seconds: 1800, quiet_period_seconds: 3600 };
		expect(noSamplesMessage("generation", config)).toBe(
			"No recent AI events found in the last 7 days",
		);
		expect(noSamplesMessage("trace", config)).toBe("No recent AI traces found in the last 7 days");
		expect(noSamplesMessage("session", config)).toBe(
			"No sessions have been quiet for 1 hour in the last 7 days, so there is nothing to preview yet.",
		);
	});
});

describe("plovent: one-off runs", () => {
	const setUp = async (deps?: Partial<EvaluationsDeps> | null) => {
		const p = await project(deps === undefined ? {} : { deps });
		const evaluation = await p.create({
			name: "Judge",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Is it kind?" },
			output_type: "boolean",
			enabled: true,
		});
		const target = "0199c0de-0000-7000-8000-0000000000bb";
		p.generation({ id: target, at: "2026-07-20T10:00:00Z", properties: { $ai_input: "hi" } });
		const run = (body: Json = {}) =>
			p.call("POST", "/v0/evaluation_runs", {
				evaluation_id: evaluation.id,
				target_event_id: target,
				timestamp: "2026-07-20T23:59:00Z",
				...body,
			});
		return { p, evaluation, target, run };
	};

	it("needs the deployment's runner", async () => {
		const { run } = await setUp(null);
		const answer = await run();
		expect(answer.status).toBe(404);
		expect(answer.body.code).toBe("not_configured");
	});

	it.each([
		["no timestamp", { timestamp: undefined }, "timestamp", "required"],
		["a timestamp in no ISO form", { timestamp: "20 July 2026" }, "timestamp", "invalid"],
		["the 30th of February", { timestamp: "2026-02-30T10:00:00Z" }, "timestamp", "invalid"],
		["a 13th month", { timestamp: "2026-13-01" }, "timestamp", "invalid"],
		["hour 24", { timestamp: "2026-07-20T24:00:00Z" }, "timestamp", "invalid"],
		["an evaluation id that is no UUID", { evaluation_id: "judge" }, "evaluation_id", "invalid"],
		["no target event", { target_event_id: undefined }, "target_event_id", "required"],
		["a blank event", { event: "" }, "event", "blank"],
		["a blank distinct id", { distinct_id: "" }, "distinct_id", "blank"],
		["a field it does not take", { evaluation: "x" }, "evaluation", "unknown_field"],
	])("refuses a run's %s", async (_name, body, attr, code) => {
		const { run } = await setUp();
		const answer = await run(body);
		expect(answer.status, JSON.stringify(answer.body)).toBe(400);
		expect(answer.body).toMatchObject({ type: "validation_error", attr, code });
		if (attr === "timestamp" && code === "invalid")
			expect(answer.body.detail).toBe(
				"Datetime has wrong format. Use one of these formats instead: YYYY-MM-DDThh:mm[:ss[.uuuuuu]][+HH:MM|-HH:MM|Z].",
			);
	});

	it("answers a deleted evaluation's run with a 404", async () => {
		const { run, p, evaluation } = await setUp();
		await p.update(evaluation.id, { deleted: true });
		const answer = await run();
		expect(answer.status).toBe(404);
		expect(answer.body.detail).toBe(`Evaluation ${evaluation.id} not found`);
	});

	it.skipIf(!DUCKDB)("reads the generation on its UTC day, and only there", async () => {
		const { run, p, target } = await setUp();
		expect((await run({ timestamp: "2026-07-21T00:00:01Z" })).status).toBe(404);
		expect((await run({ timestamp: "2026-07-19T23:59:59Z" })).status).toBe(404);
		expect((await run({ distinct_id: "someone-else" })).status).toBe(404);
		expect((await run({ event: "$ai_span" })).status).toBe(404);
		const missing = await run({ target_event_id: "0199c0de-0000-7000-8000-0000000000cc" });
		expect(missing.body.detail).toBe("Event 0199c0de-0000-7000-8000-0000000000cc not found");
		expect(p.runs).toHaveLength(0);
		// A date alone, a time in another offset, one with none: each names the 20th, in UTC.
		for (const timestamp of ["2026-07-20", "2026-07-21T01:00:00+02:00", "2026-07-20 10:00"])
			expect((await run({ timestamp })).status, timestamp).toBe(200);
		expect(
			(await run({ distinct_id: "d-user-1", target_event_id: target.toUpperCase() })).status,
		).toBe(200);
		expect(p.runs).toHaveLength(4);
		expect(p.runs[0]?.runId).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		);
		expect(new Set(p.runs.map((call) => call.runId)).size).toBe(4);
	});

	it.skipIf(!DUCKDB)("runs an evaluation that is off, as PostHog's does", async () => {
		const { run, p, evaluation } = await setUp();
		await p.update(evaluation.id, { enabled: false, status: "paused" });
		expect((await run()).status).toBe(200);
		expect(p.runs[0]?.evaluation.enabled).toBe(false);
	});

	it.skipIf(!DUCKDB)("answers 429 at the daily cap, naming it", async () => {
		const { run, p } = await setUp();
		p.ran.next = async () => {
			throw new DailyCapReached(10_000);
		};
		const answer = await run();
		expect(answer.status).toBe(429);
		expect(answer.body).toMatchObject({
			type: "throttled_error",
			code: "daily_cap_reached",
			extra: { cap: 10_000 },
		});
		expect(answer.body.detail).toContain("EVALUATION_DAILY_RUNS");
	});

	it.skipIf(!DUCKDB)("answers 422 where the run turned the evaluation off, with why", async () => {
		const { run, p, evaluation } = await setUp();
		p.ran.next = async () => {
			await p.update(evaluation.id, {
				enabled: false,
				status: "error",
				status_reason: "provider_key_invalid",
				status_reason_detail: "The provider refused the key.",
			});
			return null;
		};
		const answer = await run();
		expect(answer.status).toBe(422);
		expect(answer.body).toMatchObject({
			code: "evaluation_disabled",
			extra: {
				status_reason: "provider_key_invalid",
				status_reason_detail: "The provider refused the key.",
			},
		});
		expect(answer.body.detail).toBe(
			"The run turned this evaluation off: Provider API key is invalid (The provider refused the key.). Fix that, then enable it again.",
		);
	});
});

describe("plovent: folders and templates", () => {
	it("answers a folder with its count, and the list by name", async () => {
		const p = await project();
		const made: Answer[] = [];
		for (const name of ["Speed", "Quality", "accuracy"])
			made.push(await p.call("POST", "/v0/evaluation_directories", { name }));
		expect(made.map((answer) => answer.status)).toEqual([201, 201, 201]);
		expect(Object.keys(made[0]?.body ?? {})).toEqual([
			"id",
			"name",
			"created_at",
			"updated_at",
			"created_by",
			"evaluation_count",
		]);
		expect(made[0]?.body).toMatchObject({
			name: "Speed",
			created_at: "2026-07-21T00:00:00Z",
			created_by: "admin",
			evaluation_count: 0,
		});
		const listed = await p.call("GET", "/v0/evaluation_directories");
		// PostgreSQL's `ORDER BY name` in the C collation: by code point.
		expect((listed.body.directories as Json[]).map((directory) => directory.name)).toEqual([
			"Quality",
			"Speed",
			"accuracy",
		]);
	});

	it.each([
		["no name", {}, "name", "required"],
		["a blank name", { name: "  " }, "name", "blank"],
		["a name over 400 characters", { name: "q".repeat(401) }, "name", "max_length"],
		["a count", { name: "Quality", evaluation_count: 3 }, "evaluation_count", "unknown_field"],
		["a field it does not take", { name: "Quality", colour: "red" }, "colour", "unknown_field"],
	])("refuses a folder's %s", async (_name, body, attr, code) => {
		const p = await project();
		const answer = await p.call("POST", "/v0/evaluation_directories", body);
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr, code });
		if (attr === "evaluation_count")
			expect(answer.body.detail).toBe("`evaluation_count` is read only: leave it out");
	});

	it("refuses a rename to a taken name, and an unknown folder", async () => {
		const p = await project();
		await p.directory("Quality");
		const other = await p.directory("Speed");
		const renamed = await p.call("PATCH", `/v0/evaluation_directories/${other.id}`, {
			name: "QUALITY",
		});
		expect(renamed.status).toBe(400);
		expect(renamed.body).toMatchObject({
			attr: "name",
			detail: "A directory with this name already exists.",
		});
		// Its own name, in another case, is no other folder's.
		const own = await p.call("PATCH", `/v0/evaluation_directories/${other.id}`, { name: "speed" });
		expect(own.status).toBe(200);
		expect(own.body.name).toBe("speed");
		expect(
			(await p.call("PATCH", `/v0/evaluation_directories/${crypto.randomUUID()}`, { name: "x" }))
				.status,
		).toBe(404);
		expect(
			(await p.call("DELETE", `/v0/evaluation_directories/${crypto.randomUUID()}`)).status,
		).toBe(404);
	});

	it("deletes an empty folder", async () => {
		const p = await project();
		const folder = await p.directory("Empty");
		expect((await p.call("DELETE", `/v0/evaluation_directories/${folder.id}`)).status).toBe(204);
		expect((await p.call("GET", "/v0/evaluation_directories")).body.directories).toEqual([]);
	});

	it("answers PostHog's eight templates", async () => {
		const p = await project();
		const answer = await p.call("GET", "/v0/evaluation_templates");
		expect(answer.status).toBe(200);
		expect((answer.body.templates as Json[]).map((template) => template.key)).toEqual([
			"sentiment",
			"cost_latency",
			"contains_keyword",
			"tools_called",
			"relevance",
			"helpfulness",
			"hallucination",
			"toxicity",
		]);
	});
});
