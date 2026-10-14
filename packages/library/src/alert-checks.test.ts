/**
 * PostHog's tests of an alert's check as a workflow, on plovent's check
 * Workflow (`runAlertCheck`) over the library object's alert book:
 * `posthog/temporal/tests/test_alerts_workflows.py` at `6e7cc9f` — the
 * firing chain end to end; a skip that notifies nobody; an errored check
 * when evaluation keeps failing; auto-disabling an alert whose config no
 * longer fits — and the workflow-level cases of `test_alerts_activities.py`:
 * the stable key a firing is sent under, a send that fails being retried,
 * and the scheduler's: every due check attempted, and none started twice.
 * The question is answered, and the destinations reached, by a test kit, as
 * PostHog's tests patch `check_alert_for_insight` and the senders.
 *
 * Where PostHog's workflow fails after recording an evaluation that ran out
 * of tries, plovent's records it and ends: the next check is the alarm's.
 * Left out: the AI detector's queue and its cases, SLO events, the
 * scheduler's paging, admission and Temporal patching
 * (`test_schedule_due_alert_checks_*` but the two adapted here), and the
 * schedule's registration. `test_alert_timeouts_never_restart_a_live_attempt`
 * is ported and skipped: see it.
 */

import { WorkflowEntrypoint } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type AlertCheckEnv, alertCheckWorkflow, runAlertCheck } from "./alert-checks.ts";
import {
	alertOf,
	alertRow,
	apiError,
	bookObject,
	checkNow,
	checksOf,
	PROJECT,
	testKit,
	testSteps,
	totalAnswer,
	updateAlertRow,
	WEBHOOK,
} from "./alerts.fixture.ts";
import { CHECK_BUDGET_MS, REAL_TIME_CHECK_BUDGET_MS } from "./alerts.ts";
import { Library, LibraryDO } from "./object.ts";
import { savepoints } from "./sql.ts";

const at = (iso: string) => Date.parse(iso);
const NOW = at("2026-09-22T10:00:00Z");
const MINUTE = 60_000;

/** The breach a total trend's 150 makes against an upper bound of 100. */
const BREACH =
	"The insight value ($pageview) for current interval (150) is more than upper threshold (100)";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** A project's library object as a Worker runs it, its alarm and the checks it starts kept. */
function libraryObject(create: (instance: { id: string; params: unknown }) => Promise<unknown>) {
	const sql = nodeSql();
	const alarms: number[] = [];
	const ctx = {
		storage: {
			sql,
			transactionSync: savepoints(sql),
			setAlarm: async (time: number) => {
				alarms.push(time);
			},
			getAlarm: async () => alarms.at(-1) ?? null,
			deleteAlarm: async () => {},
		},
	};
	const object = new LibraryDO(ctx as never, { ALERT_CHECKS: { create } } as never);
	const library = new Library(sql);
	// The object learns its project on its first call, as the API's first call tells it.
	object.alert(PROJECT, "none");
	return { sql, library, object, alarms };
}

/** The alarm's tick, now. */
async function tick(object: LibraryDO, now: number): Promise<void> {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(now);
	try {
		await object.alarm();
	} finally {
		vi.useRealTimers();
	}
}

