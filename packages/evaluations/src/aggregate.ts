/**
 * A trace or session target's run, start to end: its unit settled, then
 * judged whole. A port of posthog/temporal/ai_observability/
 * run_aggregate_evaluation.py at 019dfc5109 — PostHog's
 * `RunAggregateEvaluationWorkflow`, its settle plan and its settle probes —
 * as the body of Plovent's `EVALUATION_UNITS` Workflow (`units.ts`), one
 * instance per evaluation and unit (`dispatch.ts`'s `unitInstanceId`).
 *
 * - **Settling.** A fixed window sleeps its window. Inactivity sleeps one
 *   quiet period past the lag margin, then probes the unit's latest
 *   structural event until the unit has been quiet that long; it probes no
 *   more than 1,000 times however long the maximum age, grades a unit that
 *   never quiets once the maximum age is out, and stops waiting at once for
 *   a session that is plainly not one (an id shared by everything: the
 *   runaway breaker). PostHog makes the probe an activity whose retry
 *   schedule is the poll loop; here the loop is a `step.sleep` and a
 *   `step.do` a probe, each named apart. A sleep costs no step of the
 *   instance's 10,000, and the probes stay under the 1,000 PostHog's cadence
 *   allows.
 * - **A backfill's unit** is settled already: it is read from its anchor to
 *   where the live path would have stopped — its quiet point under
 *   inactivity, its window or maximum age otherwise — without waiting.
 * - **Then** the evaluation is read again and the unit skipped if, while it
 *   settled, the evaluation was turned off, deleted or given another target;
 *   a judged run is admitted against the project's daily cap
 *   (`EVALUATION_DAILY_RUNS`), where PostHog has none; the trace or session
 *   is judged or run through Hog; a user's error is applied as the consumer
 *   applies one (`consumer.ts`'s `applyTerminalError`); and the
 *   `$ai_evaluation` is emitted.
 *
 * Every decision that reads the clock is made inside a step and its time
 * kept with the step's result, so a Workflow that replays its steps decides
 * the same way again. PostHog's settle bar adds 15 seconds for ingestion lag;
 * Plovent keeps them and adds Pipelines' landing lag, which the deployment
 * gives (`landingLagMs`), on top.
 */

import type { WorkflowStepConfig } from "cloudflare:workers";
import {
	DEFAULT_SETTLE_STRATEGY_BY_TARGET,
	MAX_SESSION_EVAL_EVENTS,
	SESSION_EVAL_DEFAULT_MAX_AGE_SECONDS,
	SESSION_EVAL_DEFAULT_QUIET_PERIOD_SECONDS,
	SESSION_EVAL_DEFAULT_WINDOW_SECONDS,
	SESSION_EVAL_MAX_MAX_AGE_SECONDS,
	SESSION_EVAL_MAX_QUIET_PERIOD_SECONDS,
	SESSION_EVAL_MAX_WINDOW_SECONDS,
	SESSION_EVAL_MIN_MAX_AGE_SECONDS,
	SESSION_EVAL_MIN_QUIET_PERIOD_SECONDS,
	SESSION_EVAL_MIN_WINDOW_SECONDS,
	TRACE_EVAL_DEFAULT_MAX_AGE_SECONDS,
	TRACE_EVAL_DEFAULT_QUIET_PERIOD_SECONDS,
	TRACE_EVAL_DEFAULT_WINDOW_SECONDS,
	TRACE_EVAL_MAX_MAX_AGE_SECONDS,
	TRACE_EVAL_MAX_QUIET_PERIOD_SECONDS,
	TRACE_EVAL_MAX_WINDOW_SECONDS,
	TRACE_EVAL_MIN_MAX_AGE_SECONDS,
	TRACE_EVAL_MIN_QUIET_PERIOD_SECONDS,
	TRACE_EVAL_MIN_WINDOW_SECONDS,
} from "./configs.ts";
import {
	applyTerminalError,
	type EvaluationConsumerDeps,
	type EvaluationDocStore,
} from "./consumer.ts";
import { isTerminalUserErrorResult } from "./errors.ts";
import { evaluationEventUuid } from "./event.ts";
import { terminalUserErrorResultFromApplicationError } from "./judge.ts";
import { NonRetryableRunError } from "./runerror.ts";
import type { EvaluationResult, StoredEvaluation, UnitParams } from "./types.ts";
import type {
	EmitTraceEvaluationEventInputs,
	ExecuteSessionEvaluationInputs,
	ExecuteTraceEvaluationInputs,
	UnitExecutors,
} from "./unitinputs.ts";

