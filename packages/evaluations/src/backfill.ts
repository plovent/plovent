/**
 * An AI evaluation's backfill (API.md §5.43): the evaluation rerun over a
 * window of the last 30 days, the units ingest would have sampled found by
 * SQL instead, newest first a page a minute — PostHog's
 * `EvaluationBackfillWorkflow` and its activities
 * (posthog/temporal/ai_observability/evaluation_backfill.py at 019dfc5109)
 * and its row (products/ai_observability/backend/models/evaluation_backfill.py),
 * as plovent's `EVALUATION_BACKFILLS` Workflow over a document of the
 * project's flags object.
 *
 * The document is the walk's whole state, as PostHog's row is: each tick
 * reads it, finds the page below its cursor, starts a run for each unit,
 * and writes the cursor and the counts back, matching the cursor it started
 * from so a retried tick never counts twice; so a replayed or restarted
 * instance carries on from where the last tick stopped. A generation's run
 * is a message on `EVALUATIONS_QUEUE` (`dispatch.ts`'s), the generation in
 * it as the SDK sent it; a trace's or session's is an `EVALUATION_UNITS`
 * instance (`units.ts`) anchored at the unit's first generation, which reads
 * it settled, without waiting.
 *
 * Where plovent differs by design:
 * - **One step a tick**, where PostHog runs an activity for each phase and
 *   continues as new after each: a tick's step finds, starts and advances,
 *   so an instance's 10,000 steps hold a long walk, its sleeps costing none.
 *   An instance at its budget stops the backfill, counted, as one that keeps
 *   failing is stopped; another backfill takes up the rest.
 * - **A generation already run is not seen**: its run is a queue message,
 *   which no id refuses, so a backfill that does not rerun units counts it
 *   dispatched; the verdict's uuid (`event.ts`) is the live run's, so it is
 *   counted once. A unit's instance id is the live one's, so a unit the live
 *   path holds is skipped, as PostHog's child workflow id makes it.
 * - **Starts fail one at a time**: a batch the queue or Workflows refuses is
 *   sent again a run at a time, so only the runs that fail are counted
 *   failed, as PostHog counts each child that would not start.
 * - **The daily cap** (`EVALUATION_DAILY_RUNS`, decision 9), where PostHog has
 *   none: a judge's or sentiment's runs past it would be dropped, so a page
 *   is held to what is left of the day, and with none left the walk waits
 *   for the next UTC day.
 * - **No telemetry**: PostHog's "backfill finished" analytics event, and its
 *   stop reason, are not built.
 */

import { createHash } from "node:crypto";
import type { EvaluationDoc, EvaluationDocWritten, FlagStore } from "@plovent/flags";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import { INGESTION_LAG_MARGIN_SECONDS, resolveSettlePlan } from "./aggregate.ts";
import { callsModel, utcDay } from "./consumer.ts";
import {
	extractEvaluationContext,
	queueableRuns,
	resolveSettleConfig,
	sendRuns,
	unitInstanceId,
} from "./dispatch.ts";
import { evaluationEventUuid } from "./event.ts";
import {
	EVALUATION_TYPES,
	type EvaluationRunMessage,
	type EvaluationTarget,
	type EvaluationType,
	type GenerationEvent,
	type StoredEvaluation,
	type UnitParams,
} from "./types.ts";

/** PostHog's `EvaluationBackfillStatus`: running while it walks, then completed or cancelled. */
export const EVALUATION_BACKFILL_STATUSES = ["running", "completed", "cancelled"] as const;
export type EvaluationBackfillStatus = (typeof EVALUATION_BACKFILL_STATUSES)[number];

/** One condition set as it was frozen onto the backfill: no id, no compiled bytecode. */
export interface BackfillCondition {
	/** PostHog property filters, read as a question's when the backfill reads its units. */
	properties: unknown[];
	/** 0 to 100. */
	rollout_percentage: number;
}

/**
 * A backfill as the project's flags object keeps it (`evaluation_backfill`),
 * PostHog's `EvaluationBackfill`: its window, what it froze at creation, the
 * walk's keyset cursor, and its counts. Times are epoch ms.
 */
