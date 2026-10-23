/**
 * A view's runs as the project's object records them (API.md §5.37), held to
 * PostHog's tests at `938cae8f0d` (MIT), `posthog/temporal/tests/data_modeling/`:
 * `test_preempt_dag_run.py`, `test_record_skipped_jobs.py`,
 * `test_materialize_view_activities.py`'s job, failure, success and
 * suspension cases, `test_execute_dag_workflow.py`'s `TestGetDagStructureActivity`
 * and `test_log_routing.py`; `products/data_modeling/backend/test/test_node_suspension.py`;
 * and `products/data_warehouse/backend/models/test/test_saved_query.py`'s revert.
 * PostHog's notices, shadow engines, quality gates and its whole-DAG legacy
 * schedule are not here, nor their cases.
 *
 * Where Plovent differs: one engine, so no shadow engines' jobs or markers;
 * a run is one Workflow instance over its views, so a run preempted is
 * marked, never cancelled — its instance may have other views still to do —
 * and stops at its next commit; jobs carry the run's instance, where
 * PostHog's carry a child workflow's id; Basin SQL's throttling and failures
 * break a failure streak where ClickHouse's are named by code.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	ABANDONED_ERROR,
	DAILY_BUDGET_PREFIX,
	ENGINE_FAILED_PREFIX,
	type ModelRunParams,
	Models,
	PREEMPTED_ERROR,
	type RunStarter,
	skipReason,
	THROTTLED_PREFIX,
} from "./models.ts";
import { WarehouseState } from "./store.ts";
import { type ModelJob, type StoredView, viewTableName } from "./views.ts";

const NOW = Date.parse("2026-10-01T00:00:00Z");

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

/** The object's models over `node:sqlite`, a run starter that records, and statuses a test sets. */
function setup() {
	const sql = nodeSql();
	const started: ModelRunParams[] = [];
	const statuses = new Map<string, "running" | "gone" | "unknown" | Error>();
	const runs: RunStarter = {
		start: async (params) => void started.push(params),
		status: async (runId) => {
			const status = statuses.get(runId) ?? "running";
			if (status instanceof Error) throw status;
			return status;
		},
	};
	let id = 0;
	const models = new Models(
		sql,
		new WarehouseState(sql),
		"test",
		runs,
		() => Date.now(),
		() => `00000000-0000-7000-8000-${String(++id).padStart(12, "0")}`,
	);
	const view = (name: string, given: Partial<StoredView> = {}): StoredView => {
		const made = models.create({
			name,
			query: { kind: "sql", query: "SELECT 1 AS a FROM persons" },
			description: null,
			columns: [{ name: "a", type: "integer" }],
			parents: given.id ? [] : ["posthog:persons"],
			sync_frequency: null,
			max_bytes: null,
			by: "author",
		});
		if ("refused" in made) throw new Error(made.refused.detail);
		return models.state.putView({ ...made, is_materialized: true, ...given });
	};
	const job = (viewId: string, given: Partial<ModelJob> = {}) => {
		vi.setSystemTime(Date.now() + 1000);
		const now = Date.now();
		return models.state.createJob({
			id: `job-${++id}`,
			view_id: viewId,
			status: "Failed",
			run_mode: "full_refresh",
			full_refresh_reason: null,
			rows_materialized: 0,
			error: "boom",
			workflow_id: null,
			trigger: "schedule",
			manually_triggered_by: null,
			created_by: null,
			created_at: now,
			updated_at: now,
			last_run_at: now,
			generation: null,
			estimate: null,
			scanned_bytes: 0,
			billed_bytes: 0,
			cost_usd: 0,
			...given,
		});
	};
	const params = (
		nodes: string[],
		runId = "run-new",
		given: Partial<ModelRunParams> = {},
	): ModelRunParams => ({
		project: "test",
		runId,
		nodes,
		trigger: "schedule",
		by: null,
		fullRefresh: false,
		...given,
	});
	return { models, started, statuses, view, job, params };
}