/** PostHog's `INGESTION_LAG_MARGIN_SECONDS`: what the settle bar and a backfill's read add for events still landing. */
export const INGESTION_LAG_MARGIN_SECONDS = 15;

/**
 * The structural events that keep a unit alive (`_LIVENESS_EVENTS`):
 * `$ai_evaluation`, `$ai_feedback` and `$ai_metric` are annotations after
 * the fact, so another evaluation's verdict or late feedback never defers
 * settling — and two session evaluations, whose verdicts carry the session
 * id, never defer each other forever.
 */
export const LIVENESS_EVENTS: readonly string[] = [
	"$ai_generation",
	"$ai_span",
	"$ai_embedding",
	"$ai_trace",
];

/** How far back a trace's probe and fetch look for its events (`TRACE_EVENTS_LOOKBACK`). */
export const TRACE_EVENTS_LOOKBACK_SECONDS = 24 * 60 * 60;

/**
 * The runaway breaker (`SESSION_RUNAWAY_CIRCUIT_BREAKER_EVENTS`): not the
 * cap on what a session run reads, which the fetch decides, but a stop for a
 * session id something shares with everything (a constant `"0"`), which
 * would otherwise hold its run open for its whole maximum age. It counts
 * liveness events over the probe's window only, so it sits far above the
 * evaluation cap.
 */
export const SESSION_RUNAWAY_CIRCUIT_BREAKER_EVENTS = 10 * MAX_SESSION_EVAL_EVENTS;

/** At most this many event times a backfill's quiet point is found among (`QUIET_POINT_MAX_EVENTS`). */
export const QUIET_POINT_MAX_EVENTS = SESSION_RUNAWAY_CIRCUIT_BREAKER_EVENTS;

/**
 * At most this many probes a settling run (`MAX_SETTLE_POLLS_PER_RUN`):
 * sessions take a 10-second quiet period beside a 7-day maximum age, which a
 * cadence from the quiet period alone would turn into some 60,000 reads.
 */
export const MAX_SETTLE_POLLS_PER_RUN = 1000;

/** PostHog's `_clamp`: a number held to its bounds and truncated, anything else the default. */
export function clamp(value: unknown, floor: number, ceiling: number, fallback: number): number {
	if (typeof value !== "number" || Number.isNaN(value)) return fallback;
	return Math.trunc(Math.min(Math.max(value, floor), ceiling));
}

type Bounds = readonly [floor: number, ceiling: number, fallback: number];

/**
 * Each setting's floor, ceiling and default, by target (`_SETTLE_BOUNDS`).
 * The run clamps what the API validated again, so a config saved before a
 * bound moved cannot wedge its settling.
 */
const SETTLE_BOUNDS: Readonly<
	Record<"trace" | "session", { window: Bounds; quiet: Bounds; max_age: Bounds }>
> = {
	trace: {
		window: [
			TRACE_EVAL_MIN_WINDOW_SECONDS,
			TRACE_EVAL_MAX_WINDOW_SECONDS,
			TRACE_EVAL_DEFAULT_WINDOW_SECONDS,
		],
		quiet: [
			TRACE_EVAL_MIN_QUIET_PERIOD_SECONDS,
			TRACE_EVAL_MAX_QUIET_PERIOD_SECONDS,
			TRACE_EVAL_DEFAULT_QUIET_PERIOD_SECONDS,
		],
		max_age: [
			TRACE_EVAL_MIN_MAX_AGE_SECONDS,
			TRACE_EVAL_MAX_MAX_AGE_SECONDS,
			TRACE_EVAL_DEFAULT_MAX_AGE_SECONDS,
		],
	},
	session: {
		window: [
			SESSION_EVAL_MIN_WINDOW_SECONDS,
			SESSION_EVAL_MAX_WINDOW_SECONDS,
			SESSION_EVAL_DEFAULT_WINDOW_SECONDS,
		],
		quiet: [
			SESSION_EVAL_MIN_QUIET_PERIOD_SECONDS,
			SESSION_EVAL_MAX_QUIET_PERIOD_SECONDS,
			SESSION_EVAL_DEFAULT_QUIET_PERIOD_SECONDS,
		],
		max_age: [
			SESSION_EVAL_MIN_MAX_AGE_SECONDS,
			SESSION_EVAL_MAX_MAX_AGE_SECONDS,
			SESSION_EVAL_DEFAULT_MAX_AGE_SECONDS,
		],
	},
};