export interface StoredEvaluationBackfill {
	id: string;
	/** The evaluation it reruns. */
	evaluation_id: string;
	/** Inclusive, by unit time. */
	window_start: number;
	/** Exclusive; clamped at creation. */
	window_end: number;
	status: EvaluationBackfillStatus;
	/** The evaluation's target, frozen at creation. */
	target: EvaluationTarget;
	/** The condition sets, frozen at creation. */
	conditions: BackfillCondition[];
	/** Whether units the evaluation already judged are judged again. */
	rerun_existing: boolean;
	/** The last unit the walk examined, newest first by time then id; null before the first page. */
	cursor_timestamp: number | null;
	cursor_unit_id: string;
	/** Units matched at creation; units that land in the window later can take the run past it. */
	total_count: number;
	/** Units it started a run for. */
	dispatched_count: number;
	/** Units the live path already had, so nothing was started. */
	skipped_count: number;
	/** Units whose run would not start: they have no result, and count toward `remaining_count`. */
	failed_count: number;
	/** Units still without a result when the walk ended, counted then; null where nothing counted. */
	remaining_count: number | null;
	created_by: string | null;
	created_at: number;
	updated_at: number;
	/** When it became completed or cancelled; null while it runs. */
	finished_at: number | null;
}

/** Between ticks (`BACKFILL_TICK_INTERVAL`): a minute. */
export const BACKFILL_TICK_INTERVAL_MS = 60_000;
/** A tick's page, unless the deployment says (`LLMA_EVAL_BACKFILL_BATCH_SIZE`). */
export const DEFAULT_BACKFILL_BATCH_SIZE = 500;
/** What any page is held to (`MIN_BACKFILL_BATCH_SIZE`, `MAX_BACKFILL_BATCH_SIZE`). */
export const MIN_BACKFILL_BATCH_SIZE = 1;
export const MAX_BACKFILL_BATCH_SIZE = 1000;
/** Ticks in a row that may fail before the backfill is stopped (`BACKFILL_MAX_CONSECUTIVE_FAILURES`). */
export const BACKFILL_MAX_CONSECUTIVE_FAILURES = 5;
/** Ticks one instance takes, a step each, leaving room in its 10,000 for the steps that end it. */
export const BACKFILL_MAX_TICKS = 9_900;

/**
 * How long after its first event a unit is still graded by the live path
 * (`settle_horizon`), ms: none for a generation, complete when it lands; for a
 * trace or session its settle plan's maximum age and the ingestion margin,
 * up to 7 days for a session. It bounds the window a backfill may cover, and
 * how far past it a live verdict for one of its units can still be stamped.
 */
export function settleHorizonMs(
	target: EvaluationTarget,
	settle: Readonly<Record<string, unknown>> | null | undefined,
): number {
	if (target === "generation") return 0;
	const plan = resolveSettlePlan(settle, target);
	return (plan.max_age_seconds + INGESTION_LAG_MARGIN_SECONDS) * 1000;
}

/** The backfill's `EVALUATION_BACKFILLS` instance (`backfill_workflow_id`). */
export const backfillInstanceId = (backfillId: string): string => `backfill-${backfillId}`;

/** Workflows' instance ids, as `dispatch.ts`'s `unitInstanceId` keeps to them. */
const INSTANCE_ID_LENGTH = 100;
const INSTANCE_ID_CHARACTERS = /^[a-zA-Z0-9_-]*$/;

/**
 * The instance of a unit a rerunning backfill judges again: its own, as
 * PostHog's `-backfill-{id}` suffix gives its child a fresh id on purpose, so
 * the live path's once-a-unit does not refuse it. The backfill names its
 * evaluation, so the id is the backfill's; a unit id an instance id cannot
 * hold, or one that would make it longer than 100 characters, is its md5.
 */
export function rerunUnitInstanceId(
	backfillId: string,
	target: Exclude<EvaluationTarget, "generation">,
	unitId: string,
): string {
	const id = `backfill-${backfillId}-${target}-${unitId}`;
	if (INSTANCE_ID_CHARACTERS.test(unitId) && id.length <= INSTANCE_ID_LENGTH) return id;
	return `backfill-${backfillId}-${target}-${createHash("md5").update(unitId).digest("hex")}`;
}

/**
 * What a unit's run is known by (`child_workflow_name_and_id`): a
 * generation's, the uuid of the verdict its queued run emits; a trace's or
 * session's, its instance. Each is the live path's, so a unit judged live is
 * counted once, unless the backfill reruns units, when each is its own.
 */
