/**
 * A backfill's walk (`backfill.ts`), held to PostHog's tests of it at
 * 019dfc5109: posthog/temporal/ai_observability/test_evaluation_backfill.py,
 * 38 of its 45 cases, each named after PostHog's, a parameterized one's rows
 * after their values. PostHog runs its workflow with each activity mocked
 * and its activities against Postgres; here the activities are functions
 * over a `MemoryFlagStore`, the project's events are read by fakes of the
 * API's reads, the queue and the `EVALUATION_UNITS` binding record what they
 * are given, and the walk runs over a step runner that runs each step at
 * once and keeps each sleep's name and length, as `aggregate.test.ts` runs a
 * unit's.
 *
 * Where Plovent differs by design:
 * - A tick is one step that finds, starts and advances, where PostHog runs
 *   an activity for each and continues as new after each tick: PostHog's
 *   "continues as new" is the walk sleeping a minute and ticking again, and
 *   its failure count the walk's own, which the failed tick's sleep names.
 * - A generation's run is a message on the queue, carrying its generation
 *   as the SDK sent it (read back by uuid), not a child workflow; its id is
 *   the verdict's uuid the run will emit, which is the live run's unless the
 *   backfill reruns units. A trace's or session's run is an
 *   `EVALUATION_UNITS` instance, anchored at the unit's first generation.
 *   So a generation the live path ran is not skipped but counted dispatched:
 *   `test_existing_child_counts_as_skipped` runs on a trace target.
 * - A unit's settle config is resolved when it is started
 *   (`dispatch.ts`'s `resolveSettleConfig`), as the live path's is.
 * - Times are epoch ms, where PostHog's activities pass ISO strings.
 *
 * Left out:
 * - Temporal: the child workflow's start options (ABANDON, its id's reuse
 *   policy, its task queue), the halves of
 *   `test_dispatch_starts_one_child_per_candidate_and_advances_cursor` that
 *   assert them; and `test_a_cancelled_activity_ends_the_run_instead_of_counting_as_a_failure`:
 *   a cancel terminates the instance, and a tick that runs after it finds
 *   the backfill cancelled (`test_prepare_returns_finished_for_missing_or_terminal_row`).
 * - Telemetry: the "backfill finished" analytics event and its stop reason
 *   (`test_measuring_a_completed_run_reports_it_finished` (2),
 *   `test_a_count_that_keeps_failing_reports_the_run_without_a_remainder` (2),
 *   `test_failing_a_backfill_reports_it_once_as_failed`,
 *   `test_a_failed_capture_still_fails_the_backfill`); the halves of
 *   `test_prepare_cancels_the_row_when_the_evaluation_cannot_run` that read
 *   the event, whose cancel-once is asserted here by its time.
 *
 * Plovent's own, in the last `describe`: the settle horizon; a minute between
 * ticks; a walk that cannot finish within an instance's steps stopped and
 * counted; the daily cap; a generation too big to queue going through R2;
 * a rerun's runs; and the Workflow class.
 */

import { MemoryFlagStore } from "@plovent/flags";
import { WorkflowEntrypoint } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { INGESTION_LAG_MARGIN_SECONDS } from "./aggregate.ts";
import {
	advanceBackfillCursor,
	type AdvanceCursor,
	BACKFILL_MAX_CONSECUTIVE_FAILURES,
	BACKFILL_MAX_TICKS,
	BACKFILL_TICK_INTERVAL_MS,
	type BackfillCandidate,
	backfillChild,
	type BackfillSteps,
	backfillTick,
	type CandidatePage,
	type EvaluationBackfillDeps,
	type EvaluationBackfillParams,
	evaluationBackfillsWorkflow,
	findBackfillCandidates,
	MAX_BACKFILL_BATCH_SIZE,
	measureBackfillRemainder,
	prepareBackfillTick,
	putBackfill,
	readBackfill,
	runEvaluationBackfill,
	settleHorizonMs,
	type StoredEvaluationBackfill,
} from "./backfill.ts";
import { backfillVerdictTimestamp, evaluationEventUuid } from "./event.ts";
import type {
	EvaluationRunMessage,
	GenerationEvent,
	StoredEvaluation,
	UnitParams,
} from "./types.ts";

