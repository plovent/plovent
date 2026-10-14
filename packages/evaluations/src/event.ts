/**
 * The `$ai_evaluation` event a run emits, as PostHog builds it
 * (posthog/temporal/ai_observability/evaluation_workflow_activities.py at
 * 019dfc5109: `build_evaluation_event_properties`,
 * `emit_generation_evaluation_event`, `backfill_verdict_timestamp`,
 * `_evaluation_event_uuid`): the evaluation's and the result's properties,
 * the generation it judged, the generation's `distinct_id`, the run's start
 * as its time (a backfill's: its unit's, spread inside that second), and a
 * uuid derived from what was judged, so a retried or duplicated run is
 * counted once.
 *
 * Where PostHog derives the uuid from the Temporal workflow id, here it is
 * derived from the evaluation and the unit: `uuid5(URL,
 * "plovent://ai-evaluation/{evaluation}/{unit}")`, a one-off run's id or a
 * rerunning backfill's added, as PostHog's manual and backfill workflow ids
 * add theirs.
 *
 * A judge whose call was priced here (Workers AI's) carries its cost as
 * `$ai_input_cost_usd` and `$ai_output_cost_usd`, which ingest keeps as a
 * client's precalculated cost; any other judge's is worked out at ingest
 * from its model and tokens, as PostHog prices `$ai_evaluation`.
 */

import { createHash } from "node:crypto";
import type { EvaluationResult, GenerationEvent, StoredEvaluation } from "./types.ts";

/** The generation's properties an evaluation of it carries over: PostHog's `SOURCE_AI_PROPERTIES_TO_COPY`. */
export const SOURCE_AI_PROPERTIES_TO_COPY = ["$ai_prompt_name", "$ai_prompt_version"] as const;

/** The judge PostHog names where a result carries none: `DEFAULT_JUDGE_MODEL`. */
const DEFAULT_JUDGE_MODEL = "gpt-5-mini";

/** An instant as Python's `datetime.isoformat()` writes an aware UTC one: microseconds only where there are any. */
export function pythonIsoformat(ms: number): string {
	const at = new Date(ms).toISOString();
	const fraction = ms % 1000 === 0 ? "" : `.${at.slice(20, 23)}000`;
	return `${at.slice(0, 19)}${fraction}+00:00`;
}

/**
 * The properties every `$ai_evaluation` carries whatever it judged
 * (`build_evaluation_event_properties`): the evaluation, the result, and the
 * judge's model and tokens where a model was called. The caller adds what
 * links it to its unit.
 */
