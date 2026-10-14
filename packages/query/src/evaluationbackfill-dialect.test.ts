/**
 * A backfill's candidates and count as SQL (`evaluationbackfill.ts`), held to
 * PostHog's tests of them at 019dfc5109,
 * products/ai_observability/backend/test/test_backfill_candidates.py: 30 of
 * its 31 cases, each named as PostHog names it, a parameterized one's rows
 * after their values. Every case's plans run in DuckDB and in DataFusion,
 * Basin SQL's engine, over the same events, and must answer alike; the
 * case's assertions are then PostHog's, on that answer. Every plan is also
 * held to Basin SQL's documented subset and to its project.
 *
 * Where plovent differs by design:
 * - The conditions are a question's filters (`FilterNode`), as the API reads
 *   PostHog's property filters into them; here they are written as such.
 * - `$session_id` is in the `session_id` column, where ingest keeps it.
 * - Every property is in `properties`: PostHog's heavy filters, which read
 *   `ai_events` in a second query, are the same filter here. Its two tests
 *   of what they find (`test_a_unit_with_no_trace_id_is_still_judged_by_a_heavy_filter`,
 *   `test_a_heavy_filter_settles_on_ai_events_and_drops_what_does_not_match`)
 *   are ported; the one of where they read,
 *   `test_a_condition_on_a_heavy_property_reads_the_native_ai_events_column`,
 *   is left out.
 *
 * plovent's own, in the last `describe`s: the bucket in SQL is ingest's
 * (`@plovent/evaluations`' `dispatch.ts`, its `checkRolloutPercentage`) over
 * a thousand keys and several rollouts, in both engines, and a unit at the
 * threshold's own bucket is left out as ingest leaves it; a trace id sent as
 * a number is the unit ingest samples by; a page, not just the count, leaves
 * out a unit already judged; and a page's generations read back as the SDK
 * sent them.
 */

import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { checkRolloutPercentage } from "../../evaluations/src/dispatch.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, duckRows, hasDuckDb, hasUv } from "./engines.fixture.ts";
import {
	type BackfillCandidatePage,
	type BackfillConditionSet,
	type BackfillTarget,
	backfillCandidatePage,
	backfillCandidatesQuery,
	backfillCountQuery,
	backfillGenerationsQuery,
	backfillScanStart,
	backfillScopeOf,
	BACKFILL_MAX_ID_BYTES,
	rolloutBucketSql,
	rolloutThreshold,
} from "./evaluationbackfill.ts";
import type { FilterNode } from "./filters.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { QueryPlan } from "./types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BASE = Date.parse("2026-08-01T12:00:00Z");
const WINDOW_START = BASE - HOUR;
const WINDOW_END = BASE + DAY;
const EVALUATION = "0199c0de-0000-7000-8000-00000000e0a1";
const MINUTE = 60_000;

/** `YYYY-MM-DD HH:MM:SS.mmm`, as `Made` takes a time. */
const at = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");

/** PostHog's `_generation_uuid`: `str(uuid.UUID(int=index))`. */
const generationUuid = (index: number) =>
	`00000000-0000-0000-0000-${index.toString(16).padStart(12, "0")}`;

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

/**
 * A generation as ingest stores one, PostHog's `_write_generations`: its
 * `$session_id` in the session column, its distinct id `d-{trace}`.
 */
function generation(
	uuid: string,
	offset: number,
	properties: Record<string, unknown>,
	session: string | null = null,
	person = String(properties.$ai_trace_id ?? "untraced"),
): Made {
	return {
		person,
		event: "$ai_generation",
		at: at(BASE + offset),
		id: uuid,
		session,
		properties,
	};
}

/** PostHog's fixture: one trace carries two generations, so trace and session grouping collapses. */
const FIXTURE: Array<[label: string, trace: string, offset: number, model: string]> = [
	["g1", "t1", 0, "gpt-4o"],
	["g2", "t1", MINUTE, "gpt-4o"],
	["g3", "t2", HOUR, "gpt-4o-mini"],
	["g4", "t3", 2 * HOUR, "gpt-4o"],
];
const UUIDS: Record<string, string> = Object.fromEntries(
	FIXTURE.map(([label], index) => [label, generationUuid(index + 1)]),
);
const SETUP: Made[] = FIXTURE.map(([label, trace, offset, model]) =>
	generation(
		UUIDS[label] as string,
		offset,
		{
			$ai_trace_id: trace,
			$ai_session_id: `s-${trace}`,
			$ai_model: model,
			$ai_input: "hello there",
		},
		`web-${trace}`,
	),
);

