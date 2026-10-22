/**
 * Logs alerts (API.md §5.41), held to PostHog's tests of them at
 * `019dfc5109`: `products/logs/backend/test/test_alerts_api.py`'s
 * `TestLogsAlertAPI` (its simulate tests are in
 * `logs-alerts-simulate.node.test.ts`, with `TestSimulateEvaluatorParity`
 * and `TestSimulateEvaluatorLifecycleParity`) and
 * `TestLogsAlertAPIPersonalAPIKeyScopes`, through `handleApi` over a real
 * `LibraryDO` on `node:sqlite`, a flag store and destinations. Each test is
 * named after PostHog's, a parameterized one's rows after their names.
 * Where PostHog's tests write a model with the ORM, these write the
 * object's tables.
 *
 * Asserted as PostHog asserts, but where plovent differs by design:
 * - The scope is a logs question's: `severity_levels`, `service_names` and
 *   `filters` (§5.23's list) at the top level, where PostHog has one
 *   `filters` object; a refusal's `attr` names the field at fault, so an
 *   unknown key PostHog finds inside `filters` is an unknown field here.
 * - `created_by` is the token's id (`admin` for the admin token), not a
 *   user, and has no shape: only an empty or over-long one is refused.
 * - A list is `{"alerts": [...]}`, unpaged; events `{"events", "has_more"}`.
 * - There is no `PUT`: `test_update` sends the whole alert as a `PATCH`.
 * - Another team is another project: its own library object.
 * - Destinations are webhooks, Teams, and plovent's Discord and email:
 *   `slack` answers 501 after PostHog's field checks, needing a Slack app;
 *   a Teams message has no link into an app plovent does not have.
 * - Four functions made in one millisecond share a `created_at`, so a
 *   group is found by the function made first, not by its place.
 * - The per-team cap's exemption is `LOGS_ALERTS_MAX`, not a list of teams.
 * - A token holds at least one scope, so a "no scopes" row has no token.
 *
 * Left out: the activity log (`test_reset_writes_activity_log`) and
 * `report_user_action` (the mocks' halves of `test_create`,
 * `test_partial_update`, `test_delete`, `test_reset_broken_alert`); hog
 * function reloads, which a flags object's definitions do here; the
 * Postgres row lock (`test_create_destination_locks_the_alert_row_before_the_duplicate_check`);
 * `/api/environments` (`test_environments_url`); Slack's payloads
 * (`test_create_slack_destination_creates_one_hog_function_per_event_kind`,
 * the `slack` rows of the destination tests): 501 here, asserted instead;
 * PagerDuty's, which PostHog's logs alerts took after `019dfc5109`; the
 * `no_scopes` rows.
 */

import type { StoredHogFunction } from "@plovent/destinations";
import { uuidT } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	type Answer,
	type Json,
	type LogsAlertsProject,
	type LogsAlertsProjectOptions,
	logsAlertsProject,
	UNASKED,
} from "./logs-alerts.fixture.ts";

const BASE = "/v0/logs/alerts";
const HOUR = 3_600_000;
const MINUTE = 60_000;

/** PostHog's `LogsAlertEvent.Kind`, in its order. */
const KINDS = [
	"check",
	"reset",
	"enable",
	"disable",
	"snooze",
	"unsnooze",
	"threshold_change",
	"broken_config",
] as const;

/** PostHog's `LogsAlertConfiguration.State`. */
type State = "not_firing" | "firing" | "pending_resolve" | "errored" | "snoozed" | "broken";

const project = (options: LogsAlertsProjectOptions = {}) =>
	logsAlertsProject(nodeSql(), nodeSql(), { engine: UNASKED, ...options });

/** `_valid_payload`: PostHog's `filters: {"severityLevels": ["error"]}`, in this API's field. */
const valid = (overrides: Json = {}): Json => ({
	name: "High error rate",
	threshold_count: 10,
	severity_levels: ["error"],
	...overrides,
});

const ok = (answer: Answer, status: number) =>
	expect(answer.status, JSON.stringify(answer.body).slice(0, 600)).toBe(status);

/** `_create_via_api`. */
async function created(p: LogsAlertsProject, overrides: Json = {}): Promise<Json> {
	const answer = await p.call("POST", BASE, valid(overrides));
	ok(answer, 201);
	// Time passes between two requests, as it does between PostHog's.
	p.later();
	return answer.body;
}

const idOf = (alert: Json) => alert.id as string;
const read = (p: LogsAlertsProject, id: string) => p.call("GET", `${BASE}/${id}`);
const patch = (p: LogsAlertsProject, id: string, body: Json) =>
	p.call("PATCH", `${BASE}/${id}`, body);

/** `LogsAlertConfiguration.objects.filter(pk=…).update(…)`: the row written as it is, no event. */
function update(p: LogsAlertsProject, id: string, fields: Record<string, string | number | null>) {
	const keys = Object.keys(fields);
	p.sql.exec(
		`UPDATE logs_alerts SET ${keys.map((key) => `${key} = ?`).join(", ")} WHERE id = ?`,
		...keys.map((key) => fields[key] ?? null),
		id,
	);
}

interface EventRow extends Record<string, string | number | null> {
	id: string;
	kind: string;
	created_at: number;
	state_before: string;
	state_after: string;
	error_message: string | null;
	result_count: number | null;
}

/** `LogsAlertEvent.objects.create(…)`, at `created_at` (now unless given): its id. */
function event(
	p: LogsAlertsProject,
	alertId: string,
	fields: {
		kind?: string;
		created_at?: number;
		threshold_breached?: boolean;
		state_before?: string;
		state_after?: string;
		error_message?: string | null;
	} = {},
): string {
	const id = crypto.randomUUID();
	p.sql.exec(
		`INSERT INTO logs_alert_events (id, alert_id, kind, created_at, result_count, threshold_breached,
			state_before, state_after, error_message, query_duration_ms)
		 VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL)`,
		id,
		alertId,
		fields.kind ?? "check",
		fields.created_at ?? p.now(),
		fields.threshold_breached ? 1 : 0,
		fields.state_before ?? "not_firing",
		fields.state_after ?? "not_firing",
		fields.error_message ?? null,
	);
	return id;
}

/** An alert's event rows, oldest first. */
const events = (p: LogsAlertsProject, alertId: string): EventRow[] =>
	p.sql
		.exec<EventRow>(
			"SELECT * FROM logs_alert_events WHERE alert_id = ? ORDER BY created_at, id",
			alertId,
		)
		.toArray();

/** The project's hog functions, as kept. */
const functions = async (p: LogsAlertsProject) =>
	(await p.flags.listHogFunctions()) as unknown as StoredHogFunction[];

const fnOf = async (p: LogsAlertsProject, id: string) => {
	const fn = (await functions(p)).find((one) => one.id === id);
	if (!fn) throw new Error(`no function ${id}`);
	return fn;
};

/** A function written straight to the store, as `HogFunction.objects.create` or `.save` writes one. */
const put = (p: LogsAlertsProject, fn: StoredHogFunction) =>
	p.flags.putHogFunction(fn as unknown as Parameters<typeof p.flags.putHogFunction>[0]);

/** Python's `datetime.isoformat()` of an instant: what PostHog's tests send. */
const isoformat = (at: number) => new Date(at).toISOString().replace("Z", "+00:00");

const destinationsUrl = (id: string) => `${BASE}/${id}/destinations`;
const destinationsDeleteUrl = (id: string) => `${BASE}/${id}/destinations/delete`;

/** `_create_destination`: the functions made. */
async function destination(p: LogsAlertsProject, id: string, payload: Json): Promise<string[]> {
	const answer = await p.call("POST", destinationsUrl(id), payload);
	ok(answer, 201);
	return answer.body.hog_function_ids as string[];
}

/** `_read_destinations`. */
async function destinationsOf(p: LogsAlertsProject, id: string): Promise<Json[]> {
	const answer = await read(p, id);
	ok(answer, 200);
	return answer.body.destinations as Json[];
}

/** `_clone_row_without_the_duplicate_check`: a copy of a function, kept as it is. */
async function cloned(p: LogsAlertsProject, fn: StoredHogFunction): Promise<string> {
	const id = uuidT(p.now());
	await put(p, {
		...fn,
		id,
		enabled: true,
		deleted: false,
		inputs: structuredClone(fn.inputs),
		filters: structuredClone(fn.filters),
	});
	return id;
}

const alive = async (p: LogsAlertsProject, ids: readonly string[]) =>
	(await functions(p)).filter((fn) => ids.includes(fn.id) && !fn.deleted);

