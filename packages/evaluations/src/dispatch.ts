/**
 * Sampling a project's stored generations for its AI evaluations at ingest,
 * as PostHog's evaluation scheduler samples them off Kafka
 * (`nodejs/src/ai-observability/evaluation-scheduler/evaluation-scheduler.ts`,
 * with `resolveSettleConfig` and `workflowSafeId` from
 * `nodejs/src/ai-observability/services/temporal.service.ts`, at
 * `019dfc5109`). Each `$ai_generation` runs each running evaluation's
 * condition sets in order, and the first set whose filters return `true` and
 * whose rollout takes the unit wins. The unit is the generation itself, or for
 * a trace or session target its `$ai_trace_id` or `$ai_session_id`, so a
 * trace or a session is in the sample whole or out of it whole, whichever of
 * its generations is seen first. A match is queued on `EVALUATIONS_QUEUE` for
 * the consumer that judges it, where PostHog starts a Temporal workflow.
 *
 * It runs as destinations' matching does (`@plovent/destinations`'
 * `dispatch.ts`): over each batch once ingest has stored it, so an event the
 * sink did not take is never judged; off the response path; with conditions
 * compiled by destinations' filter compiler and run as a destination's
 * filters run. A run too big for a queue message waits in R2.
 */

import { createHash } from "node:crypto";
import {
	type FilterGlobals,
	filterGlobals,
	type GlobalsContext,
	groupGlobals,
	invocationGlobals,
} from "@plovent/destinations";
import { DEFAULT_TIMEOUT_MS, exec, HOG_EXTERNAL } from "@plovent/hog";
import type { Event } from "@plovent/schema";
import type {
	ConditionSet,
	EvaluationRunMessage,
	EvaluationTarget,
	GenerationEvent,
	ResolvedSettleConfig,
	StoredEvaluation,
} from "./types.ts";

/** Only a generation starts a run, whatever the evaluation's target. */
const GENERATION = "$ai_generation";

/** A failure as text, as PostHog's scheduler logs one: an error's message, anything else as it prints. */
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * A generation's links to the units it belongs to: PostHog's
 * `extractEvaluationContext`. `$session_id` is the product's session, carried
 * through to the `$ai_evaluation` event; `$ai_session_id` is the AI session a
 * session target runs on. They are different ids.
 */
export interface EvaluationContext {
	traceId: string | null;
	sessionId: string | null;
	aiSessionId: string | null;
}

/**
 * The ids a generation carries, read from its properties as the SDK sent them
 * (destinations' `wireProperties`, which puts `$session_id` back from the
 * column ingest keeps it in). The ids are the SDK's to send, and a buggy one
 * can be a number (`$ai_trace_id: 0`), so each is made text; a missing or
 * empty one is null.
 */
export function extractEvaluationContext(properties: Record<string, unknown>): EvaluationContext {
	const text = (value: unknown): string | null =>
		value === null || value === undefined || value === ""
			? null
			: // oxlint-disable-next-line typescript/no-base-to-string -- PostHog's coercion: whatever was sent, as `String()` prints it
				String(value);
	return {
		traceId: text(properties.$ai_trace_id),
		sessionId: text(properties.$session_id),
		aiSessionId: text(properties.$ai_session_id),
	};
}

/**
 * Whether a unit is in a condition set's sample: PostHog's
 * `checkRolloutPercentage`. The first 8 hex digits of the key's md5, as an
 * integer, give a bucket of 0.00 to 99.99 (its remainder by 10,000, over 100),
 * and the unit is in when the bucket is under the rollout. A key always lands
 * in the same bucket, which is what keeps a trace or a session whole, and
 * what a backfill reproduces in SQL to pick the same units.
 */
export function checkRolloutPercentage(key: string, rolloutPercentage: number): boolean {
	if (rolloutPercentage >= 100) return true;
	const hash = createHash("md5").update(key).digest("hex");
	const bucket = (Number.parseInt(hash.slice(0, 8), 16) % 10_000) / 100;
	return bucket < rolloutPercentage;
}