export function backfillChild(child: {
	evaluationId: string;
	target: EvaluationTarget;
	unitId: string;
	backfillId: string;
	rerunExisting: boolean;
}): { kind: "run"; uuid: string } | { kind: "unit"; id: string } {
	const { evaluationId, target, unitId, backfillId, rerunExisting } = child;
	if (target === "generation") {
		return {
			kind: "run",
			uuid: evaluationEventUuid(
				evaluationId,
				unitId,
				rerunExisting ? { rerunBackfillId: backfillId } : {},
			),
		};
	}
	return {
		kind: "unit",
		id: rerunExisting
			? rerunUnitInstanceId(backfillId, target, unitId)
			: unitInstanceId(evaluationId, target, unitId),
	};
}

// ---- The document -------------------------------------------------------------------------

/** What a backfill asks of the project's flags object (`@plovent/flags`' `FlagStore`). */
export type BackfillStore = Pick<
	FlagStore,
	"evaluationDoc" | "putEvaluationDoc" | "admitEvaluationRuns"
>;

/**
 * The key a running backfill holds among the project's backfills: one an
 * evaluation, as PostHog's `aio_eval_backfill_one_active_per_evaluation`
 * constraint keeps one. A finished backfill holds none.
 */
export const runningBackfillKey = (evaluationId: string): string => `running:${evaluationId}`;

/** A backfill by id; null where there is none. */
export async function readBackfill(
	store: Pick<FlagStore, "evaluationDoc">,
	id: string,
): Promise<StoredEvaluationBackfill | null> {
	const doc = await store.evaluationDoc("evaluation_backfill", id);
	return doc ? (doc as unknown as StoredEvaluationBackfill) : null;
}

/**
 * Keeps a backfill, its unique key as its status says: refused (409) where
 * `ifUpdatedAt` is given and the one kept changed after it, or where another
 * backfill of the evaluation is running.
 */
export function putBackfill(
	store: Pick<FlagStore, "putEvaluationDoc">,
	backfill: StoredEvaluationBackfill,
	ifUpdatedAt?: number,
): Promise<EvaluationDocWritten> {
	return store.putEvaluationDoc("evaluation_backfill", backfill as unknown as EvaluationDoc, {
		...(ifUpdatedAt === undefined ? {} : { ifUpdatedAt }),
		unique: backfill.status === "running" ? runningBackfillKey(backfill.evaluation_id) : null,
	});
}

/**
 * A change to a backfill as it is kept now: `edit` says what it becomes, or
 * null for no change; written only if nothing changed it since it was read,
 * and read again where something did. The backfill as written, or null.
 */
async function changeBackfill(
	store: Pick<FlagStore, "evaluationDoc" | "putEvaluationDoc">,
	id: string,
	now: number,
	edit: (kept: StoredEvaluationBackfill) => StoredEvaluationBackfill | null,
): Promise<StoredEvaluationBackfill | null> {
	for (let tries = 0; tries < 5; tries++) {
		const kept = await readBackfill(store, id);
		if (!kept) return null;
		const changed = edit(kept);
		if (!changed) return null;
		const next = { ...changed, updated_at: Math.max(now, kept.updated_at + 1) };
		const written = await putBackfill(store, next, kept.updated_at);
		if ("doc" in written) return next;
	}
	throw new Error("the backfill kept changing as it was written");
}

/**
 * Moves a running backfill to cancelled (`cancel_backfill`): whether it was
 * running, which only the cancel that stopped it can say.
 */
export async function cancelBackfill(
	store: Pick<FlagStore, "evaluationDoc" | "putEvaluationDoc">,
	id: string,
	now: number,
): Promise<boolean> {
	const changed = await changeBackfill(store, id, now, (kept) =>
		kept.status === "running" ? { ...kept, status: "cancelled", finished_at: now } : null,
	);
	return changed !== null;
}

// ---- What a tick reads, and runs ------------------------------------------------------------

/** One unit of a page (`BackfillCandidate`). */
export interface BackfillCandidate {
	unit_id: string;
	/** Its first matching generation's time, epoch ms. */
	unit_timestamp: number;
	distinct_id: string;
	/** Its first generation's `$session_id`, where it carried one small enough. */
	session_id: string | null;
	/** Its first generation's `$ai_trace_id`, where it carried one small enough. */
	trace_id: string | null;
}

/** A page of units and where the walk goes next (`CandidatePage`). */
export interface CandidatePage {
	candidates: BackfillCandidate[];
	next_cursor_timestamp: number | null;
	next_cursor_unit_id: string;
	exhausted: boolean;
}

/**
 * What a window holds (`BackfillScope`): `to_evaluate`, what a backfill would
 * run, and `already_judged`, the units with a result, reported either way.
 */
