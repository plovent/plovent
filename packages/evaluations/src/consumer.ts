/**
 * Running what ingest sampled (`dispatch.ts`), a queue batch at a time
 * (API.md §5.43), as PostHog's `RunEvaluationWorkflow` runs each match
 * (posthog/temporal/ai_observability/run_evaluation.py at 019dfc5109):
 *
 * - **A trace or session unit** is handed to the `EVALUATION_UNITS`
 *   Workflow, an instance per unit and evaluation, which settles it and then
 *   judges it whole; a second start of the same unit is skipped, PostHog's
 *   one run a unit.
 * - **A generation** is read again against the evaluation as it is now, in
 *   the definitions copy: one gone, turned off, or changed to another kind
 *   or target since it matched is dropped. A run that calls a model (a
 *   judge, sentiment) is admitted against the project's daily cap,
 *   `EVALUATION_DAILY_RUNS`; past it, the run is not made and the object
 *   counts it.
 * - **Each run** — the judge, Hog or sentiment — answers a result, or throws.
 *   A result is emitted as `$ai_evaluation`, ingested into the project as its
 *   SDKs would send it, its uuid derived from what was judged so a retried or
 *   duplicated run is counted once. A user's error (`errors.ts`) turns the
 *   evaluation off with its reason instead, marks its key, and, where this
 *   run is the one that turned it off, tells the project's internal
 *   destinations (`$ai_evaluation_auto_disabled`) where PostHog emails its
 *   members.
 * - **A throw** is tried again from the queue, PostHog's judge retry policy:
 *   three attempts in all, 10 s doubling to 60 s between them, or after a
 *   rate limit's `Retry-After`; a `NonRetryableRunError` is dropped at once,
 *   as PostHog's non-retryable `ApplicationError` fails its workflow.
 *
 * Six runs at once a project, as destinations' consumer runs six.
 */

import { AI_EVALUATION_AUTO_DISABLED, type InternalEvent } from "@plovent/destinations";
import { unitInstanceId } from "./dispatch.ts";
import {
	getEvaluationErrorSpec,
	isTerminalUserErrorResult,
	keyErrorMessage,
	statusReasonDetailForTerminalUserError,
} from "./errors.ts";
import { type EvaluationEvent, generationEvaluationEvent } from "./event.ts";
import { RetryableRateLimitError } from "./models/errors.ts";
import { NonRetryableRunError } from "./runerror.ts";
import type {
	EvaluationResult,
	EvaluationRunMessage,
	GenerationEvent,
	StoredEvaluation,
	StoredProviderKey,
	UnitParams,
} from "./types.ts";

/** A queue's message, as a consumer is handed it: Cloudflare's `Message`, what is used of it. */
export interface QueuedRun {
	readonly body: unknown;
	/** How many times it has been delivered, this one included: 1 the first time. */
	readonly attempts: number;
	ack(): void;
	retry(options?: { delaySeconds?: number }): void;
}

/** A document of the flags object, as the consumer reads and writes it. */
export interface EvaluationDocLike {
	id: string;
	updated_at: number;
	[field: string]: unknown;
}

/** What the consumer asks of the project's flags object (`@plovent/flags`' `FlagStore`). */
export interface EvaluationDocStore {
	admitEvaluationRuns(day: string, wanted: number, cap: number): Promise<{ admitted: number }>;
	evaluationDoc(
		kind: "evaluation" | "llm_provider_key",
		id: string,
	): Promise<EvaluationDocLike | null>;
	putEvaluationDoc(
		kind: "evaluation" | "llm_provider_key",
		doc: EvaluationDocLike,
		write?: { ifUpdatedAt?: number },
	): Promise<{ doc: EvaluationDocLike } | { refused: { status: number; detail: string } }>;
}

/** What the definitions copy carries of a project's evaluations (`@plovent/flags`' `ListedEvaluations`). */
export interface EvaluationDefinitions {
	evaluations: readonly EvaluationDocLike[];
	keys: readonly EvaluationDocLike[];
	config: EvaluationDocLike | null;
}

/** What a run reads of the project besides the evaluation and the generation. */
export interface RunContext {
	project: string;
	/** The project's provider keys, their configs sealed, from the definitions copy. */
	keys: readonly StoredProviderKey[];
	/** The project's active key: what a judge with no key of its own runs with. */
	activeKeyId: string | null;
	/** When the run started, epoch ms. */
	now: number;
	/** Says a key was used, which the consumer records once a batch. */
	keyUsed(keyId: string): void;
}

