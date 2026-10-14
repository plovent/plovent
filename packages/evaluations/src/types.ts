/**
 * AI evaluations' shapes (API.md §5.43): an evaluation as kept, its
 * provider keys, folders and the project's active key, a generation as a
 * run reads it, and what a run makes of one. PostHog's names throughout
 * (products/ai_observability/backend/models/ and posthog/temporal/
 * ai_observability/evaluation_types.py at 019dfc5109), so a document reads
 * as PostHog's serializer answers it.
 */

import type { Bytecode } from "@plovent/hog";

/** How an evaluation runs: PostHog's `EvaluationType`. */
export const EVALUATION_TYPES = ["llm_judge", "hog", "sentiment"] as const;
export type EvaluationType = (typeof EVALUATION_TYPES)[number];

/** What an evaluation answers: PostHog's `OutputType`. */
export const OUTPUT_TYPES = ["boolean", "numeric", "categorical", "sentiment"] as const;
export type OutputType = (typeof OUTPUT_TYPES)[number];

/** What an evaluation runs on: PostHog's `EvaluationTarget`. */
export const EVALUATION_TARGETS = ["generation", "trace", "session"] as const;
export type EvaluationTarget = (typeof EVALUATION_TARGETS)[number];

/** PostHog's `EvaluationStatus`: `status` is what is kept; `enabled` follows it. */
export const EVALUATION_STATUSES = ["active", "paused", "error"] as const;
export type EvaluationStatus = (typeof EVALUATION_STATUSES)[number];

/** Why an evaluation is in `error`: PostHog's `EvaluationStatusReason`. */
export const STATUS_REASONS = [
	"provider_key_required",
	"provider_key_deleted",
	"no_default_model",
	"provider_key_invalid",
	"provider_key_permission_denied",
	"provider_key_quota_exceeded",
	"provider_key_rate_limited",
	"model_not_found",
	"model_not_supported",
	"hog_error",
] as const;
export type StatusReason = (typeof STATUS_REASONS)[number];

/**
 * The providers a judge's model may come from. PostHog's six chat providers
 * take a key of the project's; `workers_ai` is the deployment's own `AI`
 * binding and `ai_gateway` Cloudflare AI Gateway's catalogue on Unified
 * Billing, neither with a key. Fireworks, Together AI, MiniMax and Zeabur
 * are `openai_compatible` with their base URLs.
 */
export const KEY_PROVIDERS = [
	"openai",
	"anthropic",
	"gemini",
	"azure_openai",
	"openrouter",
	"openai_compatible",
] as const;
export type KeyProvider = (typeof KEY_PROVIDERS)[number];

export const KEYLESS_PROVIDERS = ["workers_ai", "ai_gateway"] as const;
export type KeylessProvider = (typeof KEYLESS_PROVIDERS)[number];

export const PROVIDERS = [...KEY_PROVIDERS, ...KEYLESS_PROVIDERS] as const;
export type Provider = (typeof PROVIDERS)[number];

/** A provider key's state: PostHog's `LLMProviderKey.State`. */
export const KEY_STATES = ["unknown", "ok", "invalid", "error"] as const;
export type KeyState = (typeof KEY_STATES)[number];

/** One set of an evaluation's conditions: ORed with the others, its properties ANDed. */
export interface ConditionSet {
	id: string;
	/** 0 to 100: the share of matching units sampled, by PostHog's md5 bucket. */
	rollout_percentage: number;
	/** PostHog property filters. */
	properties: unknown[];
	/** Compiled on save by destinations' filter compiler; null where it failed. */
	bytecode?: Bytecode | null;
	bytecode_error?: string | null;
}

/** A judge's provider and model, and the key it runs with: PostHog's `LLMModelConfiguration`. */
export interface ModelConfiguration {
	provider: Provider;
	model: string;
	/** A key of the project's, of the same provider; null for the project's active key, or none. */
	provider_key_id: string | null;
}