describe("test_alerts_workflows", () => {
	it("test_check_alert_workflow_firing_drives_full_chain_with_slo", async () => {
		const sql = nodeSql();
		const work = new Library(sql);
		const id = alertRow(sql, work, { name: "wf-test-alert" });
		const kit = testKit(
			() => totalAnswer(150),
			() => [WEBHOOK],
		);
		const steps = await checkNow(work, id, kit, NOW);
		expect(steps).toEqual(["prepare", "evaluate", "record", "notify"]);
		const checks = checksOf(work, id);
		expect(checks).toHaveLength(1);
		const [check] = checks;
		expect(check?.state).toBe("Firing");
		expect(check?.targets_notified).toEqual({
			destinations: [
				{
					channel: "hog_function",
					target: WEBHOOK.name,
					target_id: WEBHOOK.id,
					template: "webhook",
					status: "accepted",
					at: "2026-09-22T10:00:00+00:00",
				},
			],
		});
		expect(kit.emitted).toHaveLength(1);
		expect(kit.emitted[0]?.properties.breaches).toBe(BREACH);
		expect(kit.emitted[0]?.uuid).toBe(check?.id);
	});

	it.each([["insight_deleted"], ["disabled"], ["disabled_during_evaluation"]] as const)(
		"test_check_alert_workflow_skip_does_not_notify[%s]",
		async (setup) => {
			const sql = nodeSql();
			const work = new Library(sql);
			const id = alertRow(sql, work, {
				...(setup === "insight_deleted" ? { insight: { deleted: true } } : {}),
				...(setup === "disabled" ? { enabled: false } : {}),
			});
			const kit = testKit(() => {
				// Disabled while its question is asked: changed during evaluation.
				updateAlertRow(sql, id, { enabled: false });
				return totalAnswer(150);
			});
			await checkNow(work, id, kit, NOW);
			expect(checksOf(work, id)).toEqual([]);
			expect(kit.asked).toHaveLength(setup === "disabled_during_evaluation" ? 1 : 0);
			expect(kit.emitted).toEqual([]);
		},
	);

	it.each([
		["transient_retried_to_exhaustion", 5],
		["non_transient_not_retried", 1],
		["edited_during_final_model_attempt", 5],
	] as const)(
		"test_check_alert_workflow_records_errored_check_when_evaluation_keeps_failing[%s]",
		async (row, attempts) => {
			// However evaluation fails, an errored check is left, its owner told, and the
			// alert due later, so a failing alert costs one chain of tries a cadence. A
			// question that may answer on another try is tried five times first; an
			// evaluation's own failure is recorded at once. The detector row is the AI
			// detector's.
			const sql = nodeSql();
			const work = new Library(sql);
			const id = alertRow(sql, work, { name: "wf-test-alert" });
			const before = alertOf(work, id);
			let edited: number | null = null;
			const kit = testKit(
				(_question, asked) => {
					if (row === "non_transient_not_retried") return { kind: "trend", results: null };
					if (row === "edited_during_final_model_attempt" && asked === attempts) {
						edited = NOW;
						updateAlertRow(sql, id, {
							detector_config: { type: "zscore", threshold: 0.95, window: 30 },
							next_check_at: edited,
						});
					}
					throw apiError(502, "engine_failed", "R2 SQL failed: try again");
				},
				() => [WEBHOOK],
			);
			await checkNow(work, id, kit, NOW);
			expect(kit.asked).toHaveLength(attempts);
			const [check] = checksOf(work, id);
			const refreshed = alertOf(work, id);
			expect(refreshed?.enabled).toBe(true);
			if (row === "edited_during_final_model_attempt") {
				expect(check).toBeUndefined();
				expect(kit.emitted).toEqual([]);
				expect(refreshed?.state).toBe(before?.state);
				expect(refreshed?.next_check_at).toBe(edited);
				return;
			}
			expect(check?.state).toBe("Errored");
			expect(check?.error).not.toBeNull();
			expect(check?.error).not.toHaveProperty("code");
			expect(check?.error?.message).toBe(
				row === "transient_retried_to_exhaustion"
					? "R2 SQL failed: try again"
					: `No results found for insight with alert id = ${id}`,
			);
			expect(kit.emitted.map((event) => event.event)).toEqual(["$insight_alert_errored"]);
			expect(refreshed?.next_check_at).toBeGreaterThan(NOW);
			expect(refreshed?.state).toBe("Errored");
		},
	);

	it("test_check_alert_workflow_auto_disables_alert_with_invalid_config", async () => {
		// A config without its "type": the check disables the alert before asking anything.
		const sql = nodeSql();
		const work = new Library(sql);
		const id = alertRow(sql, work, { config: { series_index: 0 } });
		const kit = testKit(() => totalAnswer(150));
		await checkNow(work, id, kit, NOW);
		const refreshed = alertOf(work, id);
		expect(refreshed?.enabled).toBe(false);
		expect(refreshed?.state).toBe("Errored");
		const [check] = checksOf(work, id);
		expect(check?.state).toBe("Errored");
		expect(check?.calculated_value).toBeNull();
		expect(check?.error).not.toBeNull();
		expect(kit.asked).toEqual([]);
		// No firing; its destinations hear it was disabled, where PostHog emails it.
		expect(kit.emitted.map((event) => event.event)).toEqual(["$insight_alert_auto_disabled"]);
	});
});