/** How a unit settles (`SettlePlan`): the quiet period under inactivity, the window under a fixed window, and the maximum age. */
export interface SettlePlan {
	strategy: "inactivity" | "fixed_window";
	primary_seconds: number;
	max_age_seconds: number;
}

/**
 * PostHog's `resolve_settle_plan`: deterministic and never throwing, so a
 * malformed config falls back to its target's defaults rather than wedging
 * the run. A maximum age is raised to cover at least one quiet period.
 */
export function resolveSettlePlan(
	settle: Readonly<Record<string, unknown>> | null | undefined,
	target: string = "trace",
): SettlePlan {
	const bounds = target === "session" ? SETTLE_BOUNDS.session : SETTLE_BOUNDS.trace;
	const config = settle ?? {};
	const fallback =
		target === "trace" || target === "session"
			? DEFAULT_SETTLE_STRATEGY_BY_TARGET[target]
			: "fixed_window";
	const strategy = config.strategy || fallback;
	if (strategy === "inactivity") {
		const quiet = clamp(config.quiet_period_seconds, ...bounds.quiet);
		const maxAge = clamp(config.max_age_seconds, ...bounds.max_age);
		return {
			strategy: "inactivity",
			primary_seconds: quiet,
			max_age_seconds: Math.max(maxAge, quiet),
		};
	}
	const window = clamp(config.window_seconds, ...bounds.window);
	return { strategy: "fixed_window", primary_seconds: window, max_age_seconds: window };
}

/**
 * Seconds between probes (`resolve_poll_interval`): a quarter of the quiet
 * period, at least 10, and never so short that the budget holds more than
 * 1,000 probes — the budget's share rounds up, so the ceiling holds exactly.
 */
export function resolvePollInterval(primarySeconds: number, pollBudgetSeconds: number): number {
	const budgetFloor = Math.ceil(pollBudgetSeconds / MAX_SETTLE_POLLS_PER_RUN);
	return Math.max(Math.floor(primarySeconds / 4), budgetFloor, 10);
}

/**
 * Where a backfilled unit's read stops (`_quiet_point`), epoch ms: where an
 * inactivity poll would have settled it — one quiet period after the last
 * event before its first gap of at least that long — or the cap. The live
 * path reads up to the moment the unit went quiet, so events after the
 * first long gap never reach its verdict, and a historical unit is read to
 * the same point.
 */
export function quietPoint(
	timestamps: readonly number[],
	_windowStart: number,
	quietMs: number,
	cap: number,
): number {
	for (let index = 0; index < timestamps.length; index++) {
		const timestamp = timestamps[index] as number;
		const following = timestamps[index + 1];
		if (following === undefined || following - timestamp >= quietMs)
			return Math.min(timestamp + quietMs, cap);
	}
	return cap;
}

/**
 * How far back a session's probe looks (`session_fetch_lookback`): its
 * maximum age, or a day if that is longer. It covers the settle window, which
 * is all the probe needs; the fetch reads from the session's real start.
 */
export const sessionFetchLookbackSeconds = (maxAgeSeconds: number): number =>
	Math.max(TRACE_EVENTS_LOOKBACK_SECONDS, maxAgeSeconds);

/**
 * One read of a unit's activity, which the deployment answers: the latest
 * arrival (`__ingest_ts`) of a liveness event of the unit at or after
 * `since`, and how many there are. Arrival, not the event's own
 * `timestamp`: an event a client backdated still arrives now, and must count
 * as activity rather than fall out of the window.
 */
