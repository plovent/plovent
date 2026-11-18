/**
 * A saved experiment's day of points as a Cloudflare Workflow instance
 * (API.md §5.39), as each of PostHog's daily timeseries runs is a Temporal
 * activity per metric (`posthog/temporal/experiments/activities.py` at
 * `019dfc5109`): the flags object's alarm starts one for each experiment-day
 * due, and a backfill one for each metric's every day.
 *
 * Each metric's point:
 * - **admit**: its question priced dry and held to the project's UTC day,
 *   `EXPERIMENT_DAILY_BYTES`; one over it is a failed point, `over_budget`.
 *   One that cannot be priced is admitted only while the day has room,
 *   never as nothing. A backfill's days were priced and charged to its
 *   token when asked.
 * - **ask**: its question asked as `/v0/query` asks it, as the project:
 *   three tries where the answer may come on another, a 429 or a 5xx, as
 *   PostHog retries its activity; any other refusal a failed point at once.
 * - **settle**: the day charged what Basin reports the asking read, in place
 *   of what it was admitted at, so the day's budget holds whatever the
 *   estimate said, or where there was none.
 * - **record**: its sums kept, while its fingerprint stands; and the events
 *   of a variant it makes newly significant.
 * - **notify**: those events handed to the project's internal destinations,
 *   PostHog's `$experiment_metric_significant`; once, each event's uuid its
 *   own whatever the try. A backfill's points notify nobody, as PostHog's do
 *   not.
 *
 * The same Workflow runs a guardrail check (`guardrailrun.ts`) and a
 * bandit's update (`banditrun.ts`), each started by the same alarm.
 *
 * The questions and the destinations are the deployment's: a Worker hands
 * them in, as alert checks are handed theirs.
 */

import { Zone } from "@plovent/query";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import { dayEnd, dayIn, daysBetween, type PointAsk, type PointParams } from "./experimentdesk.ts";
import { admitPoint, askPoint, pointError, settlePoint } from "./asking.ts";
import { runBanditUpdate } from "./banditrun.ts";
import { pointSumsOf, type PointSums } from "./experimentquestions.ts";
import { type GuardrailRunStore, runGuardrailCheck } from "./guardrailrun.ts";
import type { AlertState } from "./guardrails.ts";
import type { Json } from "./experiments.ts";
import { sha256Hex } from "./sha256.ts";
import { type FlagStore, type FlagsDO, objectFlagStore } from "./store.ts";

/** What a day's points need of their deployment: the project's questions asked and priced, its events sent. */
export interface PointsKit {
	/**
	 * A question asked as `/v0/query` asks it, as the project: its answer; an
	 * error carrying the API's `status` where refused. `read` is told the
	 * bytes each of its reads scanned, as Basin reports them.
	 */
	ask(question: Json, read?: (bytes: number) => void): Promise<unknown>;
	/** A question's price, dry, in bytes; null where it cannot be priced. */
	price(question: Json): Promise<number | null>;
	/** An internal event handed to the project's internal destinations. */
	emit(event: { event: string; properties: Json; uuid: string }): Promise<unknown>;
	/** `EXPERIMENT_DAILY_BYTES`. */
	dailyBytes: number;
	/** The project's zone: its days. */
	zone: string;
	/** Marks the project's charts, for a guardrail's rollback: the annotation's id, or null. */
	annotate?(content: string, at: number): Promise<string | null>;
	/** The alerts a guardrail names, as the library keeps them: each by id, or null where there is none. */
	alerts?(ids: readonly string[]): Promise<Record<string, AlertState | null>>;
}

/** What `step.do` is: a Workflow's, or a test's. */
export interface PointSteps {
	do<T>(name: string, config: WorkflowStepConfig, run: () => Promise<T>): Promise<T>;
}

/** The object's reads and writes a run takes: the store's `experiments` calls. */
export type PointsStore = Pick<FlagStore, "experiments">;

// A step's tries, as PostHog's: three for a metric's question (`TIMESERIES_METRIC_MAX_ATTEMPTS`),
// a few quick ones for the object's reads and writes, five for the destinations' queue.
const QUICK: WorkflowStepConfig = {
	retries: { limit: 2, delay: "1 second", backoff: "exponential" },
	timeout: "30 seconds",
};
const ASK: WorkflowStepConfig = {
	retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
	timeout: "5 minutes",
};
const NOTIFY: WorkflowStepConfig = {
	retries: { limit: 4, delay: "5 seconds", backoff: "exponential" },
	timeout: "45 seconds",
};

export { mayAnswerLater, pointError } from "./asking.ts";