describe("test_alerts_api.py: TestLogsAlertAPI", () => {
	// --- CRUD ---

	it("test_create", async () => {
		const p = await project();
		const data = await created(p);
		expect(data.name).toBe("High error rate");
		expect(data.threshold_count).toBe(10);
		expect(data.state).toBe("not_firing");
		expect(data.enabled).toBe(true);
		expect(data.first_enabled_at).not.toBeNull();
		expect(data.created_by).toBe("admin");
		expect([data.severity_levels, data.service_names, data.filters]).toEqual([["error"], [], []]);
	});

	it("test_create_with_quiet_hours_defers_next_check", async () => {
		const p = await project({ at: "2026-01-01T23:00:00Z" });
		const data = await created(p, {
			schedule_restriction: { blocked_windows: [{ start: "22:00", end: "07:00" }] },
		});
		expect(data.schedule_restriction).toEqual({
			blocked_windows: [{ start: "22:00", end: "07:00" }],
		});
		expect(data.next_check_at).toBe("2026-01-02T07:00:00Z");
	});

	it("test_update_with_quiet_hours_defers_next_check", async () => {
		const p = await project({ at: "2026-01-01T23:00:00Z" });
		const alert = await created(p);
		p.travel("2026-01-01T23:00:00Z");
		const response = await patch(p, idOf(alert), {
			schedule_restriction: { blocked_windows: [{ start: "22:00", end: "07:00" }] },
		});
		ok(response, 200);
		expect(response.body.next_check_at).toBe("2026-01-02T07:00:00Z");
	});

	it("test_enabling_alert_during_quiet_hours_defers_next_check", async () => {
		const p = await project({ at: "2026-01-01T16:00:00Z" });
		const alert = await created(p, {
			schedule_restriction: { blocked_windows: [{ start: "22:00", end: "07:00" }] },
		});
		ok(await patch(p, idOf(alert), { enabled: false }), 200);
		p.travel("2026-01-01T23:00:00Z");
		const response = await patch(p, idOf(alert), { enabled: true });
		ok(response, 200);
		expect(response.body.next_check_at).toBe("2026-01-02T07:00:00Z");
	});

	it.each([
		["unknown_root_key", { typo: true }],
		["unknown_window_key", { blocked_windows: [{ start: "22:00", end: "07:00", typo: true }] }],
	])("test_create_rejects_unknown_quiet_hours_keys: %s", async (_name, scheduleRestriction) => {
		const p = await project();
		const response = await p.call(
			"POST",
			BASE,
			valid({ schedule_restriction: scheduleRestriction }),
		);
		ok(response, 400);
		expect(response.body.attr).toBe("schedule_restriction");
	});

	it("test_list", async () => {
		const p = await project();
		await created(p, { name: "Alert 1" });
		await created(p, { name: "Alert 2" });
		const response = await p.call("GET", BASE);
		ok(response, 200);
		const results = response.body.alerts as Json[];
		expect(results.map((alert) => alert.name)).toEqual(["Alert 2", "Alert 1"]);
	});

	it("test_list_filters_by_created_by", async () => {
		const p = await project();
		const other = await p.issue(["logs:write"]);
		await created(p, { name: "My alert" });
		const made = await p.call("POST", BASE, valid({ name: "Other user's alert" }), other);
		ok(made, 201);
		expect(made.body.created_by).not.toBe("admin");
		const response = await p.call(
			"GET",
			`${BASE}?created_by=${encodeURIComponent(made.body.created_by as string)}`,
		);
		ok(response, 200);
		expect((response.body.alerts as Json[]).map(idOf)).toEqual([idOf(made.body)]);
	});

	it.each([
		["empty", ""],
		["over_long", "x".repeat(201)],
	])("test_list_rejects_invalid_created_by: %s", async (_name, createdBy) => {
		// A token's id has no shape of its own, as a user's UUID has: only an empty or over-long one is refused.
		const p = await project();
		const response = await p.call("GET", `${BASE}?created_by=${createdBy}`);
		ok(response, 400);
		expect(response.body.attr).toBe("created_by");
	});

	it("test_retrieve", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await read(p, idOf(alert));
		ok(response, 200);
		expect(response.body.id).toBe(alert.id);
	});

	it("test_last_error_message_null_when_no_errored_check", async () => {
		const p = await project();
		const alert = await created(p);
		event(p, idOf(alert));
		const response = await read(p, idOf(alert));
		ok(response, 200);
		expect(response.body.last_error_message).toBeNull();
	});

	it("test_last_error_message_returns_most_recent_errored_check", async () => {
		const p = await project();
		const alert = await created(p);
		const at = p.now();
		event(p, idOf(alert), {
			created_at: at,
			state_after: "errored",
			error_message: "Earlier timeout",
		});
		event(p, idOf(alert), {
			created_at: at + 1,
			state_after: "errored",
			error_message: "Latest ClickHouse timeout",
		});
		event(p, idOf(alert), { created_at: at + 2, state_before: "errored" });
		const response = await read(p, idOf(alert));
		ok(response, 200);
		expect(response.body.last_error_message).toBe("Latest ClickHouse timeout");
	});

	it.each(KINDS.filter((kind) => kind !== "check"))(
		"test_last_error_message_excludes_non_check_kinds: %s",
		async (kind) => {
			const p = await project();
			const alert = await created(p);
			const at = p.now();
			event(p, idOf(alert), {
				created_at: at,
				state_after: "errored",
				error_message: "Real CH timeout",
			});
			event(p, idOf(alert), {
				kind,
				created_at: at + 1,
				error_message: "This should not surface",
			});
			const response = await read(p, idOf(alert));
			ok(response, 200);
			expect(response.body.last_error_message).toBe("Real CH timeout");
		},
	);

	it("test_update", async () => {
		const p = await project();
		const alert = await created(p);
		// No `PUT` here: the whole alert, as a `PATCH`.
		const response = await patch(p, idOf(alert), { ...valid(), name: "Renamed" });
		ok(response, 200);
		expect(response.body.name).toBe("Renamed");
	});

	it("test_partial_update", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await patch(p, idOf(alert), { name: "Patched" });
		ok(response, 200);
		expect(response.body.name).toBe("Patched");
	});

	it("test_delete", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await p.call("DELETE", `${BASE}/${idOf(alert)}`);
		ok(response, 204);
		ok(await read(p, idOf(alert)), 404);
	});

	// --- Team isolation: another project is another library object ---

	it("test_list_only_own_team", async () => {
		const other = await project({ id: "team-2" });
		await created(other, { name: "Other team alert", severity_levels: ["warn"] });
		const p = await project();
		await created(p, { name: "My alert" });
		const response = await p.call("GET", BASE);
		const results = response.body.alerts as Json[];
		expect(results.map((alert) => alert.name)).toEqual(["My alert"]);
	});

	it("test_cannot_retrieve_other_teams_alert", async () => {
		const other = await project({ id: "team-2" });
		const otherAlert = await created(other, { name: "Other" });
		const p = await project();
		ok(await read(p, idOf(otherAlert)), 404);
	});

	it("test_cannot_delete_other_teams_alert", async () => {
		const other = await project({ id: "team-2" });
		const otherAlert = await created(other, { name: "Other" });
		const p = await project();
		ok(await p.call("DELETE", `${BASE}/${idOf(otherAlert)}`), 404);
		ok(await read(other, idOf(otherAlert)), 200);
	});

	it("test_unauthorized_access", async () => {
		const p = await project();
		ok(await p.call("GET", BASE, undefined, ""), 401);
	});

	// --- Validation: filters ---

	it("test_create_rejects_empty_filters", async () => {
		const p = await project();
		const response = await p.call("POST", BASE, valid({ severity_levels: [] }));
		ok(response, 400);
		expect(response.body.attr).toBe("filters");
	});

	// --- Draft creation (enabled=false stub) ---

	it("test_create_with_empty_payload_creates_draft", async () => {
		const p = await project();
		const response = await p.call("POST", BASE, { enabled: false });
		ok(response, 201);
		const data = response.body;
		expect(data.name).toBe("Untitled alert");
		expect(data.enabled).toBe(false);
		expect(data.first_enabled_at).toBeNull();
		expect(data.threshold_count).toBe(100);
		expect([data.severity_levels, data.service_names, data.filters]).toEqual([[], [], []]);
	});

	it("test_create_disabled_with_empty_filters_succeeds", async () => {
		const p = await project();
		const response = await p.call("POST", BASE, {
			name: "Just naming",
			enabled: false,
			threshold_count: 5,
		});
		ok(response, 201);
	});

	it("test_create_enabled_without_filters_fails", async () => {
		const p = await project();
		const response = await p.call("POST", BASE, { name: "Bad", enabled: true, threshold_count: 5 });
		ok(response, 400);
		expect(response.body.attr).toBe("filters");
	});

	// --- first_enabled_at stamping ---

	it("test_first_enabled_at_stamped_on_first_enable", async () => {
		const p = await project();
		const alert = await created(p, { enabled: false });
		expect(alert.first_enabled_at).toBeNull();
		const response = await patch(p, idOf(alert), { enabled: true, severity_levels: ["error"] });
		ok(response, 200);
		expect(response.body.first_enabled_at).not.toBeNull();
	});

	it("test_first_enabled_at_not_overwritten_on_subsequent_enable", async () => {
		const p = await project();
		const alert = await created(p);
		const first = (await read(p, idOf(alert))).body.first_enabled_at;
		expect(first).not.toBeNull();
		p.later(MINUTE);
		ok(await patch(p, idOf(alert), { enabled: false }), 200);
		p.later(MINUTE);
		const response = await patch(p, idOf(alert), { enabled: true });
		ok(response, 200);
		expect(response.body.first_enabled_at).toBe(first);
	});

	it("test_enable_with_empty_filters_returns_400", async () => {
		const p = await project();
		const draft = await p.call("POST", BASE, { enabled: false });
		ok(draft, 201);
		const response = await patch(p, idOf(draft.body), { enabled: true });
		ok(response, 400);
		expect(response.body.attr).toBe("filters");
	});

	it("test_patch_empty_name_falls_back_to_default", async () => {
		const p = await project();
		const alert = await created(p, { name: "My alert" });
		const response = await patch(p, idOf(alert), { name: "" });
		ok(response, 200);
		expect(response.body.name).toBe("Untitled alert");
	});

	it("test_patch_whitespace_name_falls_back_to_default", async () => {
		const p = await project();
		const alert = await created(p, { name: "My alert" });
		const response = await patch(p, idOf(alert), { name: "   " });
		ok(response, 200);
		expect(response.body.name).toBe("Untitled alert");
	});

	// PostHog's `filters` must be a dict; here each scope field must be a list.
	it.each([
		["dict", "filters", {}],
		["string", "severity_levels", "error"],
		["number", "service_names", 42],
		["null", "filters", null],
	])("test_create_rejects_non_dict_filters: %s", async (_name, field, value) => {
		const p = await project();
		const response = await p.call("POST", BASE, valid({ [field]: value }));
		ok(response, 400);
		expect(response.body.attr).toBe(field);
	});

	/** `MALFORMED_FILTERS_CASES`, in this API's scope: the body sent, and the field at fault. */
	const MALFORMED_FILTERS_CASES: Array<[string, Json, string]> = [
		["filter_group_is_list", { filters: [[{ type: "AND", values: [] }]] }, "filters"],
		["filter_group_is_string", { filters: "AND" }, "filters"],
		[
			"filter_group_missing_type",
			{ filters: [{ key: "message", operator: "exact", value: "boom" }] },
			"filters",
		],
		[
			"filter_group_invalid_operator",
			{ filters: [{ type: "log", key: "message", operator: "XOR", value: "boom" }] },
			"filters",
		],
		["severity_levels_not_a_list", { severity_levels: "error" }, "severity_levels"],
		["unknown_top_level_key", { unknownKey: "value", severity_levels: ["error"] }, "unknownKey"],
	];

	it.each(MALFORMED_FILTERS_CASES)(
		"test_create_rejects_malformed_filters_shape: %s",
		async (_name, filters, field) => {
			const p = await project();
			const response = await p.call("POST", BASE, valid(filters));
			ok(response, 400);
			expect(response.body.attr as string).toMatch(new RegExp(`^${field}`));
		},
	);

	it.each(MALFORMED_FILTERS_CASES)(
		"test_patch_rejects_malformed_filters_shape: %s",
		async (_name, filters, field) => {
			const p = await project();
			const alert = await created(p);
			const response = await patch(p, idOf(alert), filters);
			ok(response, 400);
			expect(response.body.attr as string).toMatch(new RegExp(`^${field}`));
		},
	);

	it.each(MALFORMED_FILTERS_CASES)(
		"test_simulate_rejects_malformed_filters_shape: %s",
		async (_name, filters, field) => {
			const p = await project();
			const response = await p.call("POST", `${BASE}/simulate`, {
				threshold_count: 100,
				threshold_operator: "above",
				window_minutes: 5,
				from: "-24h",
				...filters,
			});
			ok(response, 400);
			expect(response.body.attr as string).toMatch(new RegExp(`^${field}`));
		},
	);

	it.each([
		["severity_levels", { severity_levels: ["error"] }],
		["service_names", { severity_levels: undefined, service_names: ["my-service"] }],
		[
			"filter_group",
			{
				severity_levels: undefined,
				filters: [{ type: "log", key: "message", operator: "icontains", value: "boom" }],
			},
		],
	])("test_create_accepts_valid_filter: %s", async (_name, scope) => {
		const p = await project();
		ok(await p.call("POST", BASE, valid(scope)), 201);
	});

	// --- Validation: window ---

	it.each([5, 10, 15, 30, 60])("test_create_accepts_valid_window: %s", async (window) => {
		const p = await project();
		ok(await p.call("POST", BASE, valid({ window_minutes: window })), 201);
	});

	it.each([1, 2, 7, 45, 120])("test_create_rejects_invalid_window: %s", async (window) => {
		const p = await project();
		const response = await p.call("POST", BASE, valid({ window_minutes: window }));
		ok(response, 400);
		expect(response.body.attr).toBe("window_minutes");
		expect(response.body.detail).toBe("Must be one of [5, 10, 15, 30, 60].");
	});

	// --- Validation: N-of-M ---

	it("test_create_rejects_n_greater_than_m", async () => {
		const p = await project();
		const response = await p.call(
			"POST",
			BASE,
			valid({ datapoints_to_alarm: 3, evaluation_periods: 2 }),
		);
		ok(response, 400);
		expect(response.body.attr).toBe("datapoints_to_alarm");
		expect(response.body.detail).toBe("Cannot exceed evaluation_periods (3 > 2).");
	});

	it("test_create_accepts_valid_n_of_m", async () => {
		const p = await project();
		ok(await p.call("POST", BASE, valid({ datapoints_to_alarm: 2, evaluation_periods: 3 })), 201);
	});

	// --- Per-team limit ---

	it.each([
		["capped", {}, 400, 20],
		// PostHog's exemption is a list of teams; here, the deployment's cap.
		["uncapped", { LOGS_ALERTS_MAX: 21 }, 201, 21],
	])("test_per_team_limit: %s", async (_name, objectEnv, expected, count) => {
		const p = await project({ objectEnv });
		for (let i = 0; i < 20; i++) {
			await created(p, { name: `Alert ${i}`, threshold_count: 1 });
		}
		const response = await p.call("POST", BASE, valid({ name: "Boundary" }));
		ok(response, expected);
		if (expected === 400) {
			expect(response.body.detail).toBe("Maximum number of alerts (20) reached for this team.");
		}
		expect((await p.call("GET", BASE)).body.alerts as Json[]).toHaveLength(count);
	});

	// --- Read-only fields ---

	it("test_state_ignored_on_create", async () => {
		const p = await project();
		const data = await created(p, { state: "firing" });
		expect(data.state).toBe("not_firing");
	});

	it("test_state_ignored_on_update", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await patch(p, idOf(alert), { state: "firing" });
		ok(response, 200);
		expect(response.body.state).toBe("not_firing");
	});

	// --- Defaults ---

	it("test_create_with_minimal_fields", async () => {
		const p = await project();
		const data = await created(p);
		expect(data.enabled).toBe(true);
		expect(data.threshold_operator).toBe("above");
		expect(data.window_minutes).toBe(5);
		expect(data.check_interval_minutes).toBe(5);
		expect(data.evaluation_periods).toBe(1);
		expect(data.datapoints_to_alarm).toBe(1);
		expect(data.cooldown_minutes).toBe(0);
		expect(data.consecutive_failures).toBe(0);
	});

	// --- Partial update preserves existing filters ---

	it("test_partial_update_non_filter_field", async () => {
		const p = await project();
		const alert = await created(p, { severity_levels: ["error"] });
		const response = await patch(p, idOf(alert), { name: "Just rename" });
		ok(response, 200);
		expect(response.body.name).toBe("Just rename");
		expect(response.body.severity_levels).toEqual(["error"]);
	});

	// --- Disable resets state ---

	it("test_disable_resets_firing_state", async () => {
		const p = await project();
		const alert = await created(p);
		update(p, idOf(alert), { state: "firing" });
		const response = await patch(p, idOf(alert), { enabled: false });
		ok(response, 200);
		expect(response.body.state).toBe("not_firing");
		expect(response.body.enabled).toBe(false);
	});

	// --- Edit behavior: recheck and state reset ---

	it("test_threshold_change_resets_state_and_clears_next_check", async () => {
		const p = await project();
		const alert = await created(p);
		update(p, idOf(alert), {
			state: "firing",
			next_check_at: Date.parse("2026-03-19T12:00:00Z"),
		});
		const response = await patch(p, idOf(alert), { threshold_count: 50 });
		ok(response, 200);
		expect(response.body.state).toBe("not_firing");
		expect(response.body.next_check_at).toBeNull();
	});

	it("test_filter_change_resets_state", async () => {
		const p = await project();
		const alert = await created(p);
		update(p, idOf(alert), { state: "firing" });
		const response = await patch(p, idOf(alert), { severity_levels: ["warn"] });
		ok(response, 200);
		expect(response.body.state).toBe("not_firing");
	});

	it("test_window_change_preserves_state_and_clears_next_check", async () => {
		const p = await project();
		const alert = await created(p);
		update(p, idOf(alert), {
			state: "firing",
			next_check_at: Date.parse("2026-03-19T12:00:00Z"),
		});
		const response = await patch(p, idOf(alert), { window_minutes: 10 });
		ok(response, 200);
		expect(response.body.state).toBe("firing");
		expect(response.body.next_check_at).toBeNull();
	});

	it("test_name_change_preserves_state_and_next_check", async () => {
		const p = await project();
		const alert = await created(p);
		update(p, idOf(alert), {
			state: "firing",
			next_check_at: Date.parse("2026-03-19T12:00:00Z"),
		});
		const response = await patch(p, idOf(alert), { name: "Renamed" });
		ok(response, 200);
		expect(response.body.state).toBe("firing");
		expect(response.body.next_check_at).not.toBeNull();
	});

	// --- Snooze ---

	it("test_snooze_sets_snoozed_state", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await patch(p, idOf(alert), { snooze_until: isoformat(p.now() + HOUR) });
		ok(response, 200);
		expect(response.body.state).toBe("snoozed");
		expect(response.body.snooze_until).not.toBeNull();
	});

	it("test_unsnooze_sets_not_firing_state", async () => {
		const p = await project();
		const alert = await created(p);
		update(p, idOf(alert), { state: "snoozed", snooze_until: p.now() + HOUR });
		const response = await patch(p, idOf(alert), { snooze_until: null });
		ok(response, 200);
		expect(response.body.state).toBe("not_firing");
		expect(response.body.snooze_until).toBeNull();
	});

	it("test_snooze_rejects_past_datetime", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await patch(p, idOf(alert), { snooze_until: isoformat(p.now() - HOUR) });
		ok(response, 400);
		expect(response.body.attr).toBe("snooze_until");
	});

	it("test_snooze_with_threshold_change_preserves_snoozed_state", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await patch(p, idOf(alert), {
			snooze_until: isoformat(p.now() + HOUR),
			threshold_count: 100,
		});
		ok(response, 200);
		expect(response.body.state).toBe("snoozed");
		expect(response.body.snooze_until).not.toBeNull();
		expect(response.body.threshold_count).toBe(100);
	});

	it("test_already_snoozed_threshold_change_preserves_snooze", async () => {
		const p = await project();
		const alert = await created(p);
		const snoozed = await patch(p, idOf(alert), { snooze_until: isoformat(p.now() + HOUR) });
		expect(snoozed.body.state).toBe("snoozed");
		const response = await patch(p, idOf(alert), { threshold_count: 200 });
		ok(response, 200);
		expect(response.body.state).toBe("snoozed");
		expect(response.body.snooze_until).not.toBeNull();
		expect(response.body.threshold_count).toBe(200);
	});

	// --- Destinations ---

	it("test_create_slack_destination_creates_one_hog_function_per_event_kind: 501, Slack needing an app", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await p.call("POST", destinationsUrl(idOf(alert)), {
			type: "slack",
			slack_workspace_id: 42,
			slack_channel_id: "C123",
			slack_channel_name: "alerts",
		});
		ok(response, 501);
		expect(response.body.code).toBe("not_implemented");
		expect(await functions(p)).toEqual([]);
	});

	it("test_create_teams_destination_creates_one_hog_function_per_event_kind", async () => {
		const p = await project();
		const alert = await created(p);
		const teamsUrl =
			"https://prod-00.westus.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?api-version=2016-06-01";
		const response = await p.call("POST", destinationsUrl(idOf(alert)), {
			type: "teams",
			webhook_url: teamsUrl,
		});
		ok(response, 201);
		const ids = response.body.hog_function_ids as string[];
		// firing + resolved + broken + errored
		expect(ids).toHaveLength(4);
		for (const fn of (await functions(p)).filter((one) => ids.includes(one.id))) {
			expect(fn.template_id).toBe("template-microsoft-teams");
			const inputs = fn.inputs as Record<string, { value?: unknown }>;
			expect(inputs.webhookUrl?.value).toBe(teamsUrl);
			// Adaptive Card markdown: a bold header. PostHog's ends with a link into its app; plovent has none.
			expect(String(inputs.text?.value)).toMatch(/^\*\*/);
			expect(String(inputs.text?.value)).not.toContain("](");
		}
	});

	it("makes a Discord destination of PostHog's teams_text, one function an event kind (plovent's own)", async () => {
		const p = await project();
		const alert = await created(p);
		const ids = await destination(p, idOf(alert), {
			type: "discord",
			webhook_url: "https://discord.com/api/webhooks/1/secret",
		});
		expect(ids).toHaveLength(4);
		const made = (await functions(p)).filter((one) => ids.includes(one.id));
		expect(made.map((fn) => fn.name).sort()).toEqual([
			"Logs alert — High error rate (auto-disabled) → Discord",
			"Logs alert — High error rate (errored) → Discord",
			"Logs alert — High error rate (firing) → Discord",
			"Logs alert — High error rate (resolved) → Discord",
		]);
		const firing = made.find((fn) => fn.name?.includes("(firing)"));
		const inputs = firing?.inputs as Record<string, { value?: unknown }> | undefined;
		expect(inputs?.content?.value).toBe(
			"**🔴 Log alert '{event.properties.alert_name}' is firing**\n\n**Threshold breached:** {event.properties.result_count} logs in {event.properties.window_minutes}m (threshold: {event.properties.threshold_operator} {event.properties.threshold_count})",
		);
		const groups = await destinationsOf(p, idOf(alert));
		expect(groups).toEqual([
			{
				hog_function_ids: [...ids].sort(),
				enabled: true,
				type: "discord",
				webhook_url: "https://discord.com",
			},
		]);
	});

	it("refuses a chat URL its template would refuse at every send (plovent's own)", async () => {
		const p = await project();
		const alert = await created(p);
		for (const [type, url] of [
			["discord", "https://example.com/api/webhooks/1/a"],
			["teams", "https://example.com/workflows/a"],
		]) {
			const response = await p.call("POST", destinationsUrl(idOf(alert)), {
				type,
				webhook_url: url,
			});
			ok(response, 400);
			expect(response.body.attr).toBe("webhook_url");
		}
	});

	it("makes an email destination only where the Email Service is set up (plovent's own)", async () => {
		const off = await project();
		const alert = await created(off);
		const refused = await off.call("POST", destinationsUrl(idOf(alert)), {
			type: "email",
			email_addresses: ["oncall@example.com"],
		});
		ok(refused, 404);
		expect(refused.body).toMatchObject({ code: "not_configured" });
		expect(String(refused.body.detail)).toContain("EMAIL_FROM");
		expect((await functions(off)).filter((fn) => !fn.deleted)).toEqual([]);

		const on = await project({
			email: {
				from: { email: "alerts@example.com", name: "" },
				send: async () => ({ messageId: "x" }),
			},
		});
		const watched = await created(on);
		const ids = await destination(on, idOf(watched), {
			type: "email",
			email_addresses: ["oncall@example.com", "Lead@example.com", "oncall@example.com"],
		});
		expect(ids).toHaveLength(4);
		const made = (await functions(on)).filter((one) => ids.includes(one.id));
		for (const fn of made) {
			expect(fn.template_id).toBe("template-email");
			expect(fn.delivery_limits).toEqual({ per_day: 100, per_subject: null });
			const value = (fn.inputs as Record<string, { value?: Json }>).email?.value;
			expect(value).toMatchObject({
				to: { email: "oncall@example.com", name: "" },
				cc: "Lead@example.com",
			});
		}
		expect(await destinationsOf(on, idOf(watched))).toEqual([
			{
				hog_function_ids: [...ids].sort(),
				enabled: true,
				type: "email",
				email_addresses: ["lead@example.com", "oncall@example.com"],
			},
		]);
		const again = await on.call("POST", destinationsUrl(idOf(watched)), {
			type: "email",
			email_addresses: ["lead@example.com", "OnCall@example.com"],
		});
		ok(again, 400);
		expect(again.body.detail).toBe("This destination is already configured for this alert.");
	});

	it.each([
		["email_missing_addresses", { type: "email" }, "email_addresses"],
		["email_empty_addresses", { type: "email", email_addresses: [] }, "email_addresses"],
		["email_not_a_list", { type: "email", email_addresses: "a@example.com" }, "email_addresses"],
		[
			"email_template",
			{ type: "email", email_addresses: ["{person.email}"] },
			"email_addresses[0]",
		],
		["discord_missing_url", { type: "discord" }, "webhook_url"],
	])("refuses %s (plovent's own)", async (_name, payload, attr) => {
		const p = await project();
		const alert = await created(p);
		const response = await p.call("POST", destinationsUrl(idOf(alert)), payload);
		ok(response, 400);
		expect(response.body.attr).toBe(attr);
	});

	it("test_create_webhook_destination_creates_one_hog_function_per_event_kind", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await p.call("POST", destinationsUrl(idOf(alert)), {
			type: "webhook",
			webhook_url: "https://example.com/hook",
		});
		ok(response, 201);
		const ids = response.body.hog_function_ids as string[];
		// firing + resolved + broken + errored
		expect(ids).toHaveLength(4);
		const made = (await functions(p)).filter((fn) => ids.includes(fn.id));
		expect(made.map((fn) => (fn.filters.events as unknown as Json[])[0]?.id).sort()).toEqual([
			"$logs_alert_auto_disabled",
			"$logs_alert_errored",
			"$logs_alert_firing",
			"$logs_alert_resolved",
		]);
		for (const fn of made) {
			expect(fn.type).toBe("internal_destination");
			expect(fn.template_id).toBe("template-webhook");
			// A destination with no creator is unattributable.
			expect(fn.created_by).toBe("admin");
			const inputs = fn.inputs as Record<string, { value?: unknown }>;
			expect(inputs.url?.value).toBe("https://example.com/hook");
			const body = inputs.body?.value as Json | undefined;
			expect([
				"logs_alert.firing",
				"logs_alert.resolved",
				"logs_alert.auto_disabled",
				"logs_alert.errored",
			]).toContain(body?.type);
			expect((fn.filters.properties as Json[])[0]).toEqual({
				key: "alert_id",
				value: alert.id,
				operator: "exact",
				type: "event",
			});
		}
	});

	it("test_reading_an_alert_groups_its_destinations_and_strips_webhook_credentials", async () => {
		const p = await project();
		const alert = await created(p);
		const webhookUrl = "https://user:password@example.com:8443/hooks/credential?token=secret";
		const ids = await destination(p, idOf(alert), { type: "webhook", webhook_url: webhookUrl });
		const response = await read(p, idOf(alert));
		ok(response, 200);
		const destinations = response.body.destinations as Json[];
		expect(destinations).toHaveLength(1);
		expect(new Set(destinations[0]?.hog_function_ids as string[])).toEqual(new Set(ids));
		expect(destinations[0]?.type).toBe("webhook");
		// Host and port survive so two webhooks are tellable apart; the secret does not.
		expect(destinations[0]?.webhook_url).toBe("https://example.com:8443");
		const body = JSON.stringify(response.body);
		expect(body).not.toContain("password");
		expect(body).not.toContain("token=secret");
	});

	it("test_reading_an_alert_redacts_a_malformed_stored_webhook_url", async () => {
		const p = await project();
		const alert = await created(p);
		const ids = await destination(p, idOf(alert), {
			type: "webhook",
			webhook_url: "https://example.com/hook",
		});
		const fn = await fnOf(p, ids[0] as string);
		const inputs = structuredClone(fn.inputs) as Record<string, { value?: unknown }>;
		inputs.url = { ...inputs.url, value: "https://[broken/path" };
		await put(p, { ...fn, inputs: inputs as StoredHogFunction["inputs"] });
		const groups = await destinationsOf(p, idOf(alert));
		const group = groups.find((one) =>
			(one.hog_function_ids as string[]).includes(ids[0] as string),
		);
		expect(group?.webhook_url).toBe("<redacted>");
	});

	it("test_listing_alerts_reports_destination_types_without_reading_each_destination", async () => {
		const p = await project();
		const alert = await created(p);
		await destination(p, idOf(alert), { type: "webhook", webhook_url: "https://example.com/hook" });
		const listed = await p.call("GET", BASE);
		ok(listed, 200);
		const row = (listed.body.alerts as Json[]).find((one) => one.id === alert.id) as Json;
		expect(row.destination_types).toEqual(["webhook"]);
		// Reading a destination pulls its stored inputs, so the list must not carry them.
		expect("destinations" in row).toBe(false);
	});

	it("test_a_destination_reports_disabled_when_one_of_its_hog_functions_is_off", async () => {
		const p = await project();
		const alert = await created(p);
		const ids = await destination(p, idOf(alert), {
			type: "webhook",
			webhook_url: "https://example.com/hook",
		});
		expect((await destinationsOf(p, idOf(alert)))[0]?.enabled).toBe(true);
		const fn = await fnOf(p, ids[0] as string);
		await put(p, { ...fn, enabled: false });
		const destinations = await destinationsOf(p, idOf(alert));
		expect(destinations).toHaveLength(1);
		expect(destinations[0]?.enabled).toBe(false);
		expect(new Set(destinations[0]?.hog_function_ids as string[])).toEqual(new Set(ids));
	});

	it.each([
		["slack_missing_workspace", { type: "slack", slack_channel_id: "C1" }],
		["slack_missing_channel", { type: "slack", slack_workspace_id: 1 }],
		["webhook_missing_url", { type: "webhook" }],
		["webhook_invalid_url", { type: "webhook", webhook_url: "not-a-url" }],
		["teams_missing_url", { type: "teams" }],
		["teams_invalid_url", { type: "teams", webhook_url: "not-a-url" }],
	])("test_create_destination_rejects_invalid_payloads: %s", async (_name, payload) => {
		const p = await project();
		const alert = await created(p);
		ok(await p.call("POST", destinationsUrl(idOf(alert)), payload), 400);
	});

	it("test_create_destination_on_other_teams_alert_returns_404", async () => {
		const other = await project({ id: "team-2" });
		const otherAlert = await created(other, { name: "Other" });
		const p = await project();
		const response = await p.call("POST", destinationsUrl(idOf(otherAlert)), {
			type: "webhook",
			webhook_url: "https://example.com/hook",
		});
		ok(response, 404);
	});

	it("test_delete_destination_removes_hog_functions", async () => {
		const p = await project();
		const alert = await created(p);
		const ids = await destination(p, idOf(alert), {
			type: "webhook",
			webhook_url: "https://example.com/hook",
		});
		const response = await p.call("POST", destinationsDeleteUrl(idOf(alert)), {
			hog_function_ids: ids,
		});
		ok(response, 204);
		const kept = (await functions(p)).filter((fn) => ids.includes(fn.id));
		expect(kept.filter((fn) => !fn.deleted)).toHaveLength(0);
		expect(kept.filter((fn) => fn.enabled)).toHaveLength(0);
	});

	it("test_delete_alert_soft_deletes_destination_hog_functions", async () => {
		const p = await project();
		const alert = await created(p);
		const ids = await destination(p, idOf(alert), {
			type: "webhook",
			webhook_url: "https://example.com/hook",
		});
		ok(await p.call("DELETE", `${BASE}/${idOf(alert)}`), 204);
		ok(await read(p, idOf(alert)), 404);
		const kept = (await functions(p)).filter((fn) => ids.includes(fn.id));
		expect(kept.filter((fn) => !fn.deleted)).toHaveLength(0);
		expect(kept.filter((fn) => fn.enabled)).toHaveLength(0);
	});

	it("test_delete_destination_rejects_foreign_hog_function_ids", async () => {
		const p = await project();
		const a = await created(p);
		const b = await created(p, { name: "Another alert" });
		const aIds = await destination(p, idOf(a), {
			type: "webhook",
			webhook_url: "https://example.com/a",
		});
		const bIds = await destination(p, idOf(b), {
			type: "webhook",
			webhook_url: "https://example.com/b",
		});
		const response = await p.call("POST", destinationsDeleteUrl(idOf(b)), {
			hog_function_ids: [aIds[0], bIds[0]],
		});
		ok(response, 400);
		expect(response.body.attr).toBe("hog_function_ids");
		const message = response.body.detail as string;
		expect(message).toContain(aIds[0]);
		expect(message).not.toContain(bIds[0]);
		expect(message).toContain("Refresh the alert and try again.");
	});

	it("test_delete_destination_rejects_more_ids_than_the_request_cap", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await p.call("POST", destinationsDeleteUrl(idOf(alert)), {
			hog_function_ids: Array.from({ length: 101 }, () => crypto.randomUUID()),
		});
		ok(response, 400);
		expect(response.body.attr).toBe("hog_function_ids");
	});

	it("test_delete_destination_removes_only_the_named_destination: two_webhook_urls", async () => {
		const p = await project();
		const alert = await created(p);
		const first = await destination(p, idOf(alert), {
			type: "webhook",
			webhook_url: "https://example.com/a",
		});
		const second = await destination(p, idOf(alert), {
			type: "webhook",
			webhook_url: "https://example.com/b",
		});
		ok(await p.call("POST", destinationsDeleteUrl(idOf(alert)), { hog_function_ids: first }), 204);
		expect(await alive(p, first)).toHaveLength(0);
		expect((await alive(p, second)).filter((fn) => fn.enabled)).toHaveLength(second.length);
		ok(await p.call("POST", destinationsDeleteUrl(idOf(alert)), { hog_function_ids: second }), 204);
		expect(await alive(p, second)).toHaveLength(0);
	});

	it("test_delete_destination_rejects_partial_group", async () => {
		const p = await project();
		const alert = await created(p);
		const ids = await destination(p, idOf(alert), {
			type: "webhook",
			webhook_url: "https://example.com/hook",
		});
		const response = await p.call("POST", destinationsDeleteUrl(idOf(alert)), {
			hog_function_ids: ids.slice(0, -1),
		});
		ok(response, 400);
		expect(response.body.attr).toBe("hog_function_ids");
		expect(response.body.detail as string).toContain(
			"Delete all destinations in this group together.",
		);
		expect((await alive(p, ids)).filter((fn) => fn.enabled)).toHaveLength(ids.length);
	});

	it("test_create_destination_rejects_a_duplicate_of_an_existing_destination: webhook_url", async () => {
		const p = await project();
		const alert = await created(p);
		const payload = { type: "webhook", webhook_url: "https://example.com/hook" };
		const ids = await destination(p, idOf(alert), payload);
		const response = await p.call("POST", destinationsUrl(idOf(alert)), payload);
		ok(response, 400);
		expect(response.body.detail).toBe("This destination is already configured for this alert.");
		expect((await alive(p, ids)).filter((fn) => fn.enabled)).toHaveLength(ids.length);
		// One a logs alert's event: `len(LOGS_ALERT_EVENT_IDS)`.
		expect((await functions(p)).filter((fn) => !fn.deleted)).toHaveLength(4);
	});

	it("test_delete_destination_removes_a_pre_existing_duplicate_pair", async () => {
		const p = await project();
		const alert = await created(p);
		const ids = await destination(p, idOf(alert), {
			type: "webhook",
			webhook_url: "https://example.com/hook",
		});
		const duplicates: string[] = [];
		for (const id of ids) duplicates.push(await cloned(p, await fnOf(p, id)));
		const response = await p.call("POST", destinationsDeleteUrl(idOf(alert)), {
			hog_function_ids: [...ids, ...duplicates],
		});
		ok(response, 204);
		expect(await alive(p, [...ids, ...duplicates])).toHaveLength(0);
	});

	it("test_delete_destination_accepts_a_server_group_larger_than_100_ids", async () => {
		const p = await project();
		const alert = await created(p);
		const ids = await destination(p, idOf(alert), {
			type: "webhook",
			webhook_url: "https://example.com/hook",
		});
		const source = await fnOf(p, ids[0] as string);
		const duplicates: string[] = [];
		for (let i = 0; i < 100; i++) duplicates.push(await cloned(p, source));
		// A function whose settings can no longer be read makes its template one group.
		await put(p, { ...source, inputs: {} });
		const response = await p.call("POST", destinationsDeleteUrl(idOf(alert)), {
			hog_function_ids: [...ids, ...duplicates],
		});
		ok(response, 204);
		expect(await alive(p, [...ids, ...duplicates])).toHaveLength(0);
	});

	it("test_delete_destination_rejects_more_ids_than_any_server_group", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await p.call("POST", destinationsDeleteUrl(idOf(alert)), {
			hog_function_ids: Array.from({ length: 101 }, () => crypto.randomUUID()),
		});
		ok(response, 400);
		expect(JSON.stringify(response.body)).toContain("Too many destination IDs");
	});

	it("test_delete_alert_removes_both_destinations_of_the_same_type", async () => {
		const p = await project();
		const alert = await created(p);
		const first = await destination(p, idOf(alert), {
			type: "webhook",
			webhook_url: "https://example.com/a",
		});
		const second = await destination(p, idOf(alert), {
			type: "webhook",
			webhook_url: "https://example.com/b",
		});
		ok(await p.call("DELETE", `${BASE}/${idOf(alert)}`), 204);
		expect(await alive(p, [...first, ...second])).toHaveLength(0);
	});

	it("test_destination_types_ignores_a_row_carrying_another_products_event", async () => {
		const p = await project();
		const alert = await created(p);
		await destination(p, idOf(alert), { type: "webhook", webhook_url: "https://example.com/hook" });
		// Named for the alert, from an alert destination's template, but hearing another product's event.
		const [first] = await functions(p);
		await put(p, {
			...(first as StoredHogFunction),
			id: uuidT(p.now()),
			name: "Billing alert destination",
			template_id: "template-slack",
			inputs: {},
			filters: {
				events: [{ id: "$billing_alert_firing", type: "events" }],
				properties: [{ key: "alert_id", value: alert.id }],
			} as StoredHogFunction["filters"],
		});
		const response = await read(p, idOf(alert));
		ok(response, 200);
		expect(response.body.destination_types).toEqual(["webhook"]);
	});

	// --- Reset ---

	const resetUrl = (id: string) => `${BASE}/${id}/reset`;

	it("test_reset_broken_alert", async () => {
		const p = await project();
		const alert = await created(p);
		update(p, idOf(alert), {
			state: "broken",
			consecutive_failures: 5,
			next_check_at: p.now() + 10 * MINUTE,
		});
		const response = await p.call("POST", resetUrl(idOf(alert)));
		ok(response, 200);
		expect(response.body.state).toBe("not_firing");
		expect(response.body.consecutive_failures).toBe(0);
		expect(response.body.next_check_at).toBeNull();
	});

	it.each(["not_firing", "firing", "errored", "snoozed", "pending_resolve"] as State[])(
		"test_reset_rejects_non_broken_alert: %s",
		async (state) => {
			const p = await project();
			const alert = await created(p);
			update(p, idOf(alert), { state });
			const response = await p.call("POST", resetUrl(idOf(alert)));
			ok(response, 400);
			expect(JSON.stringify(response.body)).toContain("Only broken alerts can be reset.");
			expect(response.body.attr).toBe("state");
		},
	);

	it("test_reset_other_teams_alert_returns_404", async () => {
		const other = await project({ id: "team-2" });
		const otherAlert = await created(other, { name: "Other team alert" });
		update(other, idOf(otherAlert), { state: "broken", consecutive_failures: 5 });
		const p = await project();
		ok(await p.call("POST", resetUrl(idOf(otherAlert))), 404);
	});

	// --- Control-plane event rows ---

	/** `_assert_single_event_row`. */
	function single(
		p: LogsAlertsProject,
		alertId: string,
		kind: string,
		stateBefore: string,
		stateAfter: string,
	) {
		const rows = events(p, alertId);
		expect(rows.map((row) => [row.kind, row.state_before, row.state_after])).toEqual([
			[kind, stateBefore, stateAfter],
		]);
		expect(rows[0]?.error_message).toBeNull();
		expect(rows[0]?.result_count).toBeNull();
	}

	it("test_reset_writes_reset_event_row", async () => {
		const p = await project();
		const alert = await created(p);
		update(p, idOf(alert), { state: "broken", consecutive_failures: 5 });
		ok(await p.call("POST", resetUrl(idOf(alert))), 200);
		single(p, idOf(alert), "reset", "broken", "not_firing");
	});

	it.each([
		[
			"enable",
			{ enabled: 0, state: "not_firing" },
			() => ({ enabled: true }),
			"enable",
			"not_firing",
			"not_firing",
		],
		[
			"disable",
			{ enabled: 1, state: "not_firing" },
			() => ({ enabled: false }),
			"disable",
			"not_firing",
			"not_firing",
		],
		[
			"snooze",
			{ state: "not_firing" },
			(now: number) => ({ snooze_until: isoformat(now + HOUR) }),
			"snooze",
			"not_firing",
			"snoozed",
		],
		[
			"unsnooze",
			{ state: "snoozed", snooze_until: "+1h" },
			() => ({ snooze_until: null }),
			"unsnooze",
			"snoozed",
			"not_firing",
		],
		[
			"threshold_change",
			{ state: "not_firing", threshold_count: 10 },
			() => ({ threshold_count: 50 }),
			"threshold_change",
			"not_firing",
			"not_firing",
		],
	] as Array<
		[string, Record<string, string | number>, (now: number) => Json, string, State, State]
	>)(
		"test_update_writes_control_plane_event_row: %s",
		async (_name, initial, payload, kind, before, after) => {
			const p = await project();
			const alert = await created(p);
			update(p, idOf(alert), {
				...initial,
				...(initial.snooze_until === "+1h" ? { snooze_until: p.now() + HOUR } : {}),
			});
			ok(await patch(p, idOf(alert), payload(p.now())), 200);
			single(p, idOf(alert), kind, before, after);
		},
	);

	it("test_update_without_control_plane_change_does_not_write_event_row", async () => {
		const p = await project();
		const alert = await created(p);
		ok(await patch(p, idOf(alert), { name: "Renamed" }), 200);
		expect(events(p, idOf(alert))).toEqual([]);
	});

	// --- Event history ---

	const eventsUrl = (id: string, query = "") => `${BASE}/${id}/events${query}`;
	const eventIds = (answer: Answer) => (answer.body.events as Json[]).map((row) => row.id);

	it("test_events_returns_rows_newest_first", async () => {
		const p = await project();
		const alert = await created(p);
		const older = event(p, idOf(alert), {
			created_at: p.now(),
			state_before: "firing",
			state_after: "not_firing",
		});
		const newer = event(p, idOf(alert), {
			created_at: p.now() + 1,
			threshold_breached: true,
			state_before: "not_firing",
			state_after: "firing",
		});
		const response = await p.call("GET", eventsUrl(idOf(alert)));
		ok(response, 200);
		const ids = eventIds(response);
		expect(ids.indexOf(newer)).toBeLessThan(ids.indexOf(older));
		expect(response.body.has_more).toBe(false);
	});

	it("test_events_filters_out_quiet_check_rows", async () => {
		// Quiet check rows (no state change, no error) carry nothing worth reading.
		const p = await project();
		const alert = await created(p);
		const at = p.now();
		event(p, idOf(alert), { created_at: at });
		event(p, idOf(alert), {
			created_at: at + 1,
			threshold_breached: true,
			state_before: "firing",
			state_after: "firing",
		});
		const transition = event(p, idOf(alert), {
			created_at: at + 2,
			threshold_breached: true,
			state_before: "not_firing",
			state_after: "firing",
		});
		const errored = event(p, idOf(alert), { created_at: at + 3, error_message: "CH timeout" });
		const response = await p.call("GET", eventsUrl(idOf(alert)));
		ok(response, 200);
		expect(new Set(eventIds(response))).toEqual(new Set([transition, errored]));
	});

	it.each(KINDS)("test_events_filter_by_kind: %s", async (kind) => {
		const p = await project();
		const alert = await created(p);
		// A check row must change state to outlive the quiet filter; the others never are filtered.
		const [before, after] =
			kind === "check" ? ["not_firing", "firing"] : ["not_firing", "not_firing"];
		const kept = event(p, idOf(alert), {
			kind,
			created_at: p.now(),
			state_before: before,
			state_after: after,
		});
		const other = KINDS.find((one) => one !== kind) as string;
		event(p, idOf(alert), {
			kind: other,
			created_at: p.now() + 1,
			state_before: "firing",
			state_after: "not_firing",
		});
		const response = await p.call("GET", eventsUrl(idOf(alert), `?kind=${kind}`));
		ok(response, 200);
		expect(eventIds(response)).toEqual([kept]);
	});

	it("test_events_rejects_unknown_kind", async () => {
		const p = await project();
		const alert = await created(p);
		const response = await p.call("GET", eventsUrl(idOf(alert), "?kind=not_a_real_kind"));
		ok(response, 400);
		expect(response.body.attr).toBe("kind");
		expect(response.body.detail).toBe(
			"Must be one of ['broken_config', 'check', 'disable', 'enable', 'reset', 'snooze', 'threshold_change', 'unsnooze'].",
		);
	});

	it("test_events_scoped_to_alert_team", async () => {
		const other = await project({ id: "team-2" });
		const otherAlert = await created(other, { name: "Other team alert" });
		const p = await project();
		ok(await p.call("GET", eventsUrl(idOf(otherAlert))), 404);
	});

	it("events pages, newest first, and says when there are more (plovent's own)", async () => {
		const p = await project();
		const alert = await created(p);
		const at = p.now();
		const ids = Array.from({ length: 3 }, (_, i) =>
			event(p, idOf(alert), { created_at: at + i, error_message: `failure ${i}` }),
		);
		const first = await p.call("GET", eventsUrl(idOf(alert), "?limit=2"));
		ok(first, 200);
		expect([eventIds(first), first.body.has_more]).toEqual([[ids[2], ids[1]], true]);
		const second = await p.call("GET", eventsUrl(idOf(alert), "?limit=2&offset=2"));
		expect([eventIds(second), second.body.has_more]).toEqual([[ids[0]], false]);
	});

	// --- State timeline ---

	const FROZEN = "2025-12-16T10:30:00Z";
	const timelineOf = async (p: LogsAlertsProject, id: string) =>
		(await read(p, id)).body.state_timeline as Array<{
			start: string;
			end: string;
			state: string;
			enabled: boolean;
		}>;

	it("test_state_timeline_single_interval_for_empty_alert", async () => {
		const p = await project({ at: FROZEN });
		const alert = await created(p);
		p.travel(FROZEN);
		const timeline = await timelineOf(p, idOf(alert));
		expect(timeline).toHaveLength(1);
		expect([timeline[0]?.state, timeline[0]?.enabled]).toEqual(["not_firing", true]);
		// 24h span, ending at "now".
		expect(Date.parse(timeline[0]?.end as string) - Date.parse(timeline[0]?.start as string)).toBe(
			24 * HOUR,
		);
		expect(Date.parse(timeline[0]?.end as string)).toBe(Date.parse(FROZEN));
	});

	it("test_state_timeline_splits_on_state_transitions", async () => {
		const p = await project({ at: FROZEN });
		const alert = await created(p);
		p.travel(FROZEN);
		event(p, idOf(alert), {
			created_at: Date.parse("2025-12-16T07:15:00Z"),
			threshold_breached: true,
			state_before: "not_firing",
			state_after: "firing",
		});
		event(p, idOf(alert), {
			created_at: Date.parse("2025-12-16T08:30:00Z"),
			state_before: "firing",
			state_after: "not_firing",
		});
		const timeline = await timelineOf(p, idOf(alert));
		expect(timeline.map((interval) => interval.state)).toEqual([
			"not_firing",
			"firing",
			"not_firing",
		]);
		expect(timeline.every((interval) => interval.enabled)).toBe(true);
		expect(Date.parse(timeline[0]?.end as string)).toBe(Date.parse("2025-12-16T07:15:00Z"));
		expect(Date.parse(timeline[1]?.end as string)).toBe(Date.parse("2025-12-16T08:30:00Z"));
	});

	it("test_state_timeline_collapses_same_state_checks", async () => {
		const p = await project({ at: FROZEN });
		const alert = await created(p);
		p.travel(FROZEN);
		for (const hour of [7, 8, 9]) {
			event(p, idOf(alert), { created_at: Date.UTC(2025, 11, 16, hour) });
		}
		const timeline = await timelineOf(p, idOf(alert));
		expect(timeline).toHaveLength(1);
		expect([timeline[0]?.state, timeline[0]?.enabled]).toEqual(["not_firing", true]);
	});

	it("test_state_timeline_tracks_enable_disable_toggles", async () => {
		const p = await project({ at: FROZEN });
		const alert = await created(p);
		p.travel(FROZEN);
		event(p, idOf(alert), { kind: "disable", created_at: Date.parse("2025-12-16T08:00:00Z") });
		event(p, idOf(alert), { kind: "enable", created_at: Date.parse("2025-12-16T09:30:00Z") });
		const timeline = await timelineOf(p, idOf(alert));
		// Seeded from the first toggle in the window, a disable: enabled before it.
		expect(timeline.map((interval) => interval.enabled)).toEqual([true, false, true]);
		expect(timeline.every((interval) => interval.state === "not_firing")).toBe(true);
	});

	it("test_state_timeline_seeds_enabled_from_pre_window_toggle", async () => {
		const p = await project({ at: FROZEN });
		const alert = await created(p);
		p.travel(FROZEN);
		// A disable 30 hours ago, and no toggle in the window.
		event(p, idOf(alert), { kind: "disable", created_at: Date.parse("2025-12-15T04:00:00Z") });
		const timeline = await timelineOf(p, idOf(alert));
		expect(timeline).toHaveLength(1);
		expect(timeline[0]?.enabled).toBe(false);
	});

	it("test_state_timeline_excludes_events_older_than_24h", async () => {
		const p = await project({ at: FROZEN });
		const alert = await created(p);
		p.travel(FROZEN);
		event(p, idOf(alert), {
			created_at: Date.parse("2025-12-15T04:00:00Z"),
			threshold_breached: true,
			state_before: "not_firing",
			state_after: "firing",
		});
		const timeline = await timelineOf(p, idOf(alert));
		// No event in the window: the alert's own state.
		expect(timeline).toHaveLength(1);
		expect(timeline[0]?.state).toBe("not_firing");
	});

	// --- Simulate's refusals (its replays are in `logs-alerts-simulate.node.test.ts`) ---

	const simulation = (overrides: Json = {}): Json => ({
		severity_levels: ["error"],
		threshold_count: 100,
		threshold_operator: "above",
		window_minutes: 5,
		from: "-24h",
		...overrides,
	});

	it("test_simulate_rejects_empty_filters", async () => {
		const p = await project();
		const response = await p.call("POST", `${BASE}/simulate`, simulation({ severity_levels: [] }));
		ok(response, 400);
		expect(response.body.attr).toBe("filters");
	});

	it("test_simulate_rejects_invalid_window", async () => {
		const p = await project();
		const response = await p.call("POST", `${BASE}/simulate`, simulation({ window_minutes: 7 }));
		ok(response, 400);
		expect(response.body.attr).toBe("window_minutes");
	});

	it("test_simulate_rejects_n_greater_than_m", async () => {
		const p = await project();
		const response = await p.call(
			"POST",
			`${BASE}/simulate`,
			simulation({ evaluation_periods: 2, datapoints_to_alarm: 3 }),
		);
		ok(response, 400);
		expect([response.body.attr, response.body.detail]).toEqual([
			"datapoints_to_alarm",
			"Cannot exceed evaluation_periods.",
		]);
	});

	it("simulate refuses a cadence over its window, and `from` over 30 days back (plovent's own: PostHog's serializer)", async () => {
		const p = await project();
		const cadence = await p.call(
			"POST",
			`${BASE}/simulate`,
			simulation({ window_minutes: 5, check_interval_minutes: 10 }),
		);
		ok(cadence, 400);
		expect([cadence.body.attr, cadence.body.detail]).toEqual([
			"check_interval_minutes",
			"Cannot exceed window_minutes.",
		]);
		const back = await p.call("POST", `${BASE}/simulate`, simulation({ from: "-31d" }));
		ok(back, 400);
		expect([back.body.attr, back.body.detail]).toEqual([
			"from",
			"from cannot be more than 30 days in the past.",
		]);
		const buckets = await p.call(
			"POST",
			`${BASE}/simulate`,
			simulation({ from: "-30d", window_minutes: 5, check_interval_minutes: 1 }),
		);
		ok(buckets, 400);
		expect(buckets.body.detail).toBe(
			"Simulation would produce 43201 buckets (max 15000). Use a shorter date range or larger window.",
		);
	});
});