/**
 * An evaluation as kept in the project's flags object, beside its hog
 * functions: PostHog's `Evaluation`, its model configuration inline.
 */
export interface StoredEvaluation {
	id: string;
	name: string;
	description: string;
	directory_id: string | null;
	enabled: boolean;
	status: EvaluationStatus;
	status_reason: StatusReason | null;
	status_reason_detail: string | null;
	evaluation_type: EvaluationType;
	/** `{prompt}` for a judge; `{source, bytecode}` for Hog; `{source: "user_messages"}` for sentiment. */
	evaluation_config: Record<string, unknown>;
	output_type: OutputType;
	output_config: Record<string, unknown>;
	conditions: ConditionSet[];
	target: EvaluationTarget;
	target_config: Record<string, unknown>;
	model_configuration: ModelConfiguration | null;
	/** Epoch ms. */
	created_at: number;
	/** Epoch ms. */
	updated_at: number;
	created_by: string | null;
	deleted: boolean;
}

/**
 * A provider key as kept: PostHog's `LLMProviderKey`. Its `encrypted_config`
 * (`{api_key, azure_endpoint?, api_version?, base_url?}`) is sealed under
 * `ENCRYPTION_KEY`, bound to `llm-provider-key:{id}`; what reads show of it
 * is kept beside, the key masked.
 */
export interface StoredProviderKey {
	id: string;
	provider: KeyProvider;
	name: string;
	state: KeyState;
	error_message: string | null;
	/** The sealed `encrypted_config`; null for a key made without one. */
	encrypted_config: string | null;
	/** PostHog's `mask_key_value` of the API key: `sk-t...2345`. */
	api_key_masked: string;
	/** Azure OpenAI's endpoint and API version, an OpenAI-compatible API's base URL: shown, not secret. */
	azure_endpoint: string | null;
	api_version: string | null;
	base_url: string | null;
	/** Epoch ms. */
	created_at: number;
	created_by: string | null;
	/** Epoch ms; null until a run used it. */
	last_used_at: number | null;
	/** Epoch ms. */
	updated_at: number;
}

/** What a provider key's sealed config holds. */
export interface ProviderKeyConfig {
	api_key: string;
	azure_endpoint?: string;
	api_version?: string;
	base_url?: string;
}

/** What `encrypted_config` is sealed for: the key it belongs to. */
export const keyBinding = (id: string): string => `llm-provider-key:${id}`;

/** The project's evaluation settings: PostHog's `EvaluationConfig`, its active key. */
export interface StoredEvaluationConfig {
	active_provider_key_id: string | null;
	/** Epoch ms. */
	created_at: number;
	/** Epoch ms. */
	updated_at: number;
}

/** A folder evaluations are kept in: PostHog's `EvaluationDirectory`. */
export interface StoredEvaluationDirectory {
	id: string;
	name: string;
	/** Epoch ms. */
	created_at: number;
	created_by: string | null;
	/** Epoch ms. */
	updated_at: number;
}

/**
 * A generation as a run reads it: PostHog's `event_data`. The properties are
 * as the SDK sent them, ingest's columns put back (destinations'
 * `wireProperties`).
 */
export interface GenerationEvent {
	uuid: string;
	event: string;
	distinct_id: string;
	/** ISO 8601. */
	timestamp: string;
	properties: Record<string, unknown>;
}

/**
 * How a trace or session target waits for its unit to settle, its defaults
 * filled in: PostHog's `ResolvedSettleConfig`, captured when the run is
 * scheduled, so editing the evaluation changes no run in flight.
 */
export type ResolvedSettleConfig =
	| { strategy: "fixed_window"; window_seconds: number }
	| { strategy: "inactivity"; quiet_period_seconds: number; max_age_seconds: number };

