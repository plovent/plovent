/**
 * Insight alerts checked against events (API.md §5.29), held to PostHog's
 * end-to-end tests of them at `6e7cc9f`:
 * `posthog/tasks/alerts/test/test_trends_absolute_alerts.py`,
 * `test_trends_relative_alerts.py` and `test_alert_evaluation.py`. Each test
 * is named after PostHog's. PostHog's make events in ClickHouse at a frozen
 * time and run `run_alert_check`; these make the insight and the alert
 * through the API and the events in DuckDB, then run a check as the alert's
 * Workflow runs it (`runAlertCheck`, through `alerts.fixture.ts`): its
 * question asked as `POST /v0/query` answers it, its outcome recorded, its
 * event handed to the alert's destinations. The alert and its newest check
 * are read back through the API.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - An insight holds a Plovent question: PostHog's `TrendsQuery` is written
 *   as the question it maps to — `dateRange.date_from` as `window.from`, a
 *   breakdown filter as `breakdowns`, an `EventsNode`'s name or custom name
 *   as its `label`, a formula node as `formulas`, and a non-time-series
 *   display (`ActionsPie`, `BoldNumber`) as `interval: "total"`.
 * - The breaches PostHog's mocked email sender is called with are the
 *   firing event's `breaches` here (the messages joined by newlines): the
 *   event every destination naming the alert hears. A delivery is recorded
 *   when a destination takes it, as PostHog records its mocked email's.
 * - A change from 0 is infinite: recorded with no value
 *   (`calculated_value` null, as JSON has no infinity), its breach still
 *   "(inf%)".
 * - A window here ends before now, so an event PostHog makes at the very
 *   instant of the check is made a second before it.
 * - PostHog's check of how an hourly insight is asked
 *   (`ExecutionMode.CALCULATE_BLOCKING_ALWAYS`) is the question asked
 *   instead: once a check, over the trailing window its override names. A
 *   check here never refreshes: an answer reaching the present is cached
 *   only until the next roll, as fresh as a recomputed one (§6.7).
 *
 * Left out: `test_trend_currency_value_formatted_in_breach` (a saved
 * insight's display is kept and never read, so breach values are written
 * as PostHog writes them without an axis format);
 * `test_alert_cannot_be_pointed_at_an_insight_with_no_query` (every insight
 * here holds a question); `test_alert_triggered_for_legacy_formulas` and
 * `test_alert_triggered_for_legacy_formula` (PostHog's legacy
 * `trendsFilter.formulas` and `formula`: a question here has only
 * `formulas` objects).
 */

import { execFileSync } from "node:child_process";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type AlertsProject, alertsProject, type Json } from "./alerts.fixture.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

/** The destination every alert here has: it takes each event, so deliveries are recorded. */
const DESTINATION = {
	id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f9b17",
	name: "Webhook example.com",
	destination_type: "webhook",
};

/** `_create_event`: an event of a person at an instant, with its properties. */
const event = (name: string, distinctId: string, at: number | string, properties?: Json): Made => ({
	person: distinctId,
	event: name,
	at: new Date(at).toISOString(),
	...(properties ? { properties } : {}),
});

const signedUp = (distinctId: string, at: number | string, browser?: string): Made =>
	event("signed_up", distinctId, at, browser ? { $browser: browser } : undefined);

/** A project at a frozen instant over these events: PostHog's `time_machine.travel` and `_create_event`. */
function project(now: string, events: Made[]): AlertsProject {
	const { engine, done } = madeEngine(events);
	cleanups.push(done);
	return alertsProject(nodeSql(), {
		at: now,
		engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		targets: () => [DESTINATION],
	});
}

/** An insight made through the API, as PostHog's `DashboardAPI.create_insight`. */
async function insightOf(p: AlertsProject, question: Json): Promise<Json> {
	const made = await p.call("POST", "/v0/insights", { name: "insight", question });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body;
}

/** PostHog's two series, `signed_up` and `$pageview` named "Pageview", each counted. */
const SERIES = [{ event: "signed_up" }, { event: "$pageview", label: "Pageview" }];
const BY_BROWSER = [{ type: "event", property: "$browser" }];

/** `create_time_series_trend_insight`: the two series by the interval, over eight weeks. */
const timeSeriesTrendInsight = (
	p: AlertsProject,
	options: { interval?: string; breakdown?: boolean } = {},
) =>
	insightOf(p, {
		kind: "trend",
		series: SERIES,
		interval: options.interval ?? "week",
		window: { from: "-8w" },
		...(options.breakdown ? { breakdowns: BY_BROWSER } : {}),
	});

/** `create_aggregate_trend_insight`: the two series as a pie, one value each over eight weeks. */
const aggregateTrendInsight = (p: AlertsProject, options: { breakdown?: boolean } = {}) =>
	insightOf(p, {
		kind: "trend",
		series: SERIES,
		interval: "total",
		window: { from: "-8w" },
		...(options.breakdown ? { breakdowns: BY_BROWSER } : {}),
	});

interface AlertOptions {
	seriesIndex?: number;
	lower?: number;
	upper?: number;
	condition?: "absolute_value" | "relative_increase" | "relative_decrease";
	thresholdType?: "absolute" | "percentage";
	calculationInterval?: string;
	checkOngoingInterval?: boolean;
}

