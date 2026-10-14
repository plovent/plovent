/**
 * Saving an evaluation, held to PostHog's tests of its model
 * (`products/ai_observability/backend/models/test/test_evaluations.py` at
 * `019dfc5109`): 21 of its 23 cases, each named after PostHog's. A test's
 * `Evaluation.objects.create(...)` is `objects.create(...)` here, the
 * evaluation PostHog's model fields default to saved as new; an edit and
 * `save()` saves the edited copy with the evaluation as it was loaded for
 * its baseline; `refresh_from_db()` reads back what the store holds, as JSON.
 * Conditions compile against a project with no actions, cohorts or
 * test-account filters, as `filterContextOf` builds one from an empty flags
 * object.
 *
 * Left out, as Django's alone: `test_sends_reload_signal_on_save` and
 * `test_sends_reload_signal_on_update`, the `post_save` signal that tells
 * PostHog's workers to reload a team's evaluations once the save commits.
 * Here ingest reads evaluations from the flags object's definitions copy,
 * which a save rewrites; there is no worker to tell, and no report to pause.
 *
 * Where plovent differs by design:
 * - An error is an `EvaluationValidationError` where PostHog raises DRF's
 *   `ValidationError`, its `attr` the field DRF would name (none for an error
 *   of the whole evaluation).
 * - `test_hog_evaluation_compiles_null_safe_comparisons` runs the compiled
 *   code on `@plovent/hog`'s VM with the globals PostHog's `run_hog_eval`
 *   gives an event without input or output; the runner itself is the Hog
 *   module's. What the test pins is the save's compile.
 * - `test_sets_bytecode_error_when_compilation_fails` replaces destinations'
 *   `compileFilters` as PostHog patches `compile_filters_bytecode`.
 * - `set_status` saves only the status fields, as PostHog's `update_fields`
 *   does, after every check `save()` runs.
 *
 * Then plovent's own: the checks `save()` runs that PostHog's model tests do
 * not reach — a model configuration only on a judge, configs checked only
 * when given, the target's config, a Hog compile failure's message — the
 * order they run in, the coercion's other branches, and a condition compiled
 * for real both ways.
 */

import { compileFilters, type FilterContext } from "@plovent/destinations";
import { exec, HOG_EXTERNAL } from "@plovent/hog";
import { describe, expect, it, vi } from "vitest";
import {
	coerceStatusAndEnabled,
	EvaluationValidationError,
	saveEvaluationModel,
	setEvaluationStatus,
} from "./evaluation.ts";
import type { ConditionSet, StoredEvaluation } from "./types.ts";

vi.mock("@plovent/destinations", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@plovent/destinations")>();
	return { ...actual, compileFilters: vi.fn(actual.compileFilters) };
});

/** A project with nothing that filters read: what `filterContextOf` builds from an empty flags object. */
const FILTERS: FilterContext = { actions: new Map(), testAccountFilters: [], cohort: () => null };

const USER = "user-1";

/** Stands in for PostHog's table: what was saved, as JSON. */
const table = new Map<string, string>();
let lastId = 0;

type Fields = Partial<StoredEvaluation> & Pick<StoredEvaluation, "evaluation_type" | "output_type">;

/** An evaluation with PostHog's model defaults, the fields given over them. */
function evaluationOf(fields: Fields): StoredEvaluation {
	lastId += 1;
	return {
		id: `evaluation-${lastId}`,
		name: "",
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
		model_configuration: null,
		created_at: 0,
		updated_at: 0,
		created_by: null,
		deleted: false,
		...fields,
	};
}

const store = (evaluation: StoredEvaluation): StoredEvaluation => {
	table.set(evaluation.id, JSON.stringify(evaluation));
	return evaluation;
};