/**
 * How each kind of evaluation runs one generation: a result — a skip and a
 * user's error among them — or a throw the queue tries again.
 */
export interface EvaluationRunners {
	judge(
		evaluation: StoredEvaluation,
		event: GenerationEvent,
		context: RunContext,
	): Promise<EvaluationResult>;
	hog(evaluation: StoredEvaluation, event: GenerationEvent): Promise<EvaluationResult>;
	sentiment(evaluation: StoredEvaluation, event: GenerationEvent): Promise<EvaluationResult>;
}

export interface EvaluationConsumerDeps {
	/** The project's definitions copy, as ingest reads it; undefined where it has none. */
	definitions(project: string, now: number): Promise<EvaluationDefinitions | undefined>;
	/** The project's flags object: the daily cap, and what a user's error turns off. */
	store(project: string): EvaluationDocStore;
	/** Drops this location's definitions copies, after an evaluation was turned off. */
	forget?(project: string): Promise<void>;
	runners: EvaluationRunners;
	/** The judged runs a project may make a UTC day: `EVALUATION_DAILY_RUNS`. */
	dailyRuns: number;
	/** Generations too big to queue, put in R2 by ingest. */
	spilled?: { get(key: string): Promise<string | null>; delete(key: string): Promise<void> };
	/** Ingests what the runs emitted into the project, as its SDKs would send it. */
	capture(project: string, events: EvaluationEvent[]): Promise<void>;
	/** Tells the project's internal destinations an internal event happened. */
	internal?(project: string, event: InternalEvent): Promise<unknown>;
	/** Starts the Workflow instances that settle trace and session units; an id it has is skipped. */
	units?: { createBatch(batch: { id: string; params: UnitParams }[]): Promise<unknown> };
	/** Runs in flight at once a project. */
	concurrency?: number;
	now?: () => number;
}

/** The internal event a run that turned its evaluation off emits, where PostHog emails. */
export const EVALUATION_AUTO_DISABLED = AI_EVALUATION_AUTO_DISABLED;

/** PostHog's judge retry policy (`LLM_JUDGE_RETRY_POLICY`): three attempts, 10 s doubling to 60 s. */
export const RUN_ATTEMPTS = 3;
const FIRST_DELAY_S = 10;
const MOST_DELAY_S = 60;

/** The delay before the next attempt, after `attempts` deliveries. */
export const retryDelaySeconds = (attempts: number): number =>
	Math.min(FIRST_DELAY_S * 2 ** Math.max(0, attempts - 1), MOST_DELAY_S);

/**
 * A one-off run refused at the project's daily cap (`EVALUATION_DAILY_RUNS`):
 * the queue's runs past it are counted and dropped; a request is told.
 */
export class DailyCapReached extends Error {
	override name = "DailyCapReached";
	readonly cap: number;
	constructor(cap: number) {
		super(
			`The project has made its ${cap} judged runs for today (EVALUATION_DAILY_RUNS): try again after midnight UTC.`,
		);
		this.cap = cap;
	}
}

/** A UTC day, `YYYY-MM-DD`: what the daily cap counts by. */
export const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** Whether a run of the evaluation calls a model, which the daily cap counts. */
export const callsModel = (evaluation: Pick<StoredEvaluation, "evaluation_type">): boolean =>
	evaluation.evaluation_type === "llm_judge" || evaluation.evaluation_type === "sentiment";

/** Runs `work` over `items`, `limit` at a time. */
async function pool<T>(
	items: readonly T[],
	limit: number,
	work: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			for (let index = next++; index < items.length; index = next++) await work(items[index] as T);
		}),
	);
}

const isRunMessage = (body: unknown): body is EvaluationRunMessage =>
	typeof body === "object" &&
	body !== null &&
	(body as { kind?: unknown }).kind === "evaluation_run" &&
	typeof (body as { project?: unknown }).project === "string" &&
	typeof (body as { evaluation?: unknown }).evaluation === "string";

/** What a failed attempt does to its message: tried again after a while, or dropped after the last. */
function failed(message: QueuedRun, error: unknown): void {
	if (error instanceof NonRetryableRunError || message.attempts >= RUN_ATTEMPTS) {
		// Named, not dumped: a generation's text can be in a provider's message.
		console.error(
			"evaluation run dropped",
			error instanceof Error ? `${error.name}: ${error.message.slice(0, 200)}` : "error",
		);
		message.ack();
		return;
	}
	const delaySeconds =
		error instanceof RetryableRateLimitError && error.retryAfter !== null
			? Math.ceil(error.retryAfter)
			: retryDelaySeconds(message.attempts);
	message.retry({ delaySeconds });
}