describe("test_preempt_dag_run.py", () => {
	/** PostHog's tiers: H and MIGRATED running on one run, QH on another. */
	function tiers() {
		const s = setup();
		const H = s.view("hourly");
		const QH = s.view("quarter_hourly");
		const MIGRATED = s.view("migrated");
		const jobs = {
			H: s.job(H.id, { status: "Running", error: null, workflow_id: "run-a" }),
			QH: s.job(QH.id, { status: "Running", error: null, workflow_id: "run-b" }),
			MIGRATED: s.job(MIGRATED.id, { status: "Running", error: null, workflow_id: "run-a" }),
		};
		return { ...s, H, QH, MIGRATED, jobs };
	}

	it.each([
		["scopes_to_own_tier", "QH"],
		["migrated_node_spares_its_old_runs_siblings", "MIGRATED"],
		["unrelated_nodes_preempt_nothing", null],
	] as const)("test_preempt_is_scoped_to_the_tiers_own_nodes [%s]", async (_row, own) => {
		const t = tiers();
		const nodes = own === null ? ["00000000-0000-7000-8000-999999999999"] : [t[own].id];
		await t.models.beginRun(t.params(nodes));
		for (const name of ["H", "QH", "MIGRATED"] as const) {
			const job = t.models.state.job(t.jobs[name].id);
			if (name === own) expect(job).toMatchObject({ status: "Failed", error: PREEMPTED_ERROR });
			else expect(job).toMatchObject({ status: "Running", error: null });
		}
	});

	it.each([
		["closed_workflow_is_reaped", "gone", true],
		["terminated_workflow_is_reaped", "gone", true],
		["missing_workflow_is_reaped", "gone", true],
		["slow_live_workflow_is_left_alone", "running", false],
		["transient_rpc_error_leaves_row_alone", new Error("unavailable"), false],
	] as const)(
		"test_rows_we_do_not_own_are_reaped_only_when_their_workflow_is_gone [%s]",
		async (_row, status, reaped) => {
			const t = tiers();
			const orphan = t.job(t.view("orphan").id, {
				status: "Running",
				error: null,
				workflow_id: "run-c",
			});
			t.statuses.set("run-c", status as "running");
			await t.models.beginRun(t.params([t.QH.id]));
			expect(t.models.state.job(t.jobs.QH.id)).toMatchObject({
				status: "Failed",
				error: PREEMPTED_ERROR,
			});
			expect(t.models.state.job(orphan.id)).toMatchObject(
				reaped ? { status: "Failed", error: ABANDONED_ERROR } : { status: "Running", error: null },
			);
		},
	);

	it("test_owned_workflows_are_cancelled_even_if_reaping_blows_up", async () => {
		const t = tiers();
		t.job(t.view("orphan").id, { status: "Running", error: null, workflow_id: "run-c" });
		t.statuses.set("run-c", new Error("reaping exploded"));
		await expect(t.models.beginRun(t.params([t.QH.id]))).resolves.not.toBeNull();
		expect(t.models.state.job(t.jobs.QH.id)).toMatchObject({
			status: "Failed",
			error: PREEMPTED_ERROR,
		});
	});
});

describe("test_record_skipped_jobs.py: TestRecordSkippedDataModelingJobs", () => {
	it("test_writes_a_skip_row_naming_every_blocking_upstream", () => {
		const s = setup();
		const rollup = s.view("rollup_daily");
		const orders = s.view("orders_daily");
		const customers = s.view("customers_daily");
		s.models.skipJobs(s.params([rollup.id], "run-1"), [
			{
				view_id: rollup.id,
				failed_upstream: [orders.id, customers.id],
				failed_total: 2,
				suspended_upstream: [],
				suspended_total: 0,
			},
		]);
		expect(s.models.state.jobs({ viewId: rollup.id })).toMatchObject([
			{
				status: "Skipped",
				rows_materialized: 0,
				workflow_id: "run-1",
				error: "Skipped because upstream views orders_daily and customers_daily are failing.",
			},
		]);
	});

	it("test_counts_the_upstreams_it_cannot_name", () => {
		const s = setup();
		const rollup = s.view("rollup_daily");
		const sources = [0, 1, 2].map((i) => s.view(`source_${i}`).id);
		s.models.skipJobs(s.params([rollup.id], "run-1"), [
			{
				view_id: rollup.id,
				failed_upstream: sources,
				failed_total: 17,
				suspended_upstream: [],
				suspended_total: 0,
			},
		]);
		expect(s.models.state.jobs({ viewId: rollup.id })[0]?.error).toBe(
			"Skipped because upstream views source_0, source_1, source_2 and 14 more are failing.",
		);
	});

	it("test_does_not_write_a_second_row_for_the_same_fire", () => {
		const s = setup();
		const rollup = s.view("rollup_daily");
		const orders = s.view("orders_daily");
		const skipped = [
			{
				view_id: rollup.id,
				failed_upstream: [orders.id],
				failed_total: 1,
				suspended_upstream: [],
				suspended_total: 0,
			},
		];
		s.models.skipJobs(s.params([rollup.id], "run-1"), skipped);
		s.models.skipJobs(s.params([rollup.id], "run-1"), skipped);
		expect(s.models.state.jobs({ viewId: rollup.id })).toHaveLength(1);
	});

	it.each([
		[
			{ failed: ["a"], failedTotal: 1, suspended: [], suspendedTotal: 0 },
			"Skipped because upstream view a is failing.",
		],
		[
			{ failed: [], failedTotal: 0, suspended: ["a"], suspendedTotal: 1 },
			"Skipped because upstream view a was suspended after repeated failures.",
		],
		[
			{ failed: [], failedTotal: 0, suspended: ["a", "b"], suspendedTotal: 2 },
			"Skipped because upstream views a and b were suspended after repeated failures.",
		],
		[
			{ failed: ["a"], failedTotal: 1, suspended: ["b"], suspendedTotal: 1 },
			"Skipped because upstream views a and b are failing or suspended.",
		],
		[
			{ failed: [], failedTotal: 1, suspended: [], suspendedTotal: 0 },
			"Skipped because an upstream view is failing.",
		],
		[
			{ failed: [], failedTotal: 4, suspended: [], suspendedTotal: 0 },
			"Skipped because 4 upstream views are failing.",
		],
	])("_skip_reason, as PostHog's words it: %#", (given, expected) => {
		expect(skipReason(given)).toBe(expected);
	});
});

