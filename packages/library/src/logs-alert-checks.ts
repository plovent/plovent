/**
 * A project's logs alerts' tick as a Cloudflare Workflow instance (API.md
 * §5.41), as PostHog's logs alert workflow runs a cohort
 * (`products/logs/backend/temporal/workflow.py` and `activities.py` at
 * `019dfc5109`): its phases are steps, each kept once it succeeds and tried
 * as PostHog tries its activities — three tries, 5 seconds doubling.
 *
 * - **prepare**: the alerts the instance took, as they are, and what is left
 *   of the day's budget for alert checks.
 * - **evaluate**: every alert's windows counted by one batched query (the
 *   deployment's, below), held to that budget; a failed batch counted an
 *   alert at a time unless its failure is transient or it holds one alert;
 *   each alert's counts, or its error, through the shared machine.
 * - **notify**: each notification handed to the project's internal
 *   destinations, unless quiet hours have begun since, which sends nothing;
 *   which a queue took.
 * - **record**: the outcomes written, one whose notification no queue took
 *   rolled back so the next check notifies again.
 */

import {
	type ActiveAlertDestination,
	type AskOptions,
	basinBill,
	type CheckCost,
	evaluateLogsAlert,
	isBlockedAt,
	type LogsCheckEvaluation,
	logsAlertEvent,
	uuid5,
} from "@plovent/alerts";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import type { AlertCheckEnv, CheckSteps } from "./alert-checks.ts";
import type { LogsAlertCheckContext, LogsAlertCheckResult } from "./logs-alerts.ts";
import { objectLibrary } from "./object.ts";

/** What the alarm starts a tick with. */
export interface LogsAlertCheckParams {
	project: string;
	/** The instance that took the alerts: the Workflow instance's id. */
	instance: string;
}

/** One alert's windows, as a check asks them counted. */
export interface LogsAlertCountRequest {
	scope: { severity_levels: string[]; service_names: string[]; filters: unknown[] | null };
	/** When it was due: where its windows end, unless the newest arrival is earlier. Null for now. */
	next_check_at: number | null;
	window_minutes: number;
	evaluation_periods: number;
	check_interval_minutes: number;
}

/** An error a count refused with, as the API refuses: plain, so a step can keep it. */
export interface CountRefusal {
	status: number;
	body: { code: string; detail: string };
}

/** One alert's counts, a window each, oldest first, and the span they cover; or why there are none. */
export type LogsAlertCountResult = { date_from: number; date_to: number } & (
	| { counts: number[]; query_duration_ms: number }
	| { error: CountRefusal }
);

/** What a tick needs of its deployment: its alerts' windows counted, its events sent. */
export interface LogsAlertCheckKit {
	count(
		requests: readonly LogsAlertCountRequest[],
		now: number,
		options: AskOptions,
	): Promise<LogsAlertCountResult[]>;
	/** An event handed to the project's internal destinations: those that took it; throws when it could not be handed over. */
	emit(event: {
		event: string;
		properties: Record<string, unknown>;
		uuid: string;
	}): Promise<ActiveAlertDestination[]>;
}

/** The library object, as a tick asks it. */
export interface LogsAlertCheckObject {
	logsAlertCheckContext(instance: string): Promise<LogsAlertCheckContext | null>;
	recordLogsAlertChecks(
		instance: string,
		results: LogsAlertCheckResult[],
		cost: CheckCost | null,
		now: number,
	): Promise<number>;
}

/** PostHog's `ACTIVITY_RETRY_POLICY`: three tries, 5 seconds doubling; each try a minute, within its five. */
const STEP: WorkflowStepConfig = {
	retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
	timeout: "1 minute",
};

/** The URL namespace of RFC 4122: what an event's id is derived under. */
const EVENT_NAMESPACE = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";

const KINDS = {
	fire: "firing",
	resolve: "resolved",
	error: "errored",
	broken: "auto_disabled",
} as const;

interface Evaluated {
	alert_id: string;
	revision: number;
	evaluation: LogsCheckEvaluation;
	date_from: number;
	date_to: number;
	query_duration_ms: number | null;
}

