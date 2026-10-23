/**
 * Evaluation backfills' API (API.md §5.43), held to PostHog's tests of it at
 * 019dfc5109 (products/ai_observability/backend/api/test/
 * test_evaluation_backfills.py) through `handleApi`, a `MemoryFlagStore`,
 * the admin token, and DuckDB for what the estimate and the start count.
 * Each test is named after PostHog's, a parameterized one's rows after their
 * names. An evaluation a test makes with `Evaluation.objects.create` is
 * saved as the model saves one and written to the store; a backfill made with
 * `EvaluationBackfill.objects.create` is written as a document.
 *
 * Cases: 57; 25 ported. PostHog mocks the count its tests run; here the
 * window's generations are DuckDB's, and each expected count is what they
 * hold: the setUp evaluation samples half of them by ingest's md5 bucket
 * (`checkRolloutPercentage`), so a count is reckoned the same way.
 *
 * Where Plovent differs by design:
 * - A backfill is started and cancelled through the deployment's `backfills`
 *   (the `EVALUATION_BACKFILLS` Workflow), which the tests record, where
 *   PostHog's tests mock Temporal's client.
 * - A start that fails deletes the backfill and answers 502: there is one
 *   way to fail, and no row to release later.
 * - Errors take this API's layout; the list is `{backfills, has_more}`.
 * - Another project's evaluation is in another project's flags object: it is
 *   no evaluation of this one's.
 *
 * Left out:
 * - Temporal's liveness probe, which Plovent has none of: the
 *   `workflow_not_started_yet` and `workflow_unknown_to_temporal` rows of
 *   `test_create_rejects_a_second_backfill_while_a_recent_row_is_active`,
 *   `test_create_releases_an_old_row_whose_workflow_is_no_longer_running` (4),
 *   `test_create_refuses_when_an_old_rows_workflow_still_runs`,
 *   `test_an_alive_answer_is_reused_instead_of_probing_temporal_again` (3),
 *   `test_list_releases_an_old_row_whose_workflow_is_gone`,
 *   `test_create_keeps_refusing_when_temporal_cannot_be_reached`; and
 *   `test_create_keeps_the_row_when_the_start_result_is_unknown`, which a
 *   start that fails here does not do.
 * - The project's drop threshold, which Plovent has none of:
 *   `test_clamps_the_window_to_the_projects_drop_threshold`,
 *   `test_rejects_a_window_entirely_older_than_the_drop_threshold` (5).
 * - Throttles: `test_estimate_is_rate_limited_across_the_project` and
 *   TestBackfillThrottleBuckets (6).
 * - Access control: TestEvaluationBackfillsAccessControl (5).
 * - Telemetry: `test_a_failed_capture_does_not_fail_the_request`, and the
 *   analytics halves of the estimate's, the start's and the cancel's tests.
 *
 * Plovent's own, below PostHog's: the deployment without the Workflow; no
 * backfill of a deleted evaluation, nor another's under it; one retrieved as
 * the list shows it; a running one said before the window is counted; a
 * second backfill refused by the flags object when two starts race; the
 * walk, through these reads, queuing what the start counted; and the
 * durations PostHog's messages say. `test_create_rejects_bad_windows` also
 * holds each row to PostHog's message for it.
 */