export function buildEvaluationEventProperties(
	evaluation: Pick<StoredEvaluation, "id" | "name"> &
		Partial<Pick<StoredEvaluation, "evaluation_type">>,
	result: EvaluationResult,
	startTime: number,
	backfillId?: string | null,
): Record<string, unknown> {
	const allowsNa = result.allows_na ?? false;
	const evaluationType = evaluation.evaluation_type ?? "llm_judge";
	const properties: Record<string, unknown> = {
		$ai_evaluation_id: evaluation.id,
		$ai_evaluation_name: evaluation.name,
		$ai_evaluation_type: "online",
		$ai_evaluation_runtime: evaluationType,
		$ai_evaluation_result_type: result.result_type,
		$ai_evaluation_start_time: pythonIsoformat(startTime),
		$ai_evaluation_reasoning: result.reasoning,
		$ai_evaluation_trigger: backfillId ? "backfill" : "live",
	};
	if (backfillId) properties.$ai_evaluation_backfill_id = backfillId;
	if (result.skipped) {
		properties.$ai_evaluation_skipped = true;
		properties.$ai_evaluation_skip_reason = result.skip_reason ?? null;
	}

	// Keyed on a model rather than on the skip: a skip that reached the
	// provider was billed, and one that never called it carries no model.
	if (evaluationType === "llm_judge" && result.model) {
		// Python's `dict.get(key, default)`: the default only where the key is absent, a null kept.
		const model = result.model ?? DEFAULT_JUDGE_MODEL;
		const provider = result.provider === undefined ? "openai" : result.provider;
		properties.$ai_model = model;
		properties.$ai_provider = provider;
		properties.$ai_input_tokens = result.input_tokens === undefined ? 0 : result.input_tokens;
		properties.$ai_output_tokens = result.output_tokens === undefined ? 0 : result.output_tokens;
		properties.$ai_evaluation_model = model;
		properties.$ai_evaluation_provider = provider;
		properties.$ai_evaluation_key_type =
			result.key_type ?? (result.is_byok ? "byok" : "workers_ai");
		properties.$ai_evaluation_key_id = result.key_id ?? null;
		if (result.probability !== undefined)
			properties.$ai_evaluation_probability = result.probability;
		if (result.input_cost_usd !== undefined || result.output_cost_usd !== undefined) {
			const input = result.input_cost_usd ?? 0;
			const output = result.output_cost_usd ?? 0;
			properties.$ai_input_cost_usd = input;
			properties.$ai_output_cost_usd = output;
			properties.$ai_total_cost_usd = input + output;
		}
	}

	if (result.result_type === "categorical") {
		properties.$ai_evaluation_allows_na = allowsNa;
		// Reading a JSON property turns [] into null, so applicability keeps an empty result apart.
		properties.$ai_evaluation_applicable = result.applicable ?? !(result.skipped ?? false);
		if (!result.skipped && (result.applicable ?? true) && result.categories !== undefined)
			properties.$ai_evaluation_categorical_result = result.categories;
	} else if (result.result_type === "numeric") {
		properties.$ai_evaluation_allows_na = allowsNa;
		if (allowsNa)
			properties.$ai_evaluation_applicable = result.applicable ?? !(result.skipped ?? false);
		if (!result.skipped && (result.applicable ?? true)) {
			if (result.score !== undefined) properties.$ai_evaluation_numeric_result = result.score;
			if (result.score_min !== undefined)
				properties.$ai_evaluation_numeric_result_min = result.score_min;
			if (result.score_max !== undefined)
				properties.$ai_evaluation_numeric_result_max = result.score_max;
		}
	} else if (result.result_type === "sentiment") {
		if (!result.skipped) {
			properties.$ai_sentiment_label = result.sentiment_label ?? null;
			properties.$ai_sentiment_score = result.sentiment_score ?? null;
			properties.$ai_sentiment_scores = result.sentiment_scores ?? null;
			properties.$ai_sentiment_messages = result.sentiment_messages ?? null;
			properties.$ai_sentiment_message_count = result.sentiment_message_count ?? null;
		}
	} else {
		properties.$ai_evaluation_allows_na = allowsNa;
		if (allowsNa) {
			const applicable = result.applicable ?? true;
			properties.$ai_evaluation_applicable = applicable;
			if (applicable) properties.$ai_evaluation_result = result.verdict ?? null;
		} else {
			properties.$ai_evaluation_result = result.verdict ?? null;
		}
	}
	return properties;
}

/** What links an evaluation of one generation to it (`emit_generation_evaluation_event`). */
export function generationLinkage(event: GenerationEvent): Record<string, unknown> {
	const source = event.properties;
	const linkage: Record<string, unknown> = {
		$ai_target_event_id: event.uuid,
		$ai_target_event_type: event.event,
		$ai_target_id: event.uuid,
		$ai_target_type: "generation_uuid",
		$ai_trace_id: source.$ai_trace_id ?? null,
		$session_id: source.$session_id ?? null,
	};
	for (const name of SOURCE_AI_PROPERTIES_TO_COPY) {
		if (source[name] !== undefined && source[name] !== null) linkage[name] = source[name];
	}
	return linkage;
}

/** RFC 4122's URL namespace, which PostHog's `uuid.NAMESPACE_URL` is. */
const NAMESPACE_URL = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";

/** A hex string's bytes. */
const bytesOf = (hex: string): Uint8Array =>
	Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

