/**
 * Insight alerts' API (API.md §5.29), held to PostHog's tests of it at
 * `6e7cc9f`: `products/alerts/backend/tests/api/test_alert.py` — `TestAlert`
 * (making, reading, listing and deleting; names; bounds; checks on a read,
 * by limit, offset and dates, their errors and receipts; the cascades from
 * an insight; snoozing; refused configs; which changes reschedule; start
 * times, quiet hours and weekends), `TestAlertSimulate`,
 * `TestAlertTestDelivery`, `TestAlertListFilters`, `TestAlertAPIKeyAccess`'s
 * first four, and `TestAlertRealTimeInterval`'s limit cases. Each test is
 * named after PostHog's, a parameterized one's rows as pytest names them.
 * They run over a project's real `LibraryDO`, on `node:sqlite`; a
 * simulation's question is answered by DuckDB.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - An insight holds a Plovent question: PostHog's `BoldNumber` trend is a
 *   trend over `interval: "total"`, its `ActionsLineGraph` one by the day,
 *   its pie a total too (PostHog's non-time-series trends), its
 *   `EventsQuery` a stickiness question (one no alert can watch).
 * - There are no users: `subscribed_users` is not sent (it is
 *   refused as an unknown field), `created_by` is a token's id, and the
 *   email rows and tests are left out. A destination is an
 *   `internal_destination` hog function kept in the flags object; a test
 *   delivery's 409 reads "Add an active destination before sending a test.",
 *   its breach "Test alert from Plovent. No action is needed.".
 * - Where PostHog's tests write a model with the ORM (an `AlertCheck`, an
 *   `AlertConfiguration` that never passed the serializer, a moved
 *   `next_check_at`), these write the object's tables.
 * - Lists are `{"alerts": […]}`; errors are this API's (`code`, `detail`,
 *   `attr`); instants are ISO 8601. The list's `insight` alias of
 *   `insight_id` is left out, as PostHog's undocumented legacy.
 * - An alert's checks are its question's answers, so a token reads an alert
 *   only where it may ask its question: the scope rows hold `query:read`
 *   beside PostHog's scopes. A simulation needs `alert:read`,
 *   `insight:read` and the question's scope.
 * - The caps are deployment settings, not plans: 200 alerts and 10 enabled
 *   real-time alerts unless the object's `ALERTS_MAX` and
 *   `REAL_TIME_ALERTS_MAX` say, refused in PostHog's words without "on your
 *   plan". Every interval is accepted, so PostHog's entitlement tests are
 *   left out, and the test delivery throttle is PostHog's default, ten a
 *   minute.
 * - `snoozed_until` takes a time from now (`1d`) or an instant with an
 *   offset, where PostHog's tests send a naive `datetime.now()`.
 * - A simulation is asked of events, where PostHog's mocks its runner's
 *   result: the window asked fixes how many points there are.
 *
 * Left out: viewer access to an insight (`test_alert_rejects_insight_without_viewer_access`,
 * `test_existing_alert_hidden_when_insight_viewer_access_is_lost`: there is
 * no per-object access); the SQL cases (`test_hogql_alert_survives_insight_update_and_is_listed_on_insight`,
 * `test_alert_survives_switch_between_alertable_kinds`,
 * `test_simulate_short_sql_history_returns_validation_error`), which
 * `alerts-sql.node.test.ts` holds with SQL alerts; a legacy
 * row without receipts (`row_predating_receipts_is_null_but_still_notified`)
 * and the AI detector's error code row; the email tests of
 * `TestAlertTestDelivery`; `TestInvestigationAgentValidation`,
 * `TestLLMDetectorValidation` and `test_an_ai_simulation_needs_a_write_scope`
 * (AI); `TestAlertEventProperties` (product analytics); `TestAlertDestinations`
 * (Slack's, which wait for a Slack app; Plovent's kinds are tested below);
 * and the entitlement rows of
 * `TestAlertRealTimeInterval` (plans).
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { chatTemplate, secretBox, type StoredHogFunction } from "@plovent/destinations";
import { alertCheckOffset } from "@plovent/library";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	type AlertsProject,
	type AlertsProjectOptions,
	alertsProject,
	type Json,
} from "./alerts.fixture.ts";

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

type Sql = ReturnType<typeof nodeSql>;

/** PostHog's `BoldNumber` trend: one value, a non-time-series trend. */
const BOLD_NUMBER: Json = { kind: "trend", series: [{ event: "$pageview" }], interval: "total" };
/** PostHog's `ActionsLineGraph` trend, by the day. */
const LINE_GRAPH: Json = { kind: "trend", series: [{ event: "$pageview" }], interval: "day" };
/** A kind no alert can watch: PostHog's test uses an `EventsQuery`. */
const NOT_ALERTABLE: Json = { kind: "stickiness", series: [{ event: "$pageview" }] };

const UPPER_100 = { configuration: { type: "absolute", bounds: { upper: 100 } } };

/** A project over its own SQL, the SQL kept to write rows as PostHog's ORM does. */
function setup(options: AlertsProjectOptions = {}): { p: AlertsProject; sql: Sql } {
	const sql = nodeSql();
	return { p: alertsProject(sql, options), sql };
}

/** An insight saved through the API: PostHog's `self.client.post(…/insights)`. */
async function insightOf(p: AlertsProject, question: Json = BOLD_NUMBER, fields: Json = {}) {
	const made = await p.call("POST", "/v0/insights", { question, ...fields });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body as Json & { id: number; short_id: string };
}

/** PostHog's creation request, its users left out. */
const creation = (insight: number | string | undefined, fields: Json = {}): Json => ({
	...(insight === undefined ? {} : { insight }),
	condition: { type: "absolute_value" },
	config: { type: "TrendsAlertConfig", series_index: 0 },
	threshold: UPPER_100,
	name: "alert name",
	...fields,
});

async function alertOf(p: AlertsProject, body: Json, expected = 201): Promise<Json> {
	const made = await p.call("POST", "/v0/alerts", body);
	expect(made.status, JSON.stringify(made.body)).toBe(expected);
	return made.body;
}

async function read(p: AlertsProject, id: string, query = ""): Promise<Json> {
	const got = await p.call("GET", `/v0/alerts/${id}${query}`);
	expect(got.status, JSON.stringify(got.body)).toBe(200);
	return got.body;
}

const listOf = async (p: AlertsProject, query = ""): Promise<Json[]> => {
	const listed = await p.call("GET", `/v0/alerts${query}`);
	expect(listed.status, JSON.stringify(listed.body)).toBe(200);
	return listed.body.alerts as Json[];
};

/** The alert's row, as stored. */
const rowOf = (sql: Sql, id: string) =>
	sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM alerts WHERE id = ?", id).toArray()[0];

/** A check written straight to its table, as `AlertCheck.objects.create`. */
function checkRow(
	sql: Sql,
	alertId: string,
	at: number,
	fields: {
		calculated_value?: number | null;
		state?: string;
		error?: Json | null;
		targets_notified?: Json;
		notification_sent_at?: number | null;
	} = {},
): string {
	const id = crypto.randomUUID();
	sql.exec(
		`INSERT INTO alert_checks (id, alert_id, created_at, calculated_value, state, error, targets_notified,
			notification_sent_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		id,
		alertId,
		at,
		fields.calculated_value ?? null,
		fields.state ?? "Not firing",
		fields.error === undefined || fields.error === null ? null : JSON.stringify(fields.error),
		JSON.stringify(fields.targets_notified ?? {}),
		fields.notification_sent_at ?? null,
	);
	return id;
}

/**
 * An alert written straight to its table, as `AlertConfiguration.objects.create`:
 * none of the serializer's checks.
 */
function alertRow(
	sql: Sql,
	fields: {
		insight_id: number;
		created_at: number;
		name?: string;
		created_by?: string;
		detector_config?: Json | null;
		threshold?: Json | null;
	},
): string {
	const id = crypto.randomUUID();
	sql.exec(
		`INSERT INTO alerts (id, insight_id, name, created_by, created_at, condition, config, threshold,
			detector_config)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id,
		fields.insight_id,
		fields.name ?? "",
		fields.created_by ?? "admin",
		fields.created_at,
		"{}",
		"{}",
		fields.threshold ? JSON.stringify(fields.threshold) : null,
		fields.detector_config ? JSON.stringify(fields.detector_config) : null,
	);
	return id;
}

/** An `internal_destination` naming the alert, as PostHog's tests create one: `template-webhook`, no `source`. */
async function destination(
	p: AlertsProject,
	alertId: string,
	{ enabled = true, name = "Alert destination" } = {},
): Promise<string> {
	const id = crypto.randomUUID();
	await p.flags.putHogFunction({
		id,
		type: "internal_destination",
		name,
		description: "",
		template_id: "template-webhook",
		enabled,
		deleted: false,
		updated_at: p.now(),
		hog: "return event",
		inputs_schema: [],
		inputs: {},
		filters: {
			events: [{ id: "$insight_alert_firing", type: "events" }],
			properties: [{ key: "alert_id", value: alertId, operator: "exact", type: "event" }],
		},
	});
	return id;
}

const at = (iso: string) => Date.parse(iso);
const HOUR_MS = 3_600_000;

// ---------------------------------------------------------------------------
// `TestAlert`: its `setUp`'s insight is a `BoldNumber` trend.