const HOUR = 3_600_000;
const WINDOW_START = Date.UTC(2026, 0, 1);
const WINDOW_END = Date.UTC(2026, 1, 1);
const UNIT_TIMESTAMP = Date.UTC(2026, 0, 15, 12);
const NOW = Date.UTC(2026, 1, 2, 9);
const PROJECT = "proj-1";
const PARAMS: EvaluationBackfillParams = { project: PROJECT, evaluation: "E", backfill: "B" };

/** PostHog's fixture's evaluation: Hog, on generations, running. */
function evaluation(fields: Partial<StoredEvaluation> = {}): StoredEvaluation {
	return {
		id: "E",
		name: "e",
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
		conditions: [],
		target: "generation",
		target_config: {},
		model_configuration: null,
		created_at: NOW - 2 * HOUR,
		updated_at: NOW - 2 * HOUR,
		created_by: null,
		deleted: false,
		...fields,
	};
}

/** PostHog's fixture's backfill: the window, generations, no conditions, ten units. */
function backfill(fields: Partial<StoredEvaluationBackfill> = {}): StoredEvaluationBackfill {
	return {
		id: "B",
		evaluation_id: "E",
		window_start: WINDOW_START,
		window_end: WINDOW_END,
		status: "running",
		target: "generation",
		conditions: [],
		rerun_existing: false,
		cursor_timestamp: null,
		cursor_unit_id: "",
		total_count: 10,
		dispatched_count: 0,
		skipped_count: 0,
		failed_count: 0,
		remaining_count: null,
		created_by: null,
		created_at: NOW - HOUR,
		updated_at: NOW - HOUR,
		finished_at: null,
		...fields,
	};
}

/** PostHog's `_candidate`. */
const candidate = (unitId: string): BackfillCandidate => ({
	unit_id: unitId,
	unit_timestamp: UNIT_TIMESTAMP,
	distinct_id: `distinct-${unitId}`,
	session_id: `web-${unitId}`,
	trace_id: `trace-${unitId}`,
});

/** PostHog's `_found`, as the candidates read answers it. */
const found = (candidates: BackfillCandidate[], exhausted = false): CandidatePage => ({
	candidates,
	next_cursor_timestamp: UNIT_TIMESTAMP,
	next_cursor_unit_id: candidates.at(-1)?.unit_id ?? "",
	exhausted,
});

/** A candidate's generation, as the read back answers it. */
const generationOf = (
	unit: BackfillCandidate,
	more: Record<string, unknown> = {},
): GenerationEvent => ({
	uuid: unit.unit_id,
	event: "$ai_generation",
	distinct_id: unit.distinct_id,
	timestamp: new Date(unit.unit_timestamp).toISOString(),
	properties: { $ai_trace_id: unit.trace_id, ...more },
});

interface WorldOptions {
	evaluation?: Partial<StoredEvaluation>;
	backfill?: Partial<StoredEvaluationBackfill> | null;
	/** The pages the candidates read answers, in turn; or what it throws. */
	pages?: Array<CandidatePage | Error>;
	/** What the count answers, or throws. */
	count?: { to_evaluate: number; already_judged: number } | Error;
	/** The units whose instances exist already. */
	existing?: string[];
	/** Refuses any batch holding one of these units' runs. */
	refuse?: string[];
	/** Throws on the first evaluation document reads, so many times. */
	storeFailures?: number;
	batchSize?: number;
	dailyRuns?: number;
	spill?: boolean;
	more?: Record<string, unknown>;
}