/** A unit's Workflow parameters, from the message that matched it. */
function unitParams(run: EvaluationRunMessage): UnitParams | null {
	if (run.target === "generation" || !run.event || !run.trace_id || !run.settle) return null;
	const unit = run.target === "session" ? run.ai_session_id : run.trace_id;
	if (!unit) return null;
	return {
		project: run.project,
		evaluation: run.evaluation,
		target: run.target,
		unit,
		trace_id: run.trace_id,
		ai_session_id: run.ai_session_id,
		session_id: run.session_id,
		distinct_id: run.event.distinct_id,
		first_seen: Date.parse(run.event.timestamp),
		settle: run.settle,
		...(run.backfill_id ? { backfill_id: run.backfill_id } : {}),
		...(run.rerun_existing ? { rerun_existing: true } : {}),
	};
}

/**
 * A user's error, done (`handle_terminal_user_error_result`): the
 * evaluation turned off with its reason, the key's state moved, and the
 * project's internal destinations told where this run is the one that
 * turned it off. Whether it was.
 */
export async function applyTerminalError(
	evaluation: StoredEvaluation,
	result: EvaluationResult,
	store: EvaluationDocStore,
	deps: Pick<EvaluationConsumerDeps, "internal" | "forget">,
	project: string,
	now: number,
): Promise<boolean> {
	const skipReason = result.skip_reason ?? "terminal_user_error";
	// A model not found is the user's on their own key, and here on the deployment's own
	// Workers AI or AI Gateway too: no key is anyone else's to fix.
	const userOwned =
		(result.is_byok ?? false) ||
		result.key_type === "workers_ai" ||
		result.key_type === "ai_gateway";
	const spec = getEvaluationErrorSpec(skipReason, { isByok: userOwned });
	const statusReason = result.status_reason ?? null;
	let disabled = false;
	if (statusReason) {
		const detail = spec ? statusReasonDetailForTerminalUserError(spec, result.reasoning) : null;
		disabled = await disableEvaluation(store, evaluation.id, statusReason, detail, now);
	}
	if (result.key_id && result.provider_key_state) {
		await moveKeyState(store, result.key_id, result.provider_key_state, result.reasoning, now);
	}
	if (disabled) await deps.forget?.(project).catch(() => undefined);
	if (spec?.disables_evaluation && statusReason && disabled && deps.internal) {
		await deps
			.internal(project, {
				event: EVALUATION_AUTO_DISABLED,
				properties: {
					evaluation_id: evaluation.id,
					evaluation_name: evaluation.name,
					status_reason: statusReason,
					reason: spec.safe_message,
					disabled_at: new Date(now).toISOString(),
				},
			})
			.catch((error: unknown) => {
				console.error(
					"evaluation auto-disable not told",
					error instanceof Error ? error.message : "error",
				);
			});
	}
	return disabled;
}

/**
 * Turns an evaluation off with a reason (`disable_evaluation_activity`):
 * whether it was running, which only the first run to fail so can say. One
 * already in `error` and off keeps its new reason but turned nothing off.
 */
export async function disableEvaluation(
	store: EvaluationDocStore,
	id: string,
	reason: string,
	detail: string | null,
	now: number,
): Promise<boolean> {
	for (let tries = 0; tries < 3; tries++) {
		const kept = (await store.evaluationDoc("evaluation", id)) as
			| (StoredEvaluation & EvaluationDocLike)
			| null;
		if (!kept || kept.deleted) return false;
		if (kept.status === "error" && !kept.enabled) return false;
		const changed = {
			...kept,
			status: "error",
			enabled: false,
			status_reason: reason,
			status_reason_detail: detail,
			updated_at: Math.max(now, kept.updated_at + 1),
		};
		const written = await store.putEvaluationDoc("evaluation", changed, {
			ifUpdatedAt: kept.updated_at,
		});
		if ("doc" in written) return kept.enabled;
	}
	return false;
}

/** Moves a key's state after a run's failure with it (`update_key_state_activity`). */
async function moveKeyState(
	store: EvaluationDocStore,
	id: string,
	state: string,
	message: string,
	now: number,
): Promise<void> {
	for (let tries = 0; tries < 3; tries++) {
		const kept = await store.evaluationDoc("llm_provider_key", id);
		if (!kept) return;
		const written = await store.putEvaluationDoc(
			"llm_provider_key",
			{
				...kept,
				state,
				error_message: keyErrorMessage(message),
				updated_at: Math.max(now, kept.updated_at + 1),
			},
			{ ifUpdatedAt: kept.updated_at },
		);
		if ("doc" in written) return;
	}
}