const objects = {
	/** `Evaluation.objects.create(**fields)`: a new evaluation, saved. */
	create: (fields: Fields): StoredEvaluation =>
		store(saveEvaluationModel(evaluationOf(fields), { isNew: true, filters: FILTERS })),
	/** `Evaluation.objects.filter(id=…).update(**fields)`: written past `save()`. */
	update: (id: string, fields: Partial<StoredEvaluation>): void => {
		table.set(id, JSON.stringify({ ...JSON.parse(table.get(id) ?? "{}"), ...fields }));
	},
};

/** `evaluation.save()` after an edit: the edited copy saved, the evaluation as loaded its baseline. */
const save = (edited: StoredEvaluation, loaded: StoredEvaluation): StoredEvaluation =>
	store(saveEvaluationModel(edited, { isNew: false, loaded, filters: FILTERS }));

/** `refresh_from_db()`: what the table holds. */
const refresh = (evaluation: StoredEvaluation): StoredEvaluation =>
	JSON.parse(table.get(evaluation.id) ?? "null") as StoredEvaluation;

/** What a call threw. */
function thrown(call: () => unknown): Error {
	try {
		call();
	} catch (error) {
		if (error instanceof Error) return error;
		throw new Error(`threw a non-Error: ${String(error)}`, { cause: error });
	}
	throw new Error("did not throw");
}

const condition = (fields: Partial<ConditionSet> = {}): ConditionSet => ({
	id: "cond-1",
	rollout_percentage: 100,
	properties: [],
	...fields,
});

const EMAIL_FILTER = { key: "email", value: "@posthog.com", operator: "icontains", type: "person" };