/** A project with PostHog's fixture in its flags object, and fakes of what the walk reaches. */
async function world(options: WorldOptions = {}) {
	const flags = new MemoryFlagStore();
	await flags.putEvaluationDoc("evaluation", evaluation(options.evaluation) as never);
	if (options.backfill !== null) await putBackfill(flags, backfill(options.backfill ?? {}));
	const clock = { now: NOW };
	const calls: string[] = [];
	const candidateReads: Array<Record<string, unknown>> = [];
	const countReads: Array<Record<string, unknown>> = [];
	const sent: EvaluationRunMessage[][] = [];
	const created: Array<{ id: string; params: UnitParams }[]> = [];
	const spilled = new Map<string, string>();
	const pages = [...(options.pages ?? [])];
	let storeFailures = options.storeFailures ?? 0;
	const deps: EvaluationBackfillDeps = {
		store: {
			evaluationDoc: async (kind, id) => {
				if (storeFailures > 0) {
					storeFailures--;
					throw new Error("postgres is down");
				}
				return flags.evaluationDoc(kind, id);
			},
			putEvaluationDoc: (kind, doc, write) => flags.putEvaluationDoc(kind, doc, write),
			admitEvaluationRuns: (day, wanted, cap) => flags.admitEvaluationRuns(day, wanted, cap),
		},
		reads: {
			candidates: async (read) => {
				calls.push("find");
				candidateReads.push(read as unknown as Record<string, unknown>);
				const next = pages.shift() ?? found([], true);
				if (next instanceof Error) throw next;
				return next;
			},
			count: async (read) => {
				calls.push("count");
				countReads.push(read as unknown as Record<string, unknown>);
				const count = options.count ?? { to_evaluate: 0, already_judged: 0 };
				if (count instanceof Error) throw count;
				return count;
			},
			generations: async (units) => {
				calls.push("generations");
				return units.map((unit) => generationOf(unit, options.more));
			},
		},
		send: async (messages) => {
			if (messages.some((message) => options.refuse?.includes(message.event?.uuid ?? "")))
				throw new Error("the queue refused the batch");
			sent.push(messages);
		},
		...(options.spill
			? { spill: async (key: string, body: string) => void spilled.set(key, body) }
			: {}),
		createUnits: async (batch) => {
			if (batch.some((unit) => options.refuse?.includes(unit.params.unit)))
				throw new Error("workflows refused the batch");
			created.push(batch);
			return batch
				.filter((unit) => !options.existing?.includes(unit.params.unit))
				.map((unit) => unit.id);
		},
		...(options.dailyRuns === undefined ? {} : { dailyRuns: options.dailyRuns }),
		...(options.batchSize === undefined ? { batchSize: 100 } : { batchSize: options.batchSize }),
		now: () => clock.now,
	};
	const stored = async () => (await readBackfill(flags, "B")) as StoredEvaluationBackfill;
	return { flags, deps, clock, calls, candidateReads, countReads, sent, created, spilled, stored };
}

/** A step runner that runs each step at once and keeps what it did: a step's name, a sleep's name and length. */
function testSteps() {
	const log: string[] = [];
	const steps: BackfillSteps = {
		do: async (name, _config, run) => {
			log.push(name);
			return run();
		},
		sleep: async (name, ms) => {
			log.push(`sleep: ${name} (${ms} ms)`);
		},
	};
	return { steps, log };
}

/** The advance of PostHog's `_advance`: from no cursor to u3 at the unit's time. */
const advanceOf = (fields: Partial<AdvanceCursor> = {}): AdvanceCursor => ({
	expected_cursor_timestamp: null,
	expected_cursor_unit_id: "",
	new_cursor_timestamp: UNIT_TIMESTAMP,
	new_cursor_unit_id: "u3",
	dispatched_delta: 1,
	skipped_delta: 0,
	failed_delta: 0,
	exhausted: false,
	...fields,
});