/** A uuid of a name: the same event whatever the try, so a destination hears it once. */
function uuidOf(name: string): string {
	const hex = sha256Hex(name);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** One metric's point, admitted, asked, recorded, and its events sent. */
async function point(
	steps: PointSteps,
	store: PointsStore,
	kit: PointsKit,
	run: { instance: string; experimentId: number; day: string; as_of: number; backfill: boolean },
	ask: PointAsk,
	now: () => number,
): Promise<void> {
	const admitted = await steps.do(`admit ${ask.uuid}`, QUICK, () =>
		admitPoint(store, kit, ask.question, run.backfill, now),
	);
	let sums: PointSums | null = null;
	let error: { code: string; detail: string } | null = null;
	if (!admitted.admitted) error = { code: "over_budget", detail: admitted.detail };
	else {
		try {
			const outcome = await steps.do(`ask ${ask.uuid}`, ASK, () => askPoint(kit, ask.question));
			await settlePoint(steps, store, `settle ${ask.uuid}`, admitted, outcome.read);
			if ("refused" in outcome) error = outcome.refused;
			else sums = pointSumsOf(outcome.answer, ask.metric, ask.keys);
		} catch (thrown) {
			error = pointError(thrown);
		}
	}
	const recorded = await steps.do(`record ${ask.uuid}`, QUICK, () =>
		store.experiments({
			op: "point_record",
			id: run.experimentId,
			metric: ask.uuid,
			fingerprint: ask.fingerprint,
			day: run.day,
			as_of: run.as_of,
			sums,
			error,
			bytes: admitted.bytes,
			notify: !run.backfill,
			now: now(),
		}),
	);
	if (recorded.events.length === 0) return;
	await steps.do(`notify ${ask.uuid}`, NOTIFY, async () => {
		for (const [index, event] of recorded.events.entries()) {
			await kit.emit({
				event: event.event as string,
				properties: event.properties as Json,
				uuid: uuidOf(`${run.instance}/${ask.uuid}/${index}`),
			});
		}
		return recorded.events.length;
	});
}

/**
 * A day's points, or a backfill's days: the steps above, over the flags
 * object and the deployment given.
 */
export async function runPoints(
	steps: PointSteps,
	store: PointsStore,
	kit: PointsKit,
	params: PointParams,
	instance: string,
	now: () => number = Date.now,
): Promise<void> {
	if (params.backfill !== undefined) {
		await runBackfill(steps, store, kit, params, params.backfill, instance, now);
		return;
	}
	if (params.bandit !== undefined) {
		await runBanditUpdate(steps, store, kit, params.experimentId, now);
		return;
	}
	if (params.guardrail !== undefined) {
		const guarded = store as Partial<GuardrailRunStore> & PointsStore;
		if (!guarded.guardrails || !guarded.activity) {
			throw new Error("a guardrail check needs the flags object's guardrails and record");
		}
		await runGuardrailCheck(
			steps,
			guarded as GuardrailRunStore,
			kit,
			params.guardrail,
			instance,
			now,
		);
		return;
	}
	const plan = await steps.do("plan", QUICK, () =>
		store.experiments({ op: "point_plan", id: params.experimentId, as_of: params.as_of }),
	);
	if (!plan) return;
	for (const ask of plan.asks) {
		await point(
			steps,
			store,
			kit,
			{
				instance,
				experimentId: params.experimentId,
				day: params.day,
				as_of: params.as_of,
				backfill: false,
			},
			ask,
			now,
		);
	}
}

/**
 * A backfill, PostHog's `backfill_experiment_timeseries`: each day from
 * where it left off to its last, asked as of its end — today's as of now —
 * and recorded while its metric's fingerprint is the one it began with.
 */
async function runBackfill(
	steps: PointSteps,
	store: PointsStore,
	kit: PointsKit,
	params: PointParams,
	id: string,
	instance: string,
	now: () => number,
): Promise<void> {
	const started = await steps.do("start", QUICK, () =>
		store.experiments({ op: "backfill_state", backfill: id, status: "in_progress", now: now() }),
	);
	if (!started || started.status !== "in_progress") return;
	const zone = Zone.of(kit.zone);
	const first =
		started.last_day === null ? started.from_day : dayIn(dayEnd(started.last_day, zone), zone);
	for (const day of first <= started.to_day ? daysBetween(first, started.to_day, zone) : []) {
		const plan = await steps.do(`plan ${day}`, QUICK, () =>
			store.experiments({
				op: "point_plan",
				id: params.experimentId,
				as_of: Math.min(dayEnd(day, zone), now()),
				metric: started.metric_uuid,
			}),
		);
		const ask = plan?.asks[0];
		if (!plan || !ask || ask.fingerprint !== started.fingerprint) {
			await steps.do("stopped", QUICK, () =>
				store.experiments({
					op: "backfill_state",
					backfill: id,
					status: "failed",
					error: "The metric changed since this backfill started: its points were dropped.",
					now: now(),
				}),
			);
			return;
		}
		const asked: PointAsk =
			started.max_bytes === null
				? ask
				: { ...ask, question: { ...ask.question, max_bytes: started.max_bytes } };
		const asOf = Math.min(dayEnd(day, zone), now());
		await point(
			steps,
			store,
			kit,
			{ instance, experimentId: params.experimentId, day, as_of: asOf, backfill: true },
			asked,
			now,
		);
		await steps.do(`done ${day}`, QUICK, () =>
			store.experiments({ op: "backfill_state", backfill: id, last_day: day, now: now() }),
		);
	}
	await steps.do("completed", QUICK, () =>
		store.experiments({ op: "backfill_state", backfill: id, status: "completed", now: now() }),
	);
}

export interface PointsEnv {
	FLAGS?: DurableObjectNamespace<FlagsDO>;
}

/**
 * The Workflow class a Worker exports, given how a project's questions are
 * asked and priced and its internal events sent, from the Worker's bindings.
 */
export function experimentPointsWorkflow<Env extends PointsEnv>(
	kit: (env: Env, project: string) => PointsKit,
) {
	return class ExperimentPointsWorkflow extends WorkflowEntrypoint<Env, PointParams> {
		override async run(event: WorkflowEvent<PointParams>, step: WorkflowStep): Promise<void> {
			const { FLAGS } = this.env;
			if (!FLAGS) throw new Error("an experiment's points need the FLAGS object");
			const { project } = event.payload;
			const steps: PointSteps = {
				do: (name, config, run) => step.do(name, config, run as never) as never,
			};
			await runPoints(
				steps,
				objectFlagStore(FLAGS, project),
				kit(this.env, project),
				event.payload,
				event.instanceId,
			);
		}
	};
}