/**
 * Whether a generation passes one condition set's filters: PostHog's
 * `checkConditionMatch`. A set whose filters did not compile has no bytecode
 * and never matches. Otherwise its bytecode runs over the globals as a
 * destination's filters run (`filtering.ts`), under PostHog's VM limits, and
 * only `true` matches: a filter that fails matches nothing rather than every
 * generation, since each match may cost a judge's call.
 */
export function checkConditionMatch(globals: FilterGlobals, condition: ConditionSet): boolean {
	if (!condition.bytecode) return false;
	try {
		const outcome = exec(condition.bytecode, {
			globals,
			timeout: DEFAULT_TIMEOUT_MS,
			maxAsyncSteps: 0,
			external: HOG_EXTERNAL,
		});
		return !outcome.error && typeof outcome.result === "boolean" && outcome.result;
	} catch {
		return false;
	}
}

/** What matching reads of an evaluation: PostHog's `Matchable`, which its taggers share. */
export type Matchable = Pick<StoredEvaluation, "enabled" | "conditions">;

/** PostHog's `EvaluationMatchResult`, less `sampling_excluded`, which nothing returns. */
export type EvaluationMatchResult =
	| { matched: true; conditionId: string }
	| { matched: false; reason: "no_conditions" | "disabled" | "filtered" };

/**
 * Whether an evaluation runs on a generation: PostHog's
 * `EvaluationMatcher.shouldTriggerEvaluation`. The sets are tried in order, and
 * the first whose filters match and whose rollout takes the unit wins; one
 * that matches but leaves the unit out of its sample passes to the next. The
 * unit is drawn on `samplingKey`, a trace or session target's id, or else on
 * the generation's own uuid, a draw of its own. With no sets, it never runs.
 */
export function shouldTriggerEvaluation(
	globals: FilterGlobals,
	evaluation: Matchable,
	samplingKey?: string,
): EvaluationMatchResult {
	if (!evaluation.enabled) return { matched: false, reason: "disabled" };
	if (evaluation.conditions.length === 0) return { matched: false, reason: "no_conditions" };
	for (const condition of evaluation.conditions) {
		if (!checkConditionMatch(globals, condition)) continue;
		if (!checkRolloutPercentage(samplingKey ?? globals.uuid, condition.rollout_percentage))
			continue;
		return { matched: true, conditionId: condition.id };
	}
	return { matched: false, reason: "filtered" };
}

/**
 * How long a trace or session waits to settle, in seconds, where its
 * `target_config` leaves a field out: PostHog's fallbacks, which mirror the
 * API's defaults. A trace saved before strategies existed means a fixed
 * window. A session's config is always kept whole, so its fallbacks only fill
 * a field somehow missing, and are never a trace's.
 */
const SETTLE_DEFAULTS = {
	trace: { window: 30 * 60, quiet: 5 * 60, maxAge: 2 * 60 * 60 },
	session: { window: 30 * 60, quiet: 60 * 60, maxAge: 24 * 60 * 60 },
} as const;

/** A setting in seconds, or its fallback: a value that is not a number, which the API never keeps, counts as none. */
const seconds = (value: unknown, fallback: number): number =>
	typeof value === "number" ? value : fallback;

/**
 * A trace or session target's settle config with its defaults filled in:
 * PostHog's `resolveSettleConfig`. It is resolved when the unit is matched and
 * travels with the run, so editing the evaluation changes no unit already
 * waiting.
 */
export function resolveSettleConfig(
	targetConfig: Record<string, unknown> | null | undefined,
	target: EvaluationTarget = "trace",
): ResolvedSettleConfig {
	const defaults = target === "session" ? SETTLE_DEFAULTS.session : SETTLE_DEFAULTS.trace;
	if (targetConfig?.strategy === "inactivity") {
		return {
			strategy: "inactivity",
			quiet_period_seconds: seconds(targetConfig.quiet_period_seconds, defaults.quiet),
			max_age_seconds: seconds(targetConfig.max_age_seconds, defaults.maxAge),
		};
	}
	return {
		strategy: "fixed_window",
		window_seconds: seconds(targetConfig?.window_seconds, defaults.window),
	};
}