describe("TestEvaluationModel", () => {
	it("test_compiles_bytecode_for_conditions_with_properties", () => {
		const evaluation = refresh(
			objects.create({
				name: "Test Evaluation",
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Test prompt" },
				output_type: "boolean",
				output_config: {},
				enabled: true,
				created_by: USER,
				conditions: [condition({ properties: [EMAIL_FILTER] })],
			}),
		);

		expect(evaluation.conditions).toHaveLength(1);
		expect(evaluation.conditions[0]).toHaveProperty("bytecode");
		expect(evaluation.conditions[0]?.bytecode).toEqual(expect.any(Array));
	});

	it("test_sets_bytecode_error_when_compilation_fails", () => {
		vi.mocked(compileFilters).mockReturnValueOnce({
			bytecode: null,
			bytecode_error: "Invalid property filter",
		});

		const evaluation = refresh(
			objects.create({
				name: "Test Evaluation",
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Test prompt" },
				output_type: "boolean",
				output_config: {},
				enabled: true,
				created_by: USER,
				conditions: [condition({ properties: [{ key: "invalid" }] })],
			}),
		);

		expect(evaluation.conditions).toHaveLength(1);
		expect(evaluation.conditions[0]).toHaveProperty("bytecode_error");
		expect(evaluation.conditions[0]?.bytecode_error).toBe("Invalid property filter");
	});

	it("test_handles_empty_properties_list", () => {
		const evaluation = refresh(
			objects.create({
				name: "Test Evaluation",
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Test prompt" },
				output_type: "boolean",
				output_config: {},
				enabled: true,
				created_by: USER,
				conditions: [condition()],
			}),
		);

		expect(evaluation.conditions).toHaveLength(1);
		expect(evaluation.conditions[0]?.properties).toEqual([]);
		expect(evaluation.conditions[0]).toHaveProperty("bytecode");
	});

	it("test_compiles_bytecode_for_multiple_conditions", () => {
		const evaluation = refresh(
			objects.create({
				name: "Test Evaluation",
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Test prompt" },
				output_type: "boolean",
				output_config: {},
				enabled: true,
				created_by: USER,
				conditions: [
					condition({ properties: [EMAIL_FILTER] }),
					condition({
						id: "cond-2",
						rollout_percentage: 50,
						properties: [{ key: "name", value: "test", operator: "exact", type: "person" }],
					}),
				],
			}),
		);

		expect(evaluation.conditions).toHaveLength(2);
		expect(evaluation.conditions[0]).toHaveProperty("bytecode");
		expect(evaluation.conditions[1]).toHaveProperty("bytecode");
		expect(evaluation.conditions[0]?.bytecode).toEqual(expect.any(Array));
		expect(evaluation.conditions[1]?.bytecode).toEqual(expect.any(Array));
	});

	it("test_hog_evaluation_compiles_source_to_bytecode", () => {
		const evaluation = refresh(
			objects.create({
				name: "Hog Eval",
				evaluation_type: "hog",
				evaluation_config: { source: "return true" },
				output_type: "boolean",
				output_config: {},
				enabled: true,
				created_by: USER,
				conditions: [condition()],
			}),
		);

		expect(evaluation.evaluation_config).toHaveProperty("bytecode");
		expect(evaluation.evaluation_config.bytecode).toEqual(expect.any(Array));
		expect((evaluation.evaluation_config.bytecode as unknown[]).length).toBeGreaterThan(0);
	});

	it("test_hog_evaluation_compiles_null_safe_comparisons", () => {
		const evaluation = objects.create({
			name: "Hog Eval",
			evaluation_type: "hog",
			evaluation_config: { source: "return properties.missing <= 1.0" },
			output_type: "boolean",
			output_config: {},
			enabled: true,
			created_by: USER,
			conditions: [condition()],
		});

		// `run_hog_eval`'s globals for this event: no input or output, the event's own fields.
		const outcome = exec(evaluation.evaluation_config.bytecode as unknown[], {
			globals: {
				input: "",
				output: "",
				properties: {},
				event: { uuid: "event-id", event: "$ai_generation", distinct_id: "user-1" },
			},
			external: HOG_EXTERNAL,
		});

		expect(outcome.finished).toBe(true);
		expect(outcome.result).toBe(false);
		expect(outcome.error).toBeUndefined();
	});

	it("test_hog_evaluation_invalid_source_raises_validation_error", () => {
		expect(() =>
			objects.create({
				name: "Bad Hog Eval",
				evaluation_type: "hog",
				evaluation_config: { source: "this is not valid hog {{{{" },
				output_type: "boolean",
				output_config: {},
				enabled: true,
				created_by: USER,
				conditions: [condition()],
			}),
		).toThrow(EvaluationValidationError);
	});

	it("test_hog_evaluation_empty_source_rejected", () => {
		expect(() =>
			objects.create({
				name: "Empty Hog Eval",
				evaluation_type: "hog",
				evaluation_config: { source: "" },
				output_type: "boolean",
				output_config: {},
				enabled: true,
				created_by: USER,
				conditions: [condition()],
			}),
		).toThrow(EvaluationValidationError);
	});

	it("test_hog_evaluation_recompiles_bytecode_on_update", () => {
		const created = objects.create({
			name: "Hog Eval",
			evaluation_type: "hog",
			evaluation_config: { source: "return true" },
			output_type: "boolean",
			output_config: {},
			enabled: true,
			created_by: USER,
			conditions: [condition()],
		});

		const loaded = refresh(created);
		const originalBytecode = loaded.evaluation_config.bytecode;

		const updated = refresh(
			save({ ...loaded, evaluation_config: { source: "return false" } }, loaded),
		);

		expect(updated.evaluation_config).toHaveProperty("bytecode");
		expect(updated.evaluation_config.bytecode).not.toEqual(originalBytecode);
	});

	it("test_sentiment_evaluation_defaults_to_user_messages_source", () => {
		const evaluation = refresh(
			objects.create({
				name: "Sentiment Eval",
				evaluation_type: "sentiment",
				evaluation_config: {},
				output_type: "sentiment",
				output_config: {},
				enabled: true,
				created_by: USER,
				conditions: [condition()],
			}),
		);

		expect(evaluation.evaluation_config).toEqual({ source: "user_messages" });
		expect(evaluation.output_config).toEqual({});
	});

	it("test_unsupported_evaluation_output_type_combination_rejected", () => {
		expect(() =>
			objects.create({
				name: "Bad Eval",
				evaluation_type: "llm_judge",
				evaluation_config: {},
				output_type: "sentiment",
				output_config: {},
				enabled: true,
				created_by: USER,
				conditions: [condition()],
			}),
		).toThrow(EvaluationValidationError);
	});

	it("test_preserves_other_condition_fields", () => {
		const evaluation = refresh(
			objects.create({
				name: "Test Evaluation",
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Test prompt" },
				output_type: "boolean",
				output_config: {},
				enabled: true,
				created_by: USER,
				conditions: [condition({ id: "my-custom-id", rollout_percentage: 75 })],
			}),
		);

		expect(evaluation.conditions[0]?.id).toBe("my-custom-id");
		expect(evaluation.conditions[0]?.rollout_percentage).toBe(75);
	});
});