/** Python's `uuid.uuid5(namespace, name)`: SHA-1 of the namespace's bytes and the name's UTF-8. */
export function uuid5(namespace: string, name: string): string {
	const digest = createHash("sha1")
		.update(bytesOf(namespace.replaceAll("-", "")))
		.update(name, "utf8")
		.digest("hex");
	const byte = (at: number) => Number.parseInt(digest.slice(at * 2, at * 2 + 2), 16);
	const hex = (value: number) => value.toString(16).padStart(2, "0");
	// The version, 5, in the high nibble of byte 6; RFC 4122's variant in the high bits of byte 8.
	const bytes = [
		digest.slice(0, 12),
		hex((byte(6) & 0x0f) | 0x50),
		digest.slice(14, 16),
		hex((byte(8) & 0x3f) | 0x80),
		digest.slice(18, 32),
	].join("");
	return `${bytes.slice(0, 8)}-${bytes.slice(8, 12)}-${bytes.slice(12, 16)}-${bytes.slice(16, 20)}-${bytes.slice(20)}`;
}

export interface UnitRun {
	/** A one-off run's own id (`POST /v0/evaluation_runs`), so a second asks a second judgment. */
	runId?: string;
	/** A backfill that reruns units already judged, so its verdicts stand beside theirs. */
	rerunBackfillId?: string;
}

/**
 * The uuid of the `$ai_evaluation` a run of the evaluation over the unit
 * emits: one a unit, however many times a retry or a duplicate delivery
 * runs it; a one-off run's and a rerunning backfill's their own.
 */
export function evaluationEventUuid(
	evaluationId: string,
	unitId: string,
	run: UnitRun = {},
): string {
	let name = `plovent://ai-evaluation/${evaluationId}/${unitId}`;
	if (run.runId) name += `/run/${run.runId}`;
	else if (run.rerunBackfillId) name += `/backfill/${run.rerunBackfillId}`;
	return uuid5(NAMESPACE_URL, name);
}

/**
 * A backfilled verdict's time (`backfill_verdict_timestamp`): its unit's,
 * moved inside that second by a hash of the evaluation, backfill and unit,
 * so verdicts that would share a time do not, and a retry lands on the same
 * one. Kept to the millisecond, as ingest keeps it.
 */
export function backfillVerdictTimestamp(
	unitTimestamp: number,
	evaluationId: string,
	backfillId: string,
	unitId: string,
): number {
	const digest = createHash("sha256")
		.update(`${evaluationId}:${backfillId}:${unitId}`)
		.digest("hex");
	// The first eight bytes, big-endian, as Python's `int.from_bytes(digest[:8], "big")` reads them.
	const micros = BigInt(`0x${digest.slice(0, 16)}`) % 1_000_000n;
	return unitTimestamp + Math.floor(Number(micros) / 1000);
}

/** An `$ai_evaluation` as ingest takes it: what an SDK would send. */
export interface EvaluationEvent {
	event: "$ai_evaluation";
	uuid: string;
	distinct_id: string;
	/** ISO 8601. */
	timestamp: string;
	properties: Record<string, unknown>;
}

/**
 * The event an evaluation of one generation emits: the run's start as its
 * time, or for a backfill its generation's, spread inside that second.
 */
export function generationEvaluationEvent(
	evaluation: Pick<StoredEvaluation, "id" | "name" | "evaluation_type">,
	generation: GenerationEvent,
	result: EvaluationResult,
	startTime: number,
	run: UnitRun & { backfillId?: string } = {},
): EvaluationEvent {
	const properties = {
		...buildEvaluationEventProperties(evaluation, result, startTime, run.backfillId),
		...generationLinkage(generation),
	};
	const at = run.backfillId
		? backfillVerdictTimestamp(
				Date.parse(generation.timestamp),
				evaluation.id,
				run.backfillId,
				generation.uuid,
			)
		: startTime;
	return {
		event: "$ai_evaluation",
		uuid: evaluationEventUuid(evaluation.id, generation.uuid, run),
		distinct_id: generation.distinct_id,
		timestamp: new Date(at).toISOString(),
		properties,
	};
}
