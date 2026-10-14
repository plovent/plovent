/**
 * A trace or session target's run (`aggregate.ts`, `units.ts`), held to
 * PostHog's tests of it at 019dfc5109:
 * posthog/temporal/ai_observability/test_run_aggregate_evaluation.py, each
 * test named after PostHog's, a parameterized one's rows after their values.
 * Where PostHog runs its workflow in Temporal's time-skipping test server
 * with mocked activities, these run `runAggregateEvaluation` over a step
 * runner that runs each step at once and moves a clock by each sleep (as
 * `packages/library/src/alert-checks.test.ts` runs its checks), with fake
 * reads and runs: a test's elapsed time is what the run slept. PostHog's
 * `calls` list keeps its names: `fetch` is the evaluation read again,
 * `execute` and `execute_session` the runs, `check_trace_settled` and
 * `check_session_settled` a probe's read, `quiet_point` a backfill's.
 *
 * PostHog's settle activities query ClickHouse rows they insert. Here a
 * probe's read is the deployment's (`AggregateDeps.latestArrival`), so
 * those tests run the probe against a reference read over rows in memory —
 * the read the Worker must supply, in miniature: a unit's liveness events
 * by arrival since the probe's bound, their latest arrival and count.
 *
 * Counts: 52 cases (a parameterized row each), 50 ported. Left out:
 * `TestSettleErrorTypesAreNotReportedAsDefects` (2), which pins PostHog's
 * error-tracking exemptions, telemetry plovent has no counterpart for.
 * PostHog's internal telemetry activity is not ported either, so its
 * `"telemetry"` is gone from each expected `calls`.
 *
 * Where plovent differs by design:
 * - Times are epoch ms; PostHog's ISO strings in the run's inputs are epoch
 *   ms here.
 * - `test_a_backfilled_inactivity_unit_reads_to_its_quiet_point` reads its
 *   quiet point from the unit's event times (`unitTimestamps`), where
 *   PostHog's mocked activity answers one: the expected end is the quiet
 *   point of those times.
 * - A failed probe read is a probe that did not settle, where PostHog fails
 *   the run if its last try failed so.
 *
 * plovent's own, marked `plovent:`: an instance's steps under 10,000 at the
 * longest session budget; an evaluation turned off, deleted, missing or
 * retargeted while its unit settled; a backfill's unit judged from its quiet
 * point without waiting; the daily cap; a user's error applied once; the
 * judge's failures; the event's inputs and uuid; the landing lag; a trace's
 * later probes reading only since the last arrival; the steps' retries; the
 * Workflow class.
 */

import { MemoryFlagStore } from "@plovent/flags";
import type { WorkflowStepConfig } from "cloudflare:workers";
import { WorkflowEntrypoint } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
	type AggregateDeps,
	checkSessionSettled,
	checkTraceSettled,
	checkUnitSettled,
	INGESTION_LAG_MARGIN_SECONDS,
	LIVENESS_EVENTS,
	MAX_SETTLE_POLLS_PER_RUN,
	quietPoint,
	resolvePollInterval,
	resolveSettlePlan,
	runAggregateEvaluation,
	SESSION_RUNAWAY_CIRCUIT_BREAKER_EVENTS,
	type SettlePlan,
	type SettleProbe,
	type UnitActivity,
	type UnitRunResult,
	type UnitSteps,
} from "./aggregate.ts";
import { EVALUATION_AUTO_DISABLED } from "./consumer.ts";
import { evaluationEventUuid } from "./event.ts";
import { ModelResolutionError } from "./resolution.ts";
import { NonRetryableRunError } from "./runerror.ts";
import type {
	EvaluationResult,
	ResolvedSettleConfig,
	StoredEvaluation,
	UnitParams,
} from "./types.ts";
import type {
	EmitTraceEvaluationEventInputs,
	ExecuteSessionEvaluationInputs,
	ExecuteTraceEvaluationInputs,
	UnitExecutors,
} from "./unitinputs.ts";
import { evaluationUnitsWorkflow } from "./units.ts";

const SECOND = 1000;
/** When the unit's instance was created: a live run's clock starts here. */
const START = Date.parse("2026-08-01T12:00:00Z");
const PROJECT = "proj-1";

function evaluation(fields: Partial<StoredEvaluation> = {}): StoredEvaluation {
	return {
		id: "eval-1",
		name: "Hog eval",
		description: "",
		directory_id: null,
		enabled: true,
		status: "active",
		status_reason: null,
		status_reason_detail: null,
		evaluation_type: "hog",
		evaluation_config: { source: "return true" },
		output_type: "boolean",
		output_config: {},
		conditions: [{ id: "c1", rollout_percentage: 100, properties: [] }],
		target: "trace",
		target_config: {},
		model_configuration: null,
		created_at: START - 1000,
		updated_at: START - 1000,
		created_by: null,
		deleted: false,
		...fields,
	};
}

/** PostHog's `_workflow_inputs`: a trace unit of `eval-1`, its settle config given. */
function workflowInputs(
	settle: ResolvedSettleConfig,
	overrides: Partial<UnitParams> = {},
): UnitParams {
	return {
		project: PROJECT,
		evaluation: "eval-1",
		target: "trace",
		unit: "trace-123",
		trace_id: "trace-123",
		ai_session_id: null,
		session_id: null,
		distinct_id: "user-1",
		first_seen: START,
		settle,
		...overrides,
	};
}

/** A session unit of `eval-1`, as PostHog's session tests start one. */
const sessionInputs = (settle: ResolvedSettleConfig, overrides: Partial<UnitParams> = {}) =>
	workflowInputs(settle, {
		target: "session",
		unit: "session-abc",
		ai_session_id: "session-abc",
		...overrides,
	});