describe("TestEvaluationStatusCoercion", () => {
	const create = (overrides: Partial<StoredEvaluation> = {}): StoredEvaluation =>
		objects.create({
			name: "Test",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "p" },
			output_type: "boolean",
			output_config: {},
			created_by: USER,
			conditions: [],
			...overrides,
		});

	it.each([
		[true, "active"],
		[false, "paused"],
	] as const)("test_new_row_status_derived_from_enabled %s", (enabled, expectedStatus) => {
		const evaluation = create({ enabled });
		expect(evaluation.status).toBe(expectedStatus);
		expect(evaluation.status_reason).toBeNull();
	});

	it("test_flipping_enabled_false_on_active_row_transitions_to_paused", () => {
		const evaluation = create({ enabled: true });
		const saved = save({ ...evaluation, enabled: false }, evaluation);
		expect(saved.status).toBe("paused");
		expect(saved.enabled).toBe(false);
	});

	it("test_flipping_enabled_true_on_errored_row_transitions_to_active_and_clears_reason", () => {
		const evaluation = create({ enabled: false });
		const errored = save(
			{ ...evaluation, status: "error", status_reason: "provider_key_required" },
			evaluation,
		);
		expect(errored.status).toBe("error");

		const enabled = save({ ...errored, enabled: true }, errored);
		expect(enabled.status).toBe("active");
		expect(enabled.enabled).toBe(true);
		expect(enabled.status_reason).toBeNull();
	});

	it("test_setting_status_error_requires_reason", () => {
		const evaluation = create({ enabled: true });
		expect(() => save({ ...evaluation, status: "error" }, evaluation)).toThrow(
			EvaluationValidationError,
		);
	});

	it("test_setting_status_error_with_reason_forces_enabled_false", () => {
		const evaluation = create({ enabled: true });
		const saved = save(
			{ ...evaluation, status: "error", status_reason: "provider_key_required" },
			evaluation,
		);
		expect(saved.status).toBe("error");
		expect(saved.enabled).toBe(false);
		expect(saved.status_reason).toBe("provider_key_required");
	});

	it("test_paused_status_clears_any_stale_status_reason", () => {
		const evaluation = create({ enabled: true });
		const errored = save(
			{
				...evaluation,
				status: "error",
				status_reason: "provider_key_required",
				status_reason_detail: "No provider API key configured.",
			},
			evaluation,
		);

		const paused = save({ ...errored, status: "paused" }, errored);
		expect(paused.status_reason).toBeNull();
		expect(paused.status_reason_detail).toBeNull();
	});

	it("test_set_status_helper_transitions_all_three_fields", () => {
		const evaluation = create({ enabled: true });
		store(
			setEvaluationStatus(
				evaluation,
				{ status: "error", reason: "hog_error", detail: "Must return boolean, got int: 42" },
				FILTERS,
			),
		);
		const refreshed = refresh(evaluation);
		expect(refreshed.status).toBe("error");
		expect(refreshed.status_reason).toBe("hog_error");
		expect(refreshed.status_reason_detail).toBe("Must return boolean, got int: 42");
		expect(refreshed.enabled).toBe(false);
	});

	// After a refresh, an edit is compared with what was stored, not with the copy held before it.
	// Otherwise re-enabling an evaluation that errored elsewhere would be coerced back to disabled.
	it("test_refresh_from_db_resets_change_tracking_baseline", () => {
		const evaluation = create({ enabled: true });
		// A transition made elsewhere: another worker, another request.
		objects.update(evaluation.id, {
			enabled: false,
			status: "error",
			status_reason: "provider_key_required",
		});

		const refreshed = refresh(evaluation);
		// The user re-enables it from the refreshed state.
		const saved = save({ ...refreshed, enabled: true }, refreshed);
		expect(saved.status).toBe("active");
		expect(saved.enabled).toBe(true);
		expect(saved.status_reason).toBeNull();
	});
});