export interface BackfillScope {
	to_evaluate: number;
	already_judged: number;
}

/** What a backfill's reads are of. */
export interface BackfillRead {
	evaluation_id: string;
	target: EvaluationTarget;
	/** `settleHorizonMs` of the evaluation as it is now. */
	settle_horizon_ms: number;
	conditions: readonly BackfillCondition[];
	window_start: number;
	window_end: number;
	rerun_existing: boolean;
}

/**
 * The project's events, as a backfill reads them: the API's
 * `backfillReads`, priced as its questions are.
 */
export interface BackfillReads {
	/** A page below the cursor (`fetch_backfill_candidates`). */
	candidates(
		read: BackfillRead & { cursor_timestamp: number | null; cursor_unit_id: string; limit: number },
	): Promise<CandidatePage>;
	/** The window counted (`count_backfill_candidates`). */
	count(read: BackfillRead): Promise<BackfillScope>;
	/** A page's generations as the SDK sent them, by uuid: what a generation's run judges. */
	generations(units: readonly BackfillCandidate[]): Promise<GenerationEvent[]>;
}

/** What the backfill's Workflow needs of its deployment and project. */
export interface EvaluationBackfillDeps {
	/** The project's flags object: the backfill, its evaluation, and the daily cap's count. */
	store: BackfillStore;
	reads: BackfillReads;
	/** Where a generation's run goes: `EVALUATIONS_QUEUE`. */
	send: (messages: EvaluationRunMessage[]) => Promise<void>;
	/** Where a run too big to queue puts its generation, in R2; without it, the run fails. */
	spill?: (key: string, body: string) => Promise<void>;
	/**
	 * Starts trace and session units' `EVALUATION_UNITS` instances, a hundred
	 * at most: the ids of those it created, an id that exists already skipped,
	 * as Workflows' `createBatch` answers.
	 */
	createUnits: (batch: { id: string; params: UnitParams }[]) => Promise<readonly string[]>;
	/** The judged runs a project may make a UTC day (`EVALUATION_DAILY_RUNS`); without it, a page is not held back. */
	dailyRuns?: number;
	/** A tick's page (`LLMA_EVAL_BACKFILL_BATCH_SIZE`): 500 unless set, held to 1 to 1,000. */
	batchSize?: number;
	now: () => number;
}

/** What the Workflow is started with. */
export interface EvaluationBackfillParams {
	project: string;
	evaluation: string;
	backfill: string;
}

/** What a tick does next (`PrepareTickOutput`). */
export type PrepareTick =
	| { action: "finished" }
	| {
			action: "dispatch";
			evaluation_id: string;
			/** The backfill's, not the evaluation's: an edit mid-run changes nothing already walked. */
			target: EvaluationTarget;
			evaluation_type: EvaluationType;
			/** The evaluation's `target_config` as it is now. */
			settle: Record<string, unknown>;
			rerun_existing: boolean;
			batch_size: number;
	  };

/** A page found, and the cursor it was found from (`FindCandidatesOutput`). */
export interface FoundCandidates extends CandidatePage {
	started_from_cursor_timestamp: number | null;
	started_from_cursor_unit_id: string;
}

/** A page's counts and where the cursor goes (`AdvanceCursorInputs`). */
export interface AdvanceCursor {
	expected_cursor_timestamp: number | null;
	expected_cursor_unit_id: string;
	new_cursor_timestamp: number | null;
	new_cursor_unit_id: string;
	dispatched_delta: number;
	skipped_delta: number;
	failed_delta: number;
	exhausted: boolean;
}

const readEvaluation = async (
	store: Pick<FlagStore, "evaluationDoc">,
	id: string,
): Promise<StoredEvaluation | null> => {
	const doc = await store.evaluationDoc("evaluation", id);
	return doc ? (doc as unknown as StoredEvaluation) : null;
};

/** A deployment's page size held to what any page may be. */
const batchSizeOf = (configured: number | undefined): number =>
	Math.max(
		MIN_BACKFILL_BATCH_SIZE,
		Math.min(Math.trunc(configured ?? DEFAULT_BACKFILL_BATCH_SIZE), MAX_BACKFILL_BATCH_SIZE),
	);

/**
 * What the tick does (`_prepare_backfill_tick`): nothing for a backfill gone
 * or finished; and for one whose evaluation can no longer run — deleted,
 * turned off, of a type nothing runs — it ends the backfill, since nothing
 * would tell the walk the evaluation came back.
 */
