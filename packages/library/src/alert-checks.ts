/**
 * An alert's check as a Cloudflare Workflow instance (API.md §5.29), as each
 * PostHog check is a Temporal workflow (`CheckAlertWorkflow`,
 * `posthog/temporal/alerts/workflows.py` at `6e7cc9f`): its phases are
 * steps, each kept once it succeeds and retried as PostHog retries its
 * activities (`retry_policy.py`).
 *
 * - **prepare**: the alert and its insight read back from the library
 *   object, with their fingerprint; nothing to do for an alert gone,
 *   disabled, or whose insight was deleted.
 * - **evaluate**: the insight's question asked as `POST /v0/query` answers
 *   it — an SQL insight's as `POST /v0/sql` does — held to the project's
 *   daily budget for alert checks, and the answer evaluated (`@plovent/alerts`'
 *   `evaluateAlert`), what it read kept with it; five tries, two for a
 *   real-time alert, a question that may answer on another try thrown again.
 * - **record**: the check written, if the alert is still as it was read.
 *   Where evaluation never finished, the errored check PostHog's
 *   `record_failed_evaluation` writes instead.
 * - **notify**: the check's event handed to the project's internal
 *   destinations, and a receipt recorded for each that took it; once.
 *
 * The question and the destinations are the deployment's: a Worker hands
 * them in, as the warehouse's syncs are handed their sources.
 */

import {
	type ActiveAlertDestination,
	type AskQuestion,
	type AskSql,
	type CheckError,
	type CheckBudget,
	type CheckOutcome,
	evaluateAlert,
	type LiveSeeding,
	seedLive,
} from "@plovent/alerts";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import type { AlertCheckContext, AlertEvent, RecordedCheck } from "./alerts.ts";
import type { LiveSeedContext } from "./live.ts";
import { type LibraryDO, objectLibrary } from "./object.ts";

/** What the alarm starts a check with. */
export interface AlertCheckParams {
	project: string;
	alertId: string;
	/** When it was due, epoch ms. */
	due: number;
	/** A live alert's reading of the table (API.md §5.29, "Live alerts"), rather than an insight alert's check. */
	live?: boolean;
}

/** What a check needs of its deployment: its project's questions answered, its events sent. */
export interface AlertCheckKit {
	ask: AskQuestion;
	/** An SQL insight's SQL answered (§5.29); without it, its alerts cannot be checked. */
	askSql?: AskSql;
	/** An event handed to the project's internal destinations: those that took it; throws when it could not be handed over. */
	emit(event: AlertEvent & { uuid: string }): Promise<ActiveAlertDestination[]>;
}

/** The library object, as a check asks it. */
export interface AlertCheckObject {
	alertCheckContext(alertId: string): Promise<AlertCheckContext | null>;
	recordAlertCheck(
		alertId: string,
		instance: string,
		fingerprint: string,
		outcome: CheckOutcome,
		now: number,
	): Promise<RecordedCheck>;
	recordFailedAlertCheck(
		alertId: string,
		instance: string,
		fingerprint: string | null,
		error: CheckError,
		now: number,
	): Promise<RecordedCheck>;
	alertNotification(checkId: string): Promise<AlertEvent | null>;
	recordAlertDelivery(
		checkId: string,
		targets: ActiveAlertDestination[],
		now: number,
	): Promise<boolean>;
}

/** What `step.do` is: a Workflow's, or a test's. */
export interface CheckSteps {
	do<T>(name: string, config: WorkflowStepConfig, run: () => Promise<T>): Promise<T>;
}

// A step's timeout is each try's, where PostHog's budget is an activity's every try: so each
// try here has its share of PostHog's, and a check's every try of every step, the waits
// between them included, fits its budget, 19 minutes, 10 in real time (`CHECK_BUDGET_MS`).

/** PostHog's prepare policy: 1 s, doubling, three tries, within its two minutes. Recording takes it too. */
const PREPARE: WorkflowStepConfig = {
	retries: { limit: 2, delay: "1 second", backoff: "exponential" },
	timeout: "25 seconds",
};

/** PostHog's evaluate policy: 1 s, doubling, five tries within its twelve minutes; in real time two within seven. */
const evaluateStep = (realTime: boolean): WorkflowStepConfig =>
	realTime
		? { retries: { limit: 1, delay: "1 second", backoff: "exponential" }, timeout: "3 minutes" }
		: { retries: { limit: 4, delay: "1 second", backoff: "exponential" }, timeout: "2 minutes" };

/** PostHog's notify policy: 5 s, doubling, five tries within its five minutes; in real time three within its minute. */
const notifyStep = (realTime: boolean): WorkflowStepConfig =>
	realTime
		? { retries: { limit: 2, delay: "5 seconds", backoff: "exponential" }, timeout: "15 seconds" }
		: { retries: { limit: 4, delay: "5 seconds", backoff: "exponential" }, timeout: "45 seconds" };

/** An error out of its step, as a check records it. */
const failureOf = (error: unknown): CheckError => ({
	message: error instanceof Error ? error.message : String(error),
});

/** The library object, as a live alert's reading of the table asks it. */
export interface LiveSeedObject {
	liveSeedContext(
		alertId: string,
		now: number,
	): Promise<(LiveSeedContext & { budget: CheckBudget }) | null>;
	recordLiveSeed(
		alertId: string,
		observingSince: number,
		seeding: LiveSeeding,
		now: number,
	): Promise<unknown>;
}