import { execFileSync } from "node:child_process";
import {
	type BackfillStore,
	checkRolloutPercentage,
	type EvaluationRunMessage,
	putBackfill,
	runEvaluationBackfill,
	saveEvaluationModel,
	type StoredEvaluation,
	type StoredEvaluationBackfill,
} from "@plovent/evaluations";
import { type EvaluationDoc, MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG, type QueryEngine } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import {
	BACKFILL_EVENTS_LAG_MS,
	BACKFILL_RETENTION_DAYS,
	backfillReads,
	durationLabel,
} from "./evaluationbackfills.ts";
import type { EvaluationsDeps } from "./evaluationroutes.ts";
import { filterContextOf } from "./hogfunctions.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const DUCKDB = hasDuckDb();
const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const NOW = Date.parse("2026-08-01T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

interface Answer {
	status: number;
	body: Json & { detail?: string; attr?: string; code?: string };
}

/** A generation of the last two days, as ingest stores one. */
const generation = (index: number, properties: Json = {}): Made => ({
	person: "u1",
	event: "$ai_generation",
	at: new Date(NOW - 2 * DAY + index * MINUTE).toISOString().replace("T", " ").replace("Z", ""),
	id: `0199a3c1-0000-7000-8000-${index.toString(16).padStart(12, "0")}`,
	properties: { $ai_trace_id: `trace-${index}`, $ai_model: "gpt-4o", ...properties },
});

/** A verdict of `evaluation` about a generation, as a run emits one. */
const verdict = (evaluation: string, unit: Made, index: number): Made => ({
	person: "u1",
	event: "$ai_evaluation",
	at: new Date(NOW - DAY + index * MINUTE).toISOString().replace("T", " ").replace("Z", ""),
	id: `verdict-${index}`,
	properties: {
		$ai_evaluation_id: evaluation,
		$ai_target_id: unit.id,
		$ai_target_type: "generation_uuid",
		$ai_evaluation_result: true,
	},
});

/** PostHog's `_body`: the last seven days. */
const body = (overrides: Json = {}): Json => ({
	window_start: new Date(NOW - 7 * DAY).toISOString(),
	window_end: new Date(NOW).toISOString(),
	...overrides,
});

/** A project as PostHog's test team is, asked through the API, its deployment running backfills unless said. */
async function project(options: { backfills?: boolean; startFails?: boolean } = {}) {
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: NOW };
	const events: Made[] = [];
	let engine: { engine: QueryEngine; count: number } | null = null;
	const started: Array<[string, string, string]> = [];
	const cancelled: Array<[string, string]> = [];
	const deps: EvaluationsDeps = {
		box: null,
		transport: { fetch: async () => new Response("{}", { status: 404 }), now: () => clock.now },
		queued: true,
		dailyRuns: 10_000,
		...(options.backfills === false
			? {}
			: {
					backfills: {
						start: async (projectId: string, evaluation: string, backfill: string) => {
							if (options.startFails) throw new Error("the binding refused the instance");
							started.push([projectId, evaluation, backfill]);
						},
						cancel: async (projectId: string, backfill: string) => {
							cancelled.push([projectId, backfill]);
						},
					},
				}),
	};
	const engineOf = () => {
		if (!engine || engine.count !== events.length) {
			const fresh = madeEngine(events);
			cleanups.push(fresh.done);
			engine = { engine: fresh.engine, count: events.length };
		}
		return engine.engine;
	};
	const call = async (method: string, path: string, sent?: unknown): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(sent === undefined ? {} : { body: JSON.stringify(sent) }),
			}),
			ENV,
			{
				tokens,
				flags,
				now: () => clock.now,
				evaluations: deps,
				...(DUCKDB
					? { engine: engineOf(), build: { catalog: LOCAL_CATALOG, dialect: "duckdb" } }
					: {}),
			},
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: text ? (JSON.parse(text) as Json) : {} };
	};
	/** PostHog's `_evaluation`: Hog, enabled, on generations, one set at 100% unless given. */
	const makeEvaluation = async (
		fields: Partial<StoredEvaluation> = {},
	): Promise<StoredEvaluation> => {
		const made: StoredEvaluation = {
			id: crypto.randomUUID(),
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
			conditions: [{ id: "c1", properties: [], rollout_percentage: 100 }],
			target: "generation",
			target_config: {},
			model_configuration: null,
			created_at: clock.now,
			updated_at: clock.now,
			created_by: "admin",
			deleted: false,
			...fields,
		};
		const saved = saveEvaluationModel(made, { isNew: true, filters: await filterContextOf(flags) });
		await flags.putEvaluationDoc("evaluation", saved as unknown as EvaluationDoc);
		return saved;
	};
	/** `Evaluation.objects.filter(...).update(...)`: written past the model. */
	const update = async (id: string, fields: Partial<StoredEvaluation>) => {
		const doc = await flags.evaluationDoc("evaluation", id);
		await flags.putEvaluationDoc("evaluation", { ...doc, ...fields } as EvaluationDoc);
	};
	/** PostHog's `_running_backfill`: of a day's window, one unit, running unless said. */
	const backfill = async (
		of: StoredEvaluation,
		fields: Partial<StoredEvaluationBackfill> = {},
	): Promise<StoredEvaluationBackfill> => {
		const status = fields.status ?? "running";
		const made: StoredEvaluationBackfill = {
			id: crypto.randomUUID(),
			evaluation_id: of.id,
			window_start: clock.now - DAY,
			window_end: clock.now,
			status,
			target: "generation",
			conditions: [],
			rerun_existing: false,
			cursor_timestamp: null,
			cursor_unit_id: "",
			total_count: 1,
			dispatched_count: 0,
			skipped_count: 0,
			failed_count: 0,
			remaining_count: null,
			created_by: "admin",
			created_at: clock.now,
			updated_at: clock.now,
			finished_at: status === "running" ? null : clock.now,
			...fields,
		};
		await putBackfill(flags, made);
		return made;
	};
	const backfills = async () =>
		(await flags.evaluationDocs("evaluation_backfill")) as unknown as StoredEvaluationBackfill[];
	return {
		flags,
		clock,
		events,
		engineOf,
		call,
		makeEvaluation,
		update,
		backfill,
		backfills,
		started,
		cancelled,
	};
}