/** Cloudflare Workflows' instance ids: at most 100 characters, each a letter, digit, `-` or `_`. */
const INSTANCE_ID_LENGTH = 100;
const INSTANCE_ID_CHARACTERS = /^[a-zA-Z0-9_-]*$/;

/**
 * The id of the Workflow instance that settles and judges one trace or session
 * for one evaluation: `eval-{evaluation}-{trace|session}-{unit}`. Every
 * generation of the unit names the same instance and only the first creates
 * it, so the unit is judged once, as PostHog's workflow id, which leaves the
 * event's uuid out, makes it. The unit id is the SDK's: where it has a
 * character an instance id cannot hold, or would make the id longer than 100
 * characters, its md5 hex stands in for it. PostHog's `workflowSafeId` hashes
 * only an id past 128 characters, under Temporal's far larger limit; this
 * hashes whatever Workflows would refuse, which is a deliberate difference.
 */
export function unitInstanceId(
	evaluationId: string,
	target: Exclude<EvaluationTarget, "generation">,
	unitId: string,
): string {
	const id = `eval-${evaluationId}-${target}-${unitId}`;
	if (INSTANCE_ID_CHARACTERS.test(unitId) && id.length <= INSTANCE_ID_LENGTH) return id;
	return `eval-${evaluationId}-${target}-${createHash("md5").update(unitId).digest("hex")}`;
}

/** What matching reads besides the generations. */
export interface GenerationMatchContext {
	/**
	 * The project's group types by index (`{"0": "company"}`), from the
	 * definitions copy: an event's groups fill the globals' `$group_0`… as they
	 * do for a destination's filters.
	 */
	groupTypes?: Record<string, string>;
}

/**
 * The globals a condition reads: a destination's filter globals, built as
 * destinations' matching builds them (`invocationGlobals`, then
 * `filterGlobals`). They hold everything PostHog's scheduler gives its
 * conditions (`event`, `elements_chain`, `distinct_id`, `person.properties`,
 * `properties`) and the rest a destination's filters read, so a condition
 * compiled by destinations' compiler reads here what it would read there. The
 * properties are as the SDK sent them. Filter globals carry no links, so the
 * project's id stands in for its name, and no site URL is needed.
 */
export function conditionGlobals(
	project: string,
	event: Event,
	context: GenerationMatchContext = {},
): FilterGlobals {
	const groups = context.groupTypes ? groupsOf(event, context.groupTypes, project) : undefined;
	const globalsContext: GlobalsContext = {
		project: { id: project, name: project },
		siteUrl: "",
		...(groups ? { groups } : {}),
	};
	return filterGlobals(invocationGlobals(event, globalsContext));
}

/** An event's groups as the globals name them, read from its `{type: key}` map as destinations' matching reads it. */
function groupsOf(event: Event, groupTypes: Record<string, string>, project: string) {
	if (!event.groups) return undefined;
	let named: unknown;
	try {
		named = JSON.parse(event.groups);
	} catch {
		return undefined;
	}
	if (named === null || typeof named !== "object" || Array.isArray(named)) return undefined;
	const groups = groupGlobals(named as Record<string, unknown>, groupTypes, `/project/${project}`);
	return Object.keys(groups).length > 0 ? groups : undefined;
}

/**
 * The run one evaluation makes of one generation, or none: PostHog's
 * `processEventEvaluationMatch`. A trace target needs the generation's
 * `$ai_trace_id`, and a session target that and its `$ai_session_id`, or it is
 * skipped; each is sampled on that id. A target that is neither is a
 * generation's, as PostHog runs one. A generation target carries the
 * generation as the SDK sent it, which is what is judged; a trace or session
 * target carries the generation that matched without its properties, since
 * the unit is read whole once it settles, and how it settles.
 */
