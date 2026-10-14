/**
 * An insight alert's path end to end (API.md §5.29), plovent's own: made
 * through the API on a saved trend; started by the library object's alarm;
 * checked as its Workflow checks it, the trend asked of DuckDB as
 * `/v0/query` answers it; recorded, its event handed to the internal
 * destinations naming it and their receipts recorded; read back. PostHog's
 * own tests of each piece are ported beside it (`alerts.node.test.ts`,
 * `alerts-evaluation.node.test.ts`, and `@plovent/library`'s and
 * `@plovent/alerts`' tests).
 */

import { execFileSync } from "node:child_process";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { alertsProject, type Json } from "./alerts.fixture.ts";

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

const pageviews = (day: string, n: number): Made[] =>
	Array.from({ length: n }, (_, i) => ({
		person: `p${i}`,
		event: "$pageview",
		at: `${day} 10:00:00`,
	}));

describe.skipIf(!hasDuckDb())("an alert, from the API to its destinations", () => {
	it("is checked when due, fires on a breach, and its destinations hear it", async () => {
		const { engine, done } = madeEngine([
			...pageviews("2026-10-01", 3),
			...pageviews("2026-10-02", 7),
		]);
		cleanups.push(done);
		const p = alertsProject(nodeSql(), {
			at: "2026-10-02T12:00:00Z",
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			targets: () => [
				{ id: "0190-dest-webhook-9b17", name: "Webhook example.com", destination_type: "webhook" },
			],
		});
		const insight = await p.call("POST", "/v0/insights", {
			name: "Pageviews",
			question: { kind: "trend", series: [{ event: "$pageview" }] },
		});
		expect(insight.status, JSON.stringify(insight.body)).toBe(201);
		const made = await p.call("POST", "/v0/alerts", {
			insight: insight.body.id,
			name: "too few",
			condition: { type: "absolute_value" },
			config: { type: "TrendsAlertConfig", series_index: 0 },
			threshold: { configuration: { type: "absolute", bounds: { lower: 5 } } },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({
			name: "too few",
			state: "Not firing",
			next_check_at: null,
			calculation_interval: "daily",
			insight: insight.body.id,
			insight_short_id: insight.body.short_id,
			insight_display_name: "Pageviews",
		});
		expect(made.body).not.toHaveProperty("checks");
		const id = made.body.id as string;
		// Due at once: the object's alarm is set, and its tick starts the check.
		expect(p.alarms.length).toBeGreaterThan(0);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(p.now());
		try {
			await p.object.alarm();
		} finally {
			vi.useRealTimers();
		}
		expect(p.started).toHaveLength(1);
		expect(p.started[0]?.params).toMatchObject({ project: "test", alertId: id });

		// The day before, 3 pageviews: under 5.
		const steps = await p.check(id);
		expect(steps).toEqual(["prepare", "evaluate", "record", "notify"]);
		const fired = p.emitted.find((event) => event.event === "$insight_alert_firing");
		expect(fired?.properties).toMatchObject({
			alert_id: id,
			alert_name: "too few",
			insight_id: insight.body.short_id,
			insight_name: "Pageviews",
			state: "Firing",
			alert_mode: "threshold",
			breaches:
				"The insight value ($pageview) for previous day (3) is less than lower threshold (5)",
		});
		const read = await p.call("GET", `/v0/alerts/${id}`);
		expect(read.status).toBe(200);
		expect(read.body).toMatchObject({ state: "Firing", last_value: 3, checks_total: 1 });
		const [check] = read.body.checks as Json[];
		expect(check).toMatchObject({
			state: "Firing",
			calculated_value: 3,
			targets_notified: true,
			error: null,
			deliveries: [
				{
					channel: "hog_function",
					target: "Webhook example.com",
					target_id: "0190-dest-webhook-9b17",
					template: "webhook",
					status: "accepted",
					display_label: "Webhook example.com · 9b17",
				},
			],
		});
		expect(read.body.last_notified_at).not.toBeNull();
		expect(read.body.next_check_at).not.toBeNull();
	});
});