/** PostHog's `_create_generations`: a trace's generation with its ids alone. */
const created = (index: number, trace: string, offset: number): Made =>
	generation(generationUuid(index), offset, { $ai_trace_id: trace, $ai_session_id: `s-${trace}` });

/** An `$ai_evaluation`, as `_create_event` writes one. */
const verdict = (time: number, properties: Record<string, unknown>, id: string): Made => ({
	person: "d",
	event: "$ai_evaluation",
	at: at(time),
	id,
	properties,
});

const modelIs = (model: string): FilterNode => ({
	type: "event",
	key: "$ai_model",
	operator: "exact",
	value: [model],
});

const inputHas = (text: string): FilterNode => ({
	type: "event",
	key: "$ai_input",
	operator: "icontains",
	value: [text],
});

/** The events every case reads, PostHog's `setUp` and what the case adds. */
function world(more: Made[] = []) {
	const events = [...SETUP, ...more];
	const { engine, done } = madeEngine(events);
	cleanups.push(done);
	const tables = madeFusionTables(events);
	/** The plan run in both engines, which must agree: DuckDB's rows. */
	const run = async (build: (dialect: "duckdb" | "r2sql") => QueryPlan) => {
		const duck = (await engine.run(build("duckdb"))).rows;
		const fusion = datafusionWith(build("r2sql").sql, tables);
		expect(comparable(fusion), "DataFusion answers as DuckDB does").toEqual(comparable(duck));
		return duck;
	};
	const given = (dialect: "duckdb" | "r2sql") => ({
		project: "test",
		catalog: LOCAL_CATALOG,
		dialect,
	});

	interface Read {
		target?: BackfillTarget;
		settle_horizon_ms?: number;
		sets?: BackfillConditionSet[];
		window_start?: number;
		window_end?: number;
		rerun_existing?: boolean;
	}
	const scopeOf = (read: Read, target: BackfillTarget) => ({
		evaluation_id: EVALUATION,
		target: read.target ?? target,
		settle_horizon_ms: read.settle_horizon_ms ?? 0,
		sets: read.sets ?? [],
		window: { start: read.window_start ?? WINDOW_START, end: read.window_end ?? WINDOW_END },
	});

	/** PostHog's `_scope`: a trace count, rerunning, unless said. */
	const scope = async (read: Read = {}) => {
		const scoped = scopeOf(read, "trace");
		const rows = await run((dialect) => backfillCountQuery(scoped, given(dialect)));
		return backfillScopeOf(rows[0], read.rerun_existing ?? true);
	};
	const count = async (read: Read = {}) => (await scope(read)).to_evaluate;

	/** PostHog's `_fetch`: a generation page of three, rerunning, unless said. */
	const fetch = async (
		read: Read & { cursor_timestamp?: number | null; cursor_unit_id?: string; limit?: number } = {},
	): Promise<BackfillCandidatePage> => {
		const page = {
			...scopeOf(read, "generation"),
			rerun_existing: read.rerun_existing ?? true,
			cursor_timestamp: read.cursor_timestamp ?? null,
			cursor_unit_id: read.cursor_unit_id ?? "",
			limit: read.limit ?? 3,
		};
		const rows = await run((dialect) => backfillCandidatesQuery(page, given(dialect)));
		return backfillCandidatePage(rows, {
			limit: page.limit,
			scan_start: backfillScanStart(
				page.window.start,
				page.cursor_timestamp,
				page.settle_horizon_ms,
			),
			window_start: page.window.start,
		});
	};

	/** PostHog's `_walk`: every page, to the end. */
	const walk = async (read: Read & { limit: number }) => {
		const walked: BackfillCandidatePage["candidates"] = [];
		let cursor: { cursor_timestamp: number | null; cursor_unit_id: string } = {
			cursor_timestamp: null,
			cursor_unit_id: "",
		};
		for (let pages = 0; pages < 50; pages++) {
			const page = await fetch({ ...read, ...cursor });
			walked.push(...page.candidates);
			if (page.exhausted) return walked;
			cursor = {
				cursor_timestamp: page.next_cursor_timestamp,
				cursor_unit_id: page.next_cursor_unit_id,
			};
		}
		throw new Error("the walk did not end");
	};

	return { run, given, scope, count, fetch, walk };
}