function runOf(
	project: string,
	globals: FilterGlobals,
	ids: EvaluationContext,
	evaluation: StoredEvaluation,
): EvaluationRunMessage | null {
	const target: EvaluationTarget =
		evaluation.target === "trace" || evaluation.target === "session"
			? evaluation.target
			: "generation";
	let samplingKey: string | undefined;
	if (target !== "generation") {
		if (!ids.traceId) return null;
		if (target === "session" && !ids.aiSessionId) return null;
		// Sampled on the unit, so a whole trace, or a whole session, is in or out.
		samplingKey = (target === "session" ? ids.aiSessionId : ids.traceId) ?? undefined;
	}
	const result = shouldTriggerEvaluation(globals, evaluation, samplingKey);
	if (!result.matched) return null;
	const generation: GenerationEvent = {
		uuid: globals.uuid,
		event: globals.event,
		distinct_id: globals.distinct_id,
		timestamp: globals.timestamp,
		properties: globals.properties,
	};
	return {
		kind: "evaluation_run",
		project,
		evaluation: evaluation.id,
		target,
		event: target === "generation" ? generation : { ...generation, properties: {} },
		trace_id: ids.traceId,
		ai_session_id: ids.aiSessionId,
		session_id: ids.sessionId,
		condition_id: result.conditionId,
		...(target === "generation"
			? {}
			: { settle: resolveSettleConfig(evaluation.target_config, target) }),
	};
}

/**
 * The runs one batch of stored events makes of a project's evaluations, in
 * order: for each generation, each evaluation that is enabled and not
 * deleted, as PostHog's `eachBatchEvaluationScheduler` takes each event and
 * each evaluation. Every other event is passed over. An evaluation that fails
 * is logged by its ids and skipped, and the others still run, as each is a
 * task of its own in PostHog's.
 */
export function matchGenerations(
	project: string,
	events: readonly Event[],
	evaluations: readonly StoredEvaluation[],
	context: GenerationMatchContext = {},
): EvaluationRunMessage[] {
	const running = evaluations.filter((evaluation) => evaluation.enabled && !evaluation.deleted);
	const runs: EvaluationRunMessage[] = [];
	if (running.length === 0) return runs;
	for (const event of events) {
		if (event.event !== GENERATION) continue;
		const globals = conditionGlobals(project, event, context);
		const ids = extractEvaluationContext(globals.properties);
		for (const evaluation of running) {
			try {
				const run = runOf(project, globals, ids, evaluation);
				if (run) runs.push(run);
			} catch (error) {
				console.error("Error processing evaluation", {
					project,
					evaluation: evaluation.id,
					event: event.event_id,
					error: reason(error),
				});
			}
		}
	}
	return runs;
}

/** A Cloudflare Queue takes 128 KB a message, about 100 bytes of it its own: this leaves room. */
const MAX_MESSAGE_BYTES = 120_000;
/** And 100 messages, or 256 KB, a `sendBatch`: this leaves room for each message's own bytes. */
const BATCH_MESSAGES = 100;
const BATCH_BYTES = 240_000;

const encoder = new TextEncoder();

/**
 * A message's size as the queue counts it: its JSON in UTF-8 bytes. A prompt
 * in another script is up to three times as many bytes as UTF-16 code units,
 * which is what a string's length counts, so a generation measured by length
 * could pass here and still be refused by the queue.
 */
const bytesOf = (message: EvaluationRunMessage): number =>
	encoder.encode(JSON.stringify(message)).byteLength;

/**
 * A run too big to queue, its generation put in R2 and the message pointing
 * there; or, where that cannot be done, why not.
 */
async function spillRun(
	project: string,
	message: EvaluationRunMessage,
	spill: ((key: string, body: string) => Promise<void>) | undefined,
): Promise<EvaluationRunMessage | string> {
	const { event, ...rest } = message;
	if (!spill) return "too big to queue, with no R2 to put it in";
	if (!event) return "too big to queue";
	const key = `evaluations/spill/${project}/${event.uuid}-${message.evaluation}.json`;
	const pointed: EvaluationRunMessage = { ...rest, spilled: key };
	// The unit's ids are the SDK's, and ones long enough keep even this too big.
	if (bytesOf(pointed) > MAX_MESSAGE_BYTES) return "too big to queue, even without its generation";
	try {
		await spill(key, JSON.stringify(event));
	} catch (error) {
		return `not put in R2: ${reason(error)}`;
	}
	return pointed;
}

