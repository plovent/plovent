/**
 * The library object's alarm as the alerts' schedule (API.md §5.29),
 * Plovent's own tests: PostHog's scheduler is a Temporal schedule polling
 * every minute (`posthog/temporal/alerts/schedule.py` at `6e7cc9f`), which a
 * Durable Object's one alarm replaces. A write arms it for the earliest due
 * alert; its tick starts a check Workflow for each due alert, once, marking
 * it in flight; a Workflow that will not start is tried again a minute
 * later; without a Workflow to start, nothing is, and the alarm wakes only
 * to prune old checks. PostHog's own tests of what the tick prepares are in
 * `alerts.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import type { AlertCheckParams } from "./alert-checks.ts";
import { CHECK_BUDGET_MS, type NewAlert, REAL_TIME_CHECK_BUDGET_MS } from "./alerts.ts";
import { LibraryDO, objectLibrary } from "./object.ts";
import { savepoints } from "./sql.ts";

const NOW = Date.parse("2026-10-02T12:00:00Z");
const MINUTE = 60_000;

const TREND = { v: 1, kind: "trend", series: [{ event: "$pageview" }] };

interface Started {
	id: string;
	params: AlertCheckParams;
}

function setup(options: { checks?: "none" | "failing" } = {}) {
	const sql = nodeSql();
	const alarms: number[] = [];
	const started: Started[] = [];
	const ctx = {
		storage: {
			sql,
			transactionSync: savepoints(sql),
			setAlarm: async (at: number) => {
				alarms.push(at);
			},
		},
	};
	const env =
		options.checks === "none"
			? {}
			: {
					ALERT_CHECKS: {
						create: async (instance: Started) => {
							if (options.checks === "failing") throw new Error("the Workflows service said no");
							started.push(instance);
							return { id: instance.id };
						},
					},
				};
	const object = new LibraryDO(ctx as never, env as never);
	const library = objectLibrary({ getByName: () => object } as never, "test");
	return { object, library, alarms, started };
}

async function insightOf(library: ReturnType<typeof objectLibrary>) {
	return library.createInsight({
		name: "Pageviews",
		derived_name: null,
		description: null,
		question: TREND,
		display: null,
		favorited: false,
		tags: [],
		actions: [],
		by: "tok_1",
		now: NOW,
	});
}

const alertOn = (insight: number, fields: Partial<NewAlert> = {}): NewAlert => ({
	by: "tok_1",
	now: Date.now(),
	insight,
	name: "an alert",
	enabled: true,
	condition: { type: "absolute_value" },
	config: { type: "TrendsAlertConfig", series_index: 0 },
	threshold: { configuration: { type: "absolute", bounds: { upper: 100 } } },
	detector_config: null,
	calculation_interval: "daily",
	evaluation_delay_intervals: 0,
	skip_weekend: false,
	schedule_restriction: null,
	schedule_start_time: null,
	snoozed_until: null,
	...fields,
});

async function made(library: ReturnType<typeof objectLibrary>, input: NewAlert) {
	const outcome = await library.createAlert(input);
	if ("refused" in outcome) throw new Error(JSON.stringify(outcome.refused));
	return outcome.alert.alert;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("the alarm, the alerts' schedule", () => {
	it("is armed by a new alert for now, and starts its check once", async () => {
		const { object, library, alarms, started } = setup();
		const insight = await insightOf(library);
		const alert = await made(library, alertOn(insight.id));
		expect(alarms.at(-1)).toBe(NOW);
		await object.alarm();
		expect(started).toEqual([
			{
				id: `alert-${alert.id}-${NOW}`,
				params: { project: "test", alertId: alert.id, due: alert.created_at },
			},
		]);
		// In flight: the next tick leaves it to its check, and wakes when that check's budget ends.
		expect(alarms.at(-1)).toBe(NOW + CHECK_BUDGET_MS);
		await object.alarm();
		expect(started).toHaveLength(1);
	});

	it("tells whatever watches it each time it is set, in its run and out of it", async () => {
		const told: number[] = [];
		class Watched extends LibraryDO {
			protected override async alarmSet(at: number): Promise<void> {
				told.push(at);
			}
		}
		const alarms: number[] = [];
		const sql = nodeSql();
		const object = new Watched(
			{
				storage: {
					sql,
					transactionSync: savepoints(sql),
					setAlarm: async (at: number) => void alarms.push(at),
				},
			} as never,
			{ ALERT_CHECKS: { create: async (instance: Started) => ({ id: instance.id }) } } as never,
		);
		const library = objectLibrary({ getByName: () => object } as never, "test");
		await made(library, alertOn((await insightOf(library)).id));
		await object.alarm();
		expect(told).toEqual([NOW, NOW + CHECK_BUDGET_MS]);
		expect(told).toEqual(alarms.slice(-2));
	});

	it("starts a real-time alert's check with its shorter budget", async () => {
		const { object, library, alarms } = setup();
		const insight = await insightOf(library);
		await made(library, alertOn(insight.id, { calculation_interval: "real_time" }));
		await object.alarm();
		expect(alarms.at(-1)).toBe(NOW + REAL_TIME_CHECK_BUDGET_MS);
	});

	it("waits for an alert's start time", async () => {
		const { object, library, alarms, started } = setup();
		const insight = await insightOf(library);
		const alert = await made(library, alertOn(insight.id, { schedule_start_time: "14:30" }));
		const due = Date.parse("2026-10-02T14:30:00Z");
		expect(alert.next_check_at).toBe(due);
		expect(alarms.at(-1)).toBe(due);
		await object.alarm();
		expect(started).toHaveLength(0);
		vi.setSystemTime(due);
		await object.alarm();
		expect(started.map((one) => one.params.due)).toEqual([due]);
	});

	it("tries a check the Workflows service would not start again a minute later", async () => {
		const { object, library, alarms } = setup({ checks: "failing" });
		const insight = await insightOf(library);
		await made(library, alertOn(insight.id));
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		await object.alarm();
		expect(errors).toHaveBeenCalledWith(
			"alert check not started",
			expect.any(String),
			"the Workflows service said no",
		);
		expect(alarms.at(-1)).toBe(NOW + MINUTE);
		errors.mockRestore();
	});

	it("starts nothing without a Workflow, and wakes only to prune", async () => {
		const { object, library, alarms, started } = setup({ checks: "none" });
		const insight = await insightOf(library);
		await made(library, alertOn(insight.id));
		expect(alarms).toEqual([]);
		await object.alarm();
		expect(started).toEqual([]);
	});

	it("does nothing for a disabled alert, or one whose insight was deleted", async () => {
		const { object, library, started } = setup();
		const insight = await insightOf(library);
		await made(library, alertOn(insight.id, { enabled: false }));
		await object.alarm();
		expect(started).toEqual([]);
		const other = await insightOf(library);
		await made(library, alertOn(other.id));
		// Deleting the insight deletes its alerts with it.
		await library.updateInsight(String(other.id), { deleted: true, by: "tok_1", now: NOW });
		expect(await library.alertIdsOnInsight(other.id)).toEqual([]);
		await object.alarm();
		expect(started).toEqual([]);
	});
});