export interface SettleProbe {
	project: string;
	target: "trace" | "session";
	/** The trace's id, or the session's `$ai_session_id`. */
	unit: string;
	/** The event names that count: `LIVENESS_EVENTS`. */
	events: readonly string[];
	/** The earliest arrival read, epoch ms. */
	since: number;
}

/** What a probe found: the latest arrival, epoch ms, or null where nothing is visible; and how many arrived. */
export interface UnitActivity {
	last_seen: number | null;
	event_count: number;
}

/** A probe's verdict: settled, or why not — PostHog's `trace_not_settled`, `session_not_settled` and `session_runaway`. */
export type SettleCheck =
	| { settled: true; last_seen: number }
	| {
			settled: false;
			type: "trace_not_settled" | "session_not_settled";
			message: string;
			last_seen: number | null;
	  }
	| { settled: false; type: "session_runaway"; message: string; event_count: number };

/** Whether a unit has been quiet for its quiet period, the lag margin and the landing lag. */
function quietCheck(
	unit: "trace" | "session",
	activity: UnitActivity,
	now: number,
	quietSeconds: number,
	landingLagMs: number,
): SettleCheck {
	const type = unit === "trace" ? "trace_not_settled" : "session_not_settled";
	if (activity.last_seen === null) {
		// Nothing visible yet — ingestion lag, or a unit not stored yet: keep polling, and let the
		// maximum age stop it. Settling on nothing would make a verdict of not found out of a delay.
		return { settled: false, type, message: `no ${unit} activity visible yet`, last_seen: null };
	}
	const quietFor = (now - activity.last_seen) / 1000;
	if (quietFor < quietSeconds + INGESTION_LAG_MARGIN_SECONDS + landingLagMs / 1000)
		return {
			settled: false,
			type,
			message: `${unit} active ${Math.trunc(quietFor)}s ago`,
			last_seen: activity.last_seen,
		};
	return { settled: true, last_seen: activity.last_seen };
}

/** PostHog's `check_trace_settled_activity`, on what the probe read. */
export const checkTraceSettled = (
	activity: UnitActivity,
	now: number,
	quietSeconds: number,
	landingLagMs = 0,
): SettleCheck => quietCheck("trace", activity, now, quietSeconds, landingLagMs);

/** PostHog's `check_session_settled_activity`, on what the probe read: the runaway breaker first. */
export function checkSessionSettled(
	activity: UnitActivity,
	now: number,
	quietSeconds: number,
	runawayEvents: number = SESSION_RUNAWAY_CIRCUIT_BREAKER_EVENTS,
	landingLagMs = 0,
): SettleCheck {
	if (activity.event_count > runawayEvents)
		return {
			settled: false,
			type: "session_runaway",
			message: `session has ${activity.event_count} events in the settle window, over the ${runawayEvents} runaway threshold`,
			event_count: activity.event_count,
		};
	return quietCheck("session", activity, now, quietSeconds, landingLagMs);
}

/**
 * A unit's probe at `now`. A session's reads its whole lookback, which its
 * runaway count needs. A trace's reads a day back the first time, PostHog's
 * lookback, and afterwards only from the latest arrival the last probe saw:
 * the latest of the arrivals since then is the latest of all, so each later
 * probe reads minutes of arrivals rather than a day of them.
 */
export function settleProbe(
	params: Pick<UnitParams, "project" | "target" | "unit">,
	maxAgeSeconds: number,
	now: number,
	lastSeen: number | null,
): SettleProbe {
	const lookback =
		params.target === "session"
			? sessionFetchLookbackSeconds(maxAgeSeconds)
			: TRACE_EVENTS_LOOKBACK_SECONDS;
	const since = now - lookback * 1000;
	return {
		project: params.project,
		target: params.target,
		unit: params.unit,
		events: LIVENESS_EVENTS,
		since: params.target === "trace" && lastSeen !== null ? Math.max(since, lastSeen) : since,
	};
}

/**
 * One settle probe (`check_trace_settled_activity`,
 * `check_session_settled_activity`): the unit's activity read, and judged
 * against its quiet period, the lag margin and the landing lag — a
 * session's against the runaway breaker first.
 */