/**
 * The messages that queue these runs: each as it is, or where it is too big
 * for a message, its generation put in R2 under
 * `evaluations/spill/{project}/{event}-{evaluation}.json` and the message
 * pointing there (`spilled`), as destinations' `queueable` does. A run that
 * can be neither is dropped and logged by its ids alone: its properties are
 * what the project's users wrote.
 */
export async function queueableRuns(
	project: string,
	messages: readonly EvaluationRunMessage[],
	spill: ((key: string, body: string) => Promise<void>) | undefined,
): Promise<EvaluationRunMessage[]> {
	const queueable: EvaluationRunMessage[] = [];
	for (const message of messages) {
		const bytes = bytesOf(message);
		if (bytes <= MAX_MESSAGE_BYTES) {
			queueable.push(message);
			continue;
		}
		const spilled = await spillRun(project, message, spill);
		if (typeof spilled !== "string") {
			queueable.push(spilled);
			continue;
		}
		console.error("evaluation run not sent", {
			project,
			evaluation: message.evaluation,
			event: message.event?.uuid ?? null,
			bytes,
			why: spilled,
		});
	}
	return queueable;
}

/** Messages sent in batches the queue takes, 100 at most and under its size, as destinations' `sendAll`. */
export async function sendRuns(
	messages: readonly EvaluationRunMessage[],
	send: (messages: EvaluationRunMessage[]) => Promise<void>,
): Promise<void> {
	let batch: EvaluationRunMessage[] = [];
	let bytes = 0;
	for (const message of messages) {
		const size = bytesOf(message);
		if (batch.length > 0 && (batch.length >= BATCH_MESSAGES || bytes + size > BATCH_BYTES)) {
			await send(batch);
			batch = [];
			bytes = 0;
		}
		batch.push(message);
		bytes += size;
	}
	if (batch.length > 0) await send(batch);
}

export interface EvaluationDispatchDeps {
	/**
	 * The project's definitions copy (`@plovent/flags`' `Definitions`): its
	 * running evaluations, enabled and not deleted, and its group types.
	 */
	definitions(
		project: string,
		now: number,
	): Promise<{
		evaluations?: { evaluations: readonly unknown[]; keys?: readonly unknown[]; config?: unknown };
		groupTypes?: Record<string, string>;
	}>;
	/** Where queued runs go: `EVALUATIONS_QUEUE`. */
	send: (messages: EvaluationRunMessage[]) => Promise<void>;
	/** Where a run too big to queue puts its generation, in R2; without it, the run is dropped and logged. */
	spill?: (key: string, body: string) => Promise<void>;
	waitUntil(promise: Promise<unknown>): void;
	now?: () => number;
}

export interface EvaluationDispatcher {
	dispatch(projectId: string, events: readonly Event[]): void;
}

/**
 * A dispatcher for one request: told each batch's stored events, it samples
 * the generations among them off the response path, as destinations' matches
 * are made. A batch with no generation reads nothing, as PostHog's scheduler
 * skips Postgres for one. A failure, of the definitions read above all, is
 * logged with its reason as text and queues nothing, as PostHog's scheduler
 * falls back to no evaluations when it cannot read them.
 */
export function evaluationDispatcher(deps: EvaluationDispatchDeps): EvaluationDispatcher {
	const now = deps.now ?? Date.now;
	return {
		dispatch(projectId, events) {
			const generations = events.filter((event) => event.event === GENERATION);
			if (generations.length === 0) return;
			deps.waitUntil(
				(async () => {
					const definitions = await deps.definitions(projectId, now());
					// The copy keeps documents as the API wrote them: the running evaluations.
					const evaluations = (definitions.evaluations?.evaluations ?? []) as StoredEvaluation[];
					const runs = matchGenerations(projectId, generations, evaluations, {
						groupTypes: definitions.groupTypes ?? {},
					});
					if (runs.length === 0) return;
					await sendRuns(await queueableRuns(projectId, runs, deps.spill), deps.send);
				})().catch((error: unknown) => {
					console.error("generations not matched to evaluations", {
						project: projectId,
						error: reason(error),
					});
				}),
			);
		},
	};
}