describe("test_execute_dag_workflow.py: TestGetDagStructureActivity", () => {
	it("test_filters_executable_nodes", async () => {
		const s = setup();
		const views = ["model_a", "model_b", "model_c"].map((name) => s.view(name));
		const structure = await s.models.beginRun(s.params(views.map((v) => v.id)));
		expect(new Set(structure?.order)).toEqual(new Set(views.map((v) => v.id)));
		expect(structure?.order).not.toContain("posthog:persons");
	});

	it("test_excludes_nodes_whose_saved_query_was_deleted", async () => {
		const s = setup();
		const [a, b, c] = ["model_a", "model_b", "model_c"].map((name) => s.view(name)) as [
			StoredView,
			StoredView,
			StoredView,
		];
		expect(s.models.delete(a.id)).toBe(true);
		const structure = await s.models.beginRun(s.params([a.id, b.id, c.id]));
		expect(structure?.order).not.toContain(a.id);
		expect(structure?.order).toHaveLength(2);
	});

	it("test_reports_a_suspended_node_under_the_engine_that_marked_it", async () => {
		const s = setup();
		const a = s.view("model_a", {
			suspended: { at: NOW, reason: "boom", job_id: "j", query_fingerprint: null },
		});
		const structure = await s.models.beginRun(s.params([a.id]));
		expect(structure?.views[a.id]?.suspended).toBe(true);
	});

	it("test_excludes_source_table_edges", async () => {
		const s = setup();
		const a = s.view("model_a");
		const b = s.view("model_b");
		const c = s.view("model_c");
		s.models.state.replaceParents(b.id, [a.id]);
		s.models.state.replaceParents(c.id, [a.id]);
		const structure = await s.models.beginRun(s.params([a.id, b.id, c.id]));
		expect(structure?.edges).toEqual(
			expect.arrayContaining([
				{ source: a.id, target: b.id },
				{ source: a.id, target: c.id },
			]),
		);
		expect(structure?.edges).toHaveLength(2);
	});

	it("test_empty_dag", async () => {
		const s = setup();
		expect(await s.models.beginRun(s.params([]))).toBeNull();
	});

	it("test_identifies_ephemeral_nodes", async () => {
		const s = setup();
		const materialized = s.view("mat_view_ephemeral_test");
		const plain = s.view("ephemeral_view_test", { is_materialized: false });
		const structure = await s.models.beginRun(s.params([materialized.id, plain.id]));
		expect(structure?.views[plain.id]?.materialized).toBe(false);
		expect(structure?.views[materialized.id]?.materialized).toBe(true);
	});
});