describe("TestEvaluationBackfillWorkflow", () => {
	it("test_finished_tick_returns_without_dispatch", async () => {
		const { deps, calls, sent, created } = await world({ backfill: { status: "completed" } });
		const { steps, log } = testSteps();

		await runEvaluationBackfill(steps, PARAMS, deps);

		expect(log).toEqual(["tick 1"]);
		expect(calls).toEqual([]);
		expect(sent).toEqual([]);
		expect(created).toEqual([]);
	});

	it("test_dispatch_starts_one_child_per_candidate_and_advances_cursor", async () => {
		const units = [candidate("u1"), candidate("u2"), candidate("u3")];
		const { deps, sent, stored } = await world({ pages: [found(units)] });

		const result = await backfillTick(deps, PARAMS);

		expect(sent.flat()).toEqual(
			units.map((unit) => ({
				kind: "evaluation_run",
				project: PROJECT,
				evaluation: "E",
				target: "generation",
				event: generationOf(unit),
				trace_id: unit.trace_id,
				ai_session_id: null,
				session_id: null,
				condition_id: "",
				backfill_id: "B",
			})),
		);
		const row = await stored();
		expect([row.dispatched_count, row.skipped_count]).toEqual([3, 0]);
		expect([row.cursor_timestamp, row.cursor_unit_id]).toEqual([UNIT_TIMESTAMP, "u3"]);
		expect(row.status).toBe("running");
		// The walk goes on, a minute later.
		expect(result).toEqual({ finished: false, wait_ms: BACKFILL_TICK_INTERVAL_MS });
	});

	it("test_existing_child_counts_as_skipped", async () => {
		const { deps, stored } = await world({
			evaluation: { target: "trace", target_config: { window_seconds: 30 } },
			backfill: { target: "trace" },
			pages: [found([candidate("u1"), candidate("u2"), candidate("u3")])],
			existing: ["u2"],
		});

		await backfillTick(deps, PARAMS);

		const row = await stored();
		expect([row.dispatched_count, row.skipped_count]).toEqual([2, 1]);
	});

	it("test_a_start_failure_counts_as_failed", async () => {
		const { deps, sent, stored } = await world({
			pages: [found([candidate("u1"), candidate("u2"), candidate("u3")])],
			refuse: ["u2"],
		});

		await backfillTick(deps, PARAMS);

		const row = await stored();
		expect([row.dispatched_count, row.skipped_count, row.failed_count]).toEqual([2, 0, 1]);
		expect(sent.flat().map((message) => message.event?.uuid)).toEqual(["u1", "u3"]);
	});

	it("test_exhausted_page_finishes_without_continue_as_new", async () => {
		const { deps, calls, stored } = await world({
			pages: [found([candidate("u1")], true)],
			count: { to_evaluate: 4, already_judged: 0 },
		});
		const { steps, log } = testSteps();

		await runEvaluationBackfill(steps, PARAMS, deps);

		const row = await stored();
		expect(row.status).toBe("completed");
		// The remainder is counted after the advance completed the backfill, never before it.
		expect(calls).toEqual(["find", "generations", "count"]);
		expect(row.remaining_count).toBe(3);
		expect(log).toEqual(["tick 1"]);
	});

	it.each(["prepare", "find"] as const)(
		"test_failing_tick_continues_as_new_with_an_incremented_failure_count %s",
		async (failing) => {
			const { deps, stored } = await world(
				failing === "prepare"
					? { storeFailures: 1, pages: [found([], true)] }
					: { pages: [new Error("postgres is down"), found([], true)] },
			);
			const { steps, log } = testSteps();

			await runEvaluationBackfill(steps, PARAMS, deps);

			expect(log).toEqual([
				"tick 1",
				`sleep: wait after tick 1, failed 1 in a row (${BACKFILL_TICK_INTERVAL_MS} ms)`,
				"tick 2",
			]);
			expect(log).not.toContain("stop after failed ticks");
			expect((await stored()).status).toBe("completed");
		},
	);

	it("test_repeated_failures_cancel_the_backfill_instead_of_looping_forever", async () => {
		const { deps, stored } = await world({
			pages: Array.from(
				{ length: BACKFILL_MAX_CONSECUTIVE_FAILURES + 1 },
				() => new Error("clickhouse is down"),
			),
		});
		const { steps, log } = testSteps();

		await runEvaluationBackfill(steps, PARAMS, deps);

		expect(log.at(-1)).toBe("stop after failed ticks");
		expect(log.filter((entry) => entry.startsWith("tick "))).toHaveLength(
			BACKFILL_MAX_CONSECUTIVE_FAILURES,
		);
		const row = await stored();
		expect(row.status).toBe("cancelled");
		expect(row.finished_at).toBe(NOW);
	});

	it.each([
		[
			"generation",
			{
				kind: "evaluation_run",
				project: PROJECT,
				evaluation: "E",
				target: "generation",
				event: {
					uuid: "u1",
					event: "$ai_generation",
					distinct_id: "distinct-u1",
					timestamp: new Date(UNIT_TIMESTAMP).toISOString(),
					properties: { $ai_trace_id: "trace-u1" },
				},
				trace_id: "trace-u1",
				ai_session_id: null,
				session_id: null,
				condition_id: "",
				backfill_id: "B",
			},
		],
		[
			"trace",
			{
				project: PROJECT,
				evaluation: "E",
				target: "trace",
				unit: "u1",
				trace_id: "u1",
				ai_session_id: null,
				session_id: "web-u1",
				distinct_id: "distinct-u1",
				first_seen: UNIT_TIMESTAMP,
				settle: { strategy: "fixed_window", window_seconds: 30 },
				backfill_id: "B",
				anchor: UNIT_TIMESTAMP,
			},
		],
		[
			"session",
			{
				project: PROJECT,
				evaluation: "E",
				target: "session",
				unit: "u1",
				trace_id: "",
				ai_session_id: "u1",
				session_id: "web-u1",
				distinct_id: "distinct-u1",
				first_seen: UNIT_TIMESTAMP,
				settle: { strategy: "fixed_window", window_seconds: 30 },
				backfill_id: "B",
				anchor: UNIT_TIMESTAMP,
			},
		],
	] as const)(
		"test_child_inputs_carry_the_unit_in_the_field_its_target_reads %s",
		async (target, expected) => {
			const { deps, sent, created } = await world({
				evaluation: { target, target_config: { window_seconds: 30 } },
				backfill: { target },
				pages: [found([candidate("u1")])],
			});

			await backfillTick(deps, PARAMS);

			const started = target === "generation" ? sent.flat()[0] : created.flat()[0]?.params;
			expect(started).toEqual(expected);
		},
	);
});