describe("test_alerts_api.py: TestLogsAlertAPIPersonalAPIKeyScopes", () => {
	const unknown = () => crypto.randomUUID();

	it.each([
		["logs_read", ["logs:read"]],
		["logs_write", ["logs:write"]],
	])("test_events_action_allowed: %s", async (_name, scopes) => {
		const p = await project();
		const token = await p.issue(scopes);
		ok(await p.call("GET", `${BASE}/${unknown()}/events`, undefined, token), 404);
	});

	it("test_events_action_rejected_without_logs_scope: unrelated_scope", async () => {
		const p = await project();
		const token = await p.issue(["insight:read"]);
		ok(await p.call("GET", `${BASE}/${unknown()}/events`, undefined, token), 403);
	});

	it.each([
		["logs_read", ["logs:read"]],
		["logs_write", ["logs:write"]],
	])("test_simulate_action_allowed: %s", async (_name, scopes) => {
		const p = await project();
		const token = await p.issue(scopes);
		ok(await p.call("POST", `${BASE}/simulate`, {}, token), 400);
	});

	it("test_simulate_action_rejected_without_logs_scope: unrelated_scope", async () => {
		const p = await project();
		const token = await p.issue(["insight:read"]);
		ok(await p.call("POST", `${BASE}/simulate`, {}, token), 403);
	});

	it("test_create_destination_allowed_with_logs_write_scope", async () => {
		const p = await project();
		// plovent's needs `hog_function:write` too, as an insight alert's does: the URL or the
		// address is the caller's to choose (since 2026-10-21).
		const alone = await p.issue(["logs:write"]);
		const refused = await p.call(
			"POST",
			destinationsUrl(unknown()),
			{ type: "webhook", webhook_url: "https://example.com/hook" },
			alone,
		);
		ok(refused, 403);
		expect(refused.body).toMatchObject({ extra: { scope: "hog_function:write" } });
		const token = await p.issue(["logs:write", "hog_function:write"], true);
		const response = await p.call(
			"POST",
			destinationsUrl(unknown()),
			{ type: "webhook", webhook_url: "https://example.com/hook" },
			token,
		);
		ok(response, 404);
	});

	it("asks a person for a limited credential's destination, made as theirs once approved (plovent's own)", async () => {
		const p = await project();
		const alert = await created(p);
		const scopes = ["logs:write", "hog_function:write"];
		const agent = await p.issue(scopes);
		const asked = await p.call(
			"POST",
			destinationsUrl(idOf(alert)),
			{ type: "webhook", webhook_url: "https://hooks.example/logs" },
			agent,
		);
		ok(asked, 202);
		expect(asked.body).toMatchObject({
			request: { scope: "Destination", operation: "createLogsAlertDestination" },
			refused: { code: "agent_destination_review" },
		});
		expect(await functions(p)).toEqual([]);
		const person = await p.issue(scopes, true);
		ok(await p.call("POST", "/v0/approvals/1/approve", {}, person), 200);
		expect((await functions(p)).length).toBeGreaterThan(0);
	});

	it("is approved with `hog_function:write` alone, its call granted `logs:write`; never by an agent (plovent's own)", async () => {
		const p = await project();
		const alert = await created(p);
		const agent = await p.issue(["logs:write", "hog_function:write"]);
		const asked = await p.call(
			"POST",
			destinationsUrl(idOf(alert)),
			{ type: "webhook", webhook_url: "https://hooks.example/logs" },
			agent,
		);
		ok(asked, 202);
		// What approving needs: the destination's scope, never logs' own, which OAuth offers no one.
		expect(asked.body).toMatchObject({ request: { needs: ["hog_function:write"] } });
		// An agent never approves, its own request or another's, whatever it holds.
		const refused = await p.call("POST", "/v0/approvals/1/approve", {}, agent);
		ok(refused, 403);
		expect(refused.body).toMatchObject({ code: "agent_cannot_approve" });
		// A person without `hog_function:write` is refused, and the request waits for one with it.
		const reader = await p.issue(["logs:write", "activity_log:read"], true);
		const lacking = await p.call("POST", "/v0/approvals/1/approve", {}, reader);
		ok(lacking, 403);
		expect(lacking.body).toMatchObject({ extra: { scope: "hog_function:write" } });
		expect((await p.call("GET", "/v0/approvals/1")).body).toMatchObject({ status: "pending" });
		const person = await p.issue(["hog_function:write"], true);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		ok(approved, 200);
		expect(approved.body).toMatchObject({ applied: true, request: { status: "applied" } });
		// Exactly the destination asked for.
		expect(JSON.stringify(await functions(p))).toContain("https://hooks.example/logs");
		// The grant was the call's alone: the person still changes nothing else of logs.
		ok(
			await p.call("POST", destinationsDeleteUrl(idOf(alert)), { hog_function_ids: [] }, person),
			403,
		);
	});

	it.each([
		["read_scope_cannot_satisfy_write", ["logs:read"]],
		["unrelated_scope", ["insight:read"]],
	])("test_create_destination_rejected_without_logs_write_scope: %s", async (_name, scopes) => {
		const p = await project();
		const token = await p.issue(scopes);
		ok(await p.call("POST", destinationsUrl(unknown()), {}, token), 403);
	});

	it("test_delete_destination_allowed_with_logs_write_scope", async () => {
		const p = await project();
		const token = await p.issue(["logs:write"]);
		const response = await p.call(
			"POST",
			destinationsDeleteUrl(unknown()),
			{ hog_function_ids: [unknown()] },
			token,
		);
		ok(response, 404);
	});

	it.each([
		["read_scope_cannot_satisfy_write", ["logs:read"]],
		["unrelated_scope", ["insight:read"]],
	])("test_delete_destination_rejected_without_logs_write_scope: %s", async (_name, scopes) => {
		const p = await project();
		const token = await p.issue(scopes);
		ok(await p.call("POST", destinationsDeleteUrl(unknown()), {}, token), 403);
	});

	it("test_reset_allowed_with_logs_write_scope", async () => {
		const p = await project();
		const token = await p.issue(["logs:write"]);
		ok(await p.call("POST", `${BASE}/${unknown()}/reset`, {}, token), 404);
	});

	it.each([
		["read_scope_cannot_satisfy_write", ["logs:read"]],
		["unrelated_scope", ["insight:read"]],
	])("test_reset_rejected_without_logs_write_scope: %s", async (_name, scopes) => {
		const p = await project();
		const token = await p.issue(scopes);
		ok(await p.call("POST", `${BASE}/${unknown()}/reset`, {}, token), 403);
	});

	it("reads and writes need `logs:read` and `logs:write` (plovent's own)", async () => {
		const p = await project();
		const alert = await created(p);
		const reader = await p.issue(["logs:read"]);
		ok(await p.call("GET", BASE, undefined, reader), 200);
		ok(await p.call("GET", `${BASE}/${idOf(alert)}`, undefined, reader), 200);
		ok(await p.call("POST", BASE, valid(), reader), 403);
		ok(await p.call("PATCH", `${BASE}/${idOf(alert)}`, { name: "x" }, reader), 403);
		ok(await p.call("DELETE", `${BASE}/${idOf(alert)}`, undefined, reader), 403);
		const unrelated = await p.issue(["insight:read"]);
		ok(await p.call("GET", BASE, undefined, unrelated), 403);
	});
});

