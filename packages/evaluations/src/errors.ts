/**
 * What a run's failure does: PostHog's taxonomy of evaluation errors
 * (posthog/temporal/ai_observability/evaluation_errors.py at 019dfc5109).
 * A user's error — no key, a key refused, a model gone, Hog that fails —
 * turns the evaluation off with its reason (and marks the key), and emits
 * no event; one that describes a single unit (`hog_input_error`,
 * `score_out_of_bounds`) skips that unit and turns nothing off. PostHog's
 * own errors (an unreadable answer, a provider down) are retried or
 * skipped, never turned into the customer's problem.
 */

import { buildSkippedEvaluationResult } from "./results.ts";
import { pythonLen, pythonSlice } from "./textsampling.ts";
import type { EvaluationResult, KeyState, StatusReason } from "./types.ts";

export type EvaluationErrorOwner = "user" | "posthog";

/** How long a status reason's detail may be: PostHog's `MAX_STATUS_REASON_DETAIL_LENGTH`. */
export const MAX_STATUS_REASON_DETAIL_LENGTH = 2000;

export interface EvaluationErrorSpec {
	error_type: string;
	owner: EvaluationErrorOwner;
	safe_message: string;
	status_reason: StatusReason | null;
	disables_evaluation: boolean;
	provider_key_state: KeyState | null;
}

const spec = (
	error_type: string,
	owner: EvaluationErrorOwner,
	safe_message: string,
	options: {
		status_reason?: StatusReason;
		disables_evaluation?: boolean;
		provider_key_state?: KeyState;
	} = {},
): EvaluationErrorSpec => ({
	error_type,
	owner,
	safe_message,
	status_reason: options.status_reason ?? null,
	disables_evaluation: options.disables_evaluation ?? false,
	provider_key_state: options.provider_key_state ?? null,
});

/** PostHog's `USER_ERROR_SPECS`. */
export const USER_ERROR_SPECS: Readonly<Record<string, EvaluationErrorSpec>> = {
	endpoint_blocked: spec(
		"endpoint_blocked",
		"user",
		"The judge endpoint is not allowed. Check the connection settings.",
		{
			status_reason: "provider_key_invalid",
			disables_evaluation: true,
			provider_key_state: "error",
		},
	),
	provider_key_required: spec(
		"provider_key_required",
		"user",
		"Add a provider API key to run this evaluation.",
		{ status_reason: "provider_key_required", disables_evaluation: true },
	),
	no_default_model: spec(
		"no_default_model",
		"user",
		"This provider has no default model. Set a model on the evaluation.",
		{ status_reason: "no_default_model", disables_evaluation: true },
	),
	key_invalid: spec(
		"key_invalid",
		"user",
		"The provider API key cannot be used. Re-validate or replace the key.",
		{ status_reason: "provider_key_invalid", disables_evaluation: true },
	),
	key_not_found: spec(
		"key_not_found",
		"user",
		"The provider API key was deleted. Attach a provider API key before re-enabling.",
		{ status_reason: "provider_key_deleted", disables_evaluation: true },
	),
	auth_error: spec("auth_error", "user", "The provider API key is invalid or has been deleted.", {
		status_reason: "provider_key_invalid",
		disables_evaluation: true,
		provider_key_state: "invalid",
	}),
	permission_error: spec(
		"permission_error",
		"user",
		"The provider API key does not have access to this model.",
		{
			status_reason: "provider_key_permission_denied",
			disables_evaluation: true,
			provider_key_state: "error",
		},
	),
	quota_error: spec("quota_error", "user", "The provider API key has exceeded its quota.", {
		status_reason: "provider_key_quota_exceeded",
		disables_evaluation: true,
		provider_key_state: "error",
	}),
	rate_limit: spec("rate_limit", "user", "The provider API key is being rate limited.", {
		status_reason: "provider_key_rate_limited",
		disables_evaluation: true,
		provider_key_state: "error",
	}),
	model_not_found: spec(
		"model_not_found",
		"user",
		"The selected model was not found. Choose an available model before re-enabling.",
		{ status_reason: "model_not_found", disables_evaluation: true },
	),
	model_not_supported: spec(
		"model_not_supported",
		"user",
		"The selected model does not support chat completions. Choose a chat model before re-enabling.",
		{ status_reason: "model_not_supported", disables_evaluation: true },
	),
	hog_error: spec(
		"hog_error",
		"user",
		"The Hog evaluation code failed. Fix the code before re-enabling this evaluation.",
		{ status_reason: "hog_error", disables_evaluation: true },
	),
	// One unit carried data the code could not handle, which says nothing of the next unit:
	// what keeps it from turning anything off is the result not being a terminal one.
	hog_input_error: spec(
		"hog_input_error",
		"user",
		"The evaluation code could not handle the data for this run, so it was skipped.",
	),
	score_out_of_bounds: spec(
		"score_out_of_bounds",
		"user",
		"The score was outside the configured bounds, so this run was skipped. Check the score limits.",
	),
};