export async function checkUnitSettled(
	params: Pick<UnitParams, "project" | "target" | "unit">,
	plan: Pick<SettlePlan, "primary_seconds" | "max_age_seconds">,
	deps: Pick<AggregateDeps, "latestArrival" | "landingLagMs">,
	now: number,
	lastSeen: number | null,
	runawayEvents: number = SESSION_RUNAWAY_CIRCUIT_BREAKER_EVENTS,
): Promise<SettleCheck> {
	const activity = await deps.latestArrival(
		settleProbe(params, plan.max_age_seconds, now, lastSeen),
	);
	const landingLagMs = deps.landingLagMs ?? 0;
	return params.target === "session"
		? checkSessionSettled(activity, now, plan.primary_seconds, runawayEvents, landingLagMs)
		: checkTraceSettled(activity, now, plan.primary_seconds, landingLagMs);
}

/** What `step.do` and `step.sleep` are: a Workflow's, or a test's. */
export interface UnitSteps {
	do<T>(name: string, config: WorkflowStepConfig, run: () => Promise<T>): Promise<T>;
	sleep(name: string, ms: number): Promise<void>;
}

/** What a unit's run needs of its deployment and project. */
export interface AggregateDeps extends Pick<EvaluationConsumerDeps, "internal" | "forget"> {
	/** The evaluation as the project's flags object keeps it now; null where it is gone. */
	evaluation(project: string, id: string): Promise<StoredEvaluation | null>;
	/** A settle probe's read: a priced query of the unit's recent arrivals. */
	latestArrival(probe: SettleProbe): Promise<UnitActivity>;
	/**
	 * The event times (`timestamp`, epoch ms) of the unit's liveness events
	 * from `from` to `to`, which a backfill's quiet point is found among: the
	 * clock its fetch is bounded by, not arrival.
	 */
	unitTimestamps(params: UnitParams, from: number, to: number): Promise<readonly number[]>;
	/** The trace and session runs. */
	execute: UnitExecutors;
	/** Captures the run's `$ai_evaluation` into the project. */
	emit(inputs: EmitTraceEvaluationEventInputs): Promise<void>;
	/** Whether the project's daily cap admits `wanted` more judged runs today, counting them if so. */
	admit(project: string, wanted: number): Promise<boolean>;
	/** The project's flags object: what a user's error turns off. */
	store: EvaluationDocStore;
	/** How long an event takes to land in the table once it arrived, ms: added to the settle bar. 0 unless given. */
	landingLagMs?: number;
	now(): number;
}

/** What a run ended with: PostHog's `WorkflowResult`, the instance's output. */
export interface UnitRunResult {
	evaluation_id: string;
	evaluation_type: string;
	skipped: boolean;
	verdict?: boolean | null;
	score?: number;
	categories?: string[];
	reasoning?: string;
	is_byok?: boolean;
	skip_reason?: string;
	message?: string;
}

// Retries, as PostHog's activities are retried. Temporal bounds an activity's every try with
// its schedule-to-close budget; a Workflow bounds each try with its step's timeout, so each try
// here has PostHog's whole budget — a long judge call is never cut short where PostHog's would
// not be — at the cost of a longer worst case when every try runs out.

/** `fetch_evaluation_activity`: three tries, 1 s doubling, within 30 s. */
const READ_STEP: WorkflowStepConfig = {
	retries: { limit: 2, delay: "1 second", backoff: "exponential" },
	timeout: "30 seconds",
};
/** `find_evaluation_quiet_point_activity`: three tries, a minute each. */
const QUIET_POINT_STEP: WorkflowStepConfig = {
	retries: { limit: 2, delay: "1 second", backoff: "exponential" },
	timeout: "1 minute",
};
/**
 * A settle probe, 30 seconds a try. A probe whose read fails is a probe that
 * did not settle — the next is the poll's own retry, as PostHog's retry
 * schedule makes it — so the step's tries are for the step itself.
 */