const PASS: EvaluationResult = {
	result_type: "boolean",
	verdict: true,
	reasoning: "ok",
	allows_na: false,
};
const NUMERIC: EvaluationResult = {
	result_type: "numeric",
	score: 0.25,
	reasoning: "ok",
	allows_na: false,
};

/** A unit long quiet: every probe settles it. */
const quiet = (_probe: SettleProbe, now: number): UnitActivity => ({
	last_seen: now - 3_600_000,
	event_count: 1,
});
/** A unit active this instant: no probe settles it. */
const active = (_probe: SettleProbe, now: number): UnitActivity => ({
	last_seen: now,
	event_count: 1,
});

interface Options {
	/** What reading the evaluation again answers; `eval-1` as a Hog evaluation of a trace unless given. */
	evaluation?: StoredEvaluation | null;
	/** What each probe reads, given the probe, the clock and the probe's number. */
	activity?: (probe: SettleProbe, now: number, probe_number: number) => UnitActivity;
	/** What each run answers, or throws. */
	result?: (
		inputs: ExecuteTraceEvaluationInputs | ExecuteSessionEvaluationInputs,
	) => Promise<EvaluationResult>;
	admit?: boolean;
	timestamps?: readonly number[];
	landingLagMs?: number;
	store?: MemoryFlagStore;
}

/** A run's deployment and steps, all recorded: PostHog's `_mock_activities`, and Temporal's clock. */
function harness(options: Options = {}) {
	let clock = START;
	const calls: string[] = [];
	const stepNames: string[] = [];
	const sleeps: { name: string; ms: number }[] = [];
	const configs = new Map<string, WorkflowStepConfig>();
	const probes: SettleProbe[] = [];
	const quietReads: [number, number][] = [];
	const traceRuns: ExecuteTraceEvaluationInputs[] = [];
	const sessionRuns: ExecuteSessionEvaluationInputs[] = [];
	const emitted: EmitTraceEvaluationEventInputs[] = [];
	const admitted: [string, number][] = [];
	const told: { project: string; event: string; properties: Record<string, unknown> }[] = [];
	const store = options.store ?? new MemoryFlagStore();
	const answer = options.result ?? (async () => PASS);

	const steps: UnitSteps = {
		async do(name, config, run) {
			configs.set(name, config);
			const tries = (config.retries?.limit ?? 0) + 1;
			let failure: unknown;
			for (let attempt = 1; attempt <= tries; attempt++) {
				try {
					const value = await run();
					stepNames.push(name);
					return value;
				} catch (error) {
					stepNames.push(`${name} failed`);
					failure = error;
				}
			}
			throw failure;
		},
		async sleep(name, ms) {
			sleeps.push({ name, ms });
			clock += ms;
		},
	};

	const execute: UnitExecutors = {
		traceJudge: async (inputs) => {
			calls.push("execute");
			traceRuns.push(inputs);
			return answer(inputs);
		},
		traceHog: async (inputs) => {
			calls.push("execute");
			traceRuns.push(inputs);
			return answer(inputs);
		},
		sessionJudge: async (inputs) => {
			calls.push("execute_session");
			sessionRuns.push(inputs);
			return answer(inputs);
		},
		sessionHog: async (inputs) => {
			calls.push("execute_session");
			sessionRuns.push(inputs);
			return answer(inputs);
		},
	};

	const deps: AggregateDeps = {
		evaluation: async () => {
			calls.push("fetch");
			return options.evaluation === undefined ? evaluation() : options.evaluation;
		},
		latestArrival: async (probe) => {
			calls.push(probe.target === "session" ? "check_session_settled" : "check_trace_settled");
			probes.push(probe);
			return (options.activity ?? quiet)(probe, clock, probes.length);
		},
		unitTimestamps: async (_params, from, to) => {
			calls.push("quiet_point");
			quietReads.push([from, to]);
			return options.timestamps ?? [];
		},
		execute,
		emit: async (inputs) => {
			calls.push("emit");
			emitted.push(inputs);
		},
		admit: async (project, wanted) => {
			admitted.push([project, wanted]);
			return options.admit ?? true;
		},
		store,
		internal: async (project, event) => {
			told.push({ project, event: event.event, properties: event.properties });
		},
		forget: async () => {},
		...(options.landingLagMs === undefined ? {} : { landingLagMs: options.landingLagMs }),
		now: () => clock,
	};

	return {
		calls,
		stepNames,
		sleeps,
		configs,
		probes,
		quietReads,
		traceRuns,
		sessionRuns,
		emitted,
		admitted,
		told,
		store,
		deps,
		steps,
		/** What the run slept, ms: the elapsed time of PostHog's tests. */
		elapsed: () => clock - START,
		run: (params: UnitParams): Promise<UnitRunResult> =>
			runAggregateEvaluation(steps, params, deps, START),
	};
}