describe("TestAlert", () => {
	it("test_evaluation_delay_persists_and_patch_rejects_conflicts", async () => {
		const { p, sql } = setup();
		const boldNumber = await insightOf(p);
		const insight = await insightOf(p, { ...LINE_GRAPH, interval: "hour" });
		const made = await alertOf(p, {
			insight: insight.id,
			name: "Delayed orders",
			config: { type: "TrendsAlertConfig", series_index: 0 },
			condition: { type: "absolute_value" },
			threshold: UPPER_100,
			calculation_interval: "hourly",
			evaluation_delay_intervals: 2,
		});
		expect(made.evaluation_delay_intervals).toBe(2);
		const id = made.id as string;
		const url = `/v0/alerts/${id}`;
		const scheduled = p.now() + 20 * 24 * HOUR_MS;
		sql.exec("UPDATE alerts SET state = 'Firing', next_check_at = ? WHERE id = ?", scheduled, id);
		const changed = await p.call("PATCH", url, { name: "Delayed completed orders" });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body.evaluation_delay_intervals).toBe(2);
		expect(rowOf(sql, id)).toMatchObject({ state: "Firing", next_check_at: scheduled });
		for (const patch of [
			{ config: { type: "TrendsAlertConfig", series_index: 0, check_ongoing_interval: true } },
			{ insight: boldNumber.id },
			{ evaluation_delay_intervals: -1 },
		]) {
			const invalid = await p.call("PATCH", url, patch);
			expect(invalid.status, JSON.stringify(invalid.body)).toBe(400);
		}
		expect(rowOf(sql, id)?.evaluation_delay_intervals).toBe(2);
		const delayed = await p.call("PATCH", url, { evaluation_delay_intervals: 3 });
		expect(delayed.status, JSON.stringify(delayed.body)).toBe(200);
		const saved = rowOf(sql, id);
		expect(saved?.state).toBe("Not firing");
		expect(saved?.next_check_at).not.toBeNull();
		expect(Number(saved?.next_check_at)).toBeLessThanOrEqual(p.now());
	});

	it("test_create_and_delete_alert", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const response = await p.call(
			"POST",
			"/v0/alerts",
			creation(insight.id, { calculation_interval: "daily" }),
		);
		const expected = {
			calculation_interval: "daily",
			condition: { type: "absolute_value" },
			created_at: expect.any(String),
			created_by: "admin",
			enabled: true,
			id: expect.any(String),
			insight: insight.id,
			insight_display_name: "Untitled insight",
			insight_short_id: insight.short_id,
			last_notified_at: null,
			name: "alert name",
			state: "Not firing",
			config: { type: "TrendsAlertConfig", series_index: 0 },
			detector_config: null,
			evaluation_delay_intervals: 0,
			threshold: {
				configuration: { type: "absolute", bounds: { upper: 100 } },
				created_at: expect.any(String),
				id: expect.any(String),
				name: "",
			},
			last_checked_at: null,
			next_check_at: null,
			snoozed_until: null,
			skip_weekend: false,
			schedule_restriction: null,
			schedule_start_time: null,
			last_value: null,
		};
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body).toEqual(expected);
		expect(await listOf(p)).toEqual([{ ...expected, checks: [] }]);
		const deleted = await p.call("DELETE", `/v0/alerts/${response.body.id as string}`);
		expect(deleted.status).toBe(204);
		expect(await listOf(p)).toHaveLength(0);
	});

	it("test_create_threshold_alert_rejects_empty_bounds", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const response = await p.call(
			"POST",
			"/v0/alerts",
			creation(insight.id, {
				threshold: { configuration: { type: "absolute", bounds: {} } },
				calculation_interval: "daily",
			}),
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(JSON.stringify(response.body)).toContain("At least one threshold bound");
		expect(response.body.attr).toBe("threshold.configuration");
	});

	it.each([
		["alert_name", "a".repeat(256), ""],
		["threshold_name", "alert name", "a".repeat(256)],
	])("test_create_alert_rejects_over_long_name: %s", async (_name, alertName, thresholdName) => {
		const { p } = setup();
		const insight = await insightOf(p);
		const response = await p.call(
			"POST",
			"/v0/alerts",
			creation(insight.id, {
				name: alertName,
				threshold: { name: thresholdName, ...UPPER_100 },
				calculation_interval: "daily",
			}),
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
	});

	it("test_patch_alert_rejects_over_long_name", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id, { calculation_interval: "daily" }));
		const response = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, {
			name: "a".repeat(256),
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
	});

	it("test_patch_legacy_empty_bounds_alert_without_touching_threshold (a row written without the serializer)", async () => {
		const { p, sql } = setup();
		const insight = await insightOf(p);
		const id = alertRow(sql, {
			insight_id: insight.id,
			created_at: p.now(),
			name: "legacy no-op",
			threshold: {
				id: crypto.randomUUID(),
				created_at: p.now(),
				name: "",
				configuration: { type: "absolute", bounds: {} },
			},
		});
		sql.exec(
			"UPDATE alerts SET condition = ?, config = ? WHERE id = ?",
			JSON.stringify({ type: "absolute_value" }),
			JSON.stringify({ type: "TrendsAlertConfig", series_index: 0 }),
			id,
		);
		const response = await p.call("PATCH", `/v0/alerts/${id}`, { enabled: false });
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(rowOf(sql, id)?.enabled).toBe(0);
	});

	it("test_patch_empty_threshold_bounds_rejected", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id, { calculation_interval: "daily" }));
		const response = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, {
			threshold: { configuration: { type: "absolute", bounds: {} } },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(JSON.stringify(response.body)).toContain("At least one threshold bound");
	});

	it("test_incorrect_creation (another project's insight: an id this project does not have)", async () => {
		const { p } = setup();
		await insightOf(p);
		const noInsight = await p.call("POST", "/v0/alerts", {
			threshold: { configuration: {} },
			name: "alert name",
		});
		expect(noInsight.status).toBe(400);
		const elsewhere = await p.call("POST", "/v0/alerts", {
			insight: "999",
			threshold: { configuration: {} },
			name: "alert name",
		});
		expect(elsewhere.status).toBe(400);
	});

	it("test_create_and_list_alert (by `insight_id`: PostHog's `insight` alias is left out)", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const listed = await listOf(p, `?insight_id=${insight.id}`);
		expect(listed.map((one) => one.id)).toEqual([alert.id]);
		expect(await listOf(p, `?insight_id=${insight.id + 1}`)).toHaveLength(0);
	});

	it.each([
		["default_limit", 8, "", 5],
		["explicit_limit", 10, "?checks_limit=3", 3],
		["capped_at_max", 3, "?checks_limit=9999", 3],
		["negative_clamped_to_1", 5, "?checks_limit=-5", 1],
		["zero_clamped_to_1", 5, "?checks_limit=0", 1],
		["invalid_falls_back_to_default", 5, "?checks_limit=abc", 5],
	])("test_retrieve_checks_limit_behaviour: %s", async (_name, total, query, expected) => {
		const { p, sql } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id, { name: "checks limit test" }));
		for (let i = 0; i < total; i++) {
			checkRow(sql, alert.id as string, p.now() + i, { calculated_value: i });
		}
		const body = await read(p, alert.id as string, query);
		expect(body.checks as Json[]).toHaveLength(expected);
		expect(body.checks_total).toBe(total);
	});

	it.each([
		["email_unavailable", "Email delivery is unavailable."],
		["invalid_configuration", "AI data processing consent was withdrawn for this project."],
	])("test_retrieve_check_includes_allowlisted_error_code: %s", async (code, message) => {
		const { p, sql } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id, { name: "error code test" }));
		checkRow(sql, alert.id as string, p.now(), { state: "Errored", error: { code, message } });
		const body = await read(p, alert.id as string);
		expect((body.checks as Json[])[0]?.error).toEqual({ code, message });
	});

	it("test_retrieve_check_hides_internal_error_message", async () => {
		const { p, sql } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id, { name: "internal error test" }));
		checkRow(sql, alert.id as string, p.now(), {
			state: "Errored",
			error: { message: "ClickHouse failed to connect to internal.example.com" },
		});
		const body = await read(p, alert.id as string);
		expect((body.checks as Json[])[0]?.error).toEqual({
			message: "This alert encountered an error. Check the alert configuration and try again.",
		});
	});

	it.each([
		["returns_newest_slice_first", 3, 0, [7, 6, 5]],
		["skips_newest_for_next_page", 3, 3, [4, 3, 2]],
		["negative_offset_clamped_to_first_page", 2, -1, [7, 6]],
	])("test_retrieve_checks_offset_pagination: %s", async (_label, limit, offset, values) => {
		const { p, sql } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id, { name: "checks offset test" }));
		for (let i = 0; i < 8; i++) {
			checkRow(sql, alert.id as string, p.now() - (8 - i) * 1000, { calculated_value: i });
		}
		const body = await read(
			p,
			alert.id as string,
			`?checks_limit=${limit}&checks_offset=${offset}`,
		);
		expect(body.checks_total).toBe(8);
		expect((body.checks as Json[]).map((check) => check.calculated_value)).toEqual(values);
	});

	it("test_retrieve_checks_with_date_from", async () => {
		const { p, sql } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id, { name: "checks date test" }));
		const id = alert.id as string;
		// Three old checks, two days ago, and two now.
		for (let i = 0; i < 3; i++) {
			checkRow(sql, id, p.now() - (48 + i) * HOUR_MS, { calculated_value: i });
		}
		for (let i = 0; i < 2; i++) checkRow(sql, id, p.now(), { calculated_value: 10 + i });
		const all = await read(p, id);
		expect(all.checks as Json[]).toHaveLength(5);
		expect(all.checks_total).toBe(5);
		const recent = await read(p, id, "?checks_date_from=-24h");
		expect(recent.checks_total).toBe(2);
		expect(recent.checks as Json[]).toHaveLength(2);
		for (const check of recent.checks as Json[]) {
			expect(check.calculated_value as number).toBeGreaterThanOrEqual(10);
		}
	});

	it("test_retrieve_checks_with_date_from_and_date_to", async () => {
		const { p, sql } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id, { name: "checks window test" }));
		const id = alert.id as string;
		for (const [hoursAgo, value] of [
			[72, 1],
			[48, 2],
			[24, 3],
			[0, 4],
		] as const) {
			checkRow(sql, id, p.now() - hoursAgo * HOUR_MS, { calculated_value: value });
		}
		// From four days ago to twelve hours ago: not the newest.
		const body = await read(p, id, "?checks_date_from=-4d&checks_date_to=-12h");
		expect(body.checks_total).toBe(3);
		const values = (body.checks as Json[]).map((check) => check.calculated_value);
		expect(values).toHaveLength(3);
		expect(values).not.toContain(4);
	});

	it.each([
		[
			"hog_function_only_delivery_keeps_truthful_yes",
			{
				destinations: [
					{
						channel: "hog_function",
						target: "Slack #eng-alerts",
						target_id: "hf-1",
						template: "slack",
						status: "accepted",
						at: "2026-08-11T00:00:00+00:00",
					},
				],
			},
			[
				{
					channel: "hog_function",
					target: "Slack #eng-alerts",
					target_id: "hf-1",
					template: "slack",
					status: "accepted",
					at: "2026-08-11T00:00:00+00:00",
					display_label: "Slack #eng-alerts",
				},
			],
			true,
		],
		[
			"non_slack_destinations_carry_an_id_suffix",
			{
				destinations: [
					{
						channel: "hog_function",
						target: "Discord",
						target_id: "hf-aaaa4f2a",
						template: "discord",
						status: "accepted",
						at: "2026-08-11T00:00:00+00:00",
					},
					{
						channel: "hog_function",
						target: "Webhook example.com",
						target_id: "hf-bbbb9b17",
						template: "webhook",
						status: "accepted",
						at: "2026-08-11T00:00:00+00:00",
					},
					{
						channel: "hog_function",
						target: "Slack #eng-alerts",
						target_id: "hf-cccc0000",
						template: "slack",
						status: "accepted",
						at: "2026-08-11T00:00:00+00:00",
					},
				],
			},
			[
				{
					channel: "hog_function",
					target: "Discord",
					target_id: "hf-aaaa4f2a",
					template: "discord",
					status: "accepted",
					at: "2026-08-11T00:00:00+00:00",
					display_label: "Discord · 4f2a",
				},
				{
					channel: "hog_function",
					target: "Webhook example.com",
					target_id: "hf-bbbb9b17",
					template: "webhook",
					status: "accepted",
					at: "2026-08-11T00:00:00+00:00",
					display_label: "Webhook example.com · 9b17",
				},
				{
					channel: "hog_function",
					target: "Slack #eng-alerts",
					target_id: "hf-cccc0000",
					template: "slack",
					status: "accepted",
					at: "2026-08-11T00:00:00+00:00",
					display_label: "Slack #eng-alerts",
				},
			],
			true,
		],
		["nothing_recorded_is_null", {}, null, false],
	])(
		"test_alert_check_deliveries_field: %s",
		async (_name, targetsNotified, expectedDeliveries, expectedNotified) => {
			const { p, sql } = setup();
			const insight = await insightOf(p);
			const alert = await alertOf(p, creation(insight.id, { name: "deliveries field test" }));
			const checkId = checkRow(sql, alert.id as string, p.now(), {
				state: "Firing",
				targets_notified: targetsNotified,
				notification_sent_at:
					Object.keys(targetsNotified).length > 0 ? at("2026-08-11T00:00:00Z") : null,
			});
			const body = await read(p, alert.id as string);
			const serialized = (body.checks as Json[]).find((check) => check.id === checkId);
			expect(serialized?.deliveries).toEqual(expectedDeliveries);
			expect(serialized?.targets_notified).toBe(expectedNotified);
		},
	);

	it("test_alert_limit (the deployment's cap, `ALERTS_MAX`, in place of a plan's)", async () => {
		const { p } = setup({ objectEnv: { ALERTS_MAX: 1 } });
		const insight = await insightOf(p);
		await alertOf(p, creation(insight.id));
		const second = await p.call("POST", "/v0/alerts", creation(insight.id));
		expect(second.status).toBe(400);
		expect(second.body).toMatchObject({
			code: "invalid_value",
			attr: "alert",
			detail: "Your team has reached the limit of 1 alerts.",
		});
	});

	it("test_alert_is_deleted_on_insight_update", async () => {
		const { p } = setup();
		await insightOf(p);
		const another = await insightOf(p);
		const alert = await alertOf(p, creation(another.id));
		const changed = await p.call("PATCH", `/v0/insights/${another.id}`, {
			question: { ...BOLD_NUMBER, series: [{ event: "$anotherEvent" }] },
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		// Kept: the insight's new question can still carry an alert.
		expect((await p.call("GET", `/v0/alerts/${alert.id as string}`)).status).toBe(200);
		const unalertable = await p.call("PATCH", `/v0/insights/${another.id}`, {
			question: NOT_ALERTABLE,
		});
		expect(unalertable.status, JSON.stringify(unalertable.body)).toBe(200);
		expect((await p.call("GET", `/v0/alerts/${alert.id as string}`)).status).toBe(404);
	});

	it("keeps an alert whose trend is switched to a funnel, another kind an alert can watch (Plovent's own)", async () => {
		const { p } = setup();
		const trends = await insightOf(p);
		const alert = await alertOf(p, creation(trends.id, { name: "trends alert" }));
		const switched = await p.call("PATCH", `/v0/insights/${trends.id}`, {
			question: { kind: "funnel", steps: [{ event: "a" }, { event: "b" }] },
		});
		expect(switched.status, JSON.stringify(switched.body)).toBe(200);
		expect((await p.call("GET", `/v0/alerts/${alert.id as string}`)).status).toBe(200);
	});

	it("test_alert_is_deleted_on_insight_soft_delete", async () => {
		const { p } = setup();
		await insightOf(p);
		const another = await insightOf(p);
		const alert = await alertOf(p, creation(another.id));
		const linked = await destination(p, alert.id as string, {
			name: "Slack notification for alert",
		});
		const deleted = await p.call("PATCH", `/v0/insights/${another.id}`, { deleted: true });
		expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
		expect((await p.call("GET", `/v0/alerts/${alert.id as string}`)).status).toBe(404);
		expect(await p.flags.getHogFunction(linked)).toMatchObject({ deleted: true, enabled: false });
	});

	it("test_delete_alert_cleans_up_hog_functions", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const linked = await destination(p, alert.id as string, {
			name: "Slack notification for alert",
		});
		const unrelated = await destination(p, "some-other-id", { name: "Unrelated destination" });
		const deleted = await p.call("DELETE", `/v0/alerts/${alert.id as string}`);
		expect(deleted.status).toBe(204);
		expect(await p.flags.getHogFunction(linked)).toMatchObject({ deleted: true, enabled: false });
		expect(await p.flags.getHogFunction(unrelated)).toMatchObject({
			deleted: false,
			enabled: true,
		});
	});

	it("test_snooze_alert", async () => {
		const { p, sql } = setup();
		const insight = await insightOf(p);
		// A state sent is passed over, as DRF passes a read-only field over.
		const alert = await alertOf(p, creation(insight.id, { state: "Firing" }));
		expect(alert.state).toBe("Not firing");
		const id = alert.id as string;
		const url = `/v0/alerts/${id}`;
		sql.exec("UPDATE alerts SET state = 'Firing' WHERE id = ?", id);
		expect(rowOf(sql, id)?.state).toBe("Firing");
		const now = () => new Date(p.now()).toISOString();
		const latestCheck = async () => ((await read(p, id)).checks as Json[])[0];

		const snoozed = await p.call("PATCH", url, { snoozed_until: now() });
		expect(snoozed.body.state).toBe("Snoozed");
		// And a check is written with the new state.
		expect((await latestCheck())?.state).toBe("Snoozed");

		await p.call("PATCH", url, { enabled: false });
		const disabledAndSnoozed = await p.call("PATCH", url, { snoozed_until: now() });
		expect(disabledAndSnoozed.body.enabled).toBe(false);
		expect(disabledAndSnoozed.body.state).toBe("Not firing");
		expect((await latestCheck())?.state).toBe("Not firing");

		const enabledAndSnoozed = await p.call("PATCH", url, { enabled: true, snoozed_until: "1d" });
		expect(enabledAndSnoozed.body.enabled).toBe(true);
		expect(enabledAndSnoozed.body.state).toBe("Snoozed");

		const snoozedAgain = await p.call("PATCH", url, { snoozed_until: now() });
		expect(snoozedAgain.body.state).toBe("Snoozed");

		const edited = await p.call("PATCH", url, {
			threshold: { configuration: { type: "absolute", bounds: { upper: 200 } } },
		});
		expect(edited.body.state).toBe("Not firing");

		const editedAndSnoozed = await p.call("PATCH", url, {
			snoozed_until: "1d",
			threshold: { configuration: { type: "absolute", bounds: { upper: 300 } } },
		});
		expect(editedAndSnoozed.body.state).toBe("Snoozed");
	});

	it.each([
		[
			"invalid_condition",
			{ condition: { type: "bogus" }, config: { type: "TrendsAlertConfig", series_index: 0 } },
			"invalid condition",
		],
		[
			"missing_config_type",
			{ condition: { type: "absolute_value" }, config: { series_index: 0 } },
			"unsupported alert config type",
		],
		[
			"relative_condition_on_pie_chart",
			{
				condition: { type: "relative_increase" },
				config: { type: "TrendsAlertConfig", series_index: 0 },
			},
			"not compatible with non time series",
		],
		[
			"detector_on_non_time_series",
			{
				condition: { type: "absolute_value" },
				config: { type: "TrendsAlertConfig", series_index: 0 },
				detector_config: { type: "zscore", threshold: 0.95, window: 30 },
			},
			"anomaly detection isn't supported for non time series trends",
		],
		[
			"absolute_with_percentage_threshold",
			{
				condition: { type: "absolute_value" },
				config: { type: "TrendsAlertConfig", series_index: 0 },
				threshold: { configuration: { type: "percentage", bounds: { upper: 100 } } },
			},
			"absolute value alerts require an absolute threshold",
		],
	])("test_create_alert_rejects_invalid_config: %s", async (_name, overrides, fragment) => {
		const { p } = setup();
		// PostHog's pie: a total trend here.
		const pie = await insightOf(p, BOLD_NUMBER);
		const response = await p.call("POST", "/v0/alerts", {
			insight: pie.id,
			threshold: UPPER_100,
			name: "alert name",
			...overrides,
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(String(response.body.detail).toLowerCase()).toContain(fragment);
	});

	it("test_create_alert_rejects_an_insight_the_query_runner_cannot_run (a question that no longer reads, written past the API)", async () => {
		const { p } = setup();
		const now = p.now();
		const seriesless = p.work.insights.insert(
			{
				short_id: p.work.insights.freeShortId(),
				name: null,
				derived_name: null,
				description: null,
				question: { v: 1, ...BOLD_NUMBER, series: [] },
				display: null,
				favorited: false,
				tags: [],
				deleted: false,
				created_at: now,
				created_by: "admin",
				agent_made: false,
				last_modified_at: now,
				last_modified_by: "admin",
				updated_at: now,
			},
			[],
		);
		const response = await p.call(
			"POST",
			"/v0/alerts",
			creation(seriesless, { calculation_interval: "daily" }),
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(String(response.body.detail)).toContain("Alert's insight can't run:");
		expect(String(response.body.detail)).toContain("series");
	});

	it.each([
		["invalid_condition_via_patch", { condition: { type: "bogus" } }, "invalid condition"],
		[
			"missing_config_type_via_patch",
			{ config: { series_index: 0 } },
			"unsupported alert config type",
		],
		[
			"absolute_with_percentage_threshold_via_patch",
			{
				condition: { type: "absolute_value" },
				threshold: { configuration: { type: "percentage", bounds: { upper: 100 } } },
			},
			"absolute value alerts require an absolute threshold",
		],
	])("test_patch_alert_rejects_invalid_config: %s", async (_name, overrides, fragment) => {
		const { p } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const response = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, overrides);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(JSON.stringify(response.body).toLowerCase()).toContain(fragment);
	});

	it("test_patch_alert_rejects_detector_for_non_time_series", async () => {
		const { p } = setup();
		const pie = await insightOf(p, BOLD_NUMBER);
		const alert = await alertOf(p, creation(pie.id));
		const response = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, {
			detector_config: { type: "zscore", threshold: 0.95, window: 30 },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(String(response.body.detail).toLowerCase()).toContain(
			"anomaly detection isn't supported for non time series trends",
		);
	});

	it.each([
		["null_interval_rejected", { calculation_interval: null }, 400, "weekly", null, false],
		[
			"omitted_interval_preserves_existing",
			{ name: "renamed alert" },
			200,
			"weekly",
			"renamed alert",
			false,
		],
		[
			"updated_interval_applied",
			{ calculation_interval: "hourly" },
			200,
			"hourly",
			"alert name",
			true,
		],
		[
			"unchanged_interval_preserves_schedule",
			{ calculation_interval: "weekly" },
			200,
			"weekly",
			"alert name",
			false,
		],
		[
			"condition_change_resets_schedule",
			{
				condition: { type: "relative_increase" },
				threshold: { configuration: { type: "percentage", bounds: { upper: 100 } } },
			},
			200,
			"weekly",
			"alert name",
			true,
		],
		[
			"config_change_resets_schedule",
			{ config: { type: "TrendsAlertConfig", series_index: 0, check_ongoing_interval: true } },
			200,
			"weekly",
			"alert name",
			true,
		],
		[
			"skip_weekend_change_resets_schedule",
			{ skip_weekend: true },
			200,
			"weekly",
			"alert name",
			true,
		],
	] as const)(
		"test_patch_calculation_interval: %s",
		async (_name, patch, status, interval, name, clearsNextCheck) => {
			const { p, sql } = setup();
			// A relative condition needs a time series: PostHog's line graph.
			const insight = await insightOf(p, "condition" in patch ? LINE_GRAPH : BOLD_NUMBER);
			const alert = await alertOf(p, creation(insight.id, { calculation_interval: "weekly" }));
			expect(alert.calculation_interval).toBe("weekly");
			const scheduled = at("2027-01-01T00:00:00Z");
			sql.exec("UPDATE alerts SET next_check_at = ? WHERE id = ?", scheduled, alert.id as string);
			const response = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, patch);
			expect(response.status, JSON.stringify(response.body)).toBe(status);
			if (status === 200) {
				expect(response.body.calculation_interval).toBe(interval);
				expect(response.body.name).toBe(name);
			}
			const persisted = rowOf(sql, alert.id as string);
			if (clearsNextCheck) {
				expect(persisted?.next_check_at).not.toBeNull();
				expect(Number(persisted?.next_check_at)).toBeLessThanOrEqual(p.now());
			} else {
				expect(persisted?.next_check_at).toBe(scheduled);
			}
		},
	);

	it.each([
		["real_time", "real_time", "2026-03-18T09:35:00+00:00"],
		["every_15_minutes", "every_15_minutes", "2026-03-18T09:35:00+00:00"],
		["hourly", "hourly", "2026-03-18T09:35:00+00:00"],
		["daily", "daily", "2026-03-18T09:35:00+00:00"],
		["weekly", "weekly", "2026-03-23T09:35:00+00:00"],
		["monthly", "monthly", "2026-04-01T09:35:00+00:00"],
	])("test_create_alert_with_schedule_start_time: %s", async (_name, interval, expected) => {
		const { p } = setup({ at: "2026-03-18T09:30:00Z" });
		const insight = await insightOf(p);
		const response = await p.call(
			"POST",
			"/v0/alerts",
			creation(insight.id, {
				name: "scheduled alert",
				calculation_interval: interval,
				schedule_start_time: "09:35",
			}),
		);
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.schedule_start_time).toBe("09:35");
		expect(at(response.body.next_check_at as string)).toBe(at(expected));
	});

	it.each([
		["every_15_minutes", "every_15_minutes", "2026-03-18T09:05:00+00:00"],
		["hourly", "hourly", "2026-03-18T09:35:00+00:00"],
	])(
		"test_patch_schedule_start_time_recalculates_the_next_check: %s",
		async (_name, interval, expected) => {
			const { p, sql } = setup({ at: "2026-03-18T09:00:00Z" });
			const insight = await insightOf(p);
			const alert = await alertOf(
				p,
				creation(insight.id, {
					name: "scheduled alert",
					calculation_interval: interval,
					schedule_start_time: "09:30",
				}),
			);
			sql.exec(
				"UPDATE alerts SET next_check_at = ? WHERE id = ?",
				at("2026-03-18T09:30:00Z"),
				alert.id as string,
			);
			const response = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, {
				schedule_start_time: "08:35",
			});
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			expect(response.body.schedule_start_time).toBe("08:35");
			expect(at(response.body.next_check_at as string)).toBe(at(expected));
		},
	);

	it("test_patch_schedule_start_time_with_schedule_restriction_recalculates_the_next_check", async () => {
		const { p, sql } = setup({ at: "2026-03-18T09:00:00Z" });
		const insight = await insightOf(p);
		const alert = await alertOf(
			p,
			creation(insight.id, {
				name: "scheduled alert",
				calculation_interval: "hourly",
				schedule_start_time: "09:30",
			}),
		);
		sql.exec(
			"UPDATE alerts SET next_check_at = ? WHERE id = ?",
			at("2026-03-18T10:30:00Z"),
			alert.id as string,
		);
		const response = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, {
			schedule_start_time: "09:35",
			schedule_restriction: { blocked_windows: [{ start: "22:00", end: "07:00" }] },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(at(response.body.next_check_at as string)).toBe(at("2026-03-18T09:35:00Z"));
	});

	it("test_create_alert_with_schedule_restriction", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const response = await p.call(
			"POST",
			"/v0/alerts",
			creation(insight.id, {
				name: "quiet alert",
				schedule_restriction: { blocked_windows: [{ start: "22:00", end: "07:00" }] },
			}),
		);
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.schedule_restriction).toEqual({
			blocked_windows: [{ start: "22:00", end: "07:00" }],
		});
	});

	it("test_create_alert_rejects_schedule_restriction_covering_full_day", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const response = await p.call(
			"POST",
			"/v0/alerts",
			creation(insight.id, {
				name: "bad quiet",
				schedule_restriction: {
					blocked_windows: [
						{ start: "00:00", end: "12:00" },
						{ start: "12:00", end: "00:00" },
					],
				},
			}),
		);
		expect(response.status).toBe(400);
	});

	it("test_patch_schedule_restriction_snaps_next_check_to_first_minute_outside_quiet_hours", async () => {
		const { p, sql } = setup({ at: "2026-04-06T14:00:00Z" });
		const insight = await insightOf(p);
		const alert = await alertOf(
			p,
			creation(insight.id, { name: "snap next", calculation_interval: "hourly" }),
		);
		sql.exec(
			"UPDATE alerts SET next_check_at = ? WHERE id = ?",
			at("2026-04-06T15:30:00Z"),
			alert.id as string,
		);
		const response = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, {
			schedule_restriction: { blocked_windows: [{ start: "11:00", end: "16:00" }] },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		// The first free minute, and on by the alert's offset, as `39d86ba8e4` has it.
		expect(at(response.body.next_check_at as string)).toBe(
			at("2026-04-06T16:00:00Z") + alertCheckOffset("hourly", alert.id as string),
		);
	});

	it("test_patch_schedule_restriction_empty_normalizes_to_null", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(
			p,
			creation(insight.id, {
				name: "alert",
				schedule_restriction: { blocked_windows: [{ start: "22:00", end: "23:00" }] },
			}),
		);
		const response = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, {
			schedule_restriction: { blocked_windows: [] },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(response.body.schedule_restriction).toBeNull();
	});

	/** PostHog's `_quiet_hours_alert_payload`. */
	const quietHours = (insight: number, extra: Json = {}): Json =>
		creation(insight, {
			name: "quiet hours alert",
			schedule_restriction: { blocked_windows: [{ start: "22:00", end: "07:00" }] },
			...extra,
		});

	it.each([
		[
			"too_many_windows",
			{
				blocked_windows: Array.from({ length: 6 }, (_, i) => ({
					start: `${String(i).padStart(2, "0")}:00`,
					end: `${String(i).padStart(2, "0")}:30`,
				})),
			},
		],
		["missing_start", { blocked_windows: [{ end: "12:00" }] }],
		["missing_end", { blocked_windows: [{ start: "12:00" }] }],
		["equal_start_end", { blocked_windows: [{ start: "10:00", end: "10:00" }] }],
		["seconds_not_allowed", { blocked_windows: [{ start: "12:00:00", end: "13:00" }] }],
		["invalid_hour", { blocked_windows: [{ start: "25:00", end: "26:00" }] }],
		["non_object_window", { blocked_windows: ["not-an-object"] }],
		["blocked_windows_not_array", { blocked_windows: {} }],
		["window_shorter_than_30_min", { blocked_windows: [{ start: "12:00", end: "12:20" }] }],
	])("test_create_alert_rejects_invalid_schedule_restriction: %s", async (_name, restriction) => {
		const { p } = setup();
		const insight = await insightOf(p);
		const response = await p.call(
			"POST",
			"/v0/alerts",
			quietHours(insight.id, { schedule_restriction: restriction }),
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(JSON.stringify(response.body).toLowerCase()).toContain("invalid schedule restriction");
	});

	it.each([
		["utc", "UTC"],
		["phoenix", "America/Phoenix"],
		["tokyo", "Asia/Tokyo"],
	])(
		"test_create_alert_schedule_restriction_with_team_timezone_wall_clock: %s",
		async (_name, zone) => {
			const { p } = setup({ env: { PROJECT_TIMEZONE: zone } });
			const insight = await insightOf(p);
			const response = await p.call("POST", "/v0/alerts", quietHours(insight.id));
			expect(response.status, JSON.stringify(response.body)).toBe(201);
			expect(response.body.schedule_restriction).toEqual({
				blocked_windows: [{ start: "22:00", end: "07:00" }],
			});
		},
	);

	it("test_create_alert_schedule_restriction_merges_overlapping_windows", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const response = await p.call(
			"POST",
			"/v0/alerts",
			quietHours(insight.id, {
				schedule_restriction: {
					blocked_windows: [
						{ start: "10:30", end: "11:00" },
						{ start: "10:40", end: "11:15" },
					],
				},
			}),
		);
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.schedule_restriction).toEqual({
			blocked_windows: [{ start: "10:30", end: "11:15" }],
		});
	});

	it.each([
		["hourly", "hourly", true],
		["daily", "daily", true],
		["weekly", "weekly", false],
		["monthly", "monthly", true],
	])(
		"test_create_alert_quiet_hours_with_skip_weekend_and_calculation_interval: %s",
		async (_name, interval, skipWeekend) => {
			const { p } = setup();
			const insight = await insightOf(p);
			const response = await p.call(
				"POST",
				"/v0/alerts",
				quietHours(insight.id, { calculation_interval: interval, skip_weekend: skipWeekend }),
			);
			expect(response.status, JSON.stringify(response.body)).toBe(201);
			expect(response.body.calculation_interval).toBe(interval);
			expect(response.body.skip_weekend).toBe(skipWeekend);
			expect(response.body.schedule_restriction).toEqual({
				blocked_windows: [{ start: "22:00", end: "07:00" }],
			});
		},
	);

	it("test_create_alert_quiet_hours_check_ongoing_skip_weekend_line_graph", async () => {
		const { p } = setup();
		const line = await insightOf(p, LINE_GRAPH);
		const response = await p.call("POST", "/v0/alerts", {
			insight: line.id,
			condition: { type: "absolute_value" },
			config: { type: "TrendsAlertConfig", series_index: 0, check_ongoing_interval: true },
			threshold: UPPER_100,
			name: "ongoing + quiet + weekend",
			calculation_interval: "hourly",
			skip_weekend: true,
			schedule_restriction: { blocked_windows: [{ start: "09:00", end: "17:00" }] },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect((response.body.config as Json).check_ongoing_interval).toBe(true);
		expect(response.body.skip_weekend).toBe(true);
		expect(response.body.calculation_interval).toBe("hourly");
		expect(response.body.schedule_restriction).toEqual({
			blocked_windows: [{ start: "09:00", end: "17:00" }],
		});
	});

	it("test_patch_alert_adds_quiet_hours_and_skip_weekend", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(
			p,
			creation(insight.id, { name: "patch me", calculation_interval: "daily" }),
		);
		const response = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, {
			skip_weekend: true,
			schedule_restriction: { blocked_windows: [{ start: "12:00", end: "13:00" }] },
			calculation_interval: "weekly",
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(response.body.skip_weekend).toBe(true);
		expect(response.body.calculation_interval).toBe("weekly");
		expect(response.body.schedule_restriction).toEqual({
			blocked_windows: [{ start: "12:00", end: "13:00" }],
		});
	});

	it("test_patch_alert_invalid_schedule_restriction_leaves_existing_unchanged", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, quietHours(insight.id));
		const bad = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, {
			schedule_restriction: { blocked_windows: [{ start: "10:00", end: "10:00" }] },
		});
		expect(bad.status, JSON.stringify(bad.body)).toBe(400);
		expect((await read(p, alert.id as string)).schedule_restriction).toEqual({
			blocked_windows: [{ start: "22:00", end: "07:00" }],
		});
	});
});