describe("evaluation_backfill", () => {
	it.each([
		["generation", "generation", false, "U", { kind: "run", uuid: evaluationEventUuid("E", "U") }],
		[
			"generation, rerun",
			"generation",
			true,
			"U",
			{ kind: "run", uuid: evaluationEventUuid("E", "U", { rerunBackfillId: "B" }) },
		],
		["trace", "trace", false, "U", { kind: "unit", id: "eval-E-trace-U" }],
		["session", "session", false, "U", { kind: "unit", id: "eval-E-session-U" }],
		["trace, rerun", "trace", true, "U", { kind: "unit", id: "backfill-B-trace-U" }],
		// The md5 the live path falls back to: without the same, a backfill's unit would not
		// collide with the live path's instance.
		[
			"trace, 129 characters",
			"trace",
			false,
			"t".repeat(129),
			{ kind: "unit", id: "eval-E-trace-4670e99bfd94a7cdfa2de20b9a018676" },
		],
	] as const)(
		"test_child_workflow_ids_match_live_scheduler_unless_rerun %s",
		(_case, target, rerunExisting, unitId, expected) => {
			const child = backfillChild({
				evaluationId: "E",
				target,
				unitId,
				backfillId: "B",
				rerunExisting,
			});

			expect(child).toEqual(expected);
			// A generation the live path ran emitted this very uuid, unless the backfill reruns it.
			if (target === "generation")
				expect(child.kind === "run" && child.uuid === evaluationEventUuid("E", unitId)).toBe(
					!rerunExisting,
				);
		},
	);

	it("test_backfill_verdict_timestamps_are_stable_and_stay_inside_the_unit_second", () => {
		const first = backfillVerdictTimestamp(UNIT_TIMESTAMP, "E", "bf-1", "u1");

		expect(first).toBe(backfillVerdictTimestamp(UNIT_TIMESTAMP, "E", "bf-1", "u1"));
		// Each of the three ids has to move the offset, or verdicts that differ only in that id keep
		// sharing an ingestion dedup key and all but one are dropped.
		expect(first).not.toBe(backfillVerdictTimestamp(UNIT_TIMESTAMP, "E", "bf-2", "u1"));
		expect(first).not.toBe(backfillVerdictTimestamp(UNIT_TIMESTAMP, "E2", "bf-1", "u1"));
		expect(first).not.toBe(backfillVerdictTimestamp(UNIT_TIMESTAMP, "E", "bf-1", "u2"));
		// Ingestion keeps millisecond precision, so the spread is about 1000 usable buckets.
		for (const unitId of ["u1", "u2", "u3"]) {
			const offset = backfillVerdictTimestamp(UNIT_TIMESTAMP, "E", "bf-1", unitId) - UNIT_TIMESTAMP;
			expect(offset).toBeGreaterThanOrEqual(0);
			expect(offset).toBeLessThan(1000);
		}
	});
});