describe("TestResolveSettlePlan", () => {
	const plan = (strategy: SettlePlan["strategy"], primary: number, maxAge: number): SettlePlan => ({
		strategy,
		primary_seconds: primary,
		max_age_seconds: maxAge,
	});

	it.each([
		["None", null, plan("fixed_window", 1800, 1800)],
		["{}", {}, plan("fixed_window", 1800, 1800)],
		["fixed 60", { strategy: "fixed_window", window_seconds: 60 }, plan("fixed_window", 60, 60)],
		// Legacy sub-floor values are bumped to the floor.
		["window 0", { window_seconds: 0 }, plan("fixed_window", 10, 10)],
		["window 99999", { window_seconds: 99999 }, plan("fixed_window", 7200, 7200)],
		["inactivity", { strategy: "inactivity" }, plan("inactivity", 300, 7200)],
		[
			"inactivity 120/600",
			{ strategy: "inactivity", quiet_period_seconds: 120, max_age_seconds: 600 },
			plan("inactivity", 120, 600),
		],
		// Sub-floor and above-ceiling quiet periods are clamped as windows are.
		["quiet 5", { strategy: "inactivity", quiet_period_seconds: 5 }, plan("inactivity", 10, 7200)],
		[
			"quiet 5000",
			{ strategy: "inactivity", quiet_period_seconds: 5000 },
			plan("inactivity", 1800, 7200),
		],
		// A maximum age below the quiet period is raised, so the loop cannot end before one quiet period.
		[
			"quiet 600 max 60",
			{ strategy: "inactivity", quiet_period_seconds: 600, max_age_seconds: 60 },
			plan("inactivity", 600, 600),
		],
		["bogus", { strategy: "bogus", window_seconds: 60 }, plan("fixed_window", 60, 60)],
	])("test_resolves_and_clamps %s", (_name, settle, expected) => {
		expect(resolveSettlePlan(settle)).toEqual(expected);
	});

	it("plovent: takes a setting that is not a number as its default, as `_clamp` does", () => {
		expect(
			resolveSettlePlan({
				strategy: "inactivity",
				quiet_period_seconds: "60",
				max_age_seconds: true,
			}),
		).toEqual(plan("inactivity", 300, 7200));
	});

	it.each([
		// No strategy resolves to the session's default, not the trace's.
		["None", null, plan("inactivity", 3600, 86400)],
		["{}", {}, plan("inactivity", 3600, 86400)],
		// Session-sized values survive, where the trace ceilings would crush them to 1800/7200.
		[
			"a day of quiet, a week of age",
			{ strategy: "inactivity", quiet_period_seconds: 86400, max_age_seconds: 604800 },
			plan("inactivity", 86400, 604800),
		],
		[
			"quiet 3600",
			{ strategy: "inactivity", quiet_period_seconds: 3600 },
			plan("inactivity", 3600, 86400),
		],
		// The session ceilings still clamp.
		[
			"quiet 999999",
			{ strategy: "inactivity", quiet_period_seconds: 999999 },
			plan("inactivity", 86400, 86400),
		],
		[
			"max age 9999999",
			{ strategy: "inactivity", max_age_seconds: 9999999 },
			plan("inactivity", 3600, 604800),
		],
		[
			"fixed a week",
			{ strategy: "fixed_window", window_seconds: 604800 },
			plan("fixed_window", 604800, 604800),
		],
		[
			"fixed 9999999",
			{ strategy: "fixed_window", window_seconds: 9999999 },
			plan("fixed_window", 604800, 604800),
		],
	])("test_resolves_and_clamps_for_session_target %s", (_name, settle, expected) => {
		expect(resolveSettlePlan(settle, "session")).toEqual(expected);
	});
});

describe("TestResolvePollInterval", () => {
	it.each([
		// Session defaults: a quarter of the quiet period, the budget's floor below it.
		[3600, 82785, 900],
		// The corner the floor exists for: a 10-second quiet period with a 7-day maximum age.
		[10, 604775, 605],
		// The trace extremes keep their intervals.
		[10, 7175, 10],
		[300, 6885, 75],
		[1800, 5385, 450],
	])(
		"test_floors_the_cadence_on_the_budget_as_well_as_the_quiet_period %s %s",
		(primary, budget, expected) => {
			expect(resolvePollInterval(primary, budget)).toBe(expected);
		},
	);

	it("test_no_config_can_exceed_the_poll_ceiling", () => {
		for (const [primary, budget] of [
			[10, 604775],
			[60, 604740],
			[10, 7175],
		] as const) {
			const interval = resolvePollInterval(primary, budget);
			expect(Math.floor(budget / interval)).toBeLessThanOrEqual(MAX_SETTLE_POLLS_PER_RUN);
		}
	});
});

describe("TestQuietPoint", () => {
	it.each([
		// A gap of at least the quiet period ends the read a quiet period after the event before it.
		["a gap in the middle", [0, 60, 3600], 60 + 1800 + INGESTION_LAG_MARGIN_SECONDS],
		// Silence after the last event: the read ends a quiet period after it.
		["no gap at all", [0, 60, 120], 120 + 1800 + INGESTION_LAG_MARGIN_SECONDS],
		// Every gap shorter than the quiet period, up to the ceiling.
		["activity all the way to the ceiling", [0, 1200, 2400, 3600, 4800, 6000, 7200], 7200],
		["no events", [], 7200],
	])(
		"test_reads_stop_where_an_inactivity_poll_would_have_settled %s",
		(_case, offsets, expected) => {
			const windowStart = START;
			const quietMs = (1800 + INGESTION_LAG_MARGIN_SECONDS) * SECOND;
			const cap = windowStart + 7200 * SECOND;
			expect(
				quietPoint(
					offsets.map((offset) => windowStart + offset * SECOND),
					windowStart,
					quietMs,
					cap,
				),
			).toBe(windowStart + expected * SECOND);
		},
	);
});