describe("test_materialize_view_activities.py", () => {
	it.each([true, false])(
		"TestCreateDataModelingJobActivity.test_creates_job_with_running_status [with_runner=%s]",
		(runner) => {
			const s = setup();
			const view = s.view("test_model");
			const opened = s.models.openJob(
				s.params([view.id], "test-workflow-id", runner ? { trigger: "manual", by: "runner" } : {}),
				view.id,
			);
			expect(opened?.job).toMatchObject({
				status: "Running",
				view_id: view.id,
				workflow_id: "test-workflow-id",
				created_by: "author",
				manually_triggered_by: runner ? "runner" : null,
			});
		},
	);

	it.each([
		[false, "Failed"],
		[true, "Cancelled"],
	])(
		"TestFailMaterializationActivity.test_marks_job_as_terminal [cancelled=%s]",
		(cancelled, status) => {
			const s = setup();
			const view = s.view("test_model");
			const job = s.job(view.id, { status: "Running", error: null });
			vi.setSystemTime(Date.now() + 1000);
			s.models.failJob(job.id, { error: "Test error message", cancelled });
			const ended = s.models.state.job(job.id);
			expect(ended).toMatchObject({ status, rows_materialized: 0, error: "Test error message" });
			expect(ended?.last_run_at).toBeGreaterThan(job.created_at);
			expect(s.models.state.view(view.id)?.last_run?.status).toBe(status);
		},
	);

	it("TestFailMaterializationActivity.test_does_not_overwrite_already_terminal_job", () => {
		const s = setup();
		const view = s.view("test_model");
		const job = s.job(view.id, { status: "Completed", error: null });
		s.models.failJob(job.id, { error: "Late failure" });
		expect(s.models.state.job(job.id)).toMatchObject({
			status: "Completed",
			error: null,
			last_run_at: job.last_run_at,
		});
	});

	it("TestFailMaterializationActivity.test_updates_node_system_properties", () => {
		const s = setup();
		const view = s.view("test_model");
		const job = s.job(view.id, { status: "Running", error: null });
		s.models.failJob(job.id, { error: "Query failed: timeout" });
		expect(s.models.state.view(view.id)?.last_run).toMatchObject({
			status: "Failed",
			job_id: job.id,
			error: "Query failed: timeout",
			at: Date.now(),
		});
	});

	it.each([
		["boom", "Some other error"],
		["Timeout exceeded", "Timeout exceeded in query"],
	])(
		"TestFailMaterializationActivity.test_suspends_node_after_consecutive_failures [%s]",
		(previous, error) => {
			const s = setup();
			const view = s.view("test_model");
			for (let i = 0; i < 4; i++) s.job(view.id, { error: previous });
			const current = s.job(view.id, { status: "Running", error: null });
			s.models.failJob(current.id, { error });
			expect(s.models.state.view(view.id)?.suspended).toMatchObject({
				reason: error,
				job_id: current.id,
			});
			expect(s.models.state.job(current.id)?.error).toBe(
				`This model has been suspended after 5 consecutive failed materializations. Error: ${error}`,
			);
		},
	);

	it("TestNodeSuspension.test_suspends_for_engine_after_consecutive_failures", () => {
		const s = setup();
		const view = s.view("test_model");
		let last: ModelJob | undefined;
		for (let i = 0; i < 6; i++) last = s.job(view.id);
		expect(s.models.maybeSuspend(view.id, last as ModelJob)).toBe(true);
		expect(s.models.state.job((last as ModelJob).id)?.error).toContain("has been suspended");
	});

	it.each([
		["throttled", `${THROTTLED_PREFIX}R2 SQL answered 429: too many requests`],
		["engine_failed", `${ENGINE_FAILED_PREFIX}R2 SQL answered 503: unavailable`],
		["abandoned", ABANDONED_ERROR],
		["preempted", PREEMPTED_ERROR],
		[
			"daily_budget",
			`${DAILY_BUDGET_PREFIX}the project's scheduled runs have read about 1 bytes today`,
		],
	])("TestNodeSuspension.test_externally_aborted_failures_do_not_suspend [%s]", (_row, error) => {
		const s = setup();
		const view = s.view("test_model");
		let last: ModelJob | undefined;
		for (let i = 0; i < 5; i++) last = s.job(view.id, { error });
		expect(s.models.maybeSuspend(view.id, last as ModelJob)).toBe(false);
		expect(s.models.state.view(view.id)?.suspended).toBeNull();
	});

	it.each(["Preempted", "Abandoned", "Throttled"])(
		"TestNodeSuspension.test_suspends_when_a_customer_identifier_spells_an_abort_marker [%s]",
		(identifier) => {
			const s = setup();
			const view = s.view("test_model");
			let last: ModelJob | undefined;
			for (let i = 0; i < 5; i++) {
				last = s.job(view.id, {
					error: `Basin SQL refused the query: Schema error: No field named "${identifier}"`,
				});
			}
			expect(s.models.maybeSuspend(view.id, last as ModelJob)).toBe(true);
		},
	);

	it("TestNodeSuspension.test_suspends_when_the_query_exhausts_memory", () => {
		const s = setup();
		const view = s.view("test_model");
		let last: ModelJob | undefined;
		for (let i = 0; i < 5; i++) {
			last = s.job(view.id, {
				error:
					"Basin SQL refused the query: Resources exhausted: Failed to allocate additional memory",
			});
		}
		expect(s.models.maybeSuspend(view.id, last as ModelJob)).toBe(true);
	});

	it("TestNodeSuspension.test_infrastructure_failure_breaks_a_customer_streak", () => {
		const s = setup();
		const view = s.view("test_model");
		for (let i = 0; i < 4; i++) s.job(view.id);
		s.job(view.id, { error: `${THROTTLED_PREFIX}too many requests` });
		const last = s.job(view.id);
		expect(s.models.maybeSuspend(view.id, last)).toBe(false);
	});

	it("four failures in a row do not suspend a view; the fifth does", () => {
		const s = setup();
		const view = s.view("test_model");
		for (let i = 0; i < 3; i++) s.job(view.id);
		expect(s.models.maybeSuspend(view.id, s.job(view.id))).toBe(false);
		expect(s.models.maybeSuspend(view.id, s.job(view.id))).toBe(true);
	});

	it("TestNodeSuspension.test_does_not_suspend_when_latest_run_succeeded", () => {
		const s = setup();
		const view = s.view("test_model");
		for (let i = 0; i < 4; i++) s.job(view.id);
		s.job(view.id, { status: "Completed", error: null });
		const last = s.job(view.id, { status: "Completed", error: null });
		expect(s.models.maybeSuspend(view.id, last)).toBe(false);
	});

	it("TestNodeSuspension.test_does_not_restamp_when_already_suspended", () => {
		const s = setup();
		const view = s.view("test_model");
		let last: ModelJob | undefined;
		for (let i = 0; i < 6; i++) last = s.job(view.id);
		expect(s.models.maybeSuspend(view.id, last as ModelJob)).toBe(true);
		const seventh = s.job(view.id, { error: "boom again" });
		expect(s.models.maybeSuspend(view.id, seventh)).toBe(false);
		expect(s.models.state.job(seventh.id)?.error).toBe("boom again");
	});

	it("TestNodeSuspension.test_skipped_runs_do_not_break_the_failure_streak", () => {
		const s = setup();
		const view = s.view("test_model");
		for (let i = 0; i < 4; i++) s.job(view.id);
		s.job(view.id, { status: "Skipped", error: "upstream failed" });
		const last = s.job(view.id);
		expect(s.models.maybeSuspend(view.id, last)).toBe(true);
	});

	it("TestNodeSuspension.test_does_not_resuspend_on_failures_from_before_a_resume", () => {
		const s = setup();
		const view = s.view("test_model");
		let last: ModelJob | undefined;
		for (let i = 0; i < 6; i++) last = s.job(view.id);
		expect(s.models.maybeSuspend(view.id, last as ModelJob)).toBe(true);
		vi.setSystemTime(Date.now() + 1000);
		expect(s.models.resume(view.id, "query_edit")).toBe(true);
		const seventh = s.job(view.id, { error: "boom again" });
		expect(s.models.maybeSuspend(view.id, seventh)).toBe(false);
		expect(s.models.state.view(view.id)?.suspended).toBeNull();
	});

	const done = {
		rows: 1000,
		bytes: 10,
		scanned_bytes: 0,
		billed_bytes: 0,
		cost_usd: 0,
		duration_seconds: 45.5,
		columns: [],
	};

	it("TestSucceedMaterializationActivity.test_marks_job_as_completed", () => {
		const s = setup();
		const view = s.view("test_model");
		const opened = s.models.openJob(s.params([view.id]), view.id);
		expect(s.models.finishJob(opened?.job.id as string, done)).toBe(true);
		expect(s.models.state.job(opened?.job.id as string)).toMatchObject({
			status: "Completed",
			error: null,
			rows_materialized: 1000,
		});
	});

	it("TestSucceedMaterializationActivity.test_updates_node_system_properties", () => {
		const s = setup();
		const view = s.view("test_model");
		const opened = s.models.openJob(s.params([view.id]), view.id);
		s.models.finishJob(opened?.job.id as string, { ...done, rows: 500, duration_seconds: 30 });
		expect(s.models.state.view(view.id)?.last_run).toMatchObject({
			status: "Completed",
			job_id: opened?.job.id,
			rows: 500,
			duration_seconds: 30,
			error: null,
		});
	});

	it("TestSucceedMaterializationActivity.test_clears_previous_error", () => {
		const s = setup();
		const view = s.view("test_model", {
			last_run: { at: NOW, status: "Failed", job_id: "x", error: "Previous error" },
		});
		const opened = s.models.openJob(s.params([view.id]), view.id);
		s.models.finishJob(opened?.job.id as string, done);
		expect(s.models.state.view(view.id)?.last_run?.error).toBeNull();
	});

	it("TestSucceedMaterializationActivity.test_clears_clickhouse_suspension_on_success", () => {
		const s = setup();
		const view = s.view("test_model", {
			suspended: { at: NOW, reason: "x", job_id: "old", query_fingerprint: null },
		});
		const opened = s.models.openJob(s.params([view.id]), view.id);
		s.models.finishJob(opened?.job.id as string, done);
		expect(s.models.state.view(view.id)).toMatchObject({
			suspended: null,
			suspension_reset: { by: "materialization" },
		});
	});

	it.each([
		[false, null],
		[true, "Modified"],
	])(
		"TestSucceedMaterializationActivity.test_success_clears_modified_only_when_the_run_started_after_the_edit [edited_after_the_run_started=%s]",
		(after, status) => {
			const s = setup();
			const view = s.view("test_model", { status: "Modified" });
			const opened = s.models.openJob(s.params([view.id]), view.id);
			const job = opened?.job as ModelJob;
			s.models.state.putView({
				...(s.models.state.view(view.id) as StoredView),
				updated_at: job.created_at + (after ? 60_000 : -60_000),
			});
			s.models.finishJob(job.id, done);
			expect(s.models.state.view(view.id)?.status).toBe(status);
		},
	);

	it.each([
		[true, "matview"],
		[false, "view"],
	])(
		"TestPrepareQueryableTableActivity.test_linking_a_table_retypes_the_node_only_while_the_query_asks_to_materialize [%s]",
		(materialized, type) => {
			const s = setup();
			const view = s.view("test_model");
			const opened = s.models.openJob(s.params([view.id]), view.id);
			s.models.state.putView({
				...(s.models.state.view(view.id) as StoredView),
				is_materialized: materialized,
			});
			s.models.finishJob(opened?.job.id as string, { ...done, rows: 10 });
			const after = s.models.state.view(view.id) as StoredView;
			expect(after.is_materialized ? "matview" : "view").toBe(type);
			// Reverted while it ran: the table is not kept, and is dropped (§5.37).
			if (materialized) expect(after.table).toMatchObject({ rows: 10, generation: 1 });
			else expect(after.table).toBeNull();
		},
	);

	it("a finished run points the view at its generation, and drops the one before an hour later", () => {
		const s = setup();
		const view = s.view("test_model");
		const first = s.models.openJob(s.params([view.id], "run-1"), view.id);
		s.models.finishJob(first?.job.id as string, done);
		const second = s.models.openJob(s.params([view.id], "run-2"), view.id);
		s.models.finishJob(second?.job.id as string, done);
		expect(s.models.state.view(view.id)?.table?.generation).toBe(2);
		expect(s.models.state.dueDrops(Date.now())).toEqual([]);
		expect(s.models.state.dueDrops(Date.now() + 60 * 60_000)).toEqual([
			{ location: `models.view_${view.id.replaceAll("-", "")}_g1`, view_id: view.id },
		]);
	});

	it("a run preempted keeps its first ending, and its generation is dropped", () => {
		const s = setup();
		const view = s.view("test_model");
		const opened = s.models.openJob(s.params([view.id], "run-1"), view.id);
		s.models.cancel(view.id);
		expect(s.models.sliceCommitted(opened?.job.id as string, 5)).toBe(false);
		expect(s.models.finishJob(opened?.job.id as string, done)).toBe(false);
		expect(s.models.state.job(opened?.job.id as string)).toMatchObject({
			status: "Cancelled",
			error: "Workflow was cancelled",
		});
		expect(s.models.state.view(view.id)?.status).toBe("Cancelled");
		expect(s.models.state.dueDrops(Date.now())).toHaveLength(1);
	});
});

