/**
 * Saving an evaluation, as PostHog's model saves one
 * (products/ai_observability/backend/models/evaluations.py at 019dfc5109,
 * `Evaluation.save`): every check its `save()` makes, in its order. Status
 * and `enabled` are reconciled first — `status` is what is kept, `enabled`
 * follows it, and whichever of the two a caller moved decides the other —
 * then a model configuration is allowed only on a judge, the evaluation type
 * and output type must be a supported pair, the configs are checked and
 * normalized, the target's config too, a Hog evaluation's source is compiled
 * into its bytecode, and each condition set's properties are compiled with
 * destinations' filter compiler, the port of the one PostHog's conditions
 * use.
 *
 * PostHog's model mutates itself and remembers the `enabled` and `status`
 * it was loaded with; here a save takes the evaluation and that baseline,
 * and answers the evaluation to keep, leaving what it was given untouched.
 * What the model leaves to the database is the caller's: timestamps, and
 * the `post_save` signal that has PostHog's workers reload their
 * evaluations, which here the flags object's definitions copy carries.
 */

import { compileFilters, type FilterContext } from "@plovent/destinations";
import { compileEvaluationHog } from "./compile.ts";
import {
	EvaluationConfigError,
	evaluationConfigModels,
	evaluationConfigsAllowEmpty,
	evaluationUsesModelConfiguration,
	validateEvaluationConfigs,
	validateTargetConfig,
} from "./configs.ts";
import type { EvaluationStatus, StatusReason, StoredEvaluation } from "./types.ts";

/** Python's truth value, which is what `save()` asks of a config and a source: None, False, 0 and empties are false. */
function pythonTruthy(value: unknown): boolean {
	if (value === null || value === undefined || value === false) return false;
	if (typeof value === "number") return value !== 0;
	if (typeof value === "string" || Array.isArray(value)) return value.length > 0;
	if (typeof value === "object") return Object.keys(value).length > 0;
	return true;
}

/** The fields DRF's errors from a save name. */
export type EvaluationErrorField =
	| "status_reason"
	| "model_configuration"
	| "target_config"
	| "evaluation_config";

/** A save refused: PostHog's DRF `ValidationError`, which its API answers as a 400. */
export class EvaluationValidationError extends Error {
	override name = "EvaluationValidationError";
	/** The field the error belongs to, as DRF names it; null for an error of the whole evaluation. */
	readonly attr: EvaluationErrorField | null;
	constructor(message: string, attr: EvaluationErrorField | null = null, options?: ErrorOptions) {
		super(message, options);
		this.attr = attr;
	}
}

/**
 * Where an evaluation stood before a save: new (PostHog's `_state.adding`),
 * or the `enabled` and `status` it was loaded with, or last saved with,
 * which tell which of the two a caller has moved since.
 */
export type EvaluationBaseline =
	| { isNew: true }
	| { isNew: false; loaded: Pick<StoredEvaluation, "enabled" | "status"> };

/** What a save reads besides the evaluation: its baseline, and the project's filter context its conditions compile against. */
export type EvaluationSaveContext = EvaluationBaseline & { filters: FilterContext };

/** The fields the status coercion reads and writes. */
export type EvaluationStatusFields = Pick<
	StoredEvaluation,
	"enabled" | "status" | "status_reason" | "status_reason_detail"
>;

/**
 * Status and `enabled` reconciled (`_coerce_status_and_enabled`). A new
 * evaluation's status follows `enabled` unless the caller set one (an error
 * with its reason). An existing one's moved field drives the other, so a
 * client that only knows `enabled` can keep sending it while a system
 * transition writes `status` even with `enabled` stale; when both or neither
 * moved, the status stands. Then, always: active is enabled with no reason,
 * paused is disabled with no reason, and an error is disabled and must have
 * a reason.
 */
export function coerceStatusAndEnabled(
	evaluation: EvaluationStatusFields,
	baseline: EvaluationBaseline,
): EvaluationStatusFields {
	let { enabled, status, status_reason, status_reason_detail } = evaluation;
	if (baseline.isNew) {
		if (status === "paused" && enabled) status = "active";
		else if (status === "active" && !enabled) status = "paused";
	} else {
		const enabledChanged = enabled !== baseline.loaded.enabled;
		const statusChanged = status !== baseline.loaded.status;
		if (statusChanged && !enabledChanged) enabled = status === "active";
		else if (enabledChanged && !statusChanged) status = enabled ? "active" : "paused";
	}
	if (status === "active" || status === "paused") {
		enabled = status === "active";
		status_reason = null;
		status_reason_detail = null;
	} else if (status === "error") {
		enabled = false;
		if (!status_reason)
			throw new EvaluationValidationError(
				"status_reason is required when status is ERROR",
				"status_reason",
			);
	}
	return { enabled, status, status_reason, status_reason_detail };
}