describe.skipIf(!hasDuckDb() || !hasUv())("TestBackfillCandidates", () => {
	it.each([
		["generation", 4],
		["trace", 3],
		["session", 3],
	] as const)(
		"test_counts_every_unit_in_window_without_conditions %s",
		async (target, expected) => {
			expect(await world().count({ target })).toBe(expected);
		},
	);

	it("test_window_bounds_exclude_units_outside_the_range", async () => {
		const { count } = world();
		expect(await count({ target: "generation", window_end: BASE + MINUTE })).toBe(1);
		expect(await count({ target: "generation", window_start: BASE + HOUR })).toBe(2);
	});

	it("test_property_condition_filters_units_and_full_rollout_keeps_them_all", async () => {
		const sets = [{ filter: modelIs("gpt-4o"), rollout_percentage: 100 }];
		expect(await world().count({ target: "trace", sets })).toBe(2);
	});

	it.each([
		["a tenth", 10],
		["two fifths", 40],
		["just under the first bucket", 8],
	] as const)(
		"test_sampling_picks_the_units_the_live_scheduler_would_pick %s",
		async (_case, rollout) => {
			// `checkRolloutPercentage` in the evaluation scheduler reads the first four bytes of the
			// key's md5 as a big-endian integer, modulo 10000. Sampling on any other hash would take a
			// share of the population disjoint from the live one, so a backfill over a window the live
			// path already covered would grade about twice the rollout the user set.
			const liveBucket = (unitId: string) =>
				Number.parseInt(createHash("md5").update(unitId).digest("hex").slice(0, 8), 16) % 10000;
			const expected = ["t1", "t2", "t3"]
				.filter((trace) => liveBucket(trace) < rollout * 100)
				.sort();

			const page = await world().fetch({
				target: "trace",
				sets: [{ rollout_percentage: rollout }],
				limit: 10,
			});

			expect(page.candidates.map((candidate) => candidate.unit_id).sort()).toEqual(expected);
		},
	);

	it("test_zero_rollout_matches_nothing_and_condition_sets_are_ored", async () => {
		const sets = [
			{ filter: modelIs("gpt-4o"), rollout_percentage: 0 },
			{ filter: modelIs("gpt-4o-mini"), rollout_percentage: 100 },
		];
		expect(await world().count({ target: "trace", sets })).toBe(1);
	});

	it.each([
		["trace", "trace", "trace_id", "t1", 2],
		["generation", "generation", "generation_uuid", generationUuid(1), 3],
		["session", "session", "session_id", "s-t1", 2],
		// Verdicts emitted before $ai_target_type existed are generation verdicts.
		["generation_without_target_type", "generation", null, generationUuid(1), 3],
	] as const)(
		"test_already_evaluated_units_are_excluded_unless_rerun %s",
		async (_case, target, targetType, targetId, expected) => {
			const properties: Record<string, unknown> = {
				$ai_evaluation_id: EVALUATION,
				$ai_target_id: targetId,
			};
			if (targetType !== null) properties.$ai_target_type = targetType;
			const { scope } = world([verdict(BASE + 5 * MINUTE, properties, "verdict-1")]);
			const deduped = await scope({ target, rerun_existing: false });
			const rerun = await scope({ target, rerun_existing: true });
			expect([deduped.to_evaluate, deduped.already_judged]).toEqual([expected, 1]);
			expect([rerun.to_evaluate, rerun.already_judged]).toEqual([expected + 1, 1]);
		},
	);

	it.each([
		// A judge response nobody could read may parse on a later run, so the unit is still owed a verdict.
		["unparsable_response", 4],
		["output_limit_exceeded", 4],
		// These two skip the same way every run, so re-offering them would never produce a verdict.
		["context_window_exceeded", 3],
		["trace_errored", 3],
	] as const)(
		"test_only_a_transient_skip_leaves_the_unit_a_candidate %s",
		async (skipReason, expected) => {
			const { count } = world([
				verdict(
					BASE + 5 * MINUTE,
					{
						$ai_evaluation_id: EVALUATION,
						$ai_target_id: generationUuid(1),
						$ai_target_type: "generation_uuid",
						$ai_evaluation_skipped: true,
						$ai_evaluation_skip_reason: skipReason,
					},
					"verdict-1",
				),
			]);

			expect(await count({ target: "generation", rerun_existing: false })).toBe(expected);
		},
	);

	it.each([
		// A generation is graded when it lands, so a verdict three days later belongs to
		// something else and the unit is still a candidate.
		["a settle horizon this evaluation does not have", 0, 3],
		// A session evaluation can wait a week before it grades, so the same verdict is the
		// one this backfill would otherwise duplicate.
		["the horizon a long session evaluation waits", 7 * DAY, 2],
	] as const)(
		"test_a_verdict_is_deduped_when_the_evaluation_could_still_have_been_settling %s",
		async (_case, horizon, expected) => {
			const { count } = world([
				verdict(
					WINDOW_END + 3 * DAY,
					{ $ai_evaluation_id: EVALUATION, $ai_target_id: "t1", $ai_target_type: "trace_id" },
					"verdict-1",
				),
			]);

			expect(
				await count({ target: "trace", settle_horizon_ms: horizon, rerun_existing: false }),
			).toBe(expected);
		},
	);

	it("test_pages_descend_by_timestamp_then_id_and_report_exhaustion", async () => {
		const { fetch } = world();
		const page1 = await fetch({ limit: 3 });
		expect(page1.candidates.map((c) => c.unit_id)).toEqual([UUIDS.g4, UUIDS.g3, UUIDS.g2]);
		expect(page1.exhausted).toBe(false);

		const page2 = await fetch({
			cursor_timestamp: page1.next_cursor_timestamp,
			cursor_unit_id: page1.next_cursor_unit_id,
			limit: 3,
		});
		expect(page2.candidates.map((c) => c.unit_id)).toEqual([UUIDS.g1]);
		expect(page2.exhausted).toBe(true);
	});

	it("test_a_page_break_on_tied_timestamps_neither_drops_nor_repeats_a_unit", async () => {
		const { walk } = world([created(6, "t5", HOUR)]);

		// limit=2 puts the break inside the pair sharing BASE + 1h, so paging depends on the
		// unit_id tiebreak rather than on the timestamp alone.
		const walked = (await walk({ limit: 2 })).map((candidate) => candidate.unit_id);

		const tied = generationUuid(6);
		expect(walked).toEqual([UUIDS.g4, tied, UUIDS.g3, UUIDS.g2, UUIDS.g1]);
		expect(new Set(walked).size).toBe(walked.length);
	});

	it("test_candidate_carries_the_fields_the_dispatcher_needs", async () => {
		const { fetch } = world();
		const page = await fetch({ target: "trace", limit: 1 });
		const candidate = page.candidates[0];
		expect(candidate?.unit_id).toBe("t3");
		expect(candidate?.unit_timestamp).toBe(BASE + 2 * HOUR);
		expect(candidate?.distinct_id).toBe("d-t3");
		expect(candidate?.session_id).toBe("web-t3");
		expect(candidate?.trace_id).toBe("t3");

		const generationCandidate = (await fetch({ target: "generation", limit: 1 })).candidates[0];
		expect(generationCandidate?.unit_id).toBe(UUIDS.g4);
		expect(generationCandidate?.trace_id).toBe("t3");
	});

	it("test_candidate_without_a_web_session_reports_none", async () => {
		const page = await world([created(5, "t4", 3 * HOUR)]).fetch({ target: "trace", limit: 1 });
		expect(page.candidates[0]?.unit_id).toBe("t4");
		expect(page.candidates[0]?.session_id).toBeNull();
	});

	it("test_an_oversized_unit_id_is_left_out_of_the_walk", async () => {
		// Capture takes a trace id as large as the event carrying it, and a queue message is
		// bounded, so a unit this wide can never be dispatched.
		const oversized = "t".repeat(BACKFILL_MAX_ID_BYTES + 1);
		const { fetch, count } = world([
			generation(
				generationUuid(90),
				3 * HOUR,
				{ $ai_trace_id: oversized, $ai_session_id: "s-wide" },
				null,
				"wide",
			),
		]);

		const page = await fetch({ target: "trace", limit: 10 });

		expect(page.candidates.map((candidate) => candidate.unit_id)).not.toContain(oversized);
		expect(await count({ target: "trace" })).toBe(page.candidates.length);
	});

	it("test_an_oversized_id_beside_the_unit_is_dropped_rather_than_shipped", async () => {
		// The trace id only narrows the child's scan and the session id only tags the verdict, so
		// a candidate keeps its place without them.
		const oversized = "s".repeat(BACKFILL_MAX_ID_BYTES + 1);
		const { fetch } = world([
			generation(
				generationUuid(91),
				4 * HOUR,
				{ $ai_trace_id: "t5", $ai_session_id: "s-t5" },
				oversized,
			),
		]);

		const candidate = (await fetch({ target: "trace", limit: 1 })).candidates[0];

		expect(candidate?.unit_id).toBe("t5");
		expect(candidate?.session_id).toBeNull();
	});

	it("test_a_unit_spanning_the_cursor_is_returned_once_at_its_first_generation", async () => {
		const { walk } = world([created(7, "t6", 30 * MINUTE), created(8, "t6", 3 * HOUR)]);

		const walked = (await walk({ target: "trace", limit: 1 })).map((candidate) => [
			candidate.unit_id,
			candidate.unit_timestamp,
		]);

		// t6 spans the cursor: its later generation sits above every cursor the walk passes, and
		// the unit must still surface once, at the timestamp of its first generation.
		expect(walked).toEqual([
			["t3", BASE + 2 * HOUR],
			["t2", BASE + HOUR],
			["t6", BASE + 30 * MINUTE],
			["t1", BASE],
		]);
	});

	it("test_a_unit_with_no_trace_id_is_still_judged_by_a_heavy_filter", async () => {
		// A generation is not obliged to carry a trace id; a filter on its input still judges it.
		const untraced = generationUuid(30);
		const { fetch } = world([
			generation(untraced, 5 * HOUR, { $ai_input: "hello there" }, null, "untraced"),
		]);

		const page = await fetch({
			target: "generation",
			sets: [{ filter: inputHas("hello"), rollout_percentage: 100 }],
			limit: 10,
		});

		expect(page.candidates.map((candidate) => candidate.unit_id)).toContain(untraced);
	});

	it("test_the_walk_crosses_a_quiet_stretch_wider_than_its_lookback", async () => {
		// Each page reads only as far below its cursor as a unit's events can reach, so a gap
		// wider than that returns nothing. The walk has to step down to the slice floor and carry
		// on, or a backfill would report itself complete at the first quiet day.
		const farStart = BASE - 5 * DAY;
		const { walk } = world([created(20, "t-old", -5 * DAY)]);

		const walked = (await walk({ target: "trace", limit: 2, window_start: farStart })).map(
			(candidate) => candidate.unit_id,
		);

		expect(walked).toContain("t-old");
		expect(walked.at(-1)).toBe("t-old");
	});

	it("test_a_heavy_filter_settles_on_ai_events_and_drops_what_does_not_match", async () => {
		const { fetch } = world([created(21, "t-silent", 4 * HOUR)]);

		const page = await fetch({
			target: "trace",
			sets: [{ filter: inputHas("hello"), rollout_percentage: 100 }],
			limit: 10,
		});

		const unitIds = page.candidates.map((candidate) => candidate.unit_id);
		// Every fixture generation carries "hello there"; the one added here carries no input.
		expect(unitIds).not.toContain("t-silent");
		expect(unitIds).toContain("t1");
	});

	it("test_empty_window_returns_no_candidates_and_a_zero_count", async () => {
		const farStart = BASE + 30 * DAY;
		const farEnd = farStart + DAY;
		const { count, fetch } = world();
		expect(await count({ target: "trace", window_start: farStart, window_end: farEnd })).toBe(0);
		const page = await fetch({ target: "trace", window_start: farStart, window_end: farEnd });
		expect(page.candidates).toEqual([]);
		expect(page.exhausted).toBe(true);
	});
});