export async function prepareBackfillTick(
	deps: Pick<EvaluationBackfillDeps, "store" | "now" | "batchSize">,
	backfillId: string,
): Promise<PrepareTick> {
	const row = await readBackfill(deps.store, backfillId);
	if (!row || row.status !== "running") return { action: "finished" };
	const evaluation = await readEvaluation(deps.store, row.evaluation_id);
	if (
		!evaluation ||
		evaluation.deleted ||
		!evaluation.enabled ||
		!(EVALUATION_TYPES as readonly string[]).includes(evaluation.evaluation_type)
	) {
		await cancelBackfill(deps.store, backfillId, deps.now());
		return { action: "finished" };
	}
	return {
		action: "dispatch",
		evaluation_id: row.evaluation_id,
		target: row.target,
		evaluation_type: evaluation.evaluation_type,
		settle: evaluation.target_config ?? {},
		rerun_existing: row.rerun_existing,
		batch_size: batchSizeOf(deps.batchSize),
	};
}

/** The page below the backfill's cursor (`_find_backfill_candidates`), and that cursor. */
export async function findBackfillCandidates(
	deps: Pick<EvaluationBackfillDeps, "store" | "reads">,
	backfillId: string,
	limit: number,
): Promise<FoundCandidates> {
	const row = await readBackfill(deps.store, backfillId);
	if (!row) throw new Error(`backfill ${backfillId} not found`);
	const evaluation = await readEvaluation(deps.store, row.evaluation_id);
	const page = await deps.reads.candidates({
		evaluation_id: row.evaluation_id,
		target: row.target,
		settle_horizon_ms: settleHorizonMs(row.target, evaluation?.target_config),
		conditions: row.conditions,
		window_start: row.window_start,
		window_end: row.window_end,
		rerun_existing: row.rerun_existing,
		cursor_timestamp: row.cursor_timestamp,
		cursor_unit_id: row.cursor_unit_id,
		limit,
	});
	return {
		candidates: page.candidates,
		next_cursor_timestamp: page.next_cursor_timestamp,
		next_cursor_unit_id: page.next_cursor_unit_id,
		exhausted: page.exhausted,
		started_from_cursor_timestamp: row.cursor_timestamp,
		started_from_cursor_unit_id: row.cursor_unit_id,
	};
}

/** What starting a page's runs came to. */
export interface StartedUnits {
	dispatched: number;
	skipped: number;
	failed: number;
}

/**
 * Runs sent in the queue's batches; a batch refused is sent again a run at a
 * time, so one that will not go fails alone. How many went.
 */