describe("TestEvaluationBackfillActivities", () => {
	it.each([
		[1, 15, 0, false, 14, 0],
		[3000, 0, 0, false, 3000, 0],
		[1, 0, 0, false, 5, 4],
		[0, 3, 1, false, 1, 1],
		[0, 3, 1, false, 0, 0],
		[0, 3, 1, true, 1, 0],
	] as const)(
		"test_remainder_discounts_every_unit_the_run_covered %i %i %i %s %i %i",
		async (dispatched, skipped, failed, rerun, counted, expected) => {
			const { deps, stored, countReads } = await world({
				backfill: {
					dispatched_count: dispatched,
					skipped_count: skipped,
					failed_count: failed,
					rerun_existing: rerun,
				},
				count: { to_evaluate: counted, already_judged: 0 },
			});

			await measureBackfillRemainder(deps, "B");

			expect((await stored()).remaining_count).toBe(expected);
			// Plovent: what holds no result at all, whether or not the run reran units.
			expect(countReads[0]?.rerun_existing).toBe(false);
		},
	);

	it.each(["completed", "cancelled", null] as const)(
		"test_prepare_returns_finished_for_missing_or_terminal_row %s",
		async (status) => {
			const { deps } = await world(status === null ? { backfill: null } : { backfill: { status } });

			const result = await prepareBackfillTick(deps, "B");

			expect(result.action).toBe("finished");
		},
	);

	it.each([
		["evaluation_deleted", { deleted: true }],
		// No run exists for this type, so no unit could ever be started.
		["unsupported_evaluation_type", { evaluation_type: "not_a_real_type" }],
		// Nothing tells the loop a paused evaluation came back, so holding the cursor would
		// leave the row running and the walk ticking forever.
		["evaluation_disabled", { enabled: false }],
	] as const)(
		"test_prepare_cancels_the_row_when_the_evaluation_cannot_run %s",
		async (_stopReason, update) => {
			const { deps, clock, stored } = await world({
				evaluation: update as Partial<StoredEvaluation>,
			});

			const result = await prepareBackfillTick(deps, "B");
			clock.now += HOUR;
			await prepareBackfillTick(deps, "B");

			expect(result.action).toBe("finished");
			const row = await stored();
			expect(row.status).toBe("cancelled");
			// Cancelled once: the second prepare found it finished and changed nothing.
			expect(row.finished_at).toBe(NOW);
		},
	);

	it.each([
		[7, 7],
		[0, 1],
		[-5, 1],
		[MAX_BACKFILL_BATCH_SIZE * 10, MAX_BACKFILL_BATCH_SIZE],
	] as const)(
		"test_prepare_dispatches_with_a_clamped_batch_size %i %i",
		async (configured, expected) => {
			const { deps } = await world({ batchSize: configured });

			const result = await prepareBackfillTick(deps, "B");

			expect(result).toEqual({
				action: "dispatch",
				evaluation_id: "E",
				target: "generation",
				evaluation_type: "hog",
				// A generation evaluation carries no settle config.
				settle: {},
				rerun_existing: false,
				batch_size: expected,
			});
		},
	);

	it("test_find_serializes_candidates_and_cursor", async () => {
		const { deps, candidateReads } = await world({
			backfill: { cursor_timestamp: UNIT_TIMESTAMP + HOUR, cursor_unit_id: "u0" },
			pages: [
				{
					candidates: [
						{
							unit_id: "u1",
							unit_timestamp: UNIT_TIMESTAMP,
							distinct_id: "d1",
							session_id: "web-1",
							trace_id: "t1",
						},
					],
					next_cursor_timestamp: UNIT_TIMESTAMP,
					next_cursor_unit_id: "u1",
					exhausted: true,
				},
			],
		});

		const result = await findBackfillCandidates(deps, "B", 5);

		expect(candidateReads[0]?.cursor_timestamp).toBe(UNIT_TIMESTAMP + HOUR);
		expect(candidateReads[0]?.cursor_unit_id).toBe("u0");
		expect(candidateReads[0]?.limit).toBe(5);
		expect(result.candidates).toEqual([
			{
				unit_id: "u1",
				unit_timestamp: UNIT_TIMESTAMP,
				distinct_id: "d1",
				session_id: "web-1",
				trace_id: "t1",
			},
		]);
		expect([result.next_cursor_timestamp, result.next_cursor_unit_id]).toEqual([
			UNIT_TIMESTAMP,
			"u1",
		]);
		expect([result.started_from_cursor_timestamp, result.started_from_cursor_unit_id]).toEqual([
			UNIT_TIMESTAMP + HOUR,
			"u0",
		]);
		expect(result.exhausted).toBe(true);
	});

	it("test_advance_is_idempotent_on_retry", async () => {
		const { deps, stored } = await world();
		const advance = advanceOf({ dispatched_delta: 3, skipped_delta: 1, failed_delta: 2 });

		const first = await advanceBackfillCursor(deps, "B", advance);
		const second = await advanceBackfillCursor(deps, "B", advance);

		const row = await stored();
		expect([row.dispatched_count, row.skipped_count, row.failed_count]).toEqual([3, 1, 2]);
		expect(row.cursor_unit_id).toBe("u3");
		expect(first.finished).toBe(false);
		// The second call matched nothing because the first already moved the cursor. Reading that
		// as finished would end the loop with the row still running and the window half walked.
		expect(second.finished).toBe(false);
	});

	it("test_advance_marks_completed_when_exhausted", async () => {
		const { deps, stored } = await world();

		const result = await advanceBackfillCursor(deps, "B", advanceOf({ exhausted: true }));

		expect(result.finished).toBe(true);
		const row = await stored();
		expect(row.status).toBe("completed");
		expect(row.finished_at).not.toBeNull();
	});

	it("test_advance_loses_to_concurrent_cancel", async () => {
		const { deps, stored } = await world({ backfill: { status: "cancelled", finished_at: NOW } });

		const result = await advanceBackfillCursor(deps, "B", advanceOf());

		expect(result.finished).toBe(true);
		const row = await stored();
		expect(row.status).toBe("cancelled");
		expect(row.dispatched_count).toBe(0);
	});
});