describe("test_node_suspension.py", () => {
	const suspended = { at: NOW, reason: "boom", job_id: "j" };

	it.each([
		["query_changed", "SELECT 2 AS a FROM persons", true],
		["query_unchanged", "SELECT 1 AS a FROM persons", false],
	])(
		"TestSuspensionClearedOnQueryChange.test_sync_clears_suspension_only_when_the_query_changed [%s]",
		(_row, query, cleared) => {
			const s = setup();
			const view = s.view("suspended_model");
			s.models.state.putView({
				...view,
				suspended: { ...suspended, query_fingerprint: view.query_revision },
			});
			s.models.update(view.id, {
				query: { kind: "sql", query },
				edited_history_id: view.query_revision,
				columns: [{ name: "a", type: "integer" }],
			});
			const after = s.models.state.view(view.id) as StoredView;
			if (cleared)
				expect(after).toMatchObject({ suspended: null, suspension_reset: { by: "query_edit" } });
			else expect(after.suspended).not.toBeNull();
		},
	);

	it("TestSuspensionClearedOnQueryChange.test_sync_clears_a_suspension_recorded_without_a_fingerprint", () => {
		const s = setup();
		const view = s.view("suspended_model", {
			suspended: { ...suspended, query_fingerprint: null },
		});
		// Nothing to compare against, so an edit must free it or it stays suspended for good.
		s.models.update(view.id, { description: "an edit" });
		expect(s.models.state.view(view.id)?.suspended).toBeNull();
	});

	it("TestUnsuspendNodes.test_resume_keeps_a_properties_change_committed_after_the_caller_read_the_node", () => {
		const s = setup();
		const view = s.view("raced_model", { suspended: { ...suspended, query_fingerprint: null } });
		s.models.update(view.id, { sync_frequency: "1hour" });
		s.models.state.putView({
			...(s.models.state.view(view.id) as StoredView),
			suspended: { ...suspended, query_fingerprint: view.query_revision },
		});
		expect(s.models.resume(view.id)).toBe(true);
		expect(s.models.state.view(view.id)).toMatchObject({
			suspended: null,
			sync_frequency: "1hour",
		});
	});

	it("TestUnsuspendNodes.test_resume_clears_state_and_records_a_reset_watermark", () => {
		const s = setup();
		const view = s.view("resumed_model", { suspended: { ...suspended, query_fingerprint: null } });
		expect(s.models.resume(view.id)).toBe(true);
		expect(s.models.state.view(view.id)).toMatchObject({
			suspended: null,
			suspension_reset: { at: NOW, by: "api" },
		});
	});

	it("TestUnsuspendNodes.test_resume_is_a_no_op_on_a_node_that_is_not_suspended", () => {
		const s = setup();
		const view = s.view("healthy_model");
		expect(s.models.resume(view.id)).toBe(false);
		expect(s.models.state.view(view.id)?.suspension_reset).toBeNull();
	});

	it("TestSuspensionClearedOnRevert.test_revert_clears_the_suspension_and_stamps_a_watermark", () => {
		const s = setup();
		const view = s.view("reverted_model", { suspended: { ...suspended, query_fingerprint: null } });
		s.models.revert(view.id);
		expect(s.models.state.view(view.id)).toMatchObject({
			suspended: null,
			suspension_reset: { by: "revert" },
		});
	});

	it("test_saved_query.py (models): TestRevertMaterialization.test_state_cleared_when_all_operations_succeed", () => {
		const s = setup();
		const table = {
			namespace: "models",
			table: viewTableName("00000000-0000-7000-8000-000000000001", 1),
			generation: 1,
			columns: [],
			rows: 1,
			bytes: 1,
			revision: "r",
			materialized_at: NOW,
		};
		const view = s.view("test_view", { sync_frequency: "1hour", status: "Modified", table });
		expect(s.models.revert(view.id)).toMatchObject({
			is_materialized: false,
			sync_frequency: null,
			status: null,
			table: null,
		});
		// Its table is dropped, files and all, once readers in flight have finished; its lineage is its query's still.
		expect(s.models.state.dueDrops(NOW + 60 * 60_000)).toEqual([
			{ location: `models.${table.table}`, view_id: view.id },
		]);
		expect(s.models.state.parents(view.id)).toEqual(["posthog:persons"]);
	});
});