describe("TestRunAggregateEvaluationWorkflow", () => {
	it.each(["boolean", "numeric"])(
		"test_fixed_window_sleeps_then_evaluates %s",
		async (outputType) => {
			const h = harness({
				evaluation: evaluation({ output_type: outputType as StoredEvaluation["output_type"] }),
				result: async () => (outputType === "numeric" ? NUMERIC : PASS),
			});
			const result = await h.run(workflowInputs({ strategy: "fixed_window", window_seconds: 600 }));
			expect(h.calls).toEqual(["fetch", "execute", "emit"]);
			if (outputType === "numeric") {
				expect(result.score).toBe(0.25);
				expect(result).not.toHaveProperty("verdict");
			} else expect(result.verdict).toBe(true);
			expect(h.elapsed()).toBeGreaterThanOrEqual(600 * SECOND);
			expect(h.elapsed()).toBeLessThan(900 * SECOND);
		},
	);

	it("test_anchor_timestamp_skips_the_settle_window", async () => {
		const anchor = Date.parse("2026-08-01T12:00:00+00:00");
		const h = harness();
		const result = await h.run(
			workflowInputs(
				{ strategy: "fixed_window", window_seconds: 1800 },
				{ anchor, backfill_id: "bf-1" },
			),
		);
		expect(h.calls).toEqual(["fetch", "execute", "emit"]);
		expect(result.verdict).toBe(true);
		expect(h.traceRuns.map((inputs) => inputs.window_start)).toEqual([anchor]);
		// Bounded to the span the live path would have covered from the anchor.
		expect(h.traceRuns.map((inputs) => inputs.window_end)).toEqual([
			anchor + (1800 + INGESTION_LAG_MARGIN_SECONDS) * SECOND,
		]);
		// Far below the 1800 s window: the settle sleep never ran.
		expect(h.elapsed()).toBeLessThan(900 * SECOND);
	});

	it("test_a_backfilled_inactivity_unit_reads_to_its_quiet_point", async () => {
		const anchor = Date.parse("2026-08-01T12:00:00+00:00");
		const h = harness({ timestamps: [anchor, anchor + 60 * SECOND] });
		await h.run(
			workflowInputs(
				{ strategy: "inactivity", quiet_period_seconds: 1800, max_age_seconds: 7200 },
				{ anchor, backfill_id: "bf-1" },
			),
		);
		// The quiet point, not the maximum age: reading to the ceiling would grade a transcript
		// the live path never saw.
		expect(h.traceRuns.map((inputs) => inputs.window_end)).toEqual([
			anchor + (60 + 1800 + INGESTION_LAG_MARGIN_SECONDS) * SECOND,
		]);
		expect(h.calls).not.toContain("check_trace_settled");
		expect(h.calls[0]).toBe("quiet_point");
	});

	it("test_inactivity_settles_after_one_quiet_period_when_silent", async () => {
		const h = harness({ activity: quiet });
		await h.run(
			workflowInputs({ strategy: "inactivity", quiet_period_seconds: 300, max_age_seconds: 7200 }),
		);
		expect(h.calls.filter((call) => call !== "check_trace_settled")).toEqual([
			"fetch",
			"execute",
			"emit",
		]);
		expect(h.elapsed()).toBeGreaterThanOrEqual(300 * SECOND);
		expect(h.elapsed()).toBeLessThan(600 * SECOND);
	});

	it("test_inactivity_settles_after_failed_polls", async () => {
		const h = harness({
			activity: (probe, now, n) => (n <= 2 ? active(probe, now) : quiet(probe, now)),
		});
		const result = await h.run(
			workflowInputs({ strategy: "inactivity", quiet_period_seconds: 300, max_age_seconds: 7200 }),
		);
		expect(h.probes).toHaveLength(3);
		expect(h.calls.filter((call) => call !== "check_trace_settled")).toEqual([
			"fetch",
			"execute",
			"emit",
		]);
		expect(result.verdict).toBe(true);
		// The quiet sleep (300 s and the margin) and two intervals of 75 s.
		expect(h.elapsed()).toBeGreaterThanOrEqual(450 * SECOND);
		expect(h.elapsed()).toBeLessThan(750 * SECOND);
	});

	it("test_inactivity_max_age_cap_evaluates_despite_never_settling", async () => {
		const h = harness({ activity: active });
		const result = await h.run(
			workflowInputs({ strategy: "inactivity", quiet_period_seconds: 300, max_age_seconds: 600 }),
		);
		expect(h.calls.filter((call) => call !== "check_trace_settled")).toEqual([
			"fetch",
			"execute",
			"emit",
		]);
		expect(result.verdict).toBe(true);
		// The trace never settles, so the whole maximum age is waited out before it is graded,
		// rather than giving up once the next probe would overrun the budget.
		expect(h.elapsed()).toBeGreaterThanOrEqual(600 * SECOND);
		expect(h.elapsed()).toBeLessThan(750 * SECOND);
	});

	it("test_session_target_polls_the_session_activity_and_evaluates", async () => {
		const h = harness({ evaluation: evaluation({ target: "session" }) });
		const result = await h.run(
			sessionInputs({ strategy: "inactivity", quiet_period_seconds: 3600, max_age_seconds: 86400 }),
		);
		expect(h.calls).toContain("check_session_settled");
		expect(h.calls).not.toContain("check_trace_settled");
		expect(h.calls).toContain("execute_session");
		// The trace's run must not run for a session target.
		expect(h.calls).not.toContain("execute");
		expect(result.verdict).toBe(true);
	});

	it("test_session_still_active_at_max_age_grades_what_it_has", async () => {
		const h = harness({ evaluation: evaluation({ target: "session" }), activity: active });
		const result = await h.run(
			sessionInputs({ strategy: "inactivity", quiet_period_seconds: 60, max_age_seconds: 300 }),
		);
		expect(result.verdict).toBe(true);
		expect(h.calls).toContain("execute_session");
	});

	it("test_session_runaway_stops_polling_and_lets_the_fetch_report_it", async () => {
		const h = harness({
			evaluation: evaluation({ target: "session" }),
			activity: (_probe, now) => ({ last_seen: now, event_count: 99999 }),
		});
		await h.run(
			sessionInputs({ strategy: "inactivity", quiet_period_seconds: 60, max_age_seconds: 86400 }),
		);
		expect(h.calls.filter((call) => call === "check_session_settled")).toHaveLength(1);
		expect(h.calls).toContain("execute_session");
		// The point of the breaker: it must not sit out the whole day first.
		expect(h.elapsed()).toBeLessThan(3_600_000);
	});
});