describe("Plovent: a backfill's walk", () => {
	it("holds a trace or session back by its settle plan's maximum age, and a generation not at all", () => {
		expect(settleHorizonMs("generation", { window_seconds: 900 })).toBe(0);
		expect(settleHorizonMs("trace", { strategy: "fixed_window", window_seconds: 900 })).toBe(
			(900 + INGESTION_LAG_MARGIN_SECONDS) * 1000,
		);
		expect(
			settleHorizonMs("session", {
				strategy: "inactivity",
				quiet_period_seconds: 3600,
				max_age_seconds: 604_800,
			}),
		).toBe((604_800 + INGESTION_LAG_MARGIN_SECONDS) * 1000);
	});

	it("ticks a minute apart until a tick finds the window spent", async () => {
		const { deps, stored } = await world({
			pages: [found([candidate("u1")]), found([candidate("u2")]), found([], true)],
		});
		const { steps, log } = testSteps();

		await runEvaluationBackfill(steps, PARAMS, deps);

		const wait = `(${BACKFILL_TICK_INTERVAL_MS} ms)`;
		expect(log).toEqual([
			"tick 1",
			`sleep: wait after tick 1 ${wait}`,
			"tick 2",
			`sleep: wait after tick 2 ${wait}`,
			"tick 3",
		]);
		expect((await stored()).dispatched_count).toBe(2);
	});

	it("counts failed ticks in a row only: one that succeeds starts the count again", async () => {
		const failed = () => new Error("clickhouse is down");
		const { deps, stored } = await world({
			pages: [
				failed(),
				found([candidate("u1")]),
				failed(),
				failed(),
				failed(),
				failed(),
				found([], true),
			],
		});
		const { steps, log } = testSteps();

		await runEvaluationBackfill(steps, PARAMS, deps);

		expect(log).not.toContain("stop after failed ticks");
		expect(log.filter((entry) => entry.startsWith("tick "))).toHaveLength(7);
		expect((await stored()).status).toBe("completed");
	});

	it("stops a walk its instance's steps cannot hold, and counts what it left", async () => {
		const { deps, stored } = await world({
			pages: Array.from({ length: BACKFILL_MAX_TICKS + 1 }, () => found([])),
			count: { to_evaluate: 7, already_judged: 0 },
		});
		const { steps, log } = testSteps();

		await runEvaluationBackfill(steps, PARAMS, deps);

		expect(log.filter((entry) => entry.startsWith("tick "))).toHaveLength(BACKFILL_MAX_TICKS);
		expect(log.at(-1)).toBe("stop at the step budget");
		const row = await stored();
		expect(row.status).toBe("cancelled");
		expect(row.remaining_count).toBe(7);
	});

	it("holds a judge's page to what is left of the day's runs, and waits for the next day without any", async () => {
		const room = await world({
			evaluation: { evaluation_type: "llm_judge" },
			dailyRuns: 10,
			pages: [found([candidate("u1")])],
		});
		await room.flags.admitEvaluationRuns(new Date(NOW).toISOString().slice(0, 10), 7, 10);
		await backfillTick(room.deps, PARAMS);
		expect(room.candidateReads[0]?.limit).toBe(3);

		const full = await world({ evaluation: { evaluation_type: "llm_judge" }, dailyRuns: 10 });
		await full.flags.admitEvaluationRuns(new Date(NOW).toISOString().slice(0, 10), 10, 10);
		const result = await backfillTick(full.deps, PARAMS);
		const nextDay = Date.UTC(2026, 1, 3);
		expect(result).toEqual({ finished: false, wait_ms: nextDay - NOW + 60_000 });
		expect(full.calls).toEqual([]);

		// Hog calls no model: the cap does not hold it.
		const hog = await world({ dailyRuns: 10, pages: [found([candidate("u1")])] });
		await hog.flags.admitEvaluationRuns(new Date(NOW).toISOString().slice(0, 10), 10, 10);
		await backfillTick(hog.deps, PARAMS);
		expect(hog.candidateReads[0]?.limit).toBe(100);
	});

	it("puts a generation too big to queue in R2, and counts it dispatched", async () => {
		const { deps, sent, spilled, stored } = await world({
			pages: [found([candidate("u1")])],
			spill: true,
			more: { $ai_input: "x".repeat(200_000) },
		});

		await backfillTick(deps, PARAMS);

		expect(sent.flat()).toEqual([
			expect.objectContaining({
				evaluation: "E",
				backfill_id: "B",
				spilled: "evaluations/spill/proj-1/u1-E.json",
			}),
		]);
		expect(spilled.size).toBe(1);
		expect((await stored()).dispatched_count).toBe(1);
	});

	it("marks a rerun's runs, so each verdict stands beside the unit's first", async () => {
		const { deps, sent, created } = await world({
			backfill: { rerun_existing: true },
			pages: [found([candidate("u1")])],
		});
		await backfillTick(deps, PARAMS);
		expect(sent.flat()[0]).toMatchObject({ backfill_id: "B", rerun_existing: true });

		const units = await world({
			evaluation: { target: "session" },
			backfill: { target: "session", rerun_existing: true },
			pages: [found([candidate("u1")])],
		});
		await backfillTick(units.deps, PARAMS);
		expect(units.created.flat()[0]).toMatchObject({
			id: "backfill-B-session-u1",
			params: { backfill_id: "B", rerun_existing: true, anchor: UNIT_TIMESTAMP },
		});
		expect(created).toEqual([]);
	});

	it("runs as the Workflow a Worker exports", async () => {
		const { deps, stored } = await world({ pages: [found([candidate("u1")], true)] });
		const Workflow = evaluationBackfillsWorkflow<Record<string, never>>((_env, project) => {
			expect(project).toBe(PROJECT);
			return deps;
		});
		expect(Workflow.prototype).toBeInstanceOf(WorkflowEntrypoint);
		const instance = new Workflow({} as never, {} as never);
		await instance.run(
			{ payload: PARAMS, timestamp: new Date(NOW), instanceId: "backfill-B" } as never,
			{
				do: async (_name: string, _config: unknown, run: () => Promise<unknown>) => run(),
				sleep: async () => undefined,
			} as never,
		);
		expect((await stored()).status).toBe("completed");
	});
});