const CHECK_STEP: WorkflowStepConfig = {
	retries: { limit: 2, delay: "10 seconds", backoff: "constant" },
	timeout: "30 seconds",
};
/** The daily cap's admission: Plovent's own. */
const ADMIT_STEP: WorkflowStepConfig = {
	retries: { limit: 2, delay: "1 second", backoff: "exponential" },
	timeout: "30 seconds",
};
/** `LLM_JUDGE_RETRY_POLICY`: three tries, 10 s doubling to 60 s; 8 minutes for a trace, 15 for a session. */
const judgeStep = (session: boolean): WorkflowStepConfig => ({
	retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
	timeout: session ? "15 minutes" : "8 minutes",
});
/** Hog's two tries, the fetch's transient failures in mind; 2 minutes for a trace, 5 for a session. */
const hogStep = (session: boolean): WorkflowStepConfig => ({
	retries: { limit: 1, delay: "1 second", backoff: "exponential" },
	timeout: session ? "5 minutes" : "2 minutes",
});
/** `disable_evaluation_activity` and the key's and the notice's: two tries, 30 s. */
const TERMINAL_STEP: WorkflowStepConfig = {
	retries: { limit: 1, delay: "1 second", backoff: "exponential" },
	timeout: "30 seconds",
};
/** `emit_trace_evaluation_event_activity`: three tries within 30 s. */
const EMIT_STEP: WorkflowStepConfig = {
	retries: { limit: 2, delay: "1 second", backoff: "exponential" },
	timeout: "30 seconds",
};

/** A probe's result as a step keeps it: the verdict and when it was read. */
type Probed = SettleCheck & { at: number };

/** A unit's run as its step keeps it: a result, a parse failure to skip, or a failure no retry fixes. */
type Executed =
	| { kind: "result"; result: EvaluationResult }
	| { kind: "parse_error"; message: string }
	| { kind: "failed"; message: string; error_type: string | null };

/** Python's `output_type not in ("numeric", "categorical")`: whose skipped results carry `verdict: None`. */
const carriesVerdict = (evaluation: Pick<StoredEvaluation, "output_type"> | null): boolean =>
	evaluation?.output_type !== "numeric" && evaluation?.output_type !== "categorical";

/** A run that ended without a verdict: the evaluation off, the cap reached, a user's error, a reply unread. */
function skippedResult(
	params: Pick<UnitParams, "evaluation">,
	evaluation: StoredEvaluation | null,
	evaluationType: string,
	skipReason: string,
	message?: string,
): UnitRunResult {
	const result: UnitRunResult = {
		skipped: true,
		skip_reason: skipReason,
		...(message === undefined ? {} : { message }),
		evaluation_id: evaluation?.id ?? params.evaluation,
		evaluation_type: evaluationType,
	};
	if (carriesVerdict(evaluation)) result.verdict = null;
	return result;
}

/**
 * Waits for a unit to settle, as PostHog's workflow waits: nothing for a
 * backfill, its window under a fixed window, else a quiet period, then
 * probes until the unit is quiet, a session runs away, or no probe is left
 * inside the maximum age — then whatever of the maximum age remains.
 */