/**
 * One unit sampled at ingest, or by a backfill, queued on
 * `EVALUATIONS_QUEUE` for the consumer: PostHog's workflow start, as a
 * message. The consumer reads the evaluation again from the definitions
 * copy, so a message names it rather than carrying it.
 */
export interface EvaluationRunMessage {
	kind: "evaluation_run";
	project: string;
	/** The evaluation's id. */
	evaluation: string;
	target: EvaluationTarget;
	/**
	 * The generation that matched: for a generation target, what is judged;
	 * for a trace or session, what started the unit, its properties left
	 * out. Absent where it waits in R2 (`spilled`).
	 */
	event?: GenerationEvent;
	/** Where the event waits in R2, as JSON, when it is too big to queue. */
	spilled?: string;
	/** The unit's ids as the generation carries them, coerced to text: `$ai_trace_id`, `$ai_session_id`, `$session_id`. */
	trace_id: string | null;
	ai_session_id: string | null;
	session_id: string | null;
	/** The condition set that matched. */
	condition_id: string;
	/** For a trace or session target, how its unit settles, resolved when it matched. */
	settle?: ResolvedSettleConfig;
	/** The backfill that queued it, where one did. */
	backfill_id?: string;
	/** Whether that backfill reruns units already judged: its verdicts then stand beside theirs. */
	rerun_existing?: boolean;
	/** A one-off run's own id (`POST /v0/evaluation_runs`), where it is one. */
	run_id?: string;
}

/**
 * What the `EVALUATION_UNITS` Workflow is started with: one trace or
 * session unit of one evaluation, to settle and then judge whole.
 */
export interface UnitParams {
	project: string;
	evaluation: string;
	target: "trace" | "session";
	/** The unit's id: the trace id, or the `$ai_session_id`. */
	unit: string;
	trace_id: string;
	ai_session_id: string | null;
	session_id: string | null;
	/** The first matching generation's, which the evaluation's event carries. */
	distinct_id: string;
	/**
	 * The first matching generation's time, epoch ms, as its client stamped it.
	 * A live unit settles from when its Workflow instance began, not from this,
	 * which a skewed client clock could put hours off.
	 */
	first_seen: number;
	settle: ResolvedSettleConfig;
	backfill_id?: string;
	rerun_existing?: boolean;
	/**
	 * A backfill's unit is settled already: PostHog's `anchor_timestamp`, its
	 * first matching generation's time, epoch ms, from which it is read
	 * without waiting. A live unit has none and waits from the run's start.
	 */
	anchor?: number;
}

/**
 * What a run made of one unit: PostHog's `EvaluationActivityResult`, and the
 * judge's cost where it priced the call itself (Workers AI).
 */
export interface EvaluationResult {
	result_type: "boolean" | "sentiment" | "numeric" | "categorical";
	reasoning: string;
	verdict?: boolean | null;
	probability?: number;
	score?: number;
	score_min?: number;
	score_max?: number;
	categories?: string[];
	allows_na?: boolean;
	input_tokens?: number | null;
	output_tokens?: number | null;
	total_tokens?: number;
	is_byok?: boolean;
	key_id?: string | null;
	/** `byok`, `workers_ai` or `ai_gateway`: PostHog's `byok` and `posthog`, here. */
	key_type?: "byok" | "workers_ai" | "ai_gateway";
	model?: string;
	provider?: string;
	applicable?: boolean;
	skipped?: boolean;
	skip_reason?: string;
	terminal_user_error?: boolean;
	status_reason?: StatusReason | null;
	provider_key_state?: KeyState;
	sentiment_label?: string;
	sentiment_score?: number;
	sentiment_scores?: Record<string, number>;
	sentiment_messages?: Record<
		string,
		{ label: string; score: number; scores: Record<string, number> }
	>;
	sentiment_message_count?: number;
	/** The judge's cost, where the call was priced here: Workers AI's, from Cloudflare's table. */
	input_cost_usd?: number;
	output_cost_usd?: number;
}