/** PostHog's `POSTHOG_ERROR_SPECS`: failures that are PostHog's, here the deployment's. */
export const POSTHOG_ERROR_SPECS: Readonly<Record<string, EvaluationErrorSpec>> = {
	parse_error: spec("parse_error", "posthog", "The judge response could not be parsed."),
	provider_unavailable: spec(
		"provider_unavailable",
		"posthog",
		"The model provider request failed.",
	),
	emit_evaluation_event_failed: spec(
		"emit_evaluation_event_failed",
		"posthog",
		"The evaluation result event could not be emitted.",
	),
};

export const EVALUATION_ERROR_SPECS: Readonly<Record<string, EvaluationErrorSpec>> = {
	...USER_ERROR_SPECS,
	...POSTHOG_ERROR_SPECS,
};

/**
 * The spec of an error type (`get_evaluation_error_spec`): a model not found
 * is the user's only on their own key, where PostHog's key's would be
 * PostHog's to fix.
 */
export function getEvaluationErrorSpec(
	errorType: string | null | undefined,
	options: { isByok?: boolean } = {},
): EvaluationErrorSpec | null {
	if (errorType === "model_not_found" && !options.isByok) return null;
	if (errorType === null || errorType === undefined) return null;
	return EVALUATION_ERROR_SPECS[errorType] ?? null;
}

/** The user's spec of an error type, or an error where it has none (`require_user_error_spec`). */
export function requireUserErrorSpec(
	errorType: string,
	options: { isByok?: boolean } = {},
): EvaluationErrorSpec {
	const found = getEvaluationErrorSpec(errorType, options);
	if (found === null || found.owner !== "user")
		throw new Error(`Expected user-actionable evaluation error spec for ${errorType}`);
	return found;
}

/**
 * The result of a run a user's error stopped (`terminal_user_error_result`):
 * a skip that carries the reason the evaluation is turned off, and the
 * state its key moves to.
 */
export function terminalUserErrorResult(options: {
	spec: EvaluationErrorSpec;
	message: string | null;
	allowsNa: boolean;
	outputType?: string;
	provider?: string | null;
	model?: string | null;
	keyId?: string | null;
	isByok?: boolean;
}): EvaluationResult {
	const { spec: found } = options;
	const result: EvaluationResult = {
		...buildSkippedEvaluationResult({
			outputType: options.outputType ?? "boolean",
			allowsNa: options.allowsNa,
			reasoning: options.message ? options.message : found.safe_message,
			skipReason: found.error_type,
			verdict: null,
		}),
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
		is_byok: options.isByok ?? false,
		key_id: options.keyId ?? null,
		terminal_user_error: true,
		status_reason: found.status_reason,
	};
	if (options.provider) result.provider = options.provider;
	if (options.model) result.model = options.model;
	if (found.provider_key_state) result.provider_key_state = found.provider_key_state;
	return result;
}

/** A raw error held to what a status reason or a result may show (`truncate_error_detail`). */
export function truncateErrorDetail(message: string | null | undefined): string | null {
	if (!message) return null;
	// Counted and cut in code points, as Python's `len` and slices count.
	if (pythonLen(message) <= MAX_STATUS_REASON_DETAIL_LENGTH) return message;
	return `${pythonSlice(message, MAX_STATUS_REASON_DETAIL_LENGTH - 3)}...`;
}

/**
 * A provider's error as a key keeps it, its `error_message`: held to what a
 * status reason's detail may show (`truncate_error_detail`). PostHog keeps
 * it whole (`update_key_state_activity`, posthog/temporal/ai_observability/
 * evaluation_workflow_activities.py at 019dfc5109), in Postgres; here a key
 * is a document in one row of 2 MB, and the text is whatever the provider
 * answered.
 */
export function keyErrorMessage(message: string | null | undefined): string | null {
	return truncateErrorDetail(message);
}

/** The detail kept beside a status reason: only Hog's failure says what failed (`status_reason_detail_for_terminal_user_error`). */
export function statusReasonDetailForTerminalUserError(
	found: EvaluationErrorSpec,
	message: string | null | undefined,
): string | null {
	if (found.error_type !== "hog_error") return null;
	return truncateErrorDetail(message);
}

/** Whether a result is a user's error that turns the evaluation off (`is_terminal_user_error_result`). */
export const isTerminalUserErrorResult = (result: EvaluationResult): boolean =>
	result.terminal_user_error === true;