/**
 * A live alert's reading of the table (API.md §5.29): its alert read back,
 * then the table asked as a check asks, held to the same daily budget, and
 * what it said written in the same step, so a first-seen alert's values,
 * 10,001 at most, never pass through a step's kept result. A refusal is
 * written as one; a failure tried as an insight alert's evaluation is, then
 * written as the alert's error.
 */
export async function runLiveSeed(
	steps: CheckSteps,
	object: LiveSeedObject,
	kit: Pick<AlertCheckKit, "ask" | "askSql">,
	params: { alertId: string },
	now: () => number = Date.now,
): Promise<void> {
	const { alertId } = params;
	const context = await steps.do("prepare", PREPARE, () => object.liveSeedContext(alertId, now()));
	if (!context) return;
	const { alert, budget } = context;
	try {
		await steps.do("read", evaluateStep(false), async () => {
			const seeding = await seedLive(alert, kit, { budget }, now());
			await object.recordLiveSeed(alertId, alert.observing_since, seeding, now());
			return "error" in seeding ? "refused" : "read";
		});
	} catch (error) {
		await steps.do("record failure", PREPARE, async () => {
			await object.recordLiveSeed(
				alertId,
				alert.observing_since,
				{ error: failureOf(error).message, read_bytes: 0 },
				now(),
			);
			return "failed";
		});
	}
}

/** One check, start to end: the steps above, over the object and the deployment given. */
export async function runAlertCheck(
	steps: CheckSteps,
	object: AlertCheckObject,
	kit: AlertCheckKit,
	params: { alertId: string; instance: string },
	now: () => number = Date.now,
): Promise<void> {
	const { alertId, instance } = params;
	const context = await steps.do("prepare", PREPARE, () => object.alertCheckContext(alertId));
	if (!context) return;
	const realTime = context.alert.calculation_interval === "real_time";
	let outcome: CheckOutcome | null = null;
	let failure: CheckError | null = null;
	try {
		outcome = await steps.do("evaluate", evaluateStep(realTime), () =>
			evaluateAlert(context.alert, context.insight, kit.ask, {
				timezone: context.timezone,
				budget: context.budget,
				...(kit.askSql ? { askSql: kit.askSql } : {}),
			}),
		);
	} catch (error) {
		failure = failureOf(error);
	}
	const evaluated = outcome;
	const recorded: RecordedCheck =
		evaluated !== null
			? await steps.do("record", PREPARE, () =>
					object.recordAlertCheck(alertId, instance, context.fingerprint, evaluated, now()),
				)
			: // Out of tries: PostHog's `record_failed_evaluation`, against the inputs read.
				await steps.do("record failure", PREPARE, () =>
					object.recordFailedAlertCheck(
						alertId,
						instance,
						context.fingerprint,
						failure ?? { message: "The check could not be evaluated." },
						now(),
					),
				);
	const check = recorded.check;
	if (!check) return;
	await steps.do("notify", notifyStep(realTime), async () => {
		const pending = await object.alertNotification(check.id);
		if (!pending) return false;
		// The check's id, so a retried hand-over is the same event.
		const targets = await kit.emit({ ...pending, uuid: check.id });
		return object.recordAlertDelivery(check.id, targets, now());
	});
}

/** The library object a check runs against, from the object's client. */
export function alertCheckObject(library: ReturnType<typeof objectLibrary>): AlertCheckObject {
	return {
		alertCheckContext: (alertId) => library.alertCheckContext(alertId),
		recordAlertCheck: (alertId, instance, fingerprint, outcome, now) =>
			library.recordAlertCheck(alertId, instance, fingerprint, outcome, now),
		recordFailedAlertCheck: (alertId, instance, fingerprint, error, now) =>
			library.recordFailedAlertCheck(alertId, instance, fingerprint, error, now),
		alertNotification: (checkId) => library.alertNotification(checkId),
		recordAlertDelivery: (checkId, targets, now) =>
			library.recordAlertDelivery(checkId, targets, now),
	};
}

export interface AlertCheckEnv {
	LIBRARY?: DurableObjectNamespace<LibraryDO>;
}

/**
 * The Workflow class a Worker exports, given how a project's questions are
 * answered and its internal events sent, from the Worker's bindings.
 */
export function alertCheckWorkflow<Env extends AlertCheckEnv>(
	kit: (env: Env, project: string) => AlertCheckKit,
) {
	return class AlertCheckWorkflow extends WorkflowEntrypoint<Env, AlertCheckParams> {
		override async run(event: WorkflowEvent<AlertCheckParams>, step: WorkflowStep): Promise<void> {
			const { LIBRARY } = this.env;
			if (!LIBRARY) throw new Error("an alert check needs the LIBRARY object");
			const { project, alertId } = event.payload;
			const steps: CheckSteps = {
				do: (name, config, run) => step.do(name, config, run as never) as never,
			};
			if (event.payload.live) {
				const library = objectLibrary(LIBRARY, project);
				await runLiveSeed(steps, library, kit(this.env, project), { alertId });
				return;
			}
			await runAlertCheck(
				steps,
				alertCheckObject(objectLibrary(LIBRARY, project)),
				kit(this.env, project),
				{ alertId, instance: event.instanceId },
			);
		}
	};
}