async function settle(
	steps: UnitSteps,
	params: UnitParams,
	plan: SettlePlan,
	deps: AggregateDeps,
	windowStart: number,
): Promise<void> {
	if (plan.strategy !== "inactivity") {
		if (plan.primary_seconds) await steps.sleep("wait out the window", plan.primary_seconds * 1000);
		return;
	}
	const landingLagMs = deps.landingLagMs ?? 0;
	// Past the lag margin too: a probe at exactly the quiet period can never pass the bar, and
	// would spend a probe for nothing.
	const initialMs = Math.min(
		(plan.primary_seconds + INGESTION_LAG_MARGIN_SECONDS) * 1000 + landingLagMs,
		plan.max_age_seconds * 1000,
	);
	await steps.sleep("wait for quiet", initialMs);
	const budgetSeconds = plan.max_age_seconds - initialMs / 1000;
	if (budgetSeconds <= 0) return;
	const intervalMs = resolvePollInterval(plan.primary_seconds, budgetSeconds) * 1000;
	let lastSeen: number | null = null;
	let firstAt: number | null = null;
	for (let probe = 1; ; probe++) {
		const seenBefore: number | null = lastSeen;
		const check = await steps.do(
			`check settled ${probe}`,
			CHECK_STEP,
			async (): Promise<Probed> => {
				const now = deps.now();
				try {
					return { ...(await checkUnitSettled(params, plan, deps, now, seenBefore)), at: now };
				} catch {
					// A failed read is a probe that did not settle; the next probe is its retry.
					return {
						settled: false,
						type: params.target === "session" ? "session_not_settled" : "trace_not_settled",
						message: `the ${params.target}'s activity could not be read`,
						last_seen: seenBefore,
						at: now,
					} satisfies Probed;
				}
			},
		);
		// A runaway session stops the wait: the fetch decides what to do with it, and says why.
		if (check.settled || check.type === "session_runaway") return;
		if (check.last_seen !== null) lastSeen = check.last_seen;
		firstAt ??= check.at;
		// Temporal schedules no try past the schedule-to-close budget, so polling can stop up to an
		// interval before the maximum age; the rest of it is waited out, so a still-active unit is
		// always given its whole maximum age before it is graded.
		if (check.at + intervalMs > firstAt + budgetSeconds * 1000) {
			const remaining = windowStart + plan.max_age_seconds * 1000 - check.at;
			if (remaining > 0) await steps.sleep("wait out the maximum age", remaining);
			return;
		}
		await steps.sleep(`wait to check again ${probe}`, intervalMs);
	}
}

/**
 * A trace or session unit's run (`RunAggregateEvaluationWorkflow.run`), from
 * the instance's start, epoch ms: settled, read again, judged or run through
 * Hog, its user's error applied or its event emitted. Throws, failing the
 * instance, for a run no retry can fix.
 */