/** A row of the AI events a probe reads: its unit's ids, and when it arrived and when it happened. */
interface StoredRow {
	event: string;
	trace_id: string;
	session_id: string | null;
	arrival: number;
	timestamp: number;
}

/**
 * The read a probe asks of the deployment, over rows in memory: the unit's
 * liveness events that arrived at or after the probe's bound, by arrival —
 * their latest arrival, and how many.
 */
function referenceRead(rows: readonly StoredRow[]): AggregateDeps["latestArrival"] {
	return async (probe) => {
		const matching = rows.filter(
			(row) =>
				probe.events.includes(row.event) &&
				(probe.target === "session"
					? row.session_id === probe.unit
					: row.trace_id === probe.unit) &&
				row.arrival >= probe.since,
		);
		return {
			last_seen: matching.length === 0 ? null : Math.max(...matching.map((row) => row.arrival)),
			event_count: matching.length,
		};
	};
}

/** The frozen clock PostHog's settle activities run at. */
const FROZEN = Date.parse("2026-07-23T12:00:00Z");

/** PostHog's `_insert_ai_event`: arrival set apart from the event's own time, which defaults to now. */
const row = (fields: Partial<StoredRow> & { arrival: number }): StoredRow => ({
	event: "$ai_generation",
	trace_id: "t-1",
	session_id: null,
	timestamp: FROZEN,
	...fields,
});

describe("TestCheckTraceSettledActivity", () => {
	const probe = (rows: readonly StoredRow[], quietSeconds: number) =>
		checkUnitSettled(
			{ project: PROJECT, target: "trace", unit: "t-1" },
			{ primary_seconds: quietSeconds, max_age_seconds: 7200 },
			{ latestArrival: referenceRead(rows) },
			FROZEN,
			null,
		);

	it("test_settled_when_quiet_beyond_margin", async () => {
		expect((await probe([row({ arrival: FROZEN - 60 * SECOND })], 30)).settled).toBe(true);
	});

	it("test_not_settled_when_recent_activity", async () => {
		const check = await probe([row({ arrival: FROZEN - 5 * SECOND })], 30);
		expect(check).toMatchObject({ settled: false, type: "trace_not_settled" });
	});

	it("test_null_visibility_is_not_settled", async () => {
		expect(await probe([], 30)).toMatchObject({ settled: false, type: "trace_not_settled" });
	});

	it("test_annotation_events_do_not_defer_settling", async () => {
		const check = await probe(
			[
				row({ arrival: FROZEN - 120 * SECOND }),
				row({ event: "$ai_evaluation", arrival: FROZEN - 2 * SECOND }),
			],
			30,
		);
		expect(check.settled).toBe(true);
	});

	it("test_backdated_client_timestamp_still_counts_as_activity", async () => {
		const check = await probe(
			[row({ arrival: FROZEN - 5 * SECOND, timestamp: FROZEN - 3 * 86_400_000 })],
			30,
		);
		// The "seen recently" path, not the "nothing visible" one: a client time outside the
		// lookback must not make the row invisible to the probe.
		expect(check).toMatchObject({ settled: false, type: "trace_not_settled" });
		expect(check.settled ? "settled" : check.message).toContain("trace active");
	});
});

describe("TestCheckSessionSettledActivity", () => {
	const probe = (rows: readonly StoredRow[], quietSeconds: number, runawayEvents?: number) =>
		checkUnitSettled(
			{ project: PROJECT, target: "session", unit: "s-1" },
			{ primary_seconds: quietSeconds, max_age_seconds: 3600 },
			{ latestArrival: referenceRead(rows) },
			FROZEN,
			null,
			runawayEvents,
		);

	it("test_settled_when_quiet_beyond_margin", async () => {
		const check = await probe(
			[row({ trace_id: "t-9", session_id: "s-1", arrival: FROZEN - 60 * SECOND })],
			30,
		);
		expect(check.settled).toBe(true);
	});

	it("test_not_settled_while_activity_is_recent", async () => {
		const check = await probe([row({ session_id: "s-1", arrival: FROZEN })], 300);
		expect(check).toMatchObject({ settled: false, type: "session_not_settled" });
	});

	it("test_keeps_polling_when_nothing_is_visible", async () => {
		// Not settled, and not the breaker: polling goes on.
		expect(await probe([], 30)).toMatchObject({ settled: false, type: "session_not_settled" });
	});

	it("test_events_carrying_another_session_id_do_not_count_as_activity", async () => {
		const check = await probe(
			[
				row({ session_id: "s-1", arrival: FROZEN - 60 * SECOND }),
				row({ session_id: "s-other", arrival: FROZEN }),
			],
			30,
		);
		expect(check.settled).toBe(true);
	});

	it("test_evaluation_events_never_defer_settling", async () => {
		// Session verdicts carry $ai_session_id, so two session evaluations would otherwise defer
		// each other's settling forever.
		const check = await probe(
			[
				row({ session_id: "s-1", arrival: FROZEN - 60 * SECOND }),
				row({ event: "$ai_evaluation", trace_id: "", session_id: "s-1", arrival: FROZEN }),
			],
			30,
		);
		expect(check.settled).toBe(true);
	});

	it("test_over_cap_fails_fast_and_non_retryably", async () => {
		const rows = [1, 2, 3].map((n) =>
			row({ trace_id: `t-${n}`, session_id: "s-1", arrival: FROZEN - 60 * SECOND }),
		);
		expect(await probe(rows, 30, 2)).toMatchObject({ settled: false, type: "session_runaway" });
	});
});