describe("plovent: a backfill's SQL, as Basin SQL takes it", () => {
	const given = { project: "test", dialect: "r2sql" } as const;
	const scope = {
		evaluation_id: EVALUATION,
		target: "trace" as const,
		settle_horizon_ms: 7 * DAY,
		sets: [{ filter: modelIs("gpt-4o"), rollout_percentage: 12.5 }, { rollout_percentage: 100 }],
		window: { start: WINDOW_START, end: WINDOW_END },
	};
	const plans: Array<[string, QueryPlan]> = [
		["a count", backfillCountQuery(scope, given)],
		[
			"a first page",
			backfillCandidatesQuery(
				{ ...scope, rerun_existing: false, cursor_timestamp: null, cursor_unit_id: "", limit: 500 },
				given,
			),
		],
		[
			"a later page, rerunning",
			backfillCandidatesQuery(
				{
					...scope,
					rerun_existing: true,
					cursor_timestamp: BASE,
					cursor_unit_id: "t1",
					limit: 500,
				},
				given,
			),
		],
		[
			"a page's generations",
			backfillGenerationsQuery({ uuids: ["a", "b"], from: BASE, to: BASE + HOUR }, given),
		],
	];
	for (const [name, plan] of plans) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("plovent: the backfill's bucket is ingest's", () => {
	// Keys of every kind a unit has: uuids, trace and session ids, numbers' text, other scripts.
	const keys = [
		...Array.from({ length: 400 }, (_, i) => generationUuid(i * 7919 + 1)),
		...Array.from({ length: 300 }, (_, i) => `trace-${i}`),
		...Array.from({ length: 200 }, (_, i) => `s-${i * 31}-sesión`),
		...Array.from({ length: 98 }, (_, i) => String(i * 1013)),
		"日本語のトレース",
		"",
	];
	const rollouts = [0, 0.01, 1, 8, 10, 12.5, 33.78, 40, 50, 99.99, 100];
	const bucketOf = (rows: ReadonlyArray<Record<string, unknown>>) =>
		new Map(rows.map((row) => [String(row.k ?? ""), Number(row.b)]));
	const select = (from: string) => `SELECT k, ${rolloutBucketSql("md5(k)")} AS b FROM ${from}`;
	const values = keys.map((key) => `('${key.replaceAll("'", "''")}')`).join(", ");

	it("in DuckDB and DataFusion, for every key and rollout", () => {
		const duck = bucketOf(duckRows(select(`(VALUES ${values}) t(k)`)));
		const fusion = bucketOf(
			datafusionWith(select("keys"), {
				keys: { columns: { k: "string" }, rows: keys.map((k) => ({ k })) },
			}),
		);
		expect(duck.size).toBe(keys.length);
		for (const key of keys) {
			expect(fusion.get(key), key).toBe(duck.get(key));
			const bucket = duck.get(key) as number;
			for (const rollout of rollouts) {
				const threshold = rolloutThreshold(rollout);
				const sampled = threshold === null || bucket < threshold;
				expect(sampled, `${key} at ${rollout}%`).toBe(checkRolloutPercentage(key, rollout));
			}
		}
	});
});

describe("plovent: a rollout's threshold", () => {
	it.each([
		[100, null],
		[100.5, null],
		[0, 0],
		[0.01, 1],
		[12.5, 1250],
		[33.78, 3378],
		[99.99, 9999],
		// Python's round: half to even, on the float as it is.
		[0.005, 0],
		[0.015, 2],
		[0.025, 2],
	] as const)("is int(round(%s × 100)): %s", (rollout, expected) => {
		expect(rolloutThreshold(rollout)).toBe(expected);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("plovent: a backfill reads units as ingest does", () => {
	it("takes a trace id sent as a number as the text ingest samples it by", async () => {
		const { fetch } = world(
			[created(40, "", 6 * HOUR)].map((made) => ({
				...made,
				properties: { $ai_trace_id: 0, $ai_session_id: "s-0" },
			})),
		);
		const page = await fetch({ target: "trace", limit: 10 });
		// `extractEvaluationContext` makes `0` the text "0": the same unit, and the same bucket.
		expect(page.candidates.map((candidate) => candidate.unit_id)).toContain("0");
	});

	it("carries the first session and trace id a unit's generations set, passing over those without, as argMin does", async () => {
		const { fetch } = world([
			generation(generationUuid(50), 10 * HOUR, { $ai_session_id: "s-late" }, null, "late"),
			generation(
				generationUuid(51),
				10 * HOUR + MINUTE,
				{ $ai_trace_id: "t-late", $ai_session_id: "s-late" },
				"web-late",
				"late",
			),
		]);
		const page = await fetch({ target: "session", limit: 1 });
		expect(page.candidates[0]).toMatchObject({
			unit_id: "s-late",
			unit_timestamp: BASE + 10 * HOUR,
			session_id: "web-late",
			trace_id: "t-late",
		});
	});

	it("leaves a unit already judged off its page unless the backfill reruns it, as the count does", async () => {
		const { fetch } = world([
			verdict(
				BASE + 5 * MINUTE,
				{ $ai_evaluation_id: EVALUATION, $ai_target_id: "t1", $ai_target_type: "trace_id" },
				"verdict-1",
			),
		]);
		const units = async (rerunExisting: boolean) =>
			(await fetch({ target: "trace", rerun_existing: rerunExisting, limit: 10 })).candidates.map(
				(candidate) => candidate.unit_id,
			);

		expect(await units(false)).toEqual(["t3", "t2"]);
		expect(await units(true)).toEqual(["t3", "t2", "t1"]);
	});

	it("leaves out a unit whose bucket is the threshold itself, as ingest does, and takes it a bucket on", async () => {
		const key = generationUuid(70);
		const bucket =
			Number.parseInt(createHash("md5").update(key).digest("hex").slice(0, 8), 16) % 10_000;
		const { fetch } = world([generation(key, 6 * HOUR, { $ai_trace_id: "t-70" })]);
		const sampledAt = async (rollout: number) =>
			(
				await fetch({ target: "generation", sets: [{ rollout_percentage: rollout }], limit: 10 })
			).candidates.some((candidate) => candidate.unit_id === key);

		for (const [rollout, sampled] of [
			[bucket / 100, false],
			[(bucket + 1) / 100, true],
		] as const) {
			expect(checkRolloutPercentage(key, rollout), `ingest at ${rollout}%`).toBe(sampled);
			expect(await sampledAt(rollout), `the backfill at ${rollout}%`).toBe(sampled);
		}
	});

	it("reads a page's generations back as the SDK sent them", async () => {
		const { run, given } = world();
		const rows = await run((dialect) =>
			backfillGenerationsQuery(
				{ uuids: [UUIDS.g1 as string, UUIDS.g4 as string], from: BASE, to: BASE + 2 * HOUR },
				given(dialect),
			),
		);
		expect(
			rows.map((row) => ({
				uuid: row.uuid,
				event: row.event,
				distinct_id: row.distinct_id,
				properties: JSON.parse(String(row.properties)),
			})),
		).toEqual([
			{
				uuid: UUIDS.g1,
				event: "$ai_generation",
				distinct_id: "d-t1",
				properties: {
					$session_id: "web-t1",
					$ai_trace_id: "t1",
					$ai_session_id: "s-t1",
					$ai_model: "gpt-4o",
					$ai_input: "hello there",
				},
			},
			{
				uuid: UUIDS.g4,
				event: "$ai_generation",
				distinct_id: "d-t3",
				properties: {
					$session_id: "web-t3",
					$ai_trace_id: "t3",
					$ai_session_id: "s-t3",
					$ai_model: "gpt-4o",
					$ai_input: "hello there",
				},
			},
		]);
	});
});