/** `create_alert`: made through the API, its bounds sent as PostHog's helper sends them, unset ones null. */
async function createAlert(
	p: AlertsProject,
	insight: Json,
	options: AlertOptions = {},
): Promise<Json> {
	const made = await p.call("POST", "/v0/alerts", {
		name: "alert name",
		insight: insight.id,
		config: {
			type: "TrendsAlertConfig",
			series_index: options.seriesIndex ?? 0,
			check_ongoing_interval: options.checkOngoingInterval ?? false,
		},
		condition: { type: options.condition ?? "absolute_value" },
		calculation_interval: options.calculationInterval ?? "daily",
		threshold: {
			configuration: {
				type: options.thresholdType ?? "absolute",
				bounds: { lower: options.lower ?? null, upper: options.upper ?? null },
			},
		},
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body;
}

/** The alert as read now, and its newest check: PostHog's `AlertConfiguration` and `latest("created_at")`. */
async function alertNow(p: AlertsProject, id: unknown): Promise<{ alert: Json; check: Json }> {
	const read = await p.call("GET", `/v0/alerts/${String(id)}`);
	expect(read.status, JSON.stringify(read.body)).toBe(200);
	const [check] = read.body.checks as Json[];
	if (!check) throw new Error("the alert has no check");
	return { alert: read.body, check };
}

/** What PostHog's mocked breach sender was called with for an alert: each firing event's breaches. */
const breachesOf = (p: AlertsProject, id: unknown): unknown[] =>
	p.emitted
		.filter(
			(sent) => sent.event === "$insight_alert_firing" && sent.properties.alert_id === String(id),
		)
		.map((sent) => sent.properties.breaches);

/** A check, run now: its steps must have run, none failing. */
async function check(p: AlertsProject, id: unknown): Promise<void> {
	const steps = await p.check(String(id));
	expect(steps.filter((step) => step.endsWith("failed"))).toEqual([]);
}

/** PostHog's daily next check: 01:mm on the next day, in UTC. */
function expectNextCheckAt(alert: Json, date: string, hour: number): void {
	expect(alert.next_check_at).not.toBeNull();
	const next = new Date(alert.next_check_at as string);
	expect(next.getUTCHours()).toBe(hour);
	expect(next.toISOString().slice(0, 10)).toBe(date);
}

describe.skipIf(!hasDuckDb())("TestTimeSeriesTrendsAbsoluteAlerts", () => {
	// 8:55 AM, a Sunday: the weeks start on 19th May, 26th May and 2nd June.
	const FROZEN_TIME = "2024-06-02T08:55:00Z";
	const frozen = Date.parse(FROZEN_TIME);
	const TOMORROW = "2024-06-03";

	it("test_alert_lower_threshold_breached", async () => {
		const p = project(FROZEN_TIME, []);
		const insight = await timeSeriesTrendInsight(p);
		const alert = await createAlert(p, insight, { lower: 1 });

		expect(alert.state).toBe("Not firing");
		expect(alert.last_checked_at).toBeNull();
		expect(alert.last_notified_at).toBeNull();
		expect(alert.next_check_at).toBeNull();

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Firing");
		expect(updated.last_checked_at).toBe(FROZEN_TIME);
		expect(updated.last_notified_at).toBe(FROZEN_TIME);
		expectNextCheckAt(updated, TOMORROW, 1);

		expect(alertCheck.calculated_value).toBe(0);
		expect(alertCheck.state).toBe("Firing");
		expect(alertCheck.error).toBeNull();

		expect(breachesOf(p, alert.id)).toEqual([
			"The insight value (signed_up) for previous week (0) is less than lower threshold (1)",
		]);
	});

	it("test_trend_high_threshold_breached", async () => {
		const p = project(FROZEN_TIME, [
			signedUp("1", frozen - DAY_MS, "Chrome"),
			signedUp("2", frozen - DAY_MS, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		const alert = await createAlert(p, insight, { upper: 1 });

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Firing");
		expectNextCheckAt(updated, TOMORROW, 1);

		expect(alertCheck.calculated_value).toBe(2);
		expect(alertCheck.state).toBe("Firing");
		expect(alertCheck.error).toBeNull();

		expect(breachesOf(p, alert.id)).toEqual([
			"The insight value (signed_up) for previous week (2) is more than upper threshold (1)",
		]);
	});

	it("test_trend_no_threshold_breached", async () => {
		const p = project(FROZEN_TIME, [signedUp("1", frozen - 1000, "Chrome")]);
		const insight = await timeSeriesTrendInsight(p);
		const alert = await createAlert(p, insight, {
			lower: 0,
			upper: 2,
			calculationInterval: "monthly",
		});

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Not firing");
		// The first day of next month, at around 4 AM.
		expectNextCheckAt(updated, "2024-07-01", 4);

		expect(alertCheck.calculated_value).toBe(0);
		expect(alertCheck.state).toBe("Not firing");
		expect(alertCheck.error).toBeNull();
	});

	it("test_trend_no_threshold_breached_weekly", async () => {
		const p = project(FROZEN_TIME, [signedUp("1", frozen - 1000, "Chrome")]);
		const insight = await timeSeriesTrendInsight(p);
		const alert = await createAlert(p, insight, {
			lower: 0,
			upper: 2,
			calculationInterval: "weekly",
		});

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Not firing");
		// Next Monday, at around 3 AM.
		expectNextCheckAt(updated, "2024-06-03", 3);

		expect(alertCheck.calculated_value).toBe(0);
		expect(alertCheck.state).toBe("Not firing");
		expect(alertCheck.error).toBeNull();
	});

	/** Firefox once and Chrome twice, the day before: PostHog's three `signed_up`s. */
	const browsersYesterday = () => [
		signedUp("3", frozen - DAY_MS, "Firefox"),
		signedUp("1", frozen - DAY_MS, "Chrome"),
		signedUp("2", frozen - DAY_MS, "Chrome"),
	];

	it("test_trend_breakdown_high_threshold_breached", async () => {
		const p = project(FROZEN_TIME, browsersYesterday());
		const insight = await timeSeriesTrendInsight(p, { breakdown: true });
		const alert = await createAlert(p, insight, { upper: 1 });

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Firing");
		expectNextCheckAt(updated, TOMORROW, 1);

		expect(alertCheck.calculated_value).toBe(2);
		expect(alertCheck.state).toBe("Firing");
		expect(alertCheck.error).toBeNull();

		expect(breachesOf(p, alert.id)).toEqual([
			"The insight value (signed_up - Chrome) for previous week (2) is more than upper threshold (1)",
		]);
	});

	it("test_trend_breakdown_low_threshold_breached", async () => {
		const p = project(FROZEN_TIME, browsersYesterday());
		const insight = await timeSeriesTrendInsight(p, { breakdown: true });
		const alert = await createAlert(p, insight, { lower: 2 });

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Firing");
		expectNextCheckAt(updated, TOMORROW, 1);

		expect(alertCheck.calculated_value).toBe(1);
		expect(alertCheck.state).toBe("Firing");
		expect(alertCheck.error).toBeNull();

		expect(breachesOf(p, alert.id)).toEqual([
			"The insight value (signed_up - Firefox) for previous week (1) is less than lower threshold (2)",
		]);
	});

	it("test_trend_breakdown_no_threshold_breached", async () => {
		const p = project(FROZEN_TIME, browsersYesterday());
		const insight = await timeSeriesTrendInsight(p, { breakdown: true });
		const alert = await createAlert(p, insight, { lower: 1 });

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Not firing");
		expectNextCheckAt(updated, TOMORROW, 1);

		expect(alertCheck.calculated_value).toBeNull();
		expect(alertCheck.state).toBe("Not firing");
		expect(alertCheck.error).toBeNull();

		expect(breachesOf(p, alert.id)).toEqual([]);
	});

	/** The same three, four weeks before: inside the pie's eight weeks. */
	const browsersFourWeeksAgo = () => [
		signedUp("3", frozen - 4 * WEEK_MS, "Firefox"),
		signedUp("1", frozen - 4 * WEEK_MS, "Chrome"),
		signedUp("2", frozen - 4 * WEEK_MS, "Chrome"),
	];

	it("test_aggregate_trend_high_threshold_breached", async () => {
		const p = project(FROZEN_TIME, browsersFourWeeksAgo());
		const insight = await aggregateTrendInsight(p);
		const alert = await createAlert(p, insight, { upper: 1 });

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Firing");
		expectNextCheckAt(updated, TOMORROW, 1);

		expect(alertCheck.calculated_value).toBe(3);
		expect(alertCheck.state).toBe("Firing");
		expect(alertCheck.error).toBeNull();

		expect(breachesOf(p, alert.id)).toEqual([
			"The insight value (signed_up) for current interval (3) is more than upper threshold (1)",
		]);
	});

	it("test_aggregate_trend_with_breakdown_high_threshold_breached", async () => {
		const p = project(FROZEN_TIME, browsersFourWeeksAgo());
		const insight = await aggregateTrendInsight(p, { breakdown: true });
		const alert = await createAlert(p, insight, { upper: 1 });

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Firing");
		expectNextCheckAt(updated, TOMORROW, 1);

		expect(alertCheck.calculated_value).toBe(2);
		expect(alertCheck.state).toBe("Firing");
		expect(alertCheck.error).toBeNull();

		expect(breachesOf(p, alert.id)).toEqual([
			"The insight value (signed_up - Chrome) for current interval (2) is more than upper threshold (1)",
		]);
	});

	it("test_trend_current_interval_high_threshold_breached", async () => {
		// Around 8 AM on the day of the check: this week's first day.
		const p = project(FROZEN_TIME, [
			signedUp("1", frozen - HOUR_MS, "Chrome"),
			signedUp("2", frozen - HOUR_MS, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		const alert = await createAlert(p, insight, { upper: 1, checkOngoingInterval: true });

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Firing");
		expectNextCheckAt(updated, TOMORROW, 1);

		expect(alertCheck.calculated_value).toBe(2);
		expect(alertCheck.state).toBe("Firing");
		expect(alertCheck.error).toBeNull();

		expect(breachesOf(p, alert.id)).toEqual([
			"The insight value (signed_up) for current week (2) is more than upper threshold (1)",
		]);
	});

	it("test_trend_current_interval_should_not_fallback_to_previous_high_threshold_breached", async () => {
		const p = project(FROZEN_TIME, [
			// The day of the check does not breach.
			signedUp("1", frozen - HOUR_MS, "Chrome"),
			// The day before does.
			signedUp("1", frozen - 26 * HOUR_MS, "Chrome"),
			signedUp("2", frozen - 26 * HOUR_MS, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p, { interval: "day" });
		const alert = await createAlert(p, insight, { upper: 1, checkOngoingInterval: true });

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Not firing");
		expectNextCheckAt(updated, TOMORROW, 1);

		// The value is the ongoing day's.
		expect(alertCheck.calculated_value).toBe(1);
		expect(alertCheck.state).toBe("Not firing");
		expect(alertCheck.error).toBeNull();
	});

	it("test_trend_current_interval_no_threshold_breached", async () => {
		// The day before yesterday.
		const p = project(FROZEN_TIME, [
			signedUp("1", frozen - 2 * DAY_MS - 2 * HOUR_MS, "Chrome"),
			signedUp("2", frozen - 2 * DAY_MS - 2 * HOUR_MS, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p, { interval: "day" });
		const alert = await createAlert(p, insight, { upper: 1 });

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Not firing");
		expectNextCheckAt(updated, TOMORROW, 1);

		expect(alertCheck.calculated_value).toBe(0);
		expect(alertCheck.state).toBe("Not firing");
		expect(alertCheck.error).toBeNull();
	});

	it("test_trend_current_interval_low_threshold_breached", async () => {
		// Around 8 AM on the day of the check.
		const p = project(FROZEN_TIME, [signedUp("1", frozen - HOUR_MS, "Chrome")]);
		const insight = await timeSeriesTrendInsight(p);
		const alert = await createAlert(p, insight, { lower: 2 });

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Firing");
		expectNextCheckAt(updated, TOMORROW, 1);

		// 0, though this week has 1: an absolute alert with a lower bound checks the week before.
		expect(alertCheck.calculated_value).toBe(0);
		expect(alertCheck.state).toBe("Firing");
		expect(alertCheck.error).toBeNull();

		expect(breachesOf(p, alert.id)).toEqual([
			"The insight value (signed_up) for previous week (0) is less than lower threshold (2)",
		]);
	});

	it("test_hourly_alert_respects_latest_data", async () => {
		// Three events in 07:00-07:59, checked at 08:05.
		const p = project(FROZEN_TIME, [
			signedUp("1", "2024-06-02T07:30:00Z"),
			signedUp("2", "2024-06-02T07:30:00Z"),
			signedUp("3", "2024-06-02T07:30:00Z"),
		]);
		const insight = await timeSeriesTrendInsight(p, { interval: "hour" });
		const alert = await createAlert(p, insight, { upper: 1, calculationInterval: "hourly" });
		const asked: Json[] = [];
		const counted = (question: Record<string, unknown>) => {
			asked.push(question);
			return p.ask(question);
		};

		// At 08:05 the hour before, 07:00-07:59, fires: 3 events, over the upper bound of 1.
		p.travel("2024-06-02T08:05:00Z");
		expect(await p.check(String(alert.id), { ask: counted })).not.toContain("evaluate failed");
		expect(asked).toHaveLength(1);
		expect(asked[0]?.window).toEqual({ from: "-2h" });
		const first = await alertNow(p, alert.id);
		expect(first.alert.state).toBe("Firing");
		expect(first.check.calculated_value).toBe(3);
		expect(first.check.state).toBe("Firing");
		expect(breachesOf(p, alert.id)).toHaveLength(1);

		// At 09:05 the hour before, 08:00-08:59, does not: no events.
		asked.length = 0;
		p.travel("2024-06-02T09:05:00Z");
		expect(await p.check(String(alert.id), { ask: counted })).not.toContain("evaluate failed");
		expect(asked).toHaveLength(1);
		const second = await alertNow(p, alert.id);
		expect(second.alert.state).toBe("Not firing");
		expect(second.check.calculated_value).toBe(0);
		expect(second.check.state).toBe("Not firing");
		expect(breachesOf(p, alert.id)).toHaveLength(1);
	});
});

describe.skipIf(!hasDuckDb())("TestTimeSeriesTrendsRelativeAlerts", () => {
	// A Tuesday: the weekly insight's last weeks start on 19th May, 26th May and 2nd June.
	const FROZEN_TIME = "2024-06-04T08:55:00Z";
	const frozen = Date.parse(FROZEN_TIME);
	const TOMORROW = "2024-06-05";
	const lastTue = frozen - WEEK_MS;
	const lastToLastTue = frozen - 2 * WEEK_MS;

	const relative = (
		condition: "relative_increase" | "relative_decrease",
		thresholdType: "absolute" | "percentage",
		bounds: { lower?: number; upper?: number },
		options: Omit<AlertOptions, "condition" | "thresholdType" | "lower" | "upper"> = {},
	): AlertOptions => ({ condition, thresholdType, ...bounds, ...options });

	/** Both of a test's alerts, made on one insight: PostHog's absolute and percentage pair. */
	async function pair(
		p: AlertsProject,
		insight: Json,
		absolute: AlertOptions,
		percentage: AlertOptions,
	): Promise<{ absoluteAlert: Json; percentageAlert: Json }> {
		return {
			absoluteAlert: await createAlert(p, insight, absolute),
			percentageAlert: await createAlert(p, insight, percentage),
		};
	}

	it("test_alert_properties", async () => {
		const p = project(FROZEN_TIME, []);
		const insight = await timeSeriesTrendInsight(p);
		// Alert if sign ups increase by less than 1.
		const alert = await createAlert(
			p,
			insight,
			relative("relative_increase", "absolute", { lower: 1 }),
		);

		expect(alert.state).toBe("Not firing");
		expect(alert.last_checked_at).toBeNull();
		expect(alert.last_notified_at).toBeNull();
		expect(alert.next_check_at).toBeNull();

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Firing");
		expect(updated.last_checked_at).toBe(FROZEN_TIME);
		expect(updated.last_notified_at).toBe(FROZEN_TIME);
		expectNextCheckAt(updated, TOMORROW, 1);

		expect(alertCheck.calculated_value).toBe(0);
		expect(alertCheck.state).toBe("Firing");
		expect(alertCheck.error).toBeNull();

		// The firing event's properties: the alert, its project and insight, its state, how it detects.
		const fired = p.emitted.find((sent) => sent.event === "$insight_alert_firing");
		expect(fired?.properties).toEqual({
			alert_id: alert.id,
			alert_name: "alert name",
			project_name: "test",
			insight_name: "insight",
			insight_id: insight.short_id,
			state: "Firing",
			last_checked_at: "2024-06-04T08:55:00+00:00",
			alert_mode: "threshold",
			detector_type: null,
			ensemble_operator: null,
			breaches:
				"The insight value (signed_up) for previous week (0) increased less than lower threshold (1)",
		});
	});

	it("test_relative_increase_absolute_upper_threshold_breached", async () => {
		// The week before last has none; last week, two on Saturday.
		const lastSat = frozen - 3 * DAY_MS;
		const p = project(FROZEN_TIME, [
			signedUp("1", lastSat, "Chrome"),
			signedUp("2", lastSat, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		// Alert if sign ups increase by more than 1.
		const alert = await createAlert(
			p,
			insight,
			relative("relative_increase", "absolute", { upper: 1 }),
		);

		await check(p, alert.id);

		const { alert: updated, check: alertCheck } = await alertNow(p, alert.id);
		expect(updated.state).toBe("Firing");
		expectNextCheckAt(updated, TOMORROW, 1);

		expect(alertCheck.calculated_value).toBe(2);
		expect(alertCheck.state).toBe("Firing");
		expect(alertCheck.error).toBeNull();

		expect(breachesOf(p, alert.id)).toEqual([
			"The insight value (signed_up) for previous week (2) increased more than upper threshold (1)",
		]);
	});

	it("test_relative_increase_upper_threshold_breached", async () => {
		// The week before last has 1; last week, 3.
		const p = project(FROZEN_TIME, [
			signedUp("1", lastToLastTue, "Chrome"),
			signedUp("2", lastTue, "Chrome"),
			signedUp("3", lastTue, "Chrome"),
			signedUp("4", lastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		// More than 1, and more than 20%.
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_increase", "absolute", { upper: 1 }),
			relative("relative_increase", "percentage", { upper: 0.2 }),
		);

		// An increase of 2, or 200%, week over week.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(2);
		expect(absolute.check.state).toBe("Firing");
		expect(absolute.check.error).toBeNull();

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(2);
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();
	});

	it("test_relative_increase_lower_threshold_breached_1", async () => {
		// The week before last has 2; last week, 1.
		const p = project(FROZEN_TIME, [
			signedUp("1", lastToLastTue, "Chrome"),
			signedUp("2", lastToLastTue, "Chrome"),
			signedUp("3", lastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		// Less than 2, and less than 50%.
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_increase", "absolute", { lower: 2 }),
			relative("relative_increase", "percentage", { lower: 0.5 }),
		);

		// A decrease of 1, or 50%, week over week.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(-1);
		expect(absolute.check.state).toBe("Firing");
		expect(absolute.check.error).toBeNull();
		expect(breachesOf(p, absoluteAlert.id)).toEqual([
			"The insight value (signed_up) for previous week (-1) increased less than lower threshold (2)",
		]);

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		// A 50% decrease.
		expect(percentage.check.calculated_value).toBe(-0.5);
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();
		expect(breachesOf(p, percentageAlert.id)).toEqual([
			"The insight value (signed_up) for previous week (-50.00%) increased less than lower threshold (50.00%)",
		]);
	});

	it("test_relative_increase_lower_threshold_breached_2", async () => {
		// The week before last has 1; last week, 2.
		const p = project(FROZEN_TIME, [
			signedUp("1", lastToLastTue, "Chrome"),
			signedUp("2", lastTue, "Chrome"),
			signedUp("3", lastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		// Less than 2, and less than 110%.
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_increase", "absolute", { lower: 2 }),
			relative("relative_increase", "percentage", { lower: 1.1 }),
		);

		// An increase of just 1, or 100%, week over week.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(1);
		expect(absolute.check.state).toBe("Firing");
		expect(absolute.check.error).toBeNull();

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(1);
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();
	});

	it("test_relative_decrease_upper_threshold_breached", async () => {
		// The week before last has 3; last week, 1.
		const p = project(FROZEN_TIME, [
			signedUp("1", lastToLastTue, "Chrome"),
			signedUp("2", lastToLastTue, "Chrome"),
			signedUp("3", lastToLastTue, "Chrome"),
			signedUp("4", lastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		// A decrease of more than 1, and of more than 20%.
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_decrease", "absolute", { upper: 1 }),
			relative("relative_decrease", "percentage", { upper: 0.2 }),
		);

		// A decrease of 2 week over week.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(2);
		expect(absolute.check.state).toBe("Firing");
		expect(absolute.check.error).toBeNull();
		expect(breachesOf(p, absoluteAlert.id)).toEqual([
			"The insight value (signed_up) for previous week (2) decreased more than upper threshold (1)",
		]);

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(2 / 3);
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();
		expect(breachesOf(p, percentageAlert.id)).toEqual([
			"The insight value (signed_up) for previous week (66.67%) decreased more than upper threshold (20.00%)",
		]);
	});

	it("test_relative_decrease_lower_threshold_breached", async () => {
		// The week before last has 2; last week, 1.
		const p = project(FROZEN_TIME, [
			signedUp("1", lastToLastTue, "Chrome"),
			signedUp("2", lastToLastTue, "Chrome"),
			signedUp("4", lastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		// A decrease of less than 2, and of less than 80%.
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_decrease", "absolute", { lower: 2 }),
			relative("relative_decrease", "percentage", { lower: 0.8 }),
		);

		// A decrease of 1, or 50%, week over week.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(1);
		expect(absolute.check.state).toBe("Firing");
		expect(absolute.check.error).toBeNull();
		expect(breachesOf(p, absoluteAlert.id)).toEqual([
			"The insight value (signed_up) for previous week (1) decreased less than lower threshold (2)",
		]);

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(0.5);
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();
		expect(breachesOf(p, percentageAlert.id)).toEqual([
			"The insight value (signed_up) for previous week (50.00%) decreased less than lower threshold (80.00%)",
		]);
	});

	it("test_relative_increase_no_threshold_breached", async () => {
		// The week before last has 1; last week, 3.
		const p = project(FROZEN_TIME, [
			signedUp("1", lastToLastTue, "Chrome"),
			signedUp("4", lastTue, "Chrome"),
			signedUp("2", lastTue, "Chrome"),
			signedUp("3", lastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		// More than 4, and more than 400%.
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_increase", "absolute", { upper: 4 }),
			relative("relative_increase", "percentage", { upper: 4 }),
		);

		// Only an increase of 2, or 200%.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Not firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(2);
		expect(absolute.check.state).toBe("Not firing");
		expect(absolute.check.error).toBeNull();

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Not firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(2);
		expect(percentage.check.state).toBe("Not firing");
		expect(percentage.check.error).toBeNull();
	});

	it("test_relative_decrease_no_threshold_breached", async () => {
		// The week before last has 3; last week, 1.
		const p = project(FROZEN_TIME, [
			signedUp("1", lastToLastTue, "Chrome"),
			signedUp("4", lastToLastTue, "Chrome"),
			signedUp("2", lastToLastTue, "Chrome"),
			signedUp("3", lastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		// A decrease of more than 4, and of more than 80%.
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_decrease", "absolute", { upper: 4 }),
			relative("relative_decrease", "percentage", { upper: 0.8 }),
		);

		// Only a decrease of 2, or 67%.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Not firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(2);
		expect(absolute.check.state).toBe("Not firing");
		expect(absolute.check.error).toBeNull();

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Not firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(2 / 3);
		expect(percentage.check.state).toBe("Not firing");
		expect(percentage.check.error).toBeNull();
	});

	/** Week before last: Firefox and Chrome once each; last week, Firefox once and Chrome three times. */
	const browsersRising = () => [
		signedUp("11", lastToLastTue, "Firefox"),
		signedUp("1", lastToLastTue, "Chrome"),
		signedUp("11", lastTue, "Firefox"),
		signedUp("2", lastTue, "Chrome"),
		signedUp("3", lastTue, "Chrome"),
		signedUp("4", lastTue, "Chrome"),
	];

	it("test_breakdown_relative_increase_upper_breached", async () => {
		const p = project(FROZEN_TIME, browsersRising());
		const insight = await timeSeriesTrendInsight(p, { breakdown: true });
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_increase", "absolute", { upper: 1 }),
			relative("relative_increase", "percentage", { upper: 0.2 }),
		);

		// Chrome's increase of 2, or 200%, week over week.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(2);
		expect(absolute.check.state).toBe("Firing");
		expect(absolute.check.error).toBeNull();

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(2);
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();

		expect(breachesOf(p, absoluteAlert.id)).toEqual([
			"The insight value (signed_up - Chrome) for previous week (2) increased more than upper threshold (1)",
		]);
		expect(breachesOf(p, percentageAlert.id)).toEqual([
			"The insight value (signed_up - Chrome) for previous week (200.00%) increased more than upper threshold (20.00%)",
		]);
	});

	it("test_breakdown_relative_increase_lower_breached", async () => {
		const p = project(FROZEN_TIME, browsersRising());
		const insight = await timeSeriesTrendInsight(p, { breakdown: true });
		// Less than 1, and less than 20%.
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_increase", "absolute", { lower: 1 }),
			relative("relative_increase", "percentage", { lower: 0.2 }),
		);

		// Firefox did not increase.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(0);
		expect(absolute.check.state).toBe("Firing");
		expect(absolute.check.error).toBeNull();

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(0);
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();

		expect(breachesOf(p, absoluteAlert.id)).toEqual([
			"The insight value (signed_up - Firefox) for previous week (0) increased less than lower threshold (1)",
		]);
		expect(breachesOf(p, percentageAlert.id)).toEqual([
			"The insight value (signed_up - Firefox) for previous week (0.00%) increased less than lower threshold (20.00%)",
		]);
	});

	it("test_breakdown_relative_decrease_lower_breached", async () => {
		const p = project(FROZEN_TIME, browsersRising());
		const insight = await timeSeriesTrendInsight(p, { breakdown: true });
		// A decrease of less than 1, and of less than 20%.
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_decrease", "absolute", { lower: 1 }),
			relative("relative_decrease", "percentage", { lower: 0.2 }),
		);

		// Chrome rose by 2: a decrease of -2, the first line that breaches.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(-2);
		expect(absolute.check.state).toBe("Firing");
		expect(absolute.check.error).toBeNull();

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(-2);
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();

		expect(breachesOf(p, absoluteAlert.id)).toEqual([
			"The insight value (signed_up - Chrome) for previous week (-2) decreased less than lower threshold (1)",
		]);
		expect(breachesOf(p, percentageAlert.id)).toEqual([
			"The insight value (signed_up - Chrome) for previous week (-200.00%) decreased less than lower threshold (20.00%)",
		]);
	});

	it("test_breakdown_relative_decrease_upper_breached", async () => {
		// Week before last: Firefox once, Chrome three times; last week, once each.
		const p = project(FROZEN_TIME, [
			signedUp("11", lastToLastTue, "Firefox"),
			signedUp("1", lastToLastTue, "Chrome"),
			signedUp("2", lastToLastTue, "Chrome"),
			signedUp("3", lastToLastTue, "Chrome"),
			signedUp("11", lastTue, "Firefox"),
			signedUp("4", lastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p, { breakdown: true });
		// A decrease of more than 1, and of more than 20%.
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_decrease", "absolute", { upper: 1 }),
			relative("relative_decrease", "percentage", { upper: 0.2 }),
		);

		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(2);
		expect(absolute.check.state).toBe("Firing");
		expect(absolute.check.error).toBeNull();

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(2 / 3);
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();

		expect(breachesOf(p, absoluteAlert.id)).toEqual([
			"The insight value (signed_up - Chrome) for previous week (2) decreased more than upper threshold (1)",
		]);
		expect(breachesOf(p, percentageAlert.id)).toEqual([
			"The insight value (signed_up - Chrome) for previous week (66.67%) decreased more than upper threshold (20.00%)",
		]);
	});

	/** Week before last and last week alike: Firefox and Chrome once each. */
	const browsersFlat = () => [
		signedUp("11", lastToLastTue, "Firefox"),
		signedUp("1", lastToLastTue, "Chrome"),
		signedUp("11", lastTue, "Firefox"),
		signedUp("4", lastTue, "Chrome"),
	];

	it("test_breakdown_relative_decrease_no_breaches", async () => {
		const p = project(FROZEN_TIME, browsersFlat());
		const insight = await timeSeriesTrendInsight(p, { breakdown: true });
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_decrease", "absolute", { upper: 1 }),
			relative("relative_decrease", "percentage", { upper: 0.2 }),
		);

		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Not firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBeNull();
		expect(absolute.check.state).toBe("Not firing");
		expect(absolute.check.error).toBeNull();

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Not firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBeNull();
		expect(percentage.check.state).toBe("Not firing");
		expect(percentage.check.error).toBeNull();

		expect(p.emitted.filter((sent) => sent.event === "$insight_alert_firing")).toEqual([]);
	});

	it("test_breakdown_relative_increase_no_breaches", async () => {
		const p = project(FROZEN_TIME, browsersFlat());
		const insight = await timeSeriesTrendInsight(p, { breakdown: true });
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_increase", "absolute", { upper: 1 }),
			relative("relative_increase", "percentage", { upper: 0.2 }),
		);

		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Not firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBeNull();
		expect(absolute.check.state).toBe("Not firing");
		expect(absolute.check.error).toBeNull();

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Not firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBeNull();
		expect(percentage.check.state).toBe("Not firing");
		expect(percentage.check.error).toBeNull();

		expect(p.emitted.filter((sent) => sent.event === "$insight_alert_firing")).toEqual([]);
	});

	// PostHog makes this week's events at the instant of the check; a window
	// here ends before now, so they are made a second before it.
	const thisWeek = frozen - 1000;

	it("test_current_interval_relative_increase_upper_threshold_breached", async () => {
		// This week has 3; last week, 1; the week before, 1 too, so last week does not breach.
		const p = project(FROZEN_TIME, [
			signedUp("2", thisWeek, "Chrome"),
			signedUp("3", thisWeek, "Chrome"),
			signedUp("4", thisWeek, "Chrome"),
			signedUp("1", lastTue, "Chrome"),
			signedUp("1", lastToLastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_increase", "absolute", { upper: 1 }, { checkOngoingInterval: true }),
			relative("relative_increase", "percentage", { upper: 0.2 }, { checkOngoingInterval: true }),
		);

		// An increase of 2, or 200%, this week.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(2);
		expect(absolute.check.state).toBe("Firing");
		expect(absolute.check.error).toBeNull();
		expect(breachesOf(p, absoluteAlert.id)).toEqual([
			"The insight value (signed_up) for current week (2) increased more than upper threshold (1)",
		]);

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(2);
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();
		expect(breachesOf(p, percentageAlert.id)).toEqual([
			"The insight value (signed_up) for current week (200.00%) increased more than upper threshold (20.00%)",
		]);
	});

	it("test_current_interval_relative_increase_does_not_fallback_to_previous_interval", async () => {
		// This week has 1; last week, 3; the week before, 1.
		const p = project(FROZEN_TIME, [
			signedUp("2", thisWeek, "Chrome"),
			signedUp("1", lastTue, "Chrome"),
			signedUp("3", lastTue, "Chrome"),
			signedUp("4", lastTue, "Chrome"),
			signedUp("1", lastToLastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_increase", "absolute", { upper: 1 }, { checkOngoingInterval: true }),
			relative("relative_increase", "percentage", { upper: 0.2 }, { checkOngoingInterval: true }),
		);

		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Not firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		// A decrease of 2 on the week before: last week's increase of 2 is not read.
		expect(absolute.check.calculated_value).toBe(-2);
		expect(absolute.check.state).toBe("Not firing");
		expect(absolute.check.error).toBeNull();

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Not firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBe(-2 / 3);
		expect(percentage.check.state).toBe("Not firing");
		expect(percentage.check.error).toBeNull();
	});

	it("test_relative_increase_when_previous_value_is_0", async () => {
		// Last week has 2; the week before, none.
		const p = project(FROZEN_TIME, [
			signedUp("1", lastTue, "Chrome"),
			signedUp("3", lastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_increase", "absolute", { upper: 1 }),
			relative("relative_increase", "percentage", { upper: 0.2 }),
		);

		// An infinite increase week over week.
		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(2);
		expect(absolute.check.state).toBe("Firing");
		expect(absolute.check.error).toBeNull();
		// The week before, as this week has not breached.
		expect(breachesOf(p, absoluteAlert.id)).toEqual([
			"The insight value (signed_up) for previous week (2) increased more than upper threshold (1)",
		]);

		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		// PostHog's `float("inf")`: no value in JSON.
		expect(percentage.check.calculated_value).toBeNull();
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();
		expect(breachesOf(p, percentageAlert.id)).toEqual([
			"The insight value (signed_up) for previous week (inf%) increased more than upper threshold (20.00%)",
		]);
	});

	it("test_relative_decrease_when_previous_value_is_0", async () => {
		// Last week has 2; the week before, none.
		const p = project(FROZEN_TIME, [
			signedUp("1", lastTue, "Chrome"),
			signedUp("3", lastTue, "Chrome"),
		]);
		const insight = await timeSeriesTrendInsight(p);
		const { absoluteAlert, percentageAlert } = await pair(
			p,
			insight,
			relative("relative_decrease", "absolute", { upper: 1 }),
			relative("relative_decrease", "percentage", { upper: 0.2 }),
		);

		await check(p, absoluteAlert.id);
		const absolute = await alertNow(p, absoluteAlert.id);
		expect(absolute.alert.state).toBe("Not firing");
		expectNextCheckAt(absolute.alert, TOMORROW, 1);
		expect(absolute.check.calculated_value).toBe(-2);
		expect(absolute.check.state).toBe("Not firing");
		expect(absolute.check.error).toBeNull();

		// A decrease from 0 is infinite too, and breaches an upper bound.
		await check(p, percentageAlert.id);
		const percentage = await alertNow(p, percentageAlert.id);
		expect(percentage.alert.state).toBe("Firing");
		expectNextCheckAt(percentage.alert, TOMORROW, 1);
		expect(percentage.check.calculated_value).toBeNull();
		expect(percentage.check.state).toBe("Firing");
		expect(percentage.check.error).toBeNull();
		expect(breachesOf(p, percentageAlert.id)).toEqual([
			"The insight value (signed_up) for previous week (inf%) decreased more than upper threshold (20.00%)",
		]);
	});

	it("test_hourly_relative_increase_alert_respects_latest_data", async () => {
		// Two events in 07:00-07:59, one in 08:00-08:59.
		const p = project(FROZEN_TIME, [
			signedUp("1", "2024-06-04T07:30:00Z"),
			signedUp("2", "2024-06-04T07:30:00Z"),
			signedUp("user_1", "2024-06-04T08:30:00Z"),
		]);
		const insight = await timeSeriesTrendInsight(p, { interval: "hour" });
		const alert = await createAlert(
			p,
			insight,
			relative("relative_increase", "absolute", { upper: 1 }, { calculationInterval: "hourly" }),
		);
		const asked: Json[] = [];
		const counted = (question: Record<string, unknown>) => {
			asked.push(question);
			return p.ask(question);
		};

		// At 08:05: from 06:00-06:59 (0) to 07:00-07:59 (2), an increase of 2, over the upper bound of 1.
		p.travel("2024-06-04T08:05:00Z");
		expect(await p.check(String(alert.id), { ask: counted })).not.toContain("evaluate failed");
		expect(asked).toHaveLength(1);
		expect(asked[0]?.window).toEqual({ from: "-3h" });
		const first = await alertNow(p, alert.id);
		expect(first.alert.state).toBe("Firing");
		expect(first.check.calculated_value).toBe(2);
		expect(first.check.state).toBe("Firing");
		expect(breachesOf(p, alert.id)).toHaveLength(1);

		// At 09:05: from 07:00-07:59 (2) to 08:00-08:59 (1), a decrease: no breach.
		asked.length = 0;
		p.travel("2024-06-04T09:05:00Z");
		expect(await p.check(String(alert.id), { ask: counted })).not.toContain("evaluate failed");
		expect(asked).toHaveLength(1);
		const second = await alertNow(p, alert.id);
		expect(second.alert.state).toBe("Not firing");
		expect(second.check.calculated_value).toBe(-1);
		expect(second.check.state).toBe("Not firing");
		expect(breachesOf(p, alert.id)).toHaveLength(1);
	});

	it("test_hourly_relative_decrease_alert_respects_latest_data", async () => {
		// Two events in 07:00-07:59.
		const p = project(FROZEN_TIME, [
			signedUp("1", "2024-06-04T07:30:00Z"),
			signedUp("2", "2024-06-04T07:30:00Z"),
		]);
		const insight = await timeSeriesTrendInsight(p, { interval: "hour" });
		const alert = await createAlert(
			p,
			insight,
			relative("relative_decrease", "absolute", { upper: 1 }, { calculationInterval: "hourly" }),
		);
		const asked: Json[] = [];
		const counted = (question: Record<string, unknown>) => {
			asked.push(question);
			return p.ask(question);
		};

		// At 08:05: from 06:00-06:59 (0) to 07:00-07:59 (2), an increase: no alarm.
		p.travel("2024-06-04T08:05:00Z");
		expect(await p.check(String(alert.id), { ask: counted })).not.toContain("evaluate failed");
		expect(asked).toHaveLength(1);
		const first = await alertNow(p, alert.id);
		expect(first.alert.state).toBe("Not firing");
		expect(first.check.calculated_value).toBe(-2);
		expect(first.check.state).toBe("Not firing");
		expect(breachesOf(p, alert.id)).toEqual([]);

		// At 09:05: from 07:00-07:59 (2) to 08:00-08:59 (0), a decrease of 2: it fires.
		asked.length = 0;
		p.travel("2024-06-04T09:05:00Z");
		expect(await p.check(String(alert.id), { ask: counted })).not.toContain("evaluate failed");
		expect(asked).toHaveLength(1);
		const second = await alertNow(p, alert.id);
		expect(second.alert.state).toBe("Firing");
		expect(second.check.calculated_value).toBe(2);
		expect(second.check.state).toBe("Firing");
		expect(breachesOf(p, alert.id)).toHaveLength(1);
	});
});

describe.skipIf(!hasDuckDb())("TestAlertEvaluation", () => {
	const FROZEN_TIME = "2024-06-02T08:55:00Z";
	/** PostHog's events at 07:55, the hour before the check. */
	const SEVEN_FIFTY_FIVE = "2024-06-02T07:55:00Z";

	/** The `setUp`: a pageviews number, and an alert on it below 0. */
	async function setUp(events: Made[] = []) {
		const p = project(FROZEN_TIME, events);
		const insight = await insightOf(p, {
			kind: "trend",
			series: [{ event: "$pageview" }],
			interval: "total",
		});
		const made = await p.call("POST", "/v0/alerts", {
			name: "alert name",
			insight: insight.id,
			calculation_interval: "daily",
			config: { type: "TrendsAlertConfig", series_index: 0 },
			condition: { type: "absolute_value" },
			threshold: { configuration: { type: "absolute", bounds: { lower: 0 } } },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return { p, insight, alert: made.body };
	}

	/** `set_thresholds`: the alert's bounds changed through the API. */
	async function setThresholds(
		p: AlertsProject,
		alert: Json,
		bounds: { lower?: number; upper?: number },
	): Promise<void> {
		const changed = await p.call("PATCH", `/v0/alerts/${String(alert.id)}`, {
			threshold: {
				configuration: {
					type: "absolute",
					bounds: { lower: bounds.lower ?? null, upper: bounds.upper ?? null },
				},
			},
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
	}

	/** `_create_formula_alert`: an insight of formulas, and an alert on one over 1. */
	async function createFormulaAlert(
		p: AlertsProject,
		question: Json,
		seriesIndex = 0,
	): Promise<Json> {
		const insight = await p.call("POST", "/v0/insights", { name: "formula insight", question });
		expect(insight.status, JSON.stringify(insight.body)).toBe(201);
		const made = await p.call("POST", "/v0/alerts", {
			name: "formula alert",
			insight: insight.body.id,
			calculation_interval: "daily",
			config: { type: "TrendsAlertConfig", series_index: seriesIndex },
			condition: { type: "absolute_value" },
			threshold: { configuration: { type: "absolute", bounds: { upper: 1 } } },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body;
	}

	it("test_alert_is_set_to_not_firing_when_threshold_changes", async () => {
		const { p, alert } = await setUp();
		await setThresholds(p, alert, { lower: 1 });

		await check(p, alert.id);

		expect(breachesOf(p, alert.id)).toHaveLength(1);
		expect((await alertNow(p, alert.id)).check.state).toBe("Firing");

		await setThresholds(p, alert, { lower: 2 });

		const read = await p.call("GET", `/v0/alerts/${String(alert.id)}`);
		expect(read.body.state).toBe("Not firing");
	});

	it("test_alert_triggered_for_single_formula", async () => {
		const { p } = await setUp([event("$pageview", "1", SEVEN_FIFTY_FIVE)]);
		const alert = await createFormulaAlert(p, {
			kind: "trend",
			series: [{ event: "$pageview", label: "A" }],
			interval: "total",
			formulas: [{ formula: "A*2", label: "Double Pageviews" }],
		});

		await check(p, alert.id);

		const fired = p.emitted.filter((sent) => sent.event === "$insight_alert_firing");
		expect(fired).toHaveLength(1);
		expect(fired[0]?.properties.alert_id).toBe(alert.id);
		const anomalies = String(fired[0]?.properties.breaches).split("\n");
		expect(anomalies).toHaveLength(1);
		expect(anomalies[0]).toContain(
			"The insight value (Double Pageviews) for current interval (2) is more than upper threshold (1)",
		);
	});

	it("test_alert_triggered_for_second_formula", async () => {
		const { p } = await setUp([event("$pageview", "1", SEVEN_FIFTY_FIVE)]);
		const alert = await createFormulaAlert(
			p,
			{
				kind: "trend",
				series: [{ event: "$pageview", label: "A" }],
				interval: "total",
				formulas: [
					{ formula: "A", label: "Raw Pageviews" },
					{ formula: "A*2", label: "Double Pageviews" },
				],
			},
			1,
		);

		await check(p, alert.id);

		const fired = p.emitted.filter((sent) => sent.event === "$insight_alert_firing");
		expect(fired).toHaveLength(1);
		const anomalies = String(fired[0]?.properties.breaches).split("\n");
		expect(anomalies).toHaveLength(1);
		expect(anomalies[0]).toContain(
			"The insight value (Double Pageviews) for current interval (2) is more than upper threshold (1)",
		);
	});
});