/** An error's message, whatever was thrown. */
const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/**
 * An evaluation checked and normalized as PostHog's `save()` leaves it, or
 * an `EvaluationValidationError` naming the first check it fails.
 */
export function saveEvaluationModel(
	evaluation: StoredEvaluation,
	context: EvaluationSaveContext,
): StoredEvaluation {
	const statusFields = coerceStatusAndEnabled(evaluation, context);
	const { evaluation_type: evaluationType, output_type: outputType } = evaluation;

	if (!evaluationUsesModelConfiguration(evaluationType) && evaluation.model_configuration)
		throw new EvaluationValidationError(
			"This evaluation type does not use model configuration.",
			"model_configuration",
		);

	if (!evaluationConfigModels(evaluationType, outputType))
		throw new EvaluationValidationError(
			`Unsupported combination: ${evaluationType} + ${outputType}`,
		);

	let evaluationConfig = evaluation.evaluation_config;
	let outputConfig = evaluation.output_config;
	// Configs are checked when a caller gives them, or when their models can supply every default.
	if (
		evaluationConfigsAllowEmpty(evaluationType, outputType) ||
		pythonTruthy(evaluationConfig) ||
		pythonTruthy(outputConfig)
	) {
		try {
			[evaluationConfig, outputConfig] = validateEvaluationConfigs(
				evaluationType,
				outputType,
				evaluationConfig,
				outputConfig,
			);
		} catch (error) {
			if (error instanceof EvaluationConfigError)
				throw new EvaluationValidationError(error.message, null, { cause: error });
			throw error;
		}
	}

	// A trace's or session's settle config gets its defaults; any other target's is emptied.
	let targetConfig: StoredEvaluation["target_config"];
	try {
		targetConfig = validateTargetConfig(evaluation.target, evaluation.target_config);
	} catch (error) {
		if (error instanceof EvaluationConfigError)
			throw new EvaluationValidationError(error.message, "target_config", { cause: error });
		throw error;
	}

	const source: unknown = evaluationConfig.source;
	if (evaluationType === "hog" && pythonTruthy(source)) {
		try {
			evaluationConfig = { ...evaluationConfig, bytecode: compileEvaluationHog(source as string) };
		} catch (error) {
			throw new EvaluationValidationError(
				`Failed to compile Hog code: ${messageOf(error)}`,
				"evaluation_config",
				{ cause: error },
			);
		}
	}

	// Each set's properties alone, as PostHog compiles them: a condition never reads the
	// project's test-account filters. A set that does not compile keeps the reason, not the save.
	const conditions = evaluation.conditions.map((condition) => {
		const compiled = compileFilters({ properties: condition.properties ?? [] }, context.filters);
		return {
			...condition,
			bytecode: compiled.bytecode ?? null,
			bytecode_error: compiled.bytecode_error ?? null,
		};
	});

	return {
		...evaluation,
		...statusFields,
		evaluation_config: evaluationConfig,
		output_config: outputConfig,
		target_config: targetConfig,
		conditions,
	};
}

/** A status to move an evaluation to, with why where it is an error. */
export interface StatusTransition {
	status: EvaluationStatus;
	reason?: StatusReason | null;
	detail?: string | null;
}

/**
 * An evaluation, as it was loaded, moved to a status (`set_status`): saved
 * through every check `save()` makes, its own `enabled` and `status` the
 * baseline, and only its status fields changed, as PostHog's
 * `update_fields` writes only those.
 */
export function setEvaluationStatus(
	evaluation: StoredEvaluation,
	transition: StatusTransition,
	filters: FilterContext,
): StoredEvaluation {
	const saved = saveEvaluationModel(
		{
			...evaluation,
			status: transition.status,
			status_reason: transition.reason || null,
			status_reason_detail: transition.detail ?? null,
		},
		{ isNew: false, loaded: evaluation, filters },
	);
	return {
		...evaluation,
		enabled: saved.enabled,
		status: saved.status,
		status_reason: saved.status_reason,
		status_reason_detail: saved.status_reason_detail,
	};
}