/** PostHog's setUp: an evaluation sampling half its generations, and its backfills' URL. */
async function setUp(options: Parameters<typeof project>[0] = {}) {
	const world = await project(options);
	const evaluation = await world.makeEvaluation({
		conditions: [{ id: "c1", properties: [], rollout_percentage: 50 }],
	});
	return { ...world, evaluation, url: `/v0/evaluations/${evaluation.id}/backfills` };
}

/** Generations of the last days, and those the setUp evaluation's half samples. */
function halfSampled(world: { events: Made[] }, count: number) {
	const made = Array.from({ length: count }, (_, i) => generation(i + 1));
	world.events.push(...made);
	return made.filter((one) => checkRolloutPercentage(one.id as string, 50));
}

describe.skipIf(!DUCKDB)("TestEvaluationBackfillsApi", () => {
	it("test_estimate_counts_without_creating_a_row", async () => {
		const world = await setUp();
		const sampled = halfSampled(world, 20);
		world.events.push(...sampled.slice(0, 2).map((one, i) => verdict(world.evaluation.id, one, i)));

		const response = await world.call("POST", `${world.url}/estimate`, body());

		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(response.body.total_units).toBe(sampled.length - 2);
		expect(response.body.already_evaluated_units).toBe(2);
		expect(response.body.unit).toBe("generation");
		expect(await world.backfills()).toEqual([]);
	});

	it("test_create_freezes_conditions_and_starts_workflow", async () => {
		const world = await setUp();
		const sampled = halfSampled(world, 20);

		const response = await world.call("POST", world.url, body());

		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.total_count).toBe(sampled.length);
		expect(response.body.status).toBe("running");
		expect(response.body.conditions).toEqual([{ properties: [], rollout_percentage: 50 }]);
		expect(response.body.rerun_existing).toBe(false);

		const [row] = await world.backfills();
		expect(row?.id).toBe(response.body.id);
		expect(row?.target).toBe("generation");
		expect(world.started).toEqual([["test", world.evaluation.id, response.body.id]]);
	});

	it("test_create_uses_submitted_conditions_and_rerun_flag", async () => {
		const world = await setUp();
		world.events.push(...Array.from({ length: 40 }, (_, i) => generation(i + 1, { x: "y" })));
		const conditions = [
			{ id: "sent", properties: [{ key: "x", value: "y", type: "event" }], rollout_percentage: 10 },
		];

		const response = await world.call(
			"POST",
			world.url,
			body({ conditions, rerun_existing: true }),
		);

		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.rerun_existing).toBe(true);
		expect(response.body.conditions).toEqual([
			{ properties: [{ key: "x", value: "y", type: "event" }], rollout_percentage: 10 },
		]);
	});

	it("test_create_rejects_a_second_backfill_while_a_recent_row_is_active workflow_running", async () => {
		const world = await setUp();
		halfSampled(world, 20);
		const active = await world.backfill(world.evaluation);

		const response = await world.call("POST", world.url, body());

		expect(response.status).toBe(400);
		expect(response.body.detail).toContain("already has a running backfill");
		const row = (await world.backfills()).find((one) => one.id === active.id);
		expect(row?.status).toBe("running");
	});

	it.each(["start_after_end", "entirely_in_future"])(
		"test_create_rejects_bad_windows %s",
		async (scenario) => {
			const world = await setUp();
			halfSampled(world, 20);
			const windows: Record<string, [number, number]> = {
				start_after_end: [NOW, NOW - DAY],
				entirely_in_future: [NOW + DAY, NOW + 2 * DAY],
			};
			const [start, end] = windows[scenario] as [number, number];
			// Plovent's: which of PostHog's messages refuses each, not only that one does.
			const details: Record<string, string> = {
				start_after_end: "The start of the range must be before the end.",
				entirely_in_future: "The range must end in the past and start within the last 30 days.",
			};

			const response = await world.call("POST", world.url, {
				window_start: new Date(start).toISOString(),
				window_end: new Date(end).toISOString(),
			});

			expect(response.status, JSON.stringify(response.body)).toBe(400);
			expect(response.body.detail).toBe(details[scenario]);
			expect(await world.backfills()).toEqual([]);
		},
	);

	it.each(["evaluation_has_no_conditions", "explicit_empty_list"])(
		"test_rejects_a_backfill_with_no_condition_sets %s",
		async (scenario) => {
			const world = await setUp();
			halfSampled(world, 20);
			let sent = body();
			if (scenario === "evaluation_has_no_conditions")
				await world.update(world.evaluation.id, { conditions: [] });
			else sent = body({ conditions: [] });

			for (const path of [world.url, `${world.url}/estimate`]) {
				const response = await world.call("POST", path, sent);
				expect(response.status, path).toBe(400);
				expect(response.body.detail).toContain("at least one condition set");
			}
			expect(await world.backfills()).toEqual([]);
		},
	);

	it("test_clamps_a_window_wider_than_retention", async () => {
		const world = await setUp();
		halfSampled(world, 20);
		const sent = body({
			window_start: new Date(NOW - 90 * DAY).toISOString(),
			window_end: new Date(NOW + DAY).toISOString(),
		});

		const estimate = await world.call("POST", `${world.url}/estimate`, sent);
		expect(estimate.status, JSON.stringify(estimate.body)).toBe(200);
		const expectedEnd = NOW - BACKFILL_EVENTS_LAG_MS;
		const expectedStart = NOW - BACKFILL_RETENTION_DAYS * DAY;
		expect(Date.parse(String(estimate.body.window_end))).toBe(expectedEnd);
		expect(Date.parse(String(estimate.body.window_start))).toBe(expectedStart);

		const created = await world.call("POST", world.url, sent);
		expect(created.status, JSON.stringify(created.body)).toBe(201);
		const [row] = await world.backfills();
		expect(row?.window_end).toBe(expectedEnd);
		expect(row?.window_start).toBe(expectedStart);
	});

	it.each([
		[
			"a trace settles over its fixed window",
			"trace",
			{ strategy: "fixed_window", window_seconds: 1800 },
		],
		[
			"a session settles no later than its max age",
			"session",
			{ strategy: "inactivity", quiet_period_seconds: 3600, max_age_seconds: 7200 },
		],
	] as const)(
		"test_holds_the_window_back_from_units_the_live_path_is_still_grading %s",
		async (_case, target, targetConfig) => {
			const world = await project();
			const evaluation = await world.makeEvaluation({
				target,
				target_config: { ...targetConfig },
			});
			const url = `/v0/evaluations/${evaluation.id}/backfills`;
			const hold =
				("max_age_seconds" in targetConfig
					? targetConfig.max_age_seconds
					: targetConfig.window_seconds) * 1000;

			const estimate = await world.call("POST", `${url}/estimate`, body());
			expect(estimate.status, JSON.stringify(estimate.body)).toBe(200);
			const windowEnd = Date.parse(String(estimate.body.window_end));
			expect(Math.abs(windowEnd - (NOW - hold))).toBeLessThan(30_000);

			// A range that ends inside the hold has nothing the live path has finished with.
			const tooRecent = body({ window_start: new Date(NOW - hold / 2).toISOString() });
			const refused = await world.call("POST", url, tooRecent);
			expect(refused.status, JSON.stringify(refused.body)).toBe(400);
			expect(refused.body.detail).toContain("has to end before that");
			expect(await world.backfills()).toEqual([]);
		},
	);

	it("test_a_generation_backfill_stops_short_of_the_ai_events_lag", async () => {
		const world = await setUp();
		const before = world.clock.now;

		const estimate = await world.call("POST", `${world.url}/estimate`, body());

		const after = world.clock.now;
		expect(estimate.status, JSON.stringify(estimate.body)).toBe(200);
		const windowEnd = Date.parse(String(estimate.body.window_end));
		expect(windowEnd).toBeGreaterThanOrEqual(before - BACKFILL_EVENTS_LAG_MS);
		expect(windowEnd).toBeLessThanOrEqual(after - BACKFILL_EVENTS_LAG_MS);
	});

	it.each([
		["hogql_that_does_not_parse", { type: "hogql", key: "not ! valid" }],
		// Outside strict reading these two would read as no filter, which would run the backfill
		// over every unit in the window rather than the ones asked for.
		["filter_row_left_without_a_value", { type: "event", key: "$ai_model", operator: "exact" }],
		["filter_of_a_type_that_does_not_exist", { type: "nonsense", key: "x", value: "y" }],
	])(
		"test_a_condition_the_query_cannot_apply_is_a_bad_request %s",
		async (_case, propertyFilter) => {
			const world = await setUp();
			halfSampled(world, 20);
			const sent = body({
				conditions: [{ id: "c1", properties: [propertyFilter], rollout_percentage: 100 }],
			});

			for (const path of [world.url, `${world.url}/estimate`]) {
				const response = await world.call("POST", path, sent);

				expect(response.status, `${path} ${JSON.stringify(response.body)}`).toBe(400);
				expect(response.body.detail).toBe(
					"A condition could not be applied. Check the filters and try again.",
				);
			}
			expect(await world.backfills()).toEqual([]);
		},
	);

	it.each(["create", "estimate"])(
		"test_a_disabled_evaluation_cannot_be_backfilled %s",
		async (scenario) => {
			const world = await setUp();
			halfSampled(world, 20);
			await world.update(world.evaluation.id, { enabled: false, status: "paused" });
			const path = scenario === "create" ? world.url : `${world.url}/estimate`;

			const response = await world.call("POST", path, body());

			expect(response.status, JSON.stringify(response.body)).toBe(400);
			expect(response.body.detail).toBe("Enable the evaluation before backfilling it.");
			expect(await world.backfills()).toEqual([]);
		},
	);

	it.each(["list", "estimate"])(
		"test_another_teams_evaluation_is_not_addressable %s",
		async (scenario) => {
			const world = await setUp();
			const other = await (await project()).makeEvaluation();
			const url = `/v0/evaluations/${other.id}/backfills`;

			const response =
				scenario === "list"
					? await world.call("GET", url)
					: await world.call("POST", `${url}/estimate`, body());

			expect(response.status, JSON.stringify(response.body)).toBe(404);
		},
	);

	it.each([
		["nothing_matched", 0, "No generations in this range"],
		// An enabled evaluation covers its own traffic, so a full range is the common zero.
		["everything_judged", 9, "Every generation in this range already has a result"],
	] as const)(
		"test_create_rejects_a_window_with_nothing_to_evaluate %s",
		async (_case, judged, expectedDetail) => {
			const world = await setUp();
			if (judged > 0) {
				const sampled = halfSampled(world, 20);
				world.events.push(...sampled.map((one, i) => verdict(world.evaluation.id, one, i)));
			}

			const response = await world.call("POST", world.url, body());

			expect(response.status, JSON.stringify(response.body)).toBe(400);
			expect(response.body.detail).toContain(expectedDetail);
			expect(await world.backfills()).toEqual([]);
		},
	);

	it("test_create_rolls_back_row_when_temporal_is_unreachable", async () => {
		const world = await setUp({ startFails: true });
		halfSampled(world, 20);

		const response = await world.call("POST", world.url, body());

		expect(response.status).toBeGreaterThanOrEqual(500);
		expect(await world.backfills()).toEqual([]);
	});

	it("test_cancel_marks_terminal_and_is_idempotent", async () => {
		const world = await setUp();
		const running = await world.backfill(world.evaluation);

		world.clock.now += MINUTE;
		const first = await world.call("POST", `${world.url}/${running.id}/cancel`);
		expect(first.status, JSON.stringify(first.body)).toBe(200);
		expect(first.body.status).toBe("cancelled");
		expect(first.body.finished_at).not.toBeNull();
		expect(world.cancelled).toEqual([["test", running.id]]);

		world.clock.now += MINUTE;
		const second = await world.call("POST", `${world.url}/${running.id}/cancel`);
		expect(second.status).toBe(200);
		expect(second.body.status).toBe("cancelled");
		expect(second.body.finished_at).toBe(first.body.finished_at);
		expect(world.cancelled).toHaveLength(1);
	});

	it("test_list_breaks_created_at_ties_by_ascending_id", async () => {
		const world = await setUp();
		const ids: string[] = [];
		for (let i = 0; i < 5; i++)
			ids.push((await world.backfill(world.evaluation, { status: "completed" })).id);
		ids.sort();

		const walked: string[] = [];
		for (let offset = 0; offset < ids.length; offset += 2) {
			const response = await world.call("GET", `${world.url}?limit=2&offset=${offset}`);
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			walked.push(...(response.body.backfills as Json[]).map((row) => String(row.id)));
		}

		expect(walked).toEqual(ids);
	});

	it("test_list_is_scoped_to_evaluation_and_team", async () => {
		const world = await setUp();
		const mine = await world.backfill(world.evaluation);
		await world.backfill(await world.makeEvaluation());

		const response = await world.call("GET", world.url);

		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect((response.body.backfills as Json[]).map((row) => row.id)).toEqual([mine.id]);
	});
});