async function sendEach(
	messages: readonly EvaluationRunMessage[],
	send: EvaluationBackfillDeps["send"],
): Promise<number> {
	const sent = new Set<EvaluationRunMessage>();
	try {
		await sendRuns(messages, async (batch) => {
			await send(batch);
			for (const message of batch) sent.add(message);
		});
		return messages.length;
	} catch {
		for (const message of messages) {
			if (sent.has(message)) continue;
			try {
				await send([message]);
				sent.add(message);
			} catch (error) {
				console.warn("a backfill's run was not queued", {
					evaluation: message.evaluation,
					event: message.event?.uuid ?? null,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return sent.size;
	}
}

/**
 * Units' instances started a hundred at a time; a batch refused is started
 * again a unit at a time, so one that will not start fails alone. How many
 * were created, and how many failed: the rest existed already.
 */
async function createEach(
	units: readonly { id: string; params: UnitParams }[],
	createUnits: EvaluationBackfillDeps["createUnits"],
): Promise<{ created: number; failed: number }> {
	let created = 0;
	let failed = 0;
	for (let at = 0; at < units.length; at += 100) {
		const batch = units.slice(at, at + 100);
		try {
			const made = new Set(await createUnits(batch));
			created += batch.filter((unit) => made.has(unit.id)).length;
		} catch {
			for (const unit of batch) {
				try {
					if ((await createUnits([unit])).includes(unit.id)) created++;
				} catch (error) {
					failed++;
					console.warn("a backfill's unit was not started", {
						evaluation: unit.params.evaluation,
						instance: unit.id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
	}
	return { created, failed };
}

/**
 * A trace's or session's run, PostHog's `RunAggregateEvaluationInputs`: the
 * unit in the field its target reads, and anchored at its first generation,
 * so the instance reads it settled rather than waiting.
 */
function unitParamsOf(
	params: EvaluationBackfillParams,
	tick: Extract<PrepareTick, { action: "dispatch" }>,
	candidate: BackfillCandidate,
): UnitParams {
	const target = tick.target === "session" ? "session" : "trace";
	return {
		project: params.project,
		evaluation: tick.evaluation_id,
		target,
		unit: candidate.unit_id,
		trace_id: target === "trace" ? candidate.unit_id : "",
		ai_session_id: target === "session" ? candidate.unit_id : null,
		session_id: candidate.session_id,
		distinct_id: candidate.distinct_id,
		first_seen: candidate.unit_timestamp,
		settle: resolveSettleConfig(tick.settle, target),
		backfill_id: params.backfill,
		...(tick.rerun_existing ? { rerun_existing: true } : {}),
		anchor: candidate.unit_timestamp,
	};
}

/**
 * A run started for each unit of the page (PostHog's `_start_child`, once a
 * unit): a generation's queued with the generation, read back as the SDK
 * sent it; a trace's or session's instance created. Counted dispatched, or
 * skipped where the live path's instance exists, or failed where it would
 * not start.
 */
export async function startBackfillUnits(
	deps: Pick<EvaluationBackfillDeps, "reads" | "send" | "spill" | "createUnits">,
	params: EvaluationBackfillParams,
	tick: Extract<PrepareTick, { action: "dispatch" }>,
	candidates: readonly BackfillCandidate[],
): Promise<StartedUnits> {
	if (candidates.length === 0) return { dispatched: 0, skipped: 0, failed: 0 };
	if (tick.target === "generation") {
		const generations = new Map(
			(await deps.reads.generations(candidates)).map((generation) => [generation.uuid, generation]),
		);
		const messages: EvaluationRunMessage[] = [];
		let failed = 0;
		for (const candidate of candidates) {
			const generation = generations.get(candidate.unit_id);
			if (!generation) {
				// Found by the page and gone on the read back: nothing to judge.
				failed++;
				continue;
			}
			const ids = extractEvaluationContext(generation.properties);
			messages.push({
				kind: "evaluation_run",
				project: params.project,
				evaluation: tick.evaluation_id,
				target: "generation",
				event: generation,
				trace_id: ids.traceId,
				ai_session_id: ids.aiSessionId,
				session_id: ids.sessionId,
				// A frozen set has no id, as PostHog's has none.
				condition_id: "",
				backfill_id: params.backfill,
				...(tick.rerun_existing ? { rerun_existing: true } : {}),
			});
		}
		const queueable = await queueableRuns(params.project, messages, deps.spill);
		failed += messages.length - queueable.length;
		const sent = await sendEach(queueable, deps.send);
		failed += queueable.length - sent;
		return { dispatched: sent, skipped: 0, failed };
	}
	const target = tick.target === "session" ? "session" : "trace";
	const units = candidates.map((candidate) => ({
		id: unitInstanceOf(tick, params, target, candidate.unit_id),
		params: unitParamsOf(params, tick, candidate),
	}));
	const { created, failed } = await createEach(units, deps.createUnits);
	return { dispatched: created, skipped: units.length - created - failed, failed };
}

/** A unit's instance id: the live path's, or the backfill's own where it reruns units. */
function unitInstanceOf(
	tick: Extract<PrepareTick, { action: "dispatch" }>,
	params: EvaluationBackfillParams,
	target: "trace" | "session",
	unitId: string,
): string {
	const child = backfillChild({
		evaluationId: tick.evaluation_id,
		target,
		unitId,
		backfillId: params.backfill,
		rerunExisting: tick.rerun_existing,
	});
	return child.kind === "unit" ? child.id : unitId;
}

/**
 * The page's counts added and the cursor moved (`_advance_backfill_cursor`),
 * completed where the window is spent; only from the cursor the page was
 * found from, so a retried tick that already advanced changes nothing, and
 * only while it runs, so a cancel wins. Whether the walk is over: completed,
 * or no longer running; an advance an earlier try already made is not.
 */
export async function advanceBackfillCursor(
	deps: Pick<EvaluationBackfillDeps, "store" | "now">,
	backfillId: string,
	advance: AdvanceCursor,
): Promise<{ finished: boolean }> {
	const now = deps.now();
	let stale: StoredEvaluationBackfill | null = null;
	const written = await changeBackfill(deps.store, backfillId, now, (kept) => {
		if (
			kept.status !== "running" ||
			kept.cursor_timestamp !== advance.expected_cursor_timestamp ||
			kept.cursor_unit_id !== advance.expected_cursor_unit_id
		) {
			stale = kept;
			return null;
		}
		return {
			...kept,
			dispatched_count: kept.dispatched_count + advance.dispatched_delta,
			skipped_count: kept.skipped_count + advance.skipped_delta,
			failed_count: kept.failed_count + advance.failed_delta,
			...(advance.new_cursor_timestamp === null
				? {}
				: {
						cursor_timestamp: advance.new_cursor_timestamp,
						cursor_unit_id: advance.new_cursor_unit_id,
					}),
			...(advance.exhausted ? { status: "completed" as const, finished_at: now } : {}),
		};
	});
	if (written) return { finished: advance.exhausted };
	// Nothing was written: either the backfill stopped running, which ends the walk, or an earlier
	// try of this advance made it and only its answer was lost, and the walk carries on.
	const kept = stale as StoredEvaluationBackfill | null;
	return { finished: kept === null || kept.status !== "running" };
}

/**
 * What the window still owes, counted once the walk ends
 * (`_measure_backfill_remainder`): the units without a result, less those
 * the run started, whose verdicts are still on their way; but never less
 * than the units that failed to start, which have none coming, unless
 * something else judged them meanwhile. A rerun owes nothing it started.
 */
export async function measureBackfillRemainder(
	deps: Pick<EvaluationBackfillDeps, "store" | "reads" | "now">,
	backfillId: string,
): Promise<void> {
	const row = await readBackfill(deps.store, backfillId);
	if (!row) throw new Error(`backfill ${backfillId} not found`);
	const evaluation = await readEvaluation(deps.store, row.evaluation_id);
	const scope = await deps.reads.count({
		evaluation_id: row.evaluation_id,
		target: row.target,
		settle_horizon_ms: settleHorizonMs(row.target, evaluation?.target_config),
		conditions: row.conditions,
		window_start: row.window_start,
		window_end: row.window_end,
		// Always the deduplicated count: on a rerun what it graded is judged now.
		rerun_existing: false,
	});
	const inFlight = row.dispatched_count + row.skipped_count;
	const floor = row.rerun_existing ? 0 : Math.min(row.failed_count, scope.to_evaluate);
	const remaining = Math.max(floor, scope.to_evaluate - inFlight);
	await changeBackfill(deps.store, backfillId, deps.now(), (kept) => ({
		...kept,
		remaining_count: remaining,
	}));
}

/** Stops a backfill whose ticks keep failing (`fail_evaluation_backfill_activity`). */
export async function failBackfill(
	deps: Pick<EvaluationBackfillDeps, "store" | "now">,
	backfillId: string,
): Promise<void> {
	await cancelBackfill(deps.store, backfillId, deps.now());
}

/** What a tick came to: the walk over, or how long until the next. */
export interface TickResult {
	finished: boolean;
	/** How long to wait before the next tick, ms: a minute, or until tomorrow's runs at the cap. */
	wait_ms: number;
}

/** The next UTC midnight after `now`, ms. */
const nextUtcDay = (now: number): number => (Math.floor(now / 86_400_000) + 1) * 86_400_000;

/** Counted where it can be, and the walk ended either way: a count that fails is logged. */
async function measureQuietly(
	deps: Pick<EvaluationBackfillDeps, "store" | "reads" | "now">,
	backfillId: string,
): Promise<void> {
	try {
		await measureBackfillRemainder(deps, backfillId);
	} catch (error) {
		console.warn("a backfill's remainder was not counted", {
			backfill: backfillId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * One tick (`EvaluationBackfillWorkflow.run` and `_dispatch_batch`): what to
 * do, then a page found, a run started for each unit, and the cursor
 * advanced; once the walk is spent, the remainder counted.
 */
export async function backfillTick(
	deps: EvaluationBackfillDeps,
	params: EvaluationBackfillParams,
): Promise<TickResult> {
	const tick = await prepareBackfillTick(deps, params.backfill);
	if (tick.action === "finished") return { finished: true, wait_ms: 0 };
	let limit = tick.batch_size;
	if (deps.dailyRuns !== undefined && callsModel({ evaluation_type: tick.evaluation_type })) {
		// The consumer admits a judge's runs against the day's cap and drops the rest: a page is
		// held to what is left of the day, and with nothing left it waits for the next.
		const now = deps.now();
		const day = await deps.store.admitEvaluationRuns(utcDay(now), 0, deps.dailyRuns);
		const room = deps.dailyRuns - day.runs;
		if (room <= 0) return { finished: false, wait_ms: nextUtcDay(now) - now + 60_000 };
		limit = Math.min(limit, room);
	}
	const found = await findBackfillCandidates(deps, params.backfill, limit);
	const started = await startBackfillUnits(deps, params, tick, found.candidates);
	const advanced = await advanceBackfillCursor(deps, params.backfill, {
		expected_cursor_timestamp: found.started_from_cursor_timestamp,
		expected_cursor_unit_id: found.started_from_cursor_unit_id,
		new_cursor_timestamp: found.next_cursor_timestamp,
		new_cursor_unit_id: found.next_cursor_unit_id,
		dispatched_delta: started.dispatched,
		skipped_delta: started.skipped,
		failed_delta: started.failed,
		exhausted: found.exhausted,
	});
	// After the advance, so the backfill completes with its remainder unknown for a moment
	// rather than claiming more than it counted.
	if (advanced.finished) await measureQuietly(deps, params.backfill);
	return { finished: advanced.finished, wait_ms: BACKFILL_TICK_INTERVAL_MS };
}

/** What `step.do` and `step.sleep` are: a Workflow's, or a test's. */
export interface BackfillSteps {
	do<T>(name: string, config: WorkflowStepConfig, run: () => Promise<T>): Promise<T>;
	sleep(name: string, ms: number): Promise<void>;
}

/**
 * A tick's tries (`ACTIVITY_RETRY_POLICY`): three, a second doubling between
 * them, each held to five minutes, PostHog's activities' timeouts added up.
 */
const TICK_STEP: WorkflowStepConfig = {
	retries: { limit: 2, delay: "1 second", backoff: "exponential" },
	timeout: "5 minutes",
};

/** Stopping a backfill retries harder (`FAIL_BACKFILL_RETRY_POLICY`): one left running blocks the next. */
const STOP_STEP: WorkflowStepConfig = {
	retries: { limit: 4, delay: "1 second", backoff: "exponential" },
	timeout: "1 minute",
};

/**
 * The walk, tick by tick, a minute apart, until a tick finds it over; a
 * tick that fails is tried again a minute later, and five in a row stop the
 * backfill, which would otherwise stay running with nothing walking it. An
 * instance at its step budget stops the backfill, its remainder counted.
 */
export async function runEvaluationBackfill(
	steps: BackfillSteps,
	params: EvaluationBackfillParams,
	deps: EvaluationBackfillDeps,
): Promise<void> {
	let failures = 0;
	for (let tick = 1; ; tick++) {
		if (tick > BACKFILL_MAX_TICKS) {
			await steps.do("stop at the step budget", STOP_STEP, async () => {
				if (await cancelBackfill(deps.store, params.backfill, deps.now()))
					await measureQuietly(deps, params.backfill);
			});
			return;
		}
		let result: TickResult;
		try {
			result = await steps.do(`tick ${tick}`, TICK_STEP, () => backfillTick(deps, params));
		} catch (error) {
			failures++;
			console.warn("a backfill's tick failed", {
				backfill: params.backfill,
				failures,
				error: error instanceof Error ? error.message : String(error),
			});
			if (failures >= BACKFILL_MAX_CONSECUTIVE_FAILURES) {
				await steps.do("stop after failed ticks", STOP_STEP, () =>
					failBackfill(deps, params.backfill),
				);
				return;
			}
			await steps.sleep(
				`wait after tick ${tick}, failed ${failures} in a row`,
				BACKFILL_TICK_INTERVAL_MS,
			);
			continue;
		}
		failures = 0;
		if (result.finished) return;
		await steps.sleep(`wait after tick ${tick}`, result.wait_ms);
	}
}

/**
 * The Workflow class a Worker exports as `EVALUATION_BACKFILLS`, given what a
 * backfill needs of the deployment for one project, from the Worker's
 * bindings.
 */
export function evaluationBackfillsWorkflow<Env>(
	depsOf: (env: Env, project: string) => EvaluationBackfillDeps,
) {
	return class EvaluationBackfillsWorkflow extends WorkflowEntrypoint<
		Env,
		EvaluationBackfillParams
	> {
		override async run(
			event: Readonly<WorkflowEvent<EvaluationBackfillParams>>,
			step: WorkflowStep,
		): Promise<void> {
			const params = event.payload;
			const steps: BackfillSteps = {
				do: (name, config, run) => step.do(name, config, run as never) as never,
				sleep: (name, ms) => step.sleep(name, ms),
			};
			await runEvaluationBackfill(steps, params, depsOf(this.env, params.project));
		}
	};
}