describe("test_log_routing.py: test_v2_activity_log_lines_are_routed_to_the_saved_query", () => {
	it.each(["create_job", "succeed", "fail"])("[%s]", (row) => {
		const s = setup();
		const view = s.view("test_model");
		const opened = s.models.openJob(s.params([view.id], "run-routed"), view.id);
		const job = opened?.job as ModelJob;
		if (row === "succeed") {
			s.models.finishJob(job.id, {
				rows: 1,
				bytes: 1,
				scanned_bytes: 0,
				billed_bytes: 0,
				cost_usd: 0,
				duration_seconds: 1,
				columns: [],
			});
		}
		if (row === "fail") s.models.failJob(job.id, { error: "Something broke" });
		const lines = s.models.state.logs(view.id, { limit: 50, after: 0 });
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines)
			expect(line).toMatchObject({ log_source_id: view.id, instance_id: "run-routed" });
		if (row === "fail") expect(lines[0]).toMatchObject({ level: "ERROR" });
	});
});

describe("erasure (§5.37): a materialized view reaching people owes a rebuild", () => {
	it("owes one where its lineage reaches events, persons or groups, and not otherwise", () => {
		const s = setup();
		const table = {
			namespace: "models",
			table: "t",
			generation: 1,
			columns: [],
			rows: 1,
			bytes: 1,
			revision: "r",
			materialized_at: NOW,
		};
		const people = s.view("reads_people", { table });
		const synced = s.view("reads_synced", { table });
		s.models.state.replaceParents(synced.id, ["table:stripe_charge"]);
		const above = s.view("reads_a_view", { table });
		s.models.state.replaceParents(above.id, [people.id]);
		const plain = s.view("not_materialized", { is_materialized: false });
		expect(s.models.oweRebuilds()).toBe(2);
		expect(s.models.state.view(people.id)?.owes_rebuild).toEqual({
			since: NOW,
			last: NOW,
			started: null,
		});
		expect(s.models.state.view(above.id)?.owes_rebuild).not.toBeNull();
		expect(s.models.state.view(synced.id)?.owes_rebuild).toBeNull();
		expect(s.models.state.view(plain.id)?.owes_rebuild).toBeNull();
		expect(s.models.owed()).toBe(2);
	});

	it("is rebuilt an hour after, by the alarm, and paid by a run begun after the last erasure", async () => {
		const s = setup();
		const table = {
			namespace: "models",
			table: "t",
			generation: 1,
			columns: [],
			rows: 1,
			bytes: 1,
			revision: "r",
			materialized_at: NOW,
		};
		const view = s.view("reads_people", { table });
		s.models.oweRebuilds();
		expect((await s.models.tick()).started).toEqual([]);
		vi.setSystemTime(NOW + 60 * 60_000);
		expect((await s.models.tick()).started).toHaveLength(1);
		expect(s.started.at(-1)).toMatchObject({
			nodes: [view.id],
			trigger: "erasure",
			fullRefresh: true,
		});
		const opened = s.models.openJob(s.started.at(-1) as ModelRunParams, view.id);
		s.models.finishJob(opened?.job.id as string, {
			rows: 1,
			bytes: 1,
			scanned_bytes: 0,
			billed_bytes: 0,
			cost_usd: 0,
			duration_seconds: 1,
			columns: [],
		});
		expect(s.models.state.view(view.id)?.owes_rebuild).toBeNull();
		expect(s.models.owed()).toBe(0);
	});

	it("a rebuild is started once, looked at again while it runs, and tried a day later where it fails", async () => {
		const s = setup();
		const table = {
			namespace: "models",
			table: "t",
			generation: 1,
			columns: [],
			rows: 1,
			bytes: 1,
			revision: "r",
			materialized_at: NOW,
		};
		const view = s.view("reads_people", { table });
		s.models.oweRebuilds();
		expect(s.models.nextDue()).toBe(NOW + 60 * 60_000);
		vi.setSystemTime(NOW + 60 * 60_000);
		expect((await s.models.tick()).started).toHaveLength(1);
		// Started, its job not yet open: not started again, and the alarm not due before a day.
		expect((await s.models.tick()).started).toEqual([]);
		expect(s.models.nextDue()).toBe(NOW + 60 * 60_000 + 24 * 60 * 60_000);
		const opened = s.models.openJob(s.started.at(-1) as ModelRunParams, view.id);
		// Running: looked at again in an hour, never in a loop.
		expect(s.models.nextDue()).toBe(Date.now() + 60 * 60_000);
		s.models.failJob(opened?.job.id as string, { error: `${DAILY_BUDGET_PREFIX}spent` });
		expect(s.models.dueRebuilds(Date.now())).toEqual([]);
		vi.setSystemTime(NOW + 60 * 60_000 + 24 * 60 * 60_000);
		expect((await s.models.tick()).started).toHaveLength(1);
		expect(s.started).toHaveLength(2);
	});

	it("a rebuild that cannot be started is marked, and tried a day later", async () => {
		const s = setup();
		const table = {
			namespace: "models",
			table: "t",
			generation: 1,
			columns: [],
			rows: 1,
			bytes: 1,
			revision: "r",
			materialized_at: NOW,
		};
		const view = s.view("reads_people", { table });
		s.models.oweRebuilds();
		const runs = (s.models as unknown as { runs: RunStarter }).runs;
		runs.start = async () => {
			throw new Error("views' runs need the MODEL_RUNS Workflow");
		};
		vi.setSystemTime(NOW + 60 * 60_000);
		expect((await s.models.tick()).started).toEqual([]);
		expect(s.models.state.view(view.id)?.owes_rebuild?.started).toBe(NOW + 60 * 60_000);
		expect(s.models.nextDue()).toBe(NOW + 60 * 60_000 + 24 * 60 * 60_000);
	});

	it("the alarm is never due before now", () => {
		const s = setup();
		const view = s.view("test_model");
		s.models.state.scheduleDrop(`models.${viewTableName(view.id, 1)}`, view.id, NOW - 60_000);
		expect(s.models.nextDue()).toBe(NOW);
	});

	it("an erasure landing while the rebuild runs leaves the view owing another", async () => {
		const s = setup();
		const table = {
			namespace: "models",
			table: "t",
			generation: 1,
			columns: [],
			rows: 1,
			bytes: 1,
			revision: "r",
			materialized_at: NOW,
		};
		const view = s.view("reads_people", { table });
		s.models.oweRebuilds();
		vi.setSystemTime(NOW + 60 * 60_000);
		await s.models.tick();
		const opened = s.models.openJob(s.started.at(-1) as ModelRunParams, view.id);
		// Erased again after the rebuild began: what it reads may hold the person still.
		vi.setSystemTime(Date.now() + 1000);
		s.models.oweRebuilds();
		s.models.finishJob(opened?.job.id as string, {
			rows: 1,
			bytes: 1,
			scanned_bytes: 0,
			billed_bytes: 0,
			cost_usd: 0,
			duration_seconds: 1,
			columns: [],
		});
		// The rebuild's table is read from now on, and the debt stays for the next.
		expect(s.models.state.view(view.id)?.table?.table).toBe(viewTableName(view.id, 1));
		expect(s.models.state.view(view.id)?.owes_rebuild).toMatchObject({ since: NOW });
	});
});