describe("plovent: what save() checks, and in which order", () => {
	const judge: Fields = {
		name: "Judge",
		evaluation_type: "llm_judge",
		evaluation_config: { prompt: "Is it kind?" },
		output_type: "boolean",
	};
	const model = {
		provider: "workers_ai",
		model: "@cf/google/gemma-4-26b-a4b-it",
		provider_key_id: null,
	} as const;

	it("keeps a model configuration only on a judge", () => {
		expect(objects.create({ ...judge, model_configuration: model }).model_configuration).toEqual(
			model,
		);
		const error = thrown(() =>
			objects.create({
				name: "Hog",
				evaluation_type: "hog",
				evaluation_config: { source: "return true" },
				output_type: "boolean",
				model_configuration: model,
			}),
		);
		expect(error).toBeInstanceOf(EvaluationValidationError);
		expect(error).toMatchObject({
			attr: "model_configuration",
			message: "This evaluation type does not use model configuration.",
		});
	});

	it("refuses an unsupported pair as an error of the whole evaluation", () => {
		expect(
			thrown(() => objects.create({ ...judge, output_type: "sentiment", evaluation_config: {} })),
		).toMatchObject({ attr: null, message: "Unsupported combination: llm_judge + sentiment" });
	});

	it("refuses a config with the pair and its reason, as an error of the whole evaluation", () => {
		expect(
			thrown(() => objects.create({ ...judge, evaluation_config: { prompt: " " } })),
		).toMatchObject({
			attr: null,
			message: "Invalid config for llm_judge/boolean: Prompt cannot be empty",
		});
		expect(
			thrown(() => objects.create({ ...judge, output_config: { allows_na: "maybe" } })),
		).toMatchObject({
			attr: null,
			message:
				"Invalid config for llm_judge/boolean: output_config.allows_na: Input should be a valid boolean, unable to interpret input",
		});
	});

	it("normalizes the configs it checks", () => {
		const saved = objects.create({
			...judge,
			evaluation_config: { prompt: "  Is it kind?  ", stray: 1 },
			output_config: { allows_na: "yes" },
		});
		expect(saved.evaluation_config).toEqual({ prompt: "Is it kind?" });
		expect(saved.output_config).toEqual({ allows_na: true, true_is_failure: false });
	});

	it("checks configs only when given, unless every field has a default", () => {
		// PostHog's API checks a new evaluation's configs itself; the model leaves empty ones be.
		const empty = objects.create({ ...judge, evaluation_config: {}, output_config: {} });
		expect(empty.evaluation_config).toEqual({});
		expect(empty.output_config).toEqual({});
		const hog = objects.create({
			name: "Hog",
			evaluation_type: "hog",
			evaluation_config: {},
			output_type: "numeric",
		});
		expect(hog.evaluation_config).toEqual({});
		// A sentiment evaluation's configs have every default, so they are filled in.
		expect(
			objects.create({ name: "Sentiment", evaluation_type: "sentiment", output_type: "sentiment" })
				.evaluation_config,
		).toEqual({ source: "user_messages" });
	});

	it("settles a trace by its config's defaults, and refuses a bad one by its field", () => {
		expect(objects.create({ ...judge, target: "trace" }).target_config).toEqual({
			strategy: "fixed_window",
			window_seconds: 1800,
		});
		expect(
			objects.create({ ...judge, target: "generation", target_config: { strategy: "inactivity" } })
				.target_config,
		).toEqual({});
		expect(
			thrown(() =>
				objects.create({ ...judge, target: "session", target_config: { quiet_period_seconds: 5 } }),
			),
		).toMatchObject({
			attr: "target_config",
			message:
				"Invalid target_config for session: quiet_period_seconds: Input should be greater than or equal to 10",
		});
	});

	it.each([
		["code that does not parse", "this is not valid hog {{{{", "Hog code has errors."],
		[
			"a hyphenated property",
			"return properties.foo-bar",
			"Hyphens are not supported in identifiers and are interpreted as subtraction. Use bracket notation: properties['foo-bar']",
		],
	])("names the reason Hog does not compile: %s", (_name, source, reason) => {
		expect(
			thrown(() =>
				objects.create({
					name: "Hog",
					evaluation_type: "hog",
					evaluation_config: { source },
					output_type: "boolean",
				}),
			),
		).toMatchObject({
			attr: "evaluation_config",
			message: `Failed to compile Hog code: ${reason}`,
		});
	});

	it("recompiles a Hog evaluation's stored bytecode rather than keeping it", () => {
		const saved = objects.create({
			name: "Hog",
			evaluation_type: "hog",
			evaluation_config: { source: "return true", bytecode: ["_H", 1, "stale"] },
			output_type: "boolean",
		});
		expect(saved.evaluation_config.bytecode).not.toContain("stale");
	});

	it.each([
		[
			"a missing reason before a model configuration out of place",
			{ status: "error", evaluation_type: "hog", model_configuration: model },
			"status_reason",
		],
		[
			"a model configuration out of place before an unsupported pair",
			{ evaluation_type: "hog", output_type: "sentiment", model_configuration: model },
			"model_configuration",
		],
		[
			"an unsupported pair before a bad target config",
			{ output_type: "sentiment", target: "trace", target_config: { window_seconds: 1 } },
			null,
		],
		[
			"a bad config before a bad target config",
			{ evaluation_config: { prompt: "" }, target: "trace", target_config: { window_seconds: 1 } },
			null,
		],
		[
			"a bad target config before Hog that does not compile",
			{
				evaluation_type: "hog",
				evaluation_config: { source: "{{{{" },
				target: "trace",
				target_config: { window_seconds: 1 },
			},
			"target_config",
		],
	] as const)("checks %s", (_name, fields, attr) => {
		const error = thrown(() => objects.create({ ...judge, ...fields } as Fields));
		expect(error).toBeInstanceOf(EvaluationValidationError);
		expect((error as EvaluationValidationError).attr).toBe(attr);
	});

	it("compiles a condition for real either way: bytecode and no error, or an error and no bytecode", () => {
		const saved = objects.create({
			...judge,
			conditions: [
				condition({ properties: [EMAIL_FILTER] }),
				condition({ id: "cond-2", properties: [{ key: "id", type: "cohort", value: 7 }] }),
			],
		});
		expect(saved.conditions[0]).toMatchObject({
			bytecode: expect.any(Array),
			bytecode_error: null,
		});
		expect(saved.conditions[1]).toMatchObject({
			bytecode: null,
			bytecode_error: "Cohort 7 does not exist",
		});
	});

	it("compiles a condition's properties alone, without the project's test-account filters", () => {
		const compile = vi.mocked(compileFilters);
		compile.mockClear();
		objects.create({ ...judge, conditions: [condition({ properties: [EMAIL_FILTER] })] });
		expect(compile).toHaveBeenCalledWith({ properties: [EMAIL_FILTER] }, FILTERS);
	});

	it("leaves the evaluation it was given as it was", () => {
		const given = evaluationOf({
			...judge,
			enabled: true,
			evaluation_config: { prompt: "  Is it kind?  " },
			conditions: [condition()],
		});
		const before = structuredClone(given);
		saveEvaluationModel(given, { isNew: true, filters: FILTERS });
		expect(given).toEqual(before);
	});
});