describe.skipIf(!DUCKDB)("Plovent: evaluation backfills", () => {
	it("starts and cancels none where the deployment has no Workflow for them, and still estimates", async () => {
		const world = await setUp({ backfills: false });
		const sampled = halfSampled(world, 20);
		const running = await world.backfill(world.evaluation);

		const created = await world.call("POST", world.url, body());
		const cancelled = await world.call("POST", `${world.url}/${running.id}/cancel`);
		const estimate = await world.call("POST", `${world.url}/estimate`, body());

		expect([created.status, created.body.code]).toEqual([404, "not_configured"]);
		expect([cancelled.status, cancelled.body.code]).toEqual([404, "not_configured"]);
		expect(estimate.body.total_units).toBe(sampled.length);
	});

	it("finds no backfills of a deleted evaluation, nor another evaluation's backfill under it", async () => {
		const world = await setUp();
		const other = await world.makeEvaluation();
		const theirs = await world.backfill(other);

		const misplaced = await world.call("GET", `${world.url}/${theirs.id}`);
		await world.update(world.evaluation.id, { deleted: true });
		const deleted = await world.call("GET", world.url);

		expect([misplaced.status, misplaced.body.code]).toEqual([404, "not_found"]);
		expect([deleted.status, deleted.body.code]).toEqual([404, "not_found"]);
	});

	it("retrieves one of the evaluation's backfills as its list shows it", async () => {
		const world = await setUp();
		const kept = await world.backfill(world.evaluation, {
			status: "completed",
			total_count: 3,
			dispatched_count: 3,
		});

		const one = await world.call("GET", `${world.url}/${kept.id}`);
		const listed = await world.call("GET", world.url);

		expect(one.status, JSON.stringify(one.body)).toBe(200);
		expect(one.body).toEqual((listed.body.backfills as Json[])[0]);
		expect(Object.keys(one.body)).toEqual([
			"id",
			"status",
			"target",
			"window_start",
			"window_end",
			"conditions",
			"rerun_existing",
			"total_count",
			"dispatched_count",
			"skipped_count",
			"failed_count",
			"remaining_count",
			"created_by",
			"created_at",
			"finished_at",
		]);
		expect(one.body).toMatchObject({ id: kept.id, status: "completed", dispatched_count: 3 });
	});

	it("refuses a second backfill before counting its window, as PostHog does: one with nothing in it is refused as running", async () => {
		const world = await setUp();
		await world.backfill(world.evaluation);

		const response = await world.call("POST", world.url, body());

		expect(response.status).toBe(400);
		expect(response.body.detail).toBe("This evaluation already has a running backfill.");
	});

	it("keeps one backfill running an evaluation where two starts race", async () => {
		const world = await setUp();
		const first = await world.backfill(world.evaluation);
		// Another start, past the check for a running one before this one was written.
		const second = await putBackfill(world.flags, { ...first, id: crypto.randomUUID() });
		expect(second).toMatchObject({ refused: { status: 409 } });
		// And once the first ends, a second may run.
		await putBackfill(world.flags, { ...first, status: "completed", finished_at: NOW });
		expect(await putBackfill(world.flags, { ...first, id: crypto.randomUUID() })).toHaveProperty(
			"doc",
		);
	});

	it("walks, through these reads, what the start counted: each sampled generation queued as the SDK sent it", async () => {
		const world = await setUp();
		const sampled = halfSampled(world, 20);
		const created = await world.call("POST", world.url, body());
		expect(created.status, JSON.stringify(created.body)).toBe(201);
		const sent: EvaluationRunMessage[] = [];
		const store: BackfillStore = world.flags;

		await runEvaluationBackfill(
			{ do: async (_name, _config, run) => run(), sleep: async () => undefined },
			{ project: "test", evaluation: world.evaluation.id, backfill: String(created.body.id) },
			{
				store,
				reads: backfillReads(world.flags, {
					engine: world.engineOf(),
					project: "test",
					now: () => world.clock.now,
					weekStart: "sunday",
					zone: "UTC",
					maxBytes: 1_000_000_000,
					build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				}),
				send: async (messages) => void sent.push(...messages),
				createUnits: async () => [],
				batchSize: 4,
				now: () => world.clock.now,
			},
		);

		expect(sent.map((message) => message.event?.uuid).sort()).toEqual(
			sampled.map((one) => one.id).sort(),
		);
		expect(sent[0]).toMatchObject({
			evaluation: world.evaluation.id,
			target: "generation",
			backfill_id: created.body.id,
			event: { event: "$ai_generation", properties: { $ai_model: "gpt-4o" } },
		});
		const [row] = await world.backfills();
		expect(row).toMatchObject({
			status: "completed",
			dispatched_count: sampled.length,
			total_count: sampled.length,
		});
	});
});

describe("Plovent: a backfill's durations, as PostHog's messages say them", () => {
	it.each([
		// The reaches PostHog's drop threshold messages quote, and its thresholds themselves.
		[2 * DAY, "2 days"],
		[12 * HOUR, "12 hours"],
		[DAY, "1 day"],
		[DAY + 30 * MINUTE, "about 1 day"],
		[6 * HOUR, "6 hours"],
		[30 * MINUTE, "30 minutes"],
		[MINUTE, "1 minute"],
		[90 * MINUTE, "about 1.5 hours"],
		// A quarter is a tie at a tenth: Python's round takes it to the even tenth.
		[75 * MINUTE, "about 1.2 hours"],
		[105 * MINUTE, "about 1.8 hours"],
	] as const)("says %i ms as %s", (ms, expected) => {
		expect(durationLabel(ms)).toBe(expected);
	});
});