export async function runAggregateEvaluation(
	steps: UnitSteps,
	params: UnitParams,
	deps: AggregateDeps,
	startedAt: number,
): Promise<UnitRunResult> {
	// A session target without its id would grade the trace and emit a trace's verdict under a
	// session evaluation's name: refused before anything runs, as PostHog refuses it.
	if (params.target === "session" && !params.ai_session_id)
		throw new NonRetryableRunError(
			"A session-target evaluation needs an $ai_session_id",
			"missing_ai_session_id",
		);
	const isSession = params.target === "session";
	const plan = resolveSettlePlan(params.settle, params.target);

	// A historical unit is settled by definition: read from its anchor, its first matching
	// generation, over the span the live path would have covered from it.
	const isBackfill = params.anchor !== undefined;
	const windowStart = params.anchor ?? startedAt;
	let windowEnd: number | null = null;
	if (isBackfill) {
		const cap = windowStart + (plan.max_age_seconds + INGESTION_LAG_MARGIN_SECONDS) * 1000;
		windowEnd = cap;
		if (plan.strategy === "inactivity") {
			// The live path stops at the first long gap, usually far short of the maximum age: read to
			// the ceiling instead, and the judge grades a transcript live never saw.
			windowEnd = await steps.do("find the quiet point", QUIET_POINT_STEP, async () => {
				const times = [...(await deps.unitTimestamps(params, windowStart, cap))]
					.filter((time) => time >= windowStart && time <= cap)
					.sort((a, b) => a - b)
					.slice(0, QUIET_POINT_MAX_EVENTS);
				const quietMs = (plan.primary_seconds + INGESTION_LAG_MARGIN_SECONDS) * 1000;
				return quietPoint(times, windowStart, quietMs, cap);
			});
		}
	} else {
		await settle(steps, params, plan, deps, windowStart);
	}

	// Read again: the evaluation may have been turned off, deleted or retargeted while the unit settled.
	const read = await steps.do("read the evaluation", READ_STEP, async () => ({
		evaluation: await deps.evaluation(params.project, params.evaluation),
		at: deps.now(),
	}));
	const evaluation = read.evaluation;
	const evaluationType = evaluation?.evaluation_type ?? "llm_judge";
	if (!evaluation || evaluation.deleted)
		return skippedResult(params, evaluation, evaluationType, "evaluation_deleted");
	if (!evaluation.enabled)
		return skippedResult(params, evaluation, evaluationType, "evaluation_disabled");
	if (evaluation.target !== params.target)
		return skippedResult(params, evaluation, evaluationType, "evaluation_retargeted");

	const judged = evaluationType !== "hog";
	if (judged) {
		// Past the daily cap the run ends here, without a verdict, as the consumer drops one.
		const admitted = await steps.do("admit the judged run", ADMIT_STEP, () =>
			deps.admit(params.project, 1),
		);
		if (!admitted) return skippedResult(params, evaluation, evaluationType, "daily_cap_reached");
	}

	const run = (): Promise<EvaluationResult> => {
		if (isSession) {
			const inputs: ExecuteSessionEvaluationInputs = {
				evaluation,
				project: params.project,
				session_id: params.ai_session_id ?? params.unit,
				window_start: windowStart,
				window_end: windowEnd,
			};
			return judged ? deps.execute.sessionJudge(inputs) : deps.execute.sessionHog(inputs);
		}
		const inputs: ExecuteTraceEvaluationInputs = {
			evaluation,
			project: params.project,
			trace_id: params.trace_id,
			window_start: windowStart,
			window_end: windowEnd,
		};
		return judged ? deps.execute.traceJudge(inputs) : deps.execute.traceHog(inputs);
	};
	const outputConfig = evaluation.output_config ?? {};
	const executed: Executed = await steps.do(
		`${judged ? "judge" : "run hog on"} the ${params.target}`,
		judged ? judgeStep(isSession) : hogStep(isSession),
		async () => {
			try {
				return { kind: "result", result: await run() } satisfies Executed;
			} catch (error) {
				// Anything else is the step's to try again.
				if (!(error instanceof NonRetryableRunError)) throw error;
				if (judged) {
					// `handle_llm_judge_activity_error`: a user's error, or a reply that would not parse.
					const terminal = terminalUserErrorResultFromApplicationError(error, {
						allowsNa: outputConfig.allows_na === true,
						outputType: evaluation.output_type,
					});
					if (terminal) return { kind: "result", result: terminal } satisfies Executed;
					if (error.errorType === "parse_error")
						return { kind: "parse_error", message: error.message } satisfies Executed;
				}
				return {
					kind: "failed",
					message: error.message,
					error_type: error.errorType,
				} satisfies Executed;
			}
		},
	);
	if (executed.kind === "failed")
		throw new NonRetryableRunError(executed.message, executed.error_type);
	if (executed.kind === "parse_error")
		return skippedResult(params, evaluation, evaluationType, "parse_error", executed.message);
	const result = executed.result;

	if (isTerminalUserErrorResult(result)) {
		await steps.do("turn the evaluation off", TERMINAL_STEP, () =>
			applyTerminalError(evaluation, result, deps.store, deps, params.project, deps.now()),
		);
		return skippedResult(
			params,
			evaluation,
			evaluationType,
			result.skip_reason ?? "terminal_user_error",
			result.reasoning,
		);
	}

	const rerun = params.backfill_id && params.rerun_existing ? params.backfill_id : undefined;
	await steps.do("emit the evaluation", EMIT_STEP, () =>
		deps.emit({
			evaluation,
			project: params.project,
			trace_id: params.trace_id,
			distinct_id: params.distinct_id,
			session_id: params.session_id,
			result,
			start_time: read.at,
			target: params.target,
			ai_session_id: params.ai_session_id,
			backfill_id: params.backfill_id ?? null,
			event_timestamp: params.anchor ?? null,
			uuid: evaluationEventUuid(
				evaluation.id,
				params.unit,
				rerun === undefined ? {} : { rerunBackfillId: rerun },
			),
		}),
	);

	const finished: UnitRunResult = {
		reasoning: result.reasoning,
		evaluation_id: evaluation.id,
		evaluation_type: evaluationType,
		is_byok: result.is_byok ?? false,
		skipped: result.skipped ?? false,
	};
	if (result.verdict !== undefined) finished.verdict = result.verdict;
	if (result.score !== undefined) finished.score = result.score;
	if (result.categories !== undefined) finished.categories = result.categories;
	if (result.skipped && result.skip_reason !== undefined && result.skip_reason !== null)
		finished.skip_reason = result.skip_reason;
	return finished;
}