/** One tick, start to end: the steps above, over the object and the deployment given. */
export async function runLogsAlertCheck(
	steps: CheckSteps,
	object: LogsAlertCheckObject,
	kit: LogsAlertCheckKit,
	params: { project: string; instance: string },
	now: () => number = Date.now,
): Promise<void> {
	const { project, instance } = params;
	const context = await steps.do("prepare", STEP, () => object.logsAlertCheckContext(instance));
	if (!context) return;
	const evaluated = await steps.do("evaluate", STEP, async () => {
		const at = now();
		let cost: CheckCost | null = null;
		const read = (bytes: number) => {
			cost ??= { scanned_bytes: 0, cost_usd: 0 };
			cost.scanned_bytes += bytes;
			cost.cost_usd += basinBill(bytes);
		};
		const counted = await kit.count(
			context.alerts.map(({ rules }) => ({
				scope: {
					severity_levels: rules.severity_levels,
					service_names: rules.service_names,
					filters: rules.filters,
				},
				next_check_at: rules.next_check_at,
				window_minutes: rules.window_minutes,
				evaluation_periods: rules.evaluation_periods,
				check_interval_minutes: rules.check_interval_minutes,
			})),
			at,
			{ budget: context.budget, read },
		);
		const evaluations: Evaluated[] = context.alerts.map(({ rules, revision }, i) => {
			const one = counted[i] as LogsAlertCountResult;
			const evaluation = evaluateLogsAlert(
				rules,
				"counts" in one ? one.counts : { error: one.error },
				at,
			);
			return {
				alert_id: rules.id,
				revision,
				evaluation,
				date_from: one.date_from,
				date_to: one.date_to,
				query_duration_ms: "counts" in one ? one.query_duration_ms : null,
			};
		});
		return { evaluations, cost: cost as CheckCost | null };
	});
	const sent = await steps.do("notify", STEP, async () => {
		const at = now();
		// Each alert as it is now, not as it was taken (`_dispatch_for_alert`): its quiet hours, and
		// whether it is still the alert this tick read.
		const current = new Map(
			((await object.logsAlertCheckContext(instance))?.alerts ?? []).map((alert) => [
				alert.rules.id,
				alert,
			]),
		);
		return Promise.all(
			evaluated.evaluations.map(async (one) => {
				const rules = context.alerts.find((alert) => alert.rules.id === one.alert_id)?.rules;
				if (!rules) return { delivered: false, suppressed: false };
				// Changed or disabled since it was taken: its outcome is let go at record, so nothing
				// is sent for it, as PostHog's lock keeps a save off an alert being checked.
				const live = current.get(one.alert_id);
				if (!live || live.revision !== one.revision) return { delivered: false, suppressed: false };
				// Quiet hours begun since it was taken defer it, notification or not; ones that
				// cannot be read skip it: nothing is sent, and nothing saved but its next check.
				let blocked: boolean;
				try {
					blocked = isBlockedAt(
						{ schedule_restriction: live.rules.schedule_restriction, timezone: context.timezone },
						at,
					);
				} catch {
					blocked = true;
				}
				if (blocked) return { delivered: false, suppressed: true };
				const action = one.evaluation.outcome.notification;
				if (action === "none") return { delivered: true, suppressed: false };
				const { event, properties } = logsAlertEvent(KINDS[action], rules, {
					project,
					now: at,
					result_count: one.evaluation.result_count,
					consecutive_failures: one.evaluation.outcome.consecutive_failures,
					error_message: one.evaluation.outcome.error_message,
					date_from: one.date_from,
					date_to: one.date_to,
				});
				try {
					// One id an instance and alert, so a step tried again hands over the same event.
					await kit.emit({
						event,
						properties,
						uuid: uuid5(EVENT_NAMESPACE, `plovent:logs-alert:${instance}:${one.alert_id}`),
					});
					return { delivered: true, suppressed: false };
				} catch (error) {
					console.error(
						"logs alert notification not handed over",
						one.alert_id,
						error instanceof Error ? error.message : "error",
					);
					return { delivered: false, suppressed: false };
				}
			}),
		);
	});
	const results: LogsAlertCheckResult[] = evaluated.evaluations.map((one, i) => ({
		alert_id: one.alert_id,
		revision: one.revision,
		outcome: one.evaluation.outcome,
		result_count: one.evaluation.result_count,
		threshold_breached: one.evaluation.threshold_breached,
		error_message: one.evaluation.error_message,
		query_duration_ms: one.query_duration_ms,
		delivered: sent[i]?.delivered ?? false,
		suppressed: sent[i]?.suppressed ?? false,
	}));
	await steps.do("record", STEP, () =>
		object.recordLogsAlertChecks(instance, results, evaluated.cost, now()),
	);
}

/** The library object a tick runs against, from the object's client. */
export function logsAlertCheckObject(
	library: ReturnType<typeof objectLibrary>,
): LogsAlertCheckObject {
	return {
		logsAlertCheckContext: (instance) => library.logsAlertCheckContext(instance),
		recordLogsAlertChecks: (instance, results, cost, now) =>
			library.recordLogsAlertChecks(instance, results, cost, now),
	};
}

/**
 * The Workflow class a Worker exports, given how a project's logs are
 * counted and its internal events sent, from the Worker's bindings.
 */
export function logsAlertCheckWorkflow<Env extends AlertCheckEnv>(
	kit: (env: Env, project: string) => LogsAlertCheckKit,
) {
	return class LogsAlertCheckWorkflow extends WorkflowEntrypoint<Env, LogsAlertCheckParams> {
		override async run(
			event: WorkflowEvent<LogsAlertCheckParams>,
			step: WorkflowStep,
		): Promise<void> {
			const { LIBRARY } = this.env;
			if (!LIBRARY) throw new Error("a logs alert check needs the LIBRARY object");
			const { project, instance } = event.payload;
			const steps: CheckSteps = {
				do: (name, config, run) => step.do(name, config, run as never) as never,
			};
			await runLogsAlertCheck(
				steps,
				logsAlertCheckObject(objectLibrary(LIBRARY, project)),
				kit(this.env, project),
				{ project, instance },
			);
		}
	};
}