// ---------------------------------------------------------------------------
// `TestAlertSimulate`: its insight a line graph by the day, asked of DuckDB.

/** PostHog's mocked series, `[10, 12, 11, 50, 13, 12, 11] * 5`: pageviews each day of the 35 before `end`. */
function weeklyPattern(end: string): Made[] {
	const pattern = [10, 12, 11, 50, 13, 12, 11];
	const last = at(end);
	const events: Made[] = [];
	for (let day = 0; day < 35; day++) {
		const date = new Date(last - (34 - day) * 24 * HOUR_MS).toISOString().slice(0, 10);
		for (let n = 0; n < (pattern[day % 7] as number); n++) {
			events.push({ person: `p${n}`, event: "$pageview", at: `${date} 10:00:00` });
		}
	}
	return events;
}

/** A project whose question is asked of DuckDB: PostHog's 35 days of the pattern, to the clock's day. */
function simulating(clock = "2024-02-04T12:00:00Z", options: AlertsProjectOptions = {}) {
	const { engine, done } = madeEngine(weeklyPattern(clock));
	cleanups.push(done);
	return setup({
		at: clock,
		engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		...options,
	});
}

describe.skipIf(!hasDuckDb())("TestAlertSimulate", () => {
	it("test_simulate_returns_valid_response (35 days asked, as PostHog's mock answers 35 points)", async () => {
		const { p } = simulating();
		const insight = await insightOf(p, LINE_GRAPH);
		const response = await p.call("POST", "/v0/alerts/simulate", {
			insight: insight.id,
			detector_config: { type: "zscore", threshold: 0.9, window: 30 },
			series_index: 0,
			date_from: "-34d",
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		for (const field of [
			"data",
			"dates",
			"scores",
			"triggered_indices",
			"triggered_dates",
			"interval",
			"total_points",
			"anomaly_count",
		]) {
			expect(response.body).toHaveProperty(field);
		}
		// 35 periods less the incomplete one.
		expect(response.body.total_points).toBe(34);
		expect(response.body.scores as unknown[]).toHaveLength(34);
	});

	it("test_simulate_uses_default_detector_config (PostHog's default's window read off what is asked and scored)", async () => {
		const { p } = simulating();
		const insight = await insightOf(p, LINE_GRAPH);
		const response = await p.call("POST", "/v0/alerts/simulate", {
			insight: insight.id,
			series_index: 0,
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		// The default, a z-score of a 90-day window over first differences: 92
		// samples, and the ongoing day, asked; its first 91 points not scored.
		expect(response.body.interval).toBe("day");
		expect(response.body.total_points).toBe(93);
		const scores = response.body.scores as Array<number | null>;
		expect(scores.slice(0, 91).every((score) => score === null)).toBe(true);
		expect(scores.slice(91).every((score) => typeof score === "number")).toBe(true);
	});

	it("test_simulate_null_detector_config_returns_400", async () => {
		const { p } = setup();
		const insight = await insightOf(p, LINE_GRAPH);
		const response = await p.call("POST", "/v0/alerts/simulate", {
			insight: insight.id,
			detector_config: null,
		});
		expect(response.status).toBe(400);
	});

	it("test_simulate_unknown_insight_short_id_returns_not_found_error", async () => {
		const { p } = setup();
		await insightOf(p, LINE_GRAPH);
		const response = await p.call("POST", "/v0/alerts/simulate", {
			insight: "not-a-real-short-id",
			detector_config: { type: "zscore" },
		});
		expect(response.status).toBe(400);
		expect(response.body.code).toBe("does_not_exist");
	});

	it("test_simulate_accepts_insight_short_id", async () => {
		const { p } = simulating();
		const insight = await insightOf(p, LINE_GRAPH);
		const response = await p.call("POST", "/v0/alerts/simulate", {
			insight: insight.short_id,
			detector_config: { type: "zscore" },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
	});

	it("test_simulate_invalid_detector_config_returns_400", async () => {
		const { p } = setup();
		const insight = await insightOf(p, LINE_GRAPH);
		const response = await p.call("POST", "/v0/alerts/simulate", {
			insight: insight.id,
			detector_config: { type: "nonexistent_detector" },
			series_index: 0,
		});
		expect(response.status).toBe(400);
	});

	it("test_simulate_does_not_create_alert_check_records", async () => {
		const { p, sql } = simulating();
		const insight = await insightOf(p, LINE_GRAPH);
		const checks = () =>
			sql.exec<{ n: number }>("SELECT count(*) AS n FROM alert_checks").toArray()[0]?.n;
		const before = checks();
		const response = await p.call("POST", "/v0/alerts/simulate", {
			insight: insight.id,
			detector_config: { type: "zscore", threshold: 0.9, window: 30 },
			series_index: 0,
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(checks()).toBe(before);
	});
});

// ---------------------------------------------------------------------------
// `TestAlertTestDelivery`: its alert on a `BoldNumber` trend.

describe("TestAlertTestDelivery", () => {
	/** PostHog's `setUp`: the project, and an alert on a total trend; a destination takes its event where told to. */
	async function testable(takes = true) {
		const { p, sql } = setup({
			targets: () => (takes ? [{ id: "hf-1", name: "Eng alerts", destination_type: "slack" }] : []),
		});
		const insight = await insightOf(p);
		const alert = await alertOf(p, {
			insight: insight.id,
			name: "Testable alert",
			condition: { type: "absolute_value" },
			config: { type: "TrendsAlertConfig", series_index: 0 },
			threshold: UPPER_100,
		});
		return { p, sql, alert, id: alert.id as string };
	}

	it("test_queues_test_delivery_for_active_destinations_without_changing_alert", async () => {
		const { p, sql, id } = await testable();
		await destination(p, id);
		await destination(p, id);
		await destination(p, id, { enabled: false });
		await destination(p, "00000000-0000-0000-0000-000000000000");
		const before = rowOf(sql, id);
		const response = await p.call("POST", `/v0/alerts/${id}/test-delivery`);
		expect(response.status, JSON.stringify(response.body)).toBe(202);
		expect(response.body).toEqual({
			destination_count: 2,
			email_recipient_count: 0,
			failed_delivery_channels: [],
		});
		expect(p.emitted).toHaveLength(1);
		expect(p.emitted[0]).toMatchObject({
			event: "$insight_alert_firing",
			properties: {
				alert_id: id,
				breaches: "Test alert from Plovent. No action is needed.",
				is_test: true,
				alert_name: "[TEST] Testable alert",
			},
		});
		const after = rowOf(sql, id);
		expect(after?.state).toBe(before?.state);
		expect(after?.last_notified_at).toBe(before?.last_notified_at);
		expect(
			sql
				.exec<{ n: number }>("SELECT count(*) AS n FROM alert_checks WHERE alert_id = ?", id)
				.toArray()[0]?.n,
		).toBe(0);
	});

	it("test_returns_service_unavailable_when_destination_fails_to_queue", async () => {
		const { p, id } = await testable(false);
		await destination(p, id);
		const response = await p.call("POST", `/v0/alerts/${id}/test-delivery`);
		expect(response.status, JSON.stringify(response.body)).toBe(503);
		expect(response.body.detail).toBe(
			"Unable to start the test delivery. Check the configured channels and try again.",
		);
		expect(p.emitted).toHaveLength(1);
	});

	it("test_rejects_test_delivery_without_active_destinations", async () => {
		const { p, id } = await testable();
		await destination(p, id, { enabled: false });
		const response = await p.call("POST", `/v0/alerts/${id}/test-delivery`);
		expect(response.status).toBe(409);
		expect(response.body.detail).toBe("Add an active destination before sending a test.");
		expect(p.emitted).toHaveLength(0);
	});

	it("test_rate_limits_test_delivery_per_team (PostHog's default, ten a minute)", async () => {
		const { p, id } = await testable();
		await destination(p, id);
		const endpoint = `/v0/alerts/${id}/test-delivery`;
		for (let i = 0; i < 10; i++) {
			expect((await p.call("POST", endpoint)).status).toBe(202);
		}
		const throttled = await p.call("POST", endpoint);
		expect(throttled.status).toBe(429);
		expect(throttled.headers.get("retry-after")).not.toBeNull();
	});
});

// ---------------------------------------------------------------------------
// `TestAlertListFilters`: its alerts written as PostHog's `_create_alert` writes them.

describe("TestAlertListFilters", () => {
	async function listing() {
		const { p, sql } = setup();
		const insight = await insightOf(p);
		let created = p.now();
		/** PostHog's `_create_alert`: a row, newer than the one before. */
		const create = (
			name: string,
			fields: { created_by?: string; insight_id?: number; detector_config?: Json } = {},
		) =>
			alertRow(sql, {
				insight_id: fields.insight_id ?? insight.id,
				name,
				created_at: ++created,
				...(fields.created_by ? { created_by: fields.created_by } : {}),
				...(fields.detector_config ? { detector_config: fields.detector_config } : {}),
			});
		return { p, insight, create };
	}

	const ZSCORE = { type: "zscore", threshold: 0.9, window: 30 };

	it("test_list_filter_by_insight_tag_and_detector_type", async () => {
		const { p, create } = await listing();
		const tagged = await insightOf(p, BOLD_NUMBER, { tags: ["ai-observability"] });
		const untagged = await insightOf(p);
		const matching = create("Tagged anomaly alert", {
			insight_id: tagged.id,
			detector_config: ZSCORE,
		});
		const threshold = create("Tagged threshold alert", { insight_id: tagged.id });
		const unmatched = create("Untagged anomaly alert", {
			insight_id: untagged.id,
			detector_config: ZSCORE,
		});
		expect(new Set((await listOf(p)).map((alert) => alert.id))).toEqual(
			new Set([matching, threshold, unmatched]),
		);
		const results = await listOf(p, "?insight_tag=AI-Observability&has_detector=true");
		expect(results.map((alert) => alert.id)).toEqual([matching]);
		expect(results[0]?.insight_short_id).toBe(tagged.short_id);
		expect(results[0]?.insight_display_name).toBe("Untitled insight");
	});

	it("test_list_filter_by_search", async () => {
		const { p, create } = await listing();
		create("Revenue spike");
		create("Unrelated alert");
		expect((await listOf(p, "?search=Reven")).map((alert) => alert.name)).toEqual([
			"Revenue spike",
		]);
	});

	it("test_list_filter_by_created_by_uuid (a token's id)", async () => {
		const { p, create } = await listing();
		create("Mine", { created_by: "tok_mine" });
		create("Theirs", { created_by: "tok_theirs" });
		expect((await listOf(p, "?created_by=tok_theirs")).map((alert) => alert.name)).toEqual([
			"Theirs",
		]);
	});

	it("test_list_filter_by_search_and_created_by", async () => {
		const { p, create } = await listing();
		create("Revenue spike", { created_by: "tok_mine" });
		create("Revenue other", { created_by: "tok_other" });
		create("Unrelated", { created_by: "tok_other" });
		expect(
			(await listOf(p, "?search=Revenue&created_by=tok_other")).map((alert) => alert.name),
		).toEqual(["Revenue other"]);
	});

	it.each([
		["email in name", "alerts+ops@example.com", "alerts+ops@example.com"],
		[
			"uuid in name",
			"run 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
			"1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
		],
		["dotted identifier", "com.acme.billing alert", "com.acme.billing"],
	])(
		"test_list_filter_by_search_matches_literal_substring_below_trigram_threshold: %s",
		async (_name, alertName, search) => {
			const { p, create } = await listing();
			create(alertName);
			create("Totally unrelated");
			const results = await listOf(p, `?search=${encodeURIComponent(search)}`);
			const matchTypes = Object.fromEntries(
				results.map((alert) => [alert.name, alert.search_match_type]),
			);
			expect(matchTypes[alertName]).toBe("exact");
			expect(results.every((alert) => alert.name !== "Totally unrelated")).toBe(true);
		},
	);

	it("test_list_filter_by_search_hides_similar_matches_when_exact_matches_exist", async () => {
		const { p, create } = await listing();
		for (const name of ["revenue spike", "spike in revenue", "reveneu drop", "Unrelated alert"]) {
			create(name);
		}
		const results = await listOf(p, "?search=revenue");
		expect(
			Object.fromEntries(results.map((alert) => [alert.name, alert.search_match_type])),
		).toEqual({
			"revenue spike": "exact",
			"spike in revenue": "exact",
		});
	});

	it("test_list_filter_by_search_match_type_absent_without_search", async () => {
		const { p, create } = await listing();
		create("Revenue spike");
		const results = await listOf(p);
		expect(results.length).toBeGreaterThan(0);
		expect(results.every((alert) => !("search_match_type" in alert))).toBe(true);
	});

	it.each([
		["search_length_cap", `search=${"a".repeat(201)}`, "search"],
		// A token's id, any text: only an empty one is refused.
		["invalid_created_by_uuid", "created_by=", "created_by"],
		["invalid_has_detector", "has_detector=sometimes", "has_detector"],
	])("test_list_filter_validation_errors: %s", async (_name, query, attr) => {
		const { p } = await listing();
		const response = await p.call("GET", `/v0/alerts?${query}`);
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe(attr);
	});
});

// ---------------------------------------------------------------------------
// `TestAlertAPIKeyAccess`: tokens in place of personal API keys; each holds
// `query:read` too, as an alert's checks are its question's answers.

describe("TestAlertAPIKeyAccess", () => {
	async function keyed(options: AlertsProjectOptions = {}) {
		const { p, sql } = setup(options);
		const insight = await insightOf(p);
		// PostHog's `AlertConfiguration.objects.create`: no config, never through the serializer.
		const alert = alertRow(sql, {
			insight_id: insight.id,
			name: "Test Alert",
			created_at: p.now(),
		});
		return { p, sql, insight, alert };
	}

	it.each([
		[["feature_flag:read"], "GET", "", 403, "alert:read"],
		[["alert:read"], "GET", "", 200, null],
		// A write grants the read.
		[["alert:write"], "GET", "", 200, null],
		[["alert:read"], "GET", "/{alert_id}", 200, null],
		[["alert:read"], "DELETE", "/{alert_id}", 403, "alert:write"],
		[["alert:write"], "DELETE", "/{alert_id}", 204, null],
		[["alert:read"], "POST", "/{alert_id}/test-delivery", 403, "alert:write"],
		[["alert:read"], "POST", "/{alert_id}/destinations", 403, "alert:write"],
	] as const)(
		"test_alert_api_key_access: %j %s %s",
		async (scopes, method, suffix, status, missing) => {
			const { p, alert } = await keyed();
			// A person's token: a limited credential's change to a person's alert is asked of one (§5.45).
			const token = await p.issue([...scopes, "query:read"], true);
			const response = await p.call(
				method,
				`/v0/alerts${suffix.replace("{alert_id}", alert)}`,
				undefined,
				token,
			);
			expect(response.status, JSON.stringify(response.body)).toBe(status);
			if (missing) expect(String(response.body.detail)).toContain(missing);
		},
	);

	it.each([
		[["insight:write"], 403, "alert:write"],
		[["alert:read"], 403, "alert:write"],
		[["alert:write"], 201, null],
	] as const)("test_alert_create_api_key_access: %j", async (scopes, status, missing) => {
		const { p, insight } = await keyed();
		const token = await p.issue([...scopes, "query:read"]);
		const response = await p.call(
			"POST",
			"/v0/alerts",
			creation(insight.id, { name: "New Alert" }),
			token,
		);
		expect(response.status, JSON.stringify(response.body)).toBe(status);
		if (missing) expect(String(response.body.detail)).toContain(missing);
	});

	it.each([
		// A simulation answers an insight's series, so `alert:read` alone is not enough.
		[["feature_flag:read"], "alert:read"],
		[["alert:read"], "insight:read"],
	] as const)("test_simulate_requires_insight_read_scope: %j", async (scopes, missing) => {
		const { p, insight } = await keyed();
		const token = await p.issue([...scopes, "query:read"]);
		const response = await p.call(
			"POST",
			"/v0/alerts/simulate",
			{ insight: insight.id, detector_config: { type: "zscore", threshold: 0.9 } },
			token,
		);
		expect(response.status).toBe(403);
		expect(String(response.body.detail)).toContain(missing);
	});

	it.skipIf(!hasDuckDb()).each([
		[["alert:read", "insight:read"]],
		// A write grants the read, of both.
		[["alert:write", "insight:write"]],
	] as const)("test_simulate_with_both_scopes_passes_the_gate: %j", async (scopes) => {
		const { engine, done } = madeEngine(weeklyPattern("2024-02-04T12:00:00Z"));
		cleanups.push(done);
		const { p, insight } = await keyed({
			at: "2024-02-04T12:00:00Z",
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		});
		const token = await p.issue([...scopes, "query:read"]);
		const response = await p.call(
			"POST",
			"/v0/alerts/simulate",
			{
				insight: insight.id,
				detector_config: { type: "zscore", threshold: 0.9, window: 30 },
				series_index: 0,
			},
			token,
		);
		expect(response.status, JSON.stringify(response.body)).toBe(200);
	});
});

// ---------------------------------------------------------------------------
// `TestAlertRealTimeInterval`: every interval is accepted, the real-time cap
// the deployment's (`REAL_TIME_ALERTS_MAX`, 1 here, as PostHog's tests set
// their plan's limit).

describe("TestAlertRealTimeInterval", () => {
	async function realTime(limit?: number) {
		const { p } = setup(limit === undefined ? {} : { objectEnv: { REAL_TIME_ALERTS_MAX: limit } });
		const insight = await insightOf(p);
		/** PostHog's `_creation_request`. */
		const request = (overrides: Json = {}): Json =>
			creation(insight.id, {
				name: "real time alert",
				threshold: { configuration: { type: "absolute", bounds: { lower: 0 } } },
				calculation_interval: "real_time",
				...overrides,
			});
		return { p, request };
	}

	it("test_create_real_time_succeeds_with_entitlement (no plan needed)", async () => {
		const { p, request } = await realTime();
		const response = await p.call("POST", "/v0/alerts", request());
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.calculation_interval).toBe("real_time");
	});

	it("test_patch_real_time_succeeds_with_entitlement (no plan needed)", async () => {
		const { p, request } = await realTime();
		const made = await alertOf(p, request());
		const response = await p.call("PATCH", `/v0/alerts/${made.id as string}`, {
			name: "updated real time alert",
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(response.body.name).toBe("updated real time alert");
		expect(response.body.calculation_interval).toBe("real_time");
	});

	it("test_create_real_time_rejected_when_limit_reached", async () => {
		const { p, request } = await realTime(1);
		await alertOf(p, request());
		const second = await p.call("POST", "/v0/alerts", request({ name: "second" }));
		expect(second.status).toBe(400);
		expect(JSON.stringify(second.body)).toContain("limit of 1 real-time alerts");
		expect(second.body.attr).toBe("calculation_interval");
	});

	it("test_real_time_limit_ignores_disabled_alerts", async () => {
		const { p, request } = await realTime(1);
		const first = await alertOf(p, request());
		await p.call("PATCH", `/v0/alerts/${first.id as string}`, { enabled: false });
		await alertOf(p, request({ name: "second" }));
	});

	it("test_real_time_limit_ignores_other_intervals", async () => {
		const { p, request } = await realTime(1);
		await alertOf(p, request({ name: "daily", calculation_interval: "daily" }));
		await alertOf(p, request());
	});

	it("test_patch_to_real_time_rejected_when_limit_reached", async () => {
		const { p, request } = await realTime(1);
		await alertOf(p, request());
		const daily = await alertOf(p, request({ name: "daily", calculation_interval: "daily" }));
		const response = await p.call("PATCH", `/v0/alerts/${daily.id as string}`, {
			calculation_interval: "real_time",
		});
		expect(response.status).toBe(400);
		expect(JSON.stringify(response.body)).toContain("limit of 1 real-time alerts");
	});

	it("test_enable_real_time_rejected_when_limit_reached", async () => {
		const { p, request } = await realTime(1);
		await alertOf(p, request());
		const disabled = await alertOf(p, request({ name: "disabled", enabled: false }));
		const response = await p.call("PATCH", `/v0/alerts/${disabled.id as string}`, {
			enabled: true,
		});
		expect(response.status).toBe(400);
		expect(JSON.stringify(response.body)).toContain("limit of 1 real-time alerts");
	});
});

// ---------------------------------------------------------------------------
// Plovent's own.

describe("alerts' requests (Plovent's own)", () => {
	it("refuses `subscribed_users`, saying there are no users", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const response = await p.call(
			"POST",
			"/v0/alerts",
			creation(insight.id, { subscribed_users: [1] }),
		);
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({ code: "unknown_field", attr: "subscribed_users" });
	});

	it.each([["llm"], ["isolation_forest"]])(
		"refuses PostHog's %s detector, naming those there are",
		async (type) => {
			const { p } = setup();
			const insight = await insightOf(p, LINE_GRAPH);
			const response = await p.call(
				"POST",
				"/v0/alerts",
				creation(insight.id, { detector_config: { type } }),
			);
			expect(response.status).toBe(400);
			expect(response.body.attr).toBe("detector_config");
			expect(String(response.body.detail)).toContain("'zscore'");
		},
	);

	it("refuses a snooze of no form here, where PostHog reads it as now", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const response = await p.call("PATCH", `/v0/alerts/${alert.id as string}`, {
			snoozed_until: "soon",
		});
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("snoozed_until");
	});

	it("validates a Slack destination before checking the deployment", async () => {
		const { p } = setup();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const url = `/v0/alerts/${alert.id as string}/destinations`;
		// Slack is PostHog's default, and needs its workspace and channel.
		const missing = await p.call("POST", url, {});
		expect(missing.status).toBe(400);
		expect(missing.body.detail).toBe(
			"Slack destinations require slack_workspace_id and slack_channel_id.",
		);
		const slack = await p.call("POST", url, { slack_workspace_id: 1, slack_channel_id: "C1" });
		expect(slack.status).toBe(404);
		expect(slack.body.code).toBe("not_configured");
	});
});

describe("an alert's own destinations (Plovent's own)", () => {
	const SENDER = {
		from: { email: "alerts@example.com", name: "" },
		send: async () => ({ messageId: "x" }),
	};
	const project = (email = true) =>
		setup({ destinations: { sql: nodeSql(), ...(email ? { email: SENDER } : {}) } });
	const fns = async (p: AlertsProject) =>
		((await p.flags.listHogFunctions()) as unknown as StoredHogFunction[]).filter(
			(fn) => !fn.deleted,
		);

	it("makes a Teams or Discord destination hearing the alert fire, in PostHog's sub-template's words", async () => {
		const { p } = project();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const url = `/v0/alerts/${alert.id as string}/destinations`;
		const teams = await p.call("POST", url, {
			type: "teams",
			webhook_url: "https://tenant.webhook.office.com/webhookb2/a/IncomingWebhook/b/c",
		});
		expect(teams.status, JSON.stringify(teams.body)).toBe(201);
		const discord = await p.call("POST", url, {
			type: "discord",
			webhook_url: "https://discord.com/api/webhooks/1/secret",
		});
		expect(discord.status).toBe(201);
		const made = await fns(p);
		expect(made.map((fn) => [fn.name, fn.template_id])).toEqual([
			["Alert — alert name (firing) → Microsoft Teams", "template-microsoft-teams"],
			["Alert — alert name (firing) → Discord", "template-discord"],
		]);
		for (const fn of made) {
			expect(fn.type).toBe("internal_destination");
			expect(fn.filters).toMatchObject({
				source: "internal-events",
				events: [{ id: "$insight_alert_firing", type: "events" }],
				properties: [{ key: "alert_id", value: alert.id, operator: "exact", type: "event" }],
			});
		}
		const inputs = made[1]?.inputs as Record<string, { value?: unknown }> | undefined;
		// PostHog's words, each value they render escaped for a channel that reads Markdown.
		expect(inputs?.content?.value).toBe(
			chatTemplate(
				"**Alert '{event.properties.alert_name}' firing** for insight '{event.properties.insight_name}'\n{event.properties.breaches}",
			),
		);
	});

	it("connects a Slack channel, seals its URL and reuses it only inside its project", async () => {
		const box = await secretBox(randomBytes(32).toString("base64"));
		const slack = {
			clientId: "client",
			clientSecret: "secret",
			redirect: "https://auth.test/slack/callback",
		};
		const hook = "https://hooks.slack.com/services/T001/B001/secretXYZ";
		let exchanges = 0;
		const { p } = setup({
			destinations: {
				sql: nodeSql(),
				box,
				slack,
				fetch: async (url, init) => {
					exchanges++;
					expect(url).toBe("https://slack.com/api/oauth.v2.access");
					expect(init.redirect).toBe("error");
					expect(new Headers(init.headers).get("authorization")).toBe(
						"Basic " + btoa("client:secret"),
					);
					const params = new URLSearchParams(String(init.body));
					expect(params.get("redirect_uri")).toBe(slack.redirect);
					if (params.get("code") === "bad") return Response.json({ ok: false, error: "secretXYZ" });
					return Response.json({
						ok: true,
						team: { id: "T001" },
						incoming_webhook: { channel_id: "C001", url: hook },
					});
				},
			},
		});
		const make = async (project: AlertsProject) => {
			const insight = await insightOf(project);
			const alert = await alertOf(project, creation(insight.id));
			return `/v0/alerts/${alert.id as string}/destinations`;
		};
		const path = await make(p);
		const bad = await p.call("POST", path, { type: "slack", slack_code: "bad" });
		expect(bad.status).toBe(400);
		expect(JSON.stringify(bad.body)).not.toContain("secretXYZ");
		const made = await p.call("POST", path, { type: "slack", slack_code: "good" });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const target = { slack_workspace_id: 1, slack_channel_id: "C001" };
		const list = await p.call("GET", path);
		expect(list.body).toMatchObject({ destinations: [target] });
		expect(JSON.stringify([list.body, made.body, await fns(p)])).not.toContain("secretXYZ");
		expect((await p.call("POST", path, target)).status).toBe(400);
		const second = await make(p);
		const reuse = await p.call("POST", second, target);
		expect(reuse.status, JSON.stringify(reuse.body)).toBe(201);
		expect(exchanges).toBe(2);
		const { p: other } = setup({ destinations: { sql: nodeSql(), box } });
		expect((await other.call("POST", await make(other), target)).status).toBe(400);
		for (const [route, ids] of [
			[path, made.body.hog_function_ids],
			[second, reuse.body.hog_function_ids],
		] as const)
			expect((await p.call("POST", route + "/delete", { hog_function_ids: ids })).status).toBe(204);
		expect((await p.call("POST", path, target)).status).toBe(400);
	});

	it("makes a Slack destination from an incoming webhook, its URL sealed, each webhook once", async () => {
		const box = await secretBox(randomBytes(32).toString("base64"));
		const { p } = setup({ destinations: { sql: nodeSql(), box } });
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const url = `/v0/alerts/${alert.id as string}/destinations`;
		const hook = "https://hooks.slack.com/services/T0/B0/XyZ9token";
		const made = await p.call("POST", url, { type: "slack", webhook_url: hook });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const [fn] = await fns(p);
		expect([fn?.name, fn?.template_id]).toEqual([
			"Alert — alert name (firing) → Slack",
			"template-slack-webhook",
		]);
		expect(fn?.filters).toMatchObject({
			events: [{ id: "$insight_alert_firing", type: "events" }],
		});
		// The URL is a secret: kept sealed, never in its plain inputs.
		const inputs = fn?.inputs as Record<string, { value?: unknown } | null>;
		expect(inputs.webhookUrl ?? null).toBeNull();
		expect(JSON.stringify(fn)).not.toContain("XyZ9token");
		expect(inputs.blocks?.value).toEqual([
			{
				type: "header",
				text: {
					type: "plain_text",
					text: "Alert '{event.properties.alert_name}' firing for insight '{event.properties.insight_name}'",
				},
			},
			expect.objectContaining({ type: "section" }),
		]);
		// The same webhook again is one already there; another is another.
		const again = await p.call("POST", url, { type: "slack", webhook_url: hook });
		expect(again.status).toBe(400);
		expect(again.body.detail).toBe("This destination is already configured for this alert.");
		const other = await p.call("POST", url, {
			type: "slack",
			webhook_url: "https://hooks.slack.com/services/T0/B1/other",
		});
		expect(other.status).toBe(201);
		// Deleted by its group, as read from what it seals: the other webhook's is a group of its own.
		const deleted = await p.call("POST", `${url}/delete`, {
			hog_function_ids: [fn?.id],
		});
		expect(deleted.status, JSON.stringify(deleted.body)).toBe(204);
		expect((await fns(p)).map((one) => one.id)).not.toContain(fn?.id);
	});

	it("lists an alert's destinations by group, each cut to where it sends, never its credential", async () => {
		const box = await secretBox(randomBytes(32).toString("base64"));
		const { p } = setup({ destinations: { sql: nodeSql(), box, email: SENDER } });
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const url = `/v0/alerts/${alert.id as string}/destinations`;
		const none = await p.call("GET", url);
		expect(none.status, JSON.stringify(none.body)).toBe(200);
		expect(none.body).toEqual({ destinations: [] });
		for (const made of [
			{ type: "slack", webhook_url: "https://hooks.slack.com/services/T0/B0/XyZ9token" },
			{ type: "slack", webhook_url: "https://hooks.slack.com/services/T0/B1/other" },
			{ type: "webhook", webhook_url: "https://hooks.example.com/alerts/s3cret?key=k" },
			{ type: "email", email_addresses: ["owner@example.com"] },
		]) {
			const answered = await p.call("POST", url, made);
			expect(answered.status, JSON.stringify(answered.body)).toBe(201);
		}
		const listed = await p.call("GET", url);
		expect(listed.status).toBe(200);
		const groups = listed.body.destinations as Json[];
		expect(groups.map((group) => [group.type, group.webhook_url ?? group.email_addresses])).toEqual(
			[
				["slack", "https://hooks.slack.com"],
				["slack", "https://hooks.slack.com"],
				["webhook", "https://hooks.example.com"],
				["email", ["owner@example.com"]],
			],
		);
		expect(groups.map((group) => [group.enabled, group.status])).toEqual(
			Array.from({ length: 4 }, () => [true, "healthy"]),
		);
		// Email hears three notices: one group of three functions, as a deletion takes it.
		expect(groups[3]?.hog_function_ids as string[]).toHaveLength(3);
		// The list says each alert's kinds, each once, where asked, needing destinations' read.
		const list = await p.call("GET", "/v0/alerts?destinations=true");
		expect((list.body.alerts as Json[])[0]?.destination_types).toEqual([
			"slack",
			"webhook",
			"email",
		]);
		expect((await p.call("GET", "/v0/alerts")).body.alerts).not.toMatchObject([
			{ destination_types: expect.anything() },
		]);
		const reader = await p.issue(["alert:read", "query:read"]);
		expect((await p.call("GET", "/v0/alerts", undefined, reader)).status).toBe(200);
		const unread = await p.call("GET", "/v0/alerts?destinations=true", undefined, reader);
		expect(unread.status).toBe(403);
		expect(unread.body.code).toBe("missing_scope");
		expect((await p.call("GET", url, undefined, reader)).status).toBe(403);
		expect(JSON.stringify(listed.body)).not.toMatch(/XyZ9token|other|s3cret/);
		const deleted = await p.call("POST", `${url}/delete`, {
			hog_function_ids: groups[0]?.hog_function_ids,
		});
		expect(deleted.status).toBe(204);
		const after = await p.call("GET", url);
		expect((after.body.destinations as Json[]).length).toBe(3);
		// One not there is not there.
		const missing = await p.call(
			"GET",
			"/v0/alerts/0190f3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b/destinations",
		);
		expect(missing.status).toBe(404);
	});

	it("refuses a Slack URL not an incoming webhook's, and a webhook beside a workspace", async () => {
		const box = await secretBox(randomBytes(32).toString("base64"));
		const { p } = setup({ destinations: { sql: nodeSql(), box } });
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const url = `/v0/alerts/${alert.id as string}/destinations`;
		const elsewhere = await p.call("POST", url, {
			type: "slack",
			webhook_url: "https://hooks.slack.com.evil.example/services/T0/B0/x",
		});
		expect(elsewhere.status).toBe(400);
		expect(elsewhere.body).toMatchObject({ attr: "webhook_url" });
		const both = await p.call("POST", url, {
			type: "slack",
			webhook_url: "https://hooks.slack.com/services/T0/B0/x",
			slack_channel_id: "C1",
		});
		expect(both.status).toBe(400);
		expect(both.body).toMatchObject({ attr: "slack_channel_id" });
		expect(await fns(p)).toEqual([]);
	});

	it("makes an email destination hearing the alert fire, fail and turn off", async () => {
		const { p } = project();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const made = await p.call("POST", `/v0/alerts/${alert.id as string}/destinations`, {
			type: "email",
			email_addresses: ["owner@example.com"],
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const events = (await fns(p)).map((fn) => (fn.filters.events as unknown as Json[])[0]?.id);
		expect(events).toEqual([
			"$insight_alert_firing",
			"$insight_alert_errored",
			"$insight_alert_auto_disabled",
		]);
		// A test delivery reaches it, as it reaches any destination hearing the alert fire.
		const test = await p.call("POST", `/v0/alerts/${alert.id as string}/test-delivery`);
		expect(test.status).not.toBe(409);
	});

	it("makes a webhook destination with the template's body", async () => {
		const { p } = project();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const made = await p.call("POST", `/v0/alerts/${alert.id as string}/destinations`, {
			type: "webhook",
			webhook_url: "https://user:pw@hooks.example.com/secret",
		});
		expect(made.status).toBe(201);
		const [fn] = await fns(p);
		expect(fn?.name).toBe("Alert — alert name (firing) → Webhook hooks.example.com");
		const inputs = fn?.inputs as Record<string, { value?: unknown }> | undefined;
		expect(inputs?.url?.value).toBe("https://user:pw@hooks.example.com/secret");
		expect(inputs?.method?.value).toBe("POST");
		expect(inputs?.body?.value).toEqual({ event: "{event}" });
	});

	it("says plainly that email is off without the Email Service", async () => {
		const { p } = project(false);
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const refused = await p.call("POST", `/v0/alerts/${alert.id as string}/destinations`, {
			type: "email",
			email_addresses: ["owner@example.com"],
		});
		expect(refused.status).toBe(404);
		expect(refused.body.code).toBe("not_configured");
		expect(await fns(p)).toEqual([]);
	});

	it("needs hog_function:write beside alert:write, the URL or address being the caller's", async () => {
		const { p } = project();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const url = `/v0/alerts/${alert.id as string}/destinations`;
		const body = { type: "discord", webhook_url: "https://discord.com/api/webhooks/1/a" };
		const alertOnly = await p.issue(["alert:write", "query:read"]);
		expect((await p.call("POST", url, body, alertOnly)).status).toBe(403);
		// A person's: a limited credential's is asked of a person (§5.25).
		const both = await p.issue(["alert:write", "query:read", "hog_function:write"], true);
		expect((await p.call("POST", url, body, both)).status).toBe(201);
	});

	it("asks a person for a limited credential's, made as theirs once approved; and to delete them from a person's alert", async () => {
		const { p } = project();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const url = `/v0/alerts/${alert.id as string}/destinations`;
		const body = { type: "email", email_addresses: ["ops@example.com"] };
		const scopes = ["alert:write", "query:read", "hog_function:write"];
		const agent = await p.issue(scopes);
		const asked = await p.call("POST", url, body, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			request: {
				scope: "Destination",
				item_key: `for the alert "alert name" (${alert.id as string})`,
				operation: "createAlertDestination",
			},
			refused: { code: "agent_destination_review" },
		});
		expect((await p.flags.listHogFunctions()).length).toBe(0);
		const person = await p.issue(scopes, true);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		const ids = (approved.body.answer as { hog_function_ids: string[] }).hog_function_ids;
		expect(ids.length).toBeGreaterThan(0);
		// The alert is a person's: taking its destinations off would silence it (§5.45).
		const asked2 = await p.call("POST", `${url}/delete`, { hog_function_ids: ids }, agent);
		expect(asked2.status, JSON.stringify(asked2.body)).toBe(202);
		expect(asked2.body).toMatchObject({
			request: { scope: "Alert", operation: "deleteAlertDestinations" },
			refused: { code: "agent_not_yours" },
		});
		const removed = await p.call("POST", `${url}/delete`, { hog_function_ids: ids }, person);
		expect(removed.status).toBe(204);
	});

	it("shows the webhook a limited credential asked for cut to its host, as the alert's own read does", async () => {
		const { p } = project();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const url = `/v0/alerts/${alert.id as string}/destinations`;
		const scopes = ["alert:write", "query:read", "hog_function:write", "activity_log:read"];
		const agent = await p.issue(scopes);
		// Its path is the webhook's secret: whoever reads the request reads where it posts, not how.
		const webhook_url = "https://discord.com/api/webhooks/1/its-token";
		const asked = await p.call("POST", url, { type: "discord", webhook_url }, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect((asked.body.request as Json).body).toEqual({
			type: "discord",
			webhook_url: "https://discord.com",
		});
		for (const path of ["/v0/approvals", "/v0/approvals/1"]) {
			const read = await p.call("GET", path, undefined, agent);
			expect(read.status).toBe(200);
			expect(JSON.stringify(read.body)).not.toContain("its-token");
		}
		// Nor does a person who reads the record and could not decide it: full access, without
		// what the call needs.
		const reader = await p.issue(["activity_log:read"], true);
		for (const path of ["/v0/approvals", "/v0/approvals/1"]) {
			const read = await p.call("GET", path, undefined, reader);
			expect(read.status).toBe(200);
			expect(JSON.stringify(read.body)).not.toContain("its-token");
		}
		// Whoever could decide it reads where it would post, whole: every Discord webhook is at
		// that one host, and its path is what tells this channel from a stranger's.
		const person = await p.issue(scopes, true);
		const listed = await p.call("GET", "/v0/approvals", undefined, person);
		expect(((listed.body.requests as Json[])[0] as Json).body).toEqual({
			type: "discord",
			webhook_url,
		});
		const waiting = await p.call("GET", "/v0/approvals/1", undefined, person);
		expect(waiting.body.body).toEqual({ type: "discord", webhook_url });
		/** The request as the store keeps it: whole while it may be made, cut once it is decided. */
		const kept = async () =>
			JSON.stringify(await p.flags.requests({ op: "get", id: 1, now: p.now() }));
		expect(await kept()).toContain("its-token");
		// Approved, the destination posts to the webhook as it was asked, whole; the answer, and
		// the record from then on, show it cut again, to them too.
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(JSON.stringify(approved.body)).not.toContain("its-token");
		const after = await p.call("GET", "/v0/approvals/1", undefined, person);
		expect(JSON.stringify(after.body)).not.toContain("its-token");
		expect(await kept()).not.toContain("its-token");
		expect(JSON.stringify(await fns(p))).toContain(webhook_url);
	});

	it("keeps to five active destinations and one of each, and deletes them by group", async () => {
		const { p } = project();
		const insight = await insightOf(p);
		const alert = await alertOf(p, creation(insight.id));
		const url = `/v0/alerts/${alert.id as string}/destinations`;
		const email = { type: "email", email_addresses: ["a@example.com"] };
		const made = await p.call("POST", url, email);
		expect((await p.call("POST", url, email)).body.detail).toBe(
			"This destination is already configured for this alert.",
		);
		for (let i = 0; i < 4; i++) {
			const one = await p.call("POST", url, {
				type: "discord",
				webhook_url: `https://discord.com/api/webhooks/${i}/a`,
			});
			expect(one.status).toBe(201);
		}
		const sixth = await p.call("POST", url, {
			type: "discord",
			webhook_url: "https://discord.com/api/webhooks/9/a",
		});
		expect(sixth.status).toBe(400);
		expect(sixth.body.detail).toBe(
			"This alert already has 5 destinations. Remove one to add another.",
		);

		const ids = made.body.hog_function_ids as string[];
		const part = await p.call("POST", `${url}/delete`, { hog_function_ids: [ids[0]] });
		expect(part.status).toBe(400);
		expect(part.body.detail).toBe("Delete all destinations in this group together.");
		const whole = await p.call("POST", `${url}/delete`, { hog_function_ids: ids });
		expect(whole.status).toBe(204);
		expect((await fns(p)).some((fn) => ids.includes(fn.id))).toBe(false);
	});
});