describe("plovent: the coercion's other branches", () => {
	const loaded = { enabled: false, status: "paused" } as const;
	const base = { status_reason: null, status_reason_detail: null };

	it.each([
		[
			"a new evaluation keeps an error it is made with, disabled",
			{ ...base, enabled: true, status: "error", status_reason: "hog_error" },
			{ isNew: true },
			{ enabled: false, status: "error", status_reason: "hog_error" },
		],
		[
			"a new evaluation made active and disabled is paused",
			{ ...base, enabled: false, status: "active" },
			{ isNew: true },
			{ enabled: false, status: "paused" },
		],
		[
			"when both moved, the status decides",
			{ ...base, enabled: true, status: "error", status_reason: "model_not_found" },
			{ isNew: false, loaded },
			{ enabled: false, status: "error", status_reason: "model_not_found" },
		],
		[
			"when the status moved alone, enabled follows it",
			{ ...base, enabled: false, status: "active" },
			{ isNew: false, loaded },
			{ enabled: true, status: "active" },
		],
		[
			"when neither moved, the status decides",
			{ ...base, enabled: true, status: "paused", status_reason: "hog_error" },
			{ isNew: false, loaded: { enabled: true, status: "paused" } },
			{ enabled: false, status: "paused", status_reason: null },
		],
		[
			"an error keeps its detail",
			{
				...base,
				enabled: false,
				status: "error",
				status_reason: "hog_error",
				status_reason_detail: "x",
			},
			{ isNew: false, loaded: { enabled: false, status: "error" } },
			{ status: "error", status_reason_detail: "x" },
		],
	] as const)("%s", (_name, evaluation, baseline, expected) => {
		expect(coerceStatusAndEnabled(evaluation, baseline)).toMatchObject(expected);
	});

	it("names the field an error without a reason belongs to", () => {
		expect(
			thrown(() =>
				coerceStatusAndEnabled(
					{ ...base, enabled: false, status: "error", status_reason_detail: "detail alone" },
					{ isNew: true },
				),
			),
		).toMatchObject({
			attr: "status_reason",
			message: "status_reason is required when status is ERROR",
		});
	});

	it("saves only the status fields when setting a status, as PostHog's update_fields does", () => {
		const evaluation = objects.create({
			name: "Judge",
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Is it kind?" },
			output_type: "boolean",
			enabled: true,
			conditions: [condition({ properties: [EMAIL_FILTER] })],
		});
		const stale = { ...evaluation, conditions: [{ ...condition(), bytecode: ["_H", 1, "kept"] }] };
		const paused = setEvaluationStatus(stale, { status: "paused" }, FILTERS);
		expect(paused).toMatchObject({ status: "paused", enabled: false, status_reason: null });
		expect(paused.conditions).toEqual(stale.conditions);
		// Every check still runs first.
		expect(
			thrown(() =>
				setEvaluationStatus(
					{ ...evaluation, output_type: "sentiment" },
					{ status: "active" },
					FILTERS,
				),
			),
		).toMatchObject({ attr: null, message: "Unsupported combination: llm_judge + sentiment" });
		expect(
			thrown(() => setEvaluationStatus(evaluation, { status: "error" }, FILTERS)),
		).toMatchObject({
			attr: "status_reason",
			message: "status_reason is required when status is ERROR",
		});
	});
});