describe("test_alerts_activities, as the Workflow runs them", () => {
	it("test_firing_passes_stable_idempotency_key_to_breach_sender", async () => {
		// The event goes out under the check's id, so a retried hand-over is the same event.
		const sql = nodeSql();
		const work = new Library(sql);
		const id = alertRow(sql, work);
		const kit = testKit(
			() => totalAnswer(150),
			(_event, sent) => {
				if (sent === 1) throw new Error("the queue refused the batch");
				return [WEBHOOK];
			},
		);
		await checkNow(work, id, kit, NOW);
		const [check] = checksOf(work, id);
		expect(kit.emitted.map((event) => event.uuid)).toEqual([check?.id, check?.id]);
		expect(check?.targets_notified).not.toEqual({});
	});

	it("test_raises_on_send_failure", async () => {
		// Nothing took it: the notify step fails, after its tries, and nothing is recorded.
		const sql = nodeSql();
		const work = new Library(sql);
		const id = alertRow(sql, work);
		const kit = testKit(
			() => totalAnswer(150),
			() => {
				throw new Error("the queue is unavailable");
			},
		);
		await expect(checkNow(work, id, kit, NOW)).rejects.toThrow("the queue is unavailable");
		expect(kit.emitted).toHaveLength(5);
		const [check] = checksOf(work, id);
		expect(check?.state).toBe("Firing");
		expect(check?.targets_notified).toEqual({});
		expect(check?.notification_sent_at).toBeNull();
	});

	// A Workflow step's `timeout` is each try's (Cloudflare: "set per attempt"), where
	// PostHog's budget covers an activity's every try; the alarm starts another check of the
	// same alert once `CHECK_BUDGET_MS` (19 minutes, 10 in real time) has passed. So every try
	// of every step, the waits between them included, must fit it: each try has its share.
	for (const interval of [null, "real_time"] as const) {
		it(`test_alert_timeouts_never_restart_a_live_attempt[${interval}]`, async () => {
			// The steps' every try, their waits between tries included, within the budget.
			const sql = nodeSql();
			const work = new Library(sql);
			const id = alertRow(sql, work, interval === null ? {} : { calculation_interval: interval });
			const steps = testSteps();
			const kit = testKit(
				() => totalAnswer(150),
				() => [WEBHOOK],
			);
			await runAlertCheck(
				steps,
				bookObject(work),
				kit,
				{ alertId: id, instance: "one" },
				() => NOW,
			);
			const ms = (duration: unknown) => {
				const [n, unit] = String(duration).split(" ");
				return Number(n) * (unit?.startsWith("minute") ? MINUTE : 1000);
			};
			let worst = 0;
			for (const config of steps.configs.values()) {
				const { retries, timeout } = config as {
					retries: { limit: number; delay: string };
					timeout: string;
				};
				worst += (retries.limit + 1) * ms(timeout) + ms(retries.delay) * (2 ** retries.limit - 1);
			}
			expect(worst).toBeLessThanOrEqual(
				interval === "real_time" ? REAL_TIME_CHECK_BUDGET_MS : CHECK_BUDGET_MS,
			);
		});
	}
});

describe("the alarm starting checks", () => {
	it("test_schedule_due_alert_checks_attempts_remaining_children_before_reporting_start_failures", async () => {
		// Every due check is attempted though one fails to start; that one is tried a
		// minute later, where PostHog's scheduler reports it and its next run retries.
		const started: string[] = [];
		const failing = new Set<string>();
		const { sql, library, object } = libraryObject(async (instance) => {
			const params = instance.params as { alertId: string };
			started.push(params.alertId);
			if (failing.has(params.alertId)) throw new Error("Workflows refused the instance");
		});
		const ids = [0, 1, 2].map(() => alertRow(sql, library));
		failing.add(ids[1] as string);
		vi.spyOn(console, "error").mockImplementation(() => {});
		await tick(object, NOW);
		expect(started).toEqual(ids);
		failing.clear();
		await tick(object, NOW + 30_000);
		expect(started).toHaveLength(3);
		await tick(object, NOW + MINUTE);
		expect(started.slice(3)).toEqual([ids[1]]);
	});

	it("test_schedule_due_alert_checks_skips_already_running_children", async () => {
		// A check in flight is not started again: the next tick passes its alert over.
		const started: unknown[] = [];
		const { sql, library, object, alarms } = libraryObject(async (instance) => {
			started.push(instance);
		});
		const id = alertRow(sql, library);
		await tick(object, NOW);
		await tick(object, NOW + MINUTE);
		expect(started).toEqual([
			{
				id: `alert-${id}-${NOW}`,
				params: { project: PROJECT, alertId: id, due: at("2026-01-01T00:00:00Z") },
			},
		]);
		// And the alarm wakes when its budget would end.
		expect(alarms.at(-1)).toBe(NOW + CHECK_BUDGET_MS);
	});
});

describe("the Workflow class (plovent's own)", () => {
	it("runs a check from its event, over the project's library object", async () => {
		const { sql, library, object } = libraryObject(async () => ({}));
		const id = alertRow(sql, library);
		const kit = testKit(
			() => totalAnswer(150),
			() => [WEBHOOK],
		);
		const asked: string[] = [];
		const Workflow = alertCheckWorkflow<AlertCheckEnv>((_env, project) => {
			asked.push(project);
			return kit;
		});
		const workflow = new Workflow({} as never, { LIBRARY: { getByName: () => object } } as never);
		expect(workflow).toBeInstanceOf(WorkflowEntrypoint);
		const log: string[] = [];
		await workflow.run(
			{
				payload: { project: PROJECT, alertId: id, due: NOW },
				instanceId: `alert-${id}-${NOW}`,
				timestamp: new Date(NOW),
			} as never,
			testSteps(log) as never,
		);
		expect(asked).toEqual([PROJECT]);
		expect(log).toEqual(["prepare", "evaluate", "record", "notify"]);
		const [check] = checksOf(library, id);
		expect(check?.state).toBe("Firing");
		expect(kit.emitted[0]?.uuid).toBe(check?.id);
	});

	it("needs the library object", async () => {
		const Workflow = alertCheckWorkflow<AlertCheckEnv>(() => testKit(() => null));
		const workflow = new Workflow({} as never, {} as never);
		await expect(
			workflow.run(
				{ payload: { project: PROJECT, alertId: "a", due: NOW }, instanceId: "i" } as never,
				testSteps() as never,
			),
		).rejects.toThrow("an alert check needs the LIBRARY object");
	});
});