/** Records when keys were last used: once a batch each, where PostHog writes it every run. */
export async function markKeysUsed(
	store: EvaluationDocStore,
	ids: ReadonlySet<string>,
	now: number,
): Promise<void> {
	for (const id of ids) {
		const kept = await store.evaluationDoc("llm_provider_key", id);
		if (!kept) continue;
		await store
			.putEvaluationDoc(
				"llm_provider_key",
				{ ...kept, last_used_at: now, updated_at: Math.max(now, kept.updated_at + 1) },
				{ ifUpdatedAt: kept.updated_at },
			)
			.catch(() => undefined);
	}
}

/** What one generation's run made: an event to ingest, or nothing. */
export type RunOutcome =
	| { kind: "emit"; event: EvaluationEvent }
	| { kind: "terminal"; disabled: boolean }
	| { kind: "none" };

/**
 * One generation run as the consumer runs it, and as a one-off run is
 * (`POST /v0/evaluation_runs`): the evaluation's runner, then the event, or
 * the user's error applied. Throws what the queue should try again.
 */
export async function runGeneration(
	evaluation: StoredEvaluation,
	event: GenerationEvent,
	run: Pick<EvaluationRunMessage, "backfill_id" | "rerun_existing" | "run_id">,
	context: RunContext,
	deps: Pick<EvaluationConsumerDeps, "runners" | "internal" | "forget" | "store">,
): Promise<RunOutcome> {
	let result: EvaluationResult;
	switch (evaluation.evaluation_type) {
		case "llm_judge":
			result = await deps.runners.judge(evaluation, event, context);
			break;
		case "hog":
			result = await deps.runners.hog(evaluation, event);
			break;
		case "sentiment":
			result = await deps.runners.sentiment(evaluation, event);
			break;
		default:
			throw new NonRetryableRunError(
				`Unsupported evaluation type: ${String(evaluation.evaluation_type)}`,
			);
	}
	if (isTerminalUserErrorResult(result)) {
		const disabled = await applyTerminalError(
			evaluation,
			result,
			deps.store(context.project),
			deps,
			context.project,
			context.now,
		);
		return { kind: "terminal", disabled };
	}
	return {
		kind: "emit",
		event: generationEvaluationEvent(evaluation, event, result, context.now, {
			...(run.backfill_id ? { backfillId: run.backfill_id } : {}),
			...(run.backfill_id && run.rerun_existing ? { rerunBackfillId: run.backfill_id } : {}),
			...(run.run_id ? { runId: run.run_id } : {}),
		}),
	};
}

/** The generation a message carries, or reads back from R2; null where it cannot be read. */
async function generationOf(
	run: EvaluationRunMessage,
	deps: Pick<EvaluationConsumerDeps, "spilled">,
): Promise<GenerationEvent | null> {
	if (run.event && !run.spilled) return run.event;
	if (!run.spilled || !deps.spilled) return run.event ?? null;
	const kept = await deps.spilled.get(run.spilled);
	return kept ? (JSON.parse(kept) as GenerationEvent) : null;
}

interface Admitted {
	message: QueuedRun;
	run: EvaluationRunMessage;
	evaluation: StoredEvaluation;
}