describe("plovent: the instance's steps", () => {
	it("stays under 10,000 steps at the longest session budget, and waits out exactly the maximum age", async () => {
		const h = harness({ evaluation: evaluation({ target: "session" }), activity: active });
		await h.run(
			sessionInputs({ strategy: "inactivity", quiet_period_seconds: 10, max_age_seconds: 604800 }),
		);
		// A step is a `do`; sleeps cost none.
		expect(h.stepNames.length).toBeLessThan(10_000);
		expect(h.probes.length).toBeLessThanOrEqual(MAX_SETTLE_POLLS_PER_RUN);
		expect(h.probes.length).toBe(1000);
		expect(h.elapsed()).toBe(604800 * SECOND);
		// A quarter of a 10-second quiet period would be 2.5 s; the budget floors it at 605 s.
		expect(h.sleeps[1]).toEqual({ name: "wait to check again 1", ms: 605 * SECOND });
	});

	it("names every step and sleep apart", async () => {
		const h = harness({
			activity: (probe, now, n) => (n <= 2 ? active(probe, now) : quiet(probe, now)),
		});
		await h.run(
			workflowInputs({ strategy: "inactivity", quiet_period_seconds: 300, max_age_seconds: 7200 }),
		);
		expect(h.stepNames).toEqual([
			"check settled 1",
			"check settled 2",
			"check settled 3",
			"read the evaluation",
			"run hog on the trace",
			"emit the evaluation",
		]);
		expect(h.sleeps.map((sleep) => sleep.name)).toEqual([
			"wait for quiet",
			"wait to check again 1",
			"wait to check again 2",
		]);
	});

	it("maps PostHog's retry policies onto the steps", async () => {
		const judged = harness({ evaluation: evaluation({ evaluation_type: "llm_judge" }) });
		await judged.run(workflowInputs({ strategy: "fixed_window", window_seconds: 60 }));
		expect(judged.configs.get("judge the trace")).toEqual({
			retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
			timeout: "8 minutes",
		});
		expect(judged.configs.get("read the evaluation")).toEqual({
			retries: { limit: 2, delay: "1 second", backoff: "exponential" },
			timeout: "30 seconds",
		});
		expect(judged.configs.get("emit the evaluation")?.retries?.limit).toBe(2);
		const session = harness({
			evaluation: evaluation({ target: "session", evaluation_type: "llm_judge" }),
		});
		await session.run(sessionInputs({ strategy: "fixed_window", window_seconds: 60 }));
		expect(session.configs.get("judge the session")?.timeout).toBe("15 minutes");
		const hog = harness({ evaluation: evaluation({ target: "session" }) });
		await hog.run(sessionInputs({ strategy: "fixed_window", window_seconds: 60 }));
		expect(hog.configs.get("run hog on the session")).toEqual({
			retries: { limit: 1, delay: "1 second", backoff: "exponential" },
			timeout: "5 minutes",
		});
	});

	it("refuses a session target without its id before any step", async () => {
		const h = harness();
		const refused = h.run(
			sessionInputs({ strategy: "fixed_window", window_seconds: 60 }, { ai_session_id: null }),
		);
		await expect(refused).rejects.toBeInstanceOf(NonRetryableRunError);
		await expect(refused).rejects.toMatchObject({ errorType: "missing_ai_session_id" });
		expect(h.stepNames).toEqual([]);
		expect(h.sleeps).toEqual([]);
	});
});

describe("plovent: an evaluation changed while its unit settled", () => {
	it.each([
		["turned off", evaluation({ enabled: false, status: "paused" }), "evaluation_disabled", "hog"],
		["deleted", evaluation({ deleted: true }), "evaluation_deleted", "hog"],
		// PostHog's `evaluation.get("evaluation_type", "llm_judge")`, of nothing.
		["gone", null, "evaluation_deleted", "llm_judge"],
		["retargeted", evaluation({ target: "generation" }), "evaluation_retargeted", "hog"],
	])("skips an evaluation %s, without a run or an event", async (_name, kept, reason, type) => {
		const h = harness({ evaluation: kept });
		const result = await h.run(workflowInputs({ strategy: "fixed_window", window_seconds: 60 }));
		expect(result).toEqual({
			skipped: true,
			skip_reason: reason,
			evaluation_id: "eval-1",
			evaluation_type: type,
			verdict: null,
		});
		expect(h.calls).toEqual(["fetch"]);
	});

	it("carries no verdict for a numeric or categorical evaluation", async () => {
		const h = harness({ evaluation: evaluation({ enabled: false, output_type: "numeric" }) });
		const result = await h.run(workflowInputs({ strategy: "fixed_window", window_seconds: 60 }));
		expect(result).not.toHaveProperty("verdict");
	});
});

describe("plovent: a backfill's unit", () => {
	it("is judged from its quiet point without waiting, its events read from the anchor to the ceiling", async () => {
		const anchor = START - 5 * 86_400_000;
		const h = harness({
			// Out of order, and one outside the window: the read is sorted and bounded.
			timestamps: [anchor + 200 * SECOND, anchor, anchor - 1000 * SECOND, anchor + 4000 * SECOND],
		});
		await h.run(
			workflowInputs(
				{ strategy: "inactivity", quiet_period_seconds: 300, max_age_seconds: 7200 },
				{ anchor, backfill_id: "bf-1" },
			),
		);
		expect(h.sleeps).toEqual([]);
		expect(h.quietReads).toEqual([
			[anchor, anchor + (7200 + INGESTION_LAG_MARGIN_SECONDS) * SECOND],
		]);
		// The first gap of at least 315 s follows the event at 200 s.
		expect(h.traceRuns[0]?.window_end).toBe(anchor + (200 + 315) * SECOND);
		expect(h.emitted[0]).toMatchObject({ backfill_id: "bf-1", event_timestamp: anchor });
	});
});