describe("logs alerts: what plovent adds", () => {
	/** The logs table's files as their manifests would say, for pricing a check. */
	const FILES = {
		snapshot_id: "1",
		files: [
			{
				content: 0 as const,
				file_size: 50_000_000,
				record_count: 1_000_000,
				ingest: {
					min: Date.parse("2026-01-01T00:00:00Z"),
					max: Date.parse("2026-12-31T00:00:00Z"),
				},
				happened: {
					min: Date.parse("2026-01-01T00:00:00Z"),
					max: Date.parse("2026-12-31T00:00:00Z"),
				},
				columns: {
					project_id: 1_000_000,
					timestamp: 4_000_000,
					__ingest_ts: 1_000_000,
					severity_text: 1_000_000,
					service_name: 1_000_000,
					body: 30_000_000,
					attributes: 10_000_000,
				},
			},
		],
	};

	it("a write answers what one check would read and cost, and a day of them; a read does not", async () => {
		const p = await project({ tableFiles: async () => FILES });
		const alert = await created(p);
		const estimate = alert.estimate as Json;
		expect(estimate.bytes).toBeGreaterThan(0);
		expect(estimate.checks_per_day).toBe(288);
		expect(estimate.cost_usd_per_day as number).toBeCloseTo(
			288 * (estimate.cost_usd as number),
			12,
		);
		const changed = await patch(p, idOf(alert), { name: "Renamed" });
		ok(changed, 200);
		expect((changed.body.estimate as Json).bytes).toBe(estimate.bytes);
		expect("estimate" in (await read(p, idOf(alert))).body).toBe(false);
	});

	it("an enabled alert one check of which would read more than LOGS_ALERT_MAX_BYTES is refused", async () => {
		const p = await project({ tableFiles: async () => FILES, env: { LOGS_ALERT_MAX_BYTES: 1000 } });
		const refused = await p.call("POST", BASE, valid());
		ok(refused, 422);
		expect(refused.body.code).toBe("over_budget");
		// A draft is not checked, so it is kept, priced.
		const draft = await p.call("POST", BASE, valid({ enabled: false }));
		ok(draft, 201);
		expect((draft.body.estimate as Json).bytes).toBeGreaterThan(1000);
	});

	it("without manifests a write is not priced: `estimate` is null", async () => {
		const p = await project();
		const alert = await created(p);
		expect(alert.estimate).toBeNull();
	});

	it("an alert's events are deleted with it", async () => {
		const p = await project();
		const alert = await created(p);
		event(p, idOf(alert), { error_message: "boom" });
		ok(await p.call("DELETE", `${BASE}/${idOf(alert)}`), 204);
		expect(events(p, idOf(alert))).toEqual([]);
	});

	it("one alert's unreadable quiet hours leave it out of a tick, and the rest in", async () => {
		const p = await project();
		const good = await created(p, { name: "good" });
		const bad = await created(p, { name: "bad" });
		// Written past the API, which never keeps quiet hours it cannot read.
		update(p, idOf(bad), {
			schedule_restriction: JSON.stringify({ blocked_windows: [{ start: "25:99", end: "07:00" }] }),
		});
		const steps = await p.tick();
		expect(steps).toEqual(["prepare", "evaluate", "notify", "record"]);
		const rowOf = (id: string) =>
			p.sql
				.exec<{
					last_checked_at: number | null;
					next_check_at: number | null;
					in_flight: string | null;
				}>("SELECT last_checked_at, next_check_at, in_flight FROM logs_alerts WHERE id = ?", id)
				.toArray()[0];
		expect(rowOf(idOf(good))?.last_checked_at).toBe(p.now());
		// Left out of this tick, and due the next, so the alarm does not wake for it at once.
		expect(rowOf(idOf(bad))).toEqual({
			last_checked_at: null,
			next_check_at: p.now() + 5 * MINUTE,
			in_flight: null,
		});
	});

	it("`GET /v0` says logs alerts are served", async () => {
		const p = await project();
		const answer = await p.call("GET", "/v0");
		expect((answer.body.features as Json).logs_alerts).toBe(true);
	});
});