/** One project's messages: units started, generations admitted, run, emitted, then acknowledged. */
async function consumeProject(
	project: string,
	messages: readonly { message: QueuedRun; run: EvaluationRunMessage }[],
	deps: EvaluationConsumerDeps,
): Promise<void> {
	const now = (deps.now ?? Date.now)();
	const definitions = await deps.definitions(project, now);
	const running = new Map(
		(definitions?.evaluations ?? []).map((doc) => [doc.id, doc as unknown as StoredEvaluation]),
	);
	const current = (run: EvaluationRunMessage) => {
		const evaluation = running.get(run.evaluation);
		// Gone, off, or changed to another kind of unit since it matched: nothing to run.
		if (!evaluation || !evaluation.enabled || evaluation.deleted) return null;
		if (evaluation.target !== run.target) return null;
		return evaluation;
	};

	// Trace and session units: a Workflow instance each, which settles the unit first.
	const units: { message: QueuedRun; id: string; params: UnitParams }[] = [];
	const generations: Admitted[] = [];
	for (const { message, run } of messages) {
		const evaluation = current(run);
		if (!evaluation) {
			message.ack();
			continue;
		}
		if (run.target === "generation") {
			generations.push({ message, run, evaluation });
			continue;
		}
		const params = unitParams(run);
		if (!params || !deps.units) {
			message.ack();
			continue;
		}
		units.push({ message, id: unitInstanceId(run.evaluation, run.target, params.unit), params });
	}
	if (units.length > 0 && deps.units) {
		const unique = new Map(units.map((unit) => [unit.id, unit]));
		const batch = [...unique.values()].map(({ id, params }) => ({ id, params }));
		try {
			for (let at = 0; at < batch.length; at += 100)
				await deps.units.createBatch(batch.slice(at, at + 100));
			for (const unit of units) unit.message.ack();
		} catch (error) {
			for (const unit of units) failed(unit.message, error);
		}
	}
	if (generations.length === 0) return;

	// The daily cap, on the runs that call a model.
	const store = deps.store(project);
	const judged = generations.filter(({ evaluation }) => callsModel(evaluation));
	let allowed = judged.length;
	if (judged.length > 0) {
		allowed = (await store.admitEvaluationRuns(utcDay(now), judged.length, deps.dailyRuns))
			.admitted;
	}
	const runs: Admitted[] = [];
	for (const item of generations) {
		if (callsModel(item.evaluation)) {
			if (allowed <= 0) {
				// Past the cap: not run, not tried again; the object counted it.
				item.message.ack();
				continue;
			}
			allowed--;
		}
		runs.push(item);
	}

	const keys = (definitions?.keys ?? []) as unknown as StoredProviderKey[];
	const activeKeyId =
		(definitions?.config?.active_provider_key_id as string | null | undefined) ?? null;
	const used = new Set<string>();
	const emitted: { message: QueuedRun; event: EvaluationEvent }[] = [];
	const done: QueuedRun[] = [];
	const spills: string[] = [];
	await pool(runs, deps.concurrency ?? 6, async ({ message, run, evaluation }) => {
		try {
			const event = await generationOf(run, deps);
			if (!event) throw new NonRetryableRunError("Generation not found", "generation_not_found");
			if (run.spilled) spills.push(run.spilled);
			const outcome = await runGeneration(
				evaluation,
				event,
				run,
				{
					project,
					keys,
					activeKeyId,
					now: (deps.now ?? Date.now)(),
					keyUsed: (id) => used.add(id),
				},
				deps,
			);
			if (outcome.kind === "emit") emitted.push({ message, event: outcome.event });
			else done.push(message);
		} catch (error) {
			failed(message, error);
		}
	});

	if (emitted.length > 0) {
		try {
			await deps.capture(
				project,
				emitted.map(({ event }) => event),
			);
			for (const { message } of emitted) message.ack();
		} catch (error) {
			// The runs are done; their events did not land. Tried again: the uuids count each once.
			for (const { message } of emitted) failed(message, error);
		}
	}
	for (const message of done) message.ack();
	if (used.size > 0) await markKeysUsed(store, used, now).catch(() => undefined);
	for (const key of spills) await deps.spilled?.delete(key).catch(() => undefined);
}

/**
 * A message that is settled once: what is acknowledged is not tried again
 * by a later failure of the batch around it, nor the other way round.
 */
function settleOnce(message: QueuedRun): QueuedRun {
	let settled = false;
	return {
		body: message.body,
		attempts: message.attempts,
		ack() {
			if (settled) return;
			settled = true;
			message.ack();
		},
		retry(options) {
			if (settled) return;
			settled = true;
			message.retry(options);
		},
	};
}

/** A batch from `EVALUATIONS_QUEUE`, by project; each message acknowledged or tried again on its own. */
export async function consumeEvaluations(
	delivered: readonly QueuedRun[],
	deps: EvaluationConsumerDeps,
): Promise<void> {
	const messages = delivered.map(settleOnce);
	const byProject = new Map<string, { message: QueuedRun; run: EvaluationRunMessage }[]>();
	for (const message of messages) {
		if (!isRunMessage(message.body)) {
			// Not ours to read: dropped rather than tried again forever.
			message.ack();
			continue;
		}
		const run = message.body;
		byProject.set(run.project, [...(byProject.get(run.project) ?? []), { message, run }]);
	}
	await Promise.all(
		[...byProject].map(async ([project, batch]) => {
			try {
				await consumeProject(project, batch, deps);
			} catch (error) {
				// The project's definitions or object could not be read: every message tried again.
				for (const { message } of batch) failed(message, error);
			}
		}),
	);
}