describe("plovent: the daily cap", () => {
	it("admits a judged run, and ends one past the cap without a verdict or an event", async () => {
		const judge = evaluation({ evaluation_type: "llm_judge" });
		const admitted = harness({ evaluation: judge });
		expect(
			(await admitted.run(workflowInputs({ strategy: "fixed_window", window_seconds: 60 })))
				.verdict,
		).toBe(true);
		expect(admitted.admitted).toEqual([[PROJECT, 1]]);
		const refused = harness({ evaluation: judge, admit: false });
		const result = await refused.run(
			workflowInputs({ strategy: "fixed_window", window_seconds: 60 }),
		);
		expect(result).toEqual({
			skipped: true,
			skip_reason: "daily_cap_reached",
			evaluation_id: "eval-1",
			evaluation_type: "llm_judge",
			verdict: null,
		});
		expect(refused.calls).toEqual(["fetch"]);
	});

	it("does not count a Hog run", async () => {
		const h = harness();
		await h.run(workflowInputs({ strategy: "fixed_window", window_seconds: 60 }));
		expect(h.admitted).toEqual([]);
	});
});

describe("plovent: a user's error", () => {
	const HOG_ERROR: EvaluationResult = {
		result_type: "boolean",
		verdict: false,
		reasoning: "Must return boolean, got int: 42",
		allows_na: false,
		skipped: true,
		skip_reason: "hog_error",
		terminal_user_error: true,
		status_reason: "hog_error",
	};

	it("turns the evaluation off once, tells the project, and emits nothing", async () => {
		const store = new MemoryFlagStore();
		await store.putEvaluationDoc("evaluation", { ...evaluation() });
		const h = harness({ store, result: async () => HOG_ERROR });
		const result = await h.run(workflowInputs({ strategy: "fixed_window", window_seconds: 60 }));
		expect(result).toEqual({
			skipped: true,
			skip_reason: "hog_error",
			message: "Must return boolean, got int: 42",
			evaluation_id: "eval-1",
			evaluation_type: "hog",
			verdict: null,
		});
		expect(await store.evaluationDoc("evaluation", "eval-1")).toMatchObject({
			status: "error",
			enabled: false,
			status_reason: "hog_error",
		});
		expect(h.told.map((told) => told.event)).toEqual([EVALUATION_AUTO_DISABLED]);
		expect(h.emitted).toEqual([]);
		expect(h.stepNames).toContain("turn the evaluation off");
	});
});

describe("plovent: the judge's failures", () => {
	const judge = evaluation({ evaluation_type: "llm_judge" });
	const fixed = workflowInputs({ strategy: "fixed_window", window_seconds: 60 });

	it("skips a reply that would not parse", async () => {
		const h = harness({
			evaluation: judge,
			result: async () => {
				throw new NonRetryableRunError("The judge's reply was unreadable", "parse_error");
			},
		});
		expect(await h.run(fixed)).toEqual({
			skipped: true,
			skip_reason: "parse_error",
			message: "The judge's reply was unreadable",
			evaluation_id: "eval-1",
			evaluation_type: "llm_judge",
			verdict: null,
		});
		expect(h.emitted).toEqual([]);
	});

	it("makes a user's error of one that names a user's spec", async () => {
		const store = new MemoryFlagStore();
		await store.putEvaluationDoc("evaluation", { ...judge });
		const h = harness({
			evaluation: judge,
			store,
			result: async () => {
				throw new ModelResolutionError("Add a provider API key", {
					error_type: "provider_key_required",
				});
			},
		});
		const result = await h.run(fixed);
		expect(result).toMatchObject({ skipped: true, skip_reason: "provider_key_required" });
		expect(await store.evaluationDoc("evaluation", "eval-1")).toMatchObject({
			enabled: false,
			status_reason: "provider_key_required",
		});
	});

	it("fails the instance on any other failure no retry can fix, without retrying it", async () => {
		let tries = 0;
		const h = harness({
			evaluation: judge,
			result: async () => {
				tries++;
				throw new NonRetryableRunError("Unsupported output type", "unsupported_output_type");
			},
		});
		await expect(h.run(fixed)).rejects.toMatchObject({
			name: "NonRetryableRunError",
			errorType: "unsupported_output_type",
		});
		expect(tries).toBe(1);
	});

	it("tries anything else three times, as PostHog's judge retry policy does, then fails", async () => {
		let tries = 0;
		const h = harness({
			evaluation: judge,
			result: async () => {
				tries++;
				throw new Error("upstream unavailable");
			},
		});
		await expect(h.run(fixed)).rejects.toThrow("upstream unavailable");
		expect(tries).toBe(3);
	});
});

describe("plovent: the event", () => {
	it("is emitted with the unit's uuid, the run's start after settling, and the generation's ids", async () => {
		const h = harness();
		await h.run(
			workflowInputs(
				{ strategy: "fixed_window", window_seconds: 600 },
				{ session_id: "web-session" },
			),
		);
		expect(h.emitted).toEqual([
			{
				evaluation: evaluation(),
				project: PROJECT,
				trace_id: "trace-123",
				distinct_id: "user-1",
				session_id: "web-session",
				result: PASS,
				start_time: START + 600 * SECOND,
				target: "trace",
				ai_session_id: null,
				backfill_id: null,
				event_timestamp: null,
				uuid: evaluationEventUuid("eval-1", "trace-123"),
			},
		]);
	});

	it("names a session's unit, and a rerunning backfill's own uuid", async () => {
		const h = harness({ evaluation: evaluation({ target: "session" }) });
		await h.run(
			sessionInputs(
				{ strategy: "fixed_window", window_seconds: 60 },
				{ anchor: START, backfill_id: "bf-2", rerun_existing: true },
			),
		);
		expect(h.emitted[0]).toMatchObject({
			target: "session",
			ai_session_id: "session-abc",
			backfill_id: "bf-2",
			uuid: evaluationEventUuid("eval-1", "session-abc", { rerunBackfillId: "bf-2" }),
		});
		expect(h.sessionRuns[0]?.session_id).toBe("session-abc");
	});
});

describe("plovent: settling", () => {
	it("bars settling at the quiet period and the 15-second margin", () => {
		const at = (secondsAgo: number) => ({
			last_seen: FROZEN - secondsAgo * SECOND,
			event_count: 1,
		});
		expect(checkTraceSettled(at(44), FROZEN, 30).settled).toBe(false);
		expect(checkTraceSettled(at(45), FROZEN, 30).settled).toBe(true);
		expect(checkSessionSettled(at(44), FROZEN, 30).settled).toBe(false);
		expect(checkSessionSettled(at(45), FROZEN, 30).settled).toBe(true);
	});

	it("trips the runaway breaker past ten times a session run's cap, not at it", () => {
		expect(SESSION_RUNAWAY_CIRCUIT_BREAKER_EVENTS).toBe(25_000);
		const quietFor = (events: number) => ({ last_seen: FROZEN - 3_600_000, event_count: events });
		expect(checkSessionSettled(quietFor(25_000), FROZEN, 30).settled).toBe(true);
		expect(checkSessionSettled(quietFor(25_001), FROZEN, 30)).toMatchObject({
			type: "session_runaway",
		});
	});

	it("never waits for quiet past the maximum age, and probes nothing once it is out", async () => {
		const h = harness({ activity: active });
		await h.run(
			workflowInputs({ strategy: "inactivity", quiet_period_seconds: 1800, max_age_seconds: 1800 }),
		);
		expect(h.sleeps).toEqual([{ name: "wait for quiet", ms: 1800 * SECOND }]);
		expect(h.probes).toEqual([]);
		expect(h.calls).toEqual(["fetch", "execute", "emit"]);
	});

	it("pads the settle bar and the first wait with the landing lag", async () => {
		const h = harness({
			landingLagMs: 60 * SECOND,
			// Quiet for 330 s at each probe: past the quiet period and margin (315 s), short of the lag too.
			activity: (_probe, now, n) => ({
				last_seen: n === 1 ? now - 330 * SECOND : now - 400 * SECOND,
				event_count: 1,
			}),
		});
		await h.run(
			workflowInputs({ strategy: "inactivity", quiet_period_seconds: 300, max_age_seconds: 7200 }),
		);
		expect(h.sleeps[0]).toEqual({ name: "wait for quiet", ms: (300 + 15 + 60) * SECOND });
		expect(h.probes).toHaveLength(2);
	});

	it("reads a trace's later probes only since the last arrival seen, and a session's whole lookback", async () => {
		const trace = harness({
			activity: (_probe, now, n) =>
				n <= 2 ? { last_seen: now - 10 * SECOND, event_count: 1 } : quiet(_probe, now),
		});
		await trace.run(
			workflowInputs({ strategy: "inactivity", quiet_period_seconds: 300, max_age_seconds: 7200 }),
		);
		const [first, second] = trace.probes;
		const firstAt = START + 315 * SECOND;
		expect(first).toEqual({
			project: PROJECT,
			target: "trace",
			unit: "trace-123",
			events: LIVENESS_EVENTS,
			since: firstAt - 86_400 * SECOND,
		});
		expect(second?.since).toBe(firstAt - 10 * SECOND);
		const session = harness({ evaluation: evaluation({ target: "session" }), activity: active });
		await session.run(
			sessionInputs({ strategy: "inactivity", quiet_period_seconds: 60, max_age_seconds: 300 }),
		);
		// A 60-second quiet period probes every 15 s after its first 75.
		for (const [index, probe] of session.probes.entries()) {
			const at = START + 75 * SECOND + index * 15 * SECOND;
			expect(probe.since).toBe(at - 86_400 * SECOND);
		}
	});

	it("counts a probe whose read fails as one that did not settle", async () => {
		const h = harness({
			activity: (probe, now, n) => {
				if (n === 1) throw new Error("the query failed");
				return quiet(probe, now);
			},
		});
		const result = await h.run(
			workflowInputs({ strategy: "inactivity", quiet_period_seconds: 300, max_age_seconds: 7200 }),
		);
		expect(result.verdict).toBe(true);
		expect(h.probes).toHaveLength(2);
		expect(h.stepNames.filter((name) => name.endsWith("failed"))).toEqual([]);
	});
});

describe("plovent: the Workflow class", () => {
	it("runs a unit from its instance's creation, with its project's deployment", async () => {
		const h = harness();
		const asked: unknown[] = [];
		const Workflow = evaluationUnitsWorkflow<{ name: string }>((env, project) => {
			asked.push([env.name, project]);
			return h.deps;
		});
		const workflow = new Workflow({} as never, { name: "edge-self" });
		expect(workflow).toBeInstanceOf(WorkflowEntrypoint);
		const params = workflowInputs({ strategy: "fixed_window", window_seconds: 60 });
		const result = await workflow.run(
			{
				payload: params,
				timestamp: new Date(START),
				instanceId: "eval-eval-1-trace-trace-123",
			} as never,
			h.steps as never,
		);
		expect(asked).toEqual([["edge-self", PROJECT]]);
		expect(result.verdict).toBe(true);
		expect(h.traceRuns[0]?.window_start).toBe(START);
		expect(h.sleeps).toEqual([{ name: "wait out the window", ms: 60 * SECOND }]);
	});
});
