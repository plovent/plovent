/**
 * Subscriptions through the API (API.md §5.40), over a real `LibraryDO`.
 *
 * PostHog's cases, ported: from
 * `products/product_analytics/backend/tests/api/test_insight.py` at
 * `019dfc5109`, an insight's soft delete taking its subscriptions — paused
 * and deleted ones too — and their history, and leaving another's
 * (`test_soft_delete_causes_404`), and its restore bringing none back
 * (`test_soft_delete_can_be_reversed_by_patch`); and from
 * `posthog/models/test/test_subscription_model.py`, what a subscription
 * sends, read as this API reads it: both an insight and a dashboard, neither,
 * and a prompt refused (`test_derive_resource_type`,
 * `test_resource_type_raises_without_relation`,
 * `test_resource_type_derived_from_relation`). PostHog's viewset and its
 * tests are proprietary and not read; what it takes is its generated
 * clients'.
 *
 * And Plovent's own: its routes and their refusals, scopes, `features`, test
 * deliveries and the deliveries a write sends, the token's hour, the
 * project's zone, who listens, and one delivery end to end: started by the
 * alarm, its dashboard's questions asked of DuckDB with the dashboard's
 * filters and each tile's, as the dashboard's answers lay them, and heard by
 * a webhook made through `/v0/hog_functions`.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	type Json,
	subscriptionsProject,
	type SubscriptionsProject,
} from "./subscriptions.fixture.ts";

/** A project's two databases: its library object's and its destinations' object's. */
const fresh = () => ({ library: nodeSql(), destinations: nodeSql() });

// An SQL insight is read by `POST /v0/sql`'s parser when it is saved.
useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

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

const PAGEVIEWS = { kind: "trend", series: [{ event: "$pageview" }] };

async function insight(p: SubscriptionsProject, name = "Pageviews", question: Json = PAGEVIEWS) {
	const made = await p.call("POST", "/v0/insights", { name, question });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body as Json & { id: number; short_id: string };
}

/** A daily subscription at 09:00 UTC on an insight, made without a test delivery unless said. */
const daily = (insightId: number | string, fields: Json = {}) => ({
	insight: insightId,
	frequency: "daily",
	interval: 1,
	start_date: "2026-10-01T09:00:00Z",
	send_test_now: false,
	...fields,
});

async function subscribe(p: SubscriptionsProject, body: Json, token?: string) {
	const made = await p.call("POST", "/v0/subscriptions", body, token);
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body as Json & { id: number };
}

describe("test_insight (subscriptions with their insight)", () => {
	it("test_soft_delete_causes_404: an insight's soft delete takes its subscriptions, deleted ones too, and their history; another's stays", async () => {
		const p = await subscriptionsProject(fresh());
		const doomed = await insight(p, "to be deleted");
		const other = await insight(p, "other");
		const subscription = await subscribe(p, daily(doomed.id));
		const unrelated = await subscribe(p, daily(other.id));
		const deleted = await subscribe(p, daily(doomed.id));
		await p.call("PATCH", `/v0/subscriptions/${deleted.id}`, { deleted: true });
		// A delivery of it, recorded.
		await p.webhook();
		expect(
			(await p.call("POST", `/v0/subscriptions/${subscription.id}/test-delivery`)).status,
		).toBe(202);
		await p.deliver();
		expect(p.work.subscriptions.deliveries(subscription.id, { limit: 10 }).deliveries).toHaveLength(
			1,
		);

		const update = await p.call("PATCH", `/v0/insights/${doomed.id}`, { deleted: true });
		expect(update.status).toBe(200);
		expect((await p.call("GET", `/v0/insights/${doomed.id}`)).status).toBe(404);
		expect(p.work.subscriptions.row(subscription.id)).toBeNull();
		expect(p.work.subscriptions.row(deleted.id)).toBeNull();
		expect(p.work.subscriptions.deliveries(subscription.id, { limit: 10 }).deliveries).toHaveLength(
			0,
		);
		expect((await p.call("GET", `/v0/subscriptions/${unrelated.id}`)).body.deleted).toBe(false);
	});

	it("test_soft_delete_can_be_reversed_by_patch: the insight comes back, its subscriptions do not", async () => {
		const p = await subscriptionsProject(fresh());
		const made = await insight(p, "an insight");
		const subscription = await subscribe(p, daily(made.id));
		await p.call("PATCH", `/v0/insights/${made.id}`, { deleted: true, name: "an insight" });
		expect((await p.call("GET", `/v0/insights/${made.id}`)).status).toBe(404);
		const restored = await p.call("PATCH", `/v0/insights/${made.id}`, {
			deleted: false,
			name: "an insight",
		});
		expect(restored.status).toBe(200);
		expect((await p.call("GET", `/v0/insights/${made.id}`)).status).toBe(200);
		expect((await p.call("GET", `/v0/subscriptions/${subscription.id}`)).status).toBe(404);
	});

	it("soft-deletes the destinations naming only subscriptions its insight took, keeping others' (Plovent's, as an alert's)", async () => {
		const p = await subscriptionsProject(fresh());
		const doomed = await insight(p, "to be deleted");
		const other = await insight(p, "other");
		const gone = await subscribe(p, daily(doomed.id));
		const kept = await subscribe(p, daily(other.id));
		const its = await p.webhook([
			{ key: "subscription_id", value: gone.id, operator: "exact", type: "event" },
		]);
		const theirs = await p.webhook([
			{ key: "subscription_id", value: kept.id, operator: "exact", type: "event" },
		]);
		const every = await p.webhook();
		await p.call("PATCH", `/v0/insights/${doomed.id}`, { deleted: true });
		const state = async (id: string) => (await p.flags.getHogFunction(id)) as unknown as Json;
		expect(await state(its)).toMatchObject({ deleted: true, enabled: false });
		expect(await state(theirs)).toMatchObject({ deleted: false });
		expect(await state(every)).toMatchObject({ deleted: false });
	});
});

describe("test_derive_resource_type (as this API reads a subscription's source)", () => {
	it("insight_takes_precedence: both an insight and a dashboard are refused, where PostHog takes the insight", async () => {
		const p = await subscriptionsProject(fresh());
		const made = await insight(p);
		const dashboard = (await p.call("POST", "/v0/dashboards", { name: "d" })).body.id;
		const refused = await p.call(
			"POST",
			"/v0/subscriptions",
			daily(made.id, { dashboard, dashboard_export_insights: [made.id] }),
		);
		expect(refused.status).toBe(400);
		expect(refused.body.detail).toContain("not both");
	});

	it("test_resource_type_raises_without_relation: neither is refused", async () => {
		const p = await subscriptionsProject(fresh());
		const { insight: _none, ...body } = daily(1);
		const refused = await p.call("POST", "/v0/subscriptions", body);
		expect(refused).toMatchObject({
			status: 400,
			body: { code: "missing_field", attr: "insight" },
		});
	});

	it("prompt_no_relation: a prompt, an AI report, is refused: not built", async () => {
		const p = await subscriptionsProject(fresh());
		const { insight: _none, ...body } = daily(1);
		const refused = await p.call("POST", "/v0/subscriptions", {
			...body,
			prompt: "Summarize signups",
		});
		expect(refused).toMatchObject({ status: 400, body: { code: "unknown_field", attr: "prompt" } });
	});
});

// ---------------------------------------------------------------------------
// Plovent's own.

describe("subscriptions' routes (Plovent's own)", () => {
	it("makes, reads, lists, changes, pauses, deletes and restores one, in PostHog's fields", async () => {
		const p = await subscriptionsProject(fresh());
		const made = await insight(p, "Pageviews");
		const subscription = await subscribe(
			p,
			daily(made.short_id, { frequency: "weekly", byweekday: ["monday", "friday"] }),
		);
		expect(subscription).toEqual({
			id: subscription.id,
			resource_type: "insight",
			dashboard: null,
			insight: made.id,
			insight_short_id: made.short_id,
			resource_name: "Pageviews",
			dashboard_export_insights: [],
			frequency: "weekly",
			interval: 1,
			byweekday: ["monday", "friday"],
			bysetpos: null,
			count: null,
			start_date: "2026-10-01T09:00:00Z",
			until_date: null,
			created_at: "2026-10-05T08:00:00Z",
			created_by: "admin",
			deleted: false,
			enabled: true,
			title: null,
			summary: "sent every week on Monday and Friday",
			// Monday the 5th at 09:00, more than 15 minutes from now.
			next_delivery_date: "2026-10-05T09:00:00Z",
		});
		const id = subscription.id;
		expect((await p.call("GET", `/v0/subscriptions/${id}`)).body).toEqual(subscription);
		// A title leaves the date; the schedule moves it.
		const titled = await p.call("PATCH", `/v0/subscriptions/${id}`, { title: "Weekly" });
		expect(titled.body).toMatchObject({
			title: "Weekly",
			next_delivery_date: "2026-10-05T09:00:00Z",
		});
		const moved = await p.call("PATCH", `/v0/subscriptions/${id}`, { byweekday: ["friday"] });
		expect(moved.body).toMatchObject({
			summary: "sent every week on Friday",
			next_delivery_date: "2026-10-09T09:00:00Z",
		});
		expect(
			(await p.call("PATCH", `/v0/subscriptions/${id}`, { enabled: false })).body.enabled,
		).toBe(false);
		// DELETE is PostHog's 405: soft delete is a PATCH.
		expect((await p.call("DELETE", `/v0/subscriptions/${id}`)).status).toBe(405);
		expect((await p.call("PATCH", `/v0/subscriptions/${id}`, { deleted: true })).status).toBe(200);
		expect((await p.call("GET", `/v0/subscriptions/${id}`)).status).toBe(404);
		expect((await p.call("PATCH", `/v0/subscriptions/${id}`, { title: "x" })).status).toBe(404);
		const restored = await p.call("PATCH", `/v0/subscriptions/${id}`, { deleted: false });
		expect(restored.body).toMatchObject({ deleted: false, title: "Weekly" });
	});

	it("lists them newest first, by insight, dashboard, tiles, kind, maker and search, a page at a time", async () => {
		const p = await subscriptionsProject(fresh());
		const pageviews = await insight(p, "Pageviews");
		const signups = await insight(p, "Signups");
		const dashboard = (await p.call("POST", "/v0/dashboards", { name: "Growth board" })).body
			.id as number;
		await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
			insight: signups.id,
		});
		const one = await subscribe(p, daily(pageviews.id, { title: "Morning numbers" }));
		p.later();
		const two = await subscribe(p, daily(signups.id));
		p.later();
		const three = await subscribe(p, {
			...daily(pageviews.id),
			insight: undefined,
			dashboard,
			dashboard_export_insights: [signups.id],
		});
		const ids = async (query = "") =>
			((await p.call("GET", `/v0/subscriptions${query}`)).body.subscriptions as Json[]).map(
				(one) => one.id,
			);
		expect(await ids()).toEqual([three.id, two.id, one.id]);
		expect(await ids(`?insight=${pageviews.id}`)).toEqual([one.id]);
		expect(await ids(`?insights=${pageviews.id},${signups.id}`)).toEqual([two.id, one.id]);
		expect(await ids(`?dashboard=${dashboard}`)).toEqual([three.id]);
		expect(await ids(`?dashboard_tiles=${dashboard}`)).toEqual([two.id]);
		expect(await ids("?resource_type=dashboard")).toEqual([three.id]);
		expect(await ids("?created_by=admin")).toEqual([three.id, two.id, one.id]);
		expect(await ids("?search=morning")).toEqual([one.id]);
		expect(await ids("?search=growth")).toEqual([three.id]);
		expect(await ids("?search=signups")).toEqual([two.id]);
		const page = await p.call("GET", "/v0/subscriptions?limit=2&offset=1");
		expect(page.body.has_more).toBe(false);
		expect((page.body.subscriptions as Json[]).map((one) => one.id)).toEqual([two.id, one.id]);
		const refused = await p.call("GET", "/v0/subscriptions?target_type=email");
		expect(refused).toMatchObject({ status: 400, body: { attr: "target_type" } });
		expect((await p.call("GET", "/v0/subscriptions?ordering=title")).status).toBe(400);
	});

	it.each([
		["target_type", { target_type: "email" }, "internal destinations"],
		["target_value", { target_value: "a@b.c" }, "internal destinations"],
		["integration_id", { integration_id: 3 }, "internal destinations"],
		["invite_message", { invite_message: "hi" }, "internal destinations"],
		["summary_enabled", { summary_enabled: true }, "not built"],
		["delivery_config", { delivery_config: {} }, "not built"],
		["colour", { colour: "red" }, "does not take"],
	])("refuses `%s`, naming it", async (attr, extra, detail) => {
		const p = await subscriptionsProject(fresh());
		const made = await insight(p);
		const refused = await p.call("POST", "/v0/subscriptions", { ...daily(made.id), ...extra });
		expect(refused).toMatchObject({ status: 400, body: { attr, code: "unknown_field" } });
		expect(refused.body.detail).toContain(detail);
	});

	it.each([
		["frequency", { frequency: "hourly" }, "invalid_choice"],
		["interval", { interval: 0 }, "invalid_value"],
		["count", { count: 0 }, "invalid_value"],
		["bysetpos", { bysetpos: 5 }, "invalid_value"],
		["byweekday[1]", { byweekday: ["monday", "funday"] }, "invalid_choice"],
		["start_date", { start_date: "2026-10-01T09:00:00" }, "invalid_value"],
		["title", { title: "x".repeat(101) }, "invalid_value"],
		["until_date", { until_date: "2026-10-02T00:00:00Z" }, "invalid_value"],
		["byweekday", { interval: 7, byweekday: ["friday"] }, "invalid_value"],
		["insight", { insight: "nope" }, "does_not_exist"],
	])("refuses a bad `%s`", async (attr, extra, code) => {
		const p = await subscriptionsProject(fresh());
		const made = await insight(p);
		const refused = await p.call("POST", "/v0/subscriptions", { ...daily(made.id), ...extra });
		expect(refused, JSON.stringify(refused.body)).toMatchObject({
			status: 400,
			body: { attr, code },
		});
	});

	it("refuses a dashboard's subscription without 1 to 10 of its tiles' insights, or with others", async () => {
		const p = await subscriptionsProject(fresh());
		const on = await insight(p, "on");
		const off = await insight(p, "off");
		const dashboard = (await p.call("POST", "/v0/dashboards", { name: "d" })).body.id as number;
		await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, { insight: on.id });
		const base = { ...daily(on.id), insight: undefined, dashboard };
		const none = await p.call("POST", "/v0/subscriptions", base);
		expect(none.body).toMatchObject({ attr: "dashboard_export_insights", code: "missing_field" });
		const empty = await p.call("POST", "/v0/subscriptions", {
			...base,
			dashboard_export_insights: [],
		});
		expect(empty.body).toMatchObject({ attr: "dashboard_export_insights" });
		const eleven = await p.call("POST", "/v0/subscriptions", {
			...base,
			dashboard_export_insights: Array.from({ length: 11 }, (_, i) => i + 1),
		});
		expect(eleven.body).toMatchObject({ attr: "dashboard_export_insights" });
		const others = await p.call("POST", "/v0/subscriptions", {
			...base,
			dashboard_export_insights: [on.id, off.id],
		});
		expect(others.body).toMatchObject({ attr: "dashboard_export_insights" });
		expect(others.body.detail).toContain(`${off.id} is not`);
		const kind = await subscribe(p, { ...base, dashboard_export_insights: [on.id] });
		const fixed = await p.call("PATCH", `/v0/subscriptions/${kind.id}`, { insight: on.id });
		expect(fixed).toMatchObject({ status: 400, body: { attr: "insight" } });
	});

	it("holds a project to SUBSCRIPTIONS_MAX, paused ones counting", async () => {
		const p = await subscriptionsProject(fresh(), { objectEnv: { SUBSCRIPTIONS_MAX: 2 } });
		const made = await insight(p);
		await subscribe(p, daily(made.id, { enabled: false }));
		await subscribe(p, daily(made.id));
		const over = await p.call("POST", "/v0/subscriptions", daily(made.id));
		expect(over).toMatchObject({
			status: 400,
			body: { detail: "Your team has reached the limit of 2 subscriptions." },
		});
	});

	it("needs subscription:read to read, and subscription:write with each question's scope to write", async () => {
		const p = await subscriptionsProject(fresh());
		const trend = await insight(p);
		const sql = await insight(p, "SQL", {
			kind: "sql",
			query: "SELECT count() FROM events",
			window: { from: "-7d" },
		});
		const viewer = await p.issue(["viewer"]);
		const made = await subscribe(p, daily(trend.id));
		expect((await p.call("GET", `/v0/subscriptions/${made.id}`, undefined, viewer)).status).toBe(
			200,
		);
		expect((await p.call("POST", "/v0/subscriptions", daily(trend.id), viewer)).status).toBe(403);
		const writer = await p.issue(["subscription:write", "query:read"]);
		expect((await p.call("POST", "/v0/subscriptions", daily(trend.id), writer)).status).toBe(201);
		const refused = await p.call("POST", "/v0/subscriptions", daily(sql.id), writer);
		expect(refused).toMatchObject({
			status: 403,
			body: { code: "missing_scope", extra: { scope: "sql:read" } },
		});
		const bare = await p.issue(["subscription:write"]);
		expect(
			(await p.call("POST", `/v0/subscriptions/${made.id}/test-delivery`, undefined, bare)).status,
		).toBe(403);
	});

	it("answers not_configured without the library object, and says in GET /v0 whether it sends", async () => {
		const none = await subscriptionsProject(fresh(), { noLibrary: true });
		expect((await none.call("GET", "/v0/subscriptions")).body).toMatchObject({
			code: "not_configured",
		});
		expect(((await none.call("GET", "/v0")).body.features as Json).subscriptions).toBe(false);
		const kept = await subscriptionsProject(fresh(), { noDeliveries: true });
		expect(((await kept.call("GET", "/v0")).body.features as Json).subscriptions).toBe(false);
		const made = await insight(kept);
		// Kept, never sent.
		await subscribe(kept, daily(made.id));
		const test = await kept.call("POST", "/v0/subscriptions/1/test-delivery");
		expect(test.body).toMatchObject({ code: "not_configured" });
		const sends = await subscriptionsProject(fresh());
		expect(((await sends.call("GET", "/v0")).body.features as Json).subscriptions).toBe(true);
	});

	it("keeps its schedule in the project's zone: Mondays at 09:00 stay 09:00 across the change of clocks", async () => {
		const p = await subscriptionsProject(fresh(), {
			at: "2026-03-24T12:00:00Z",
			env: { PROJECT_TIMEZONE: "Europe/Berlin" },
		});
		const made = await insight(p);
		const weekly = await subscribe(p, {
			...daily(made.id),
			frequency: "weekly",
			start_date: "2026-03-23T09:00:00+01:00",
		});
		// The clocks went forward on the 29th: 09:00 in Berlin is 07:00 UTC.
		expect(weekly.next_delivery_date).toBe("2026-03-30T07:00:00Z");
	});
});

describe("deliveries someone asks for (Plovent's own)", () => {
	it("tests one: 202 with its delivery, a manual one, its date left", async () => {
		const p = await subscriptionsProject(fresh());
		const made = await insight(p);
		const subscription = await subscribe(p, daily(made.id));
		await p.webhook();
		const test = await p.call("POST", `/v0/subscriptions/${subscription.id}/test-delivery`);
		expect(test.status, JSON.stringify(test.body)).toBe(202);
		const deliveryId = test.body.delivery_id as string;
		expect(p.started).toHaveLength(1);
		expect(p.started[0]?.params).toEqual({
			project: "test",
			subscriptionId: subscription.id,
			trigger: "manual",
			scheduledAt: null,
		});
		// Under way: another is refused until it ends.
		const busy = await p.call("POST", `/v0/subscriptions/${subscription.id}/test-delivery`);
		expect([busy.status, busy.body.detail]).toEqual([
			409,
			"A delivery of this subscription is already in progress.",
		]);
		const one = await p.call(
			"GET",
			`/v0/subscriptions/${subscription.id}/deliveries/${deliveryId}`,
		);
		expect(one.body).toMatchObject({ id: deliveryId, trigger_type: "manual", status: "starting" });
	});

	it("refuses a test of one disabled, or nobody listens to; ten a minute a project", async () => {
		const p = await subscriptionsProject(fresh());
		const made = await insight(p);
		const subscription = await subscribe(p, daily(made.id));
		const nobody = await p.call("POST", `/v0/subscriptions/${subscription.id}/test-delivery`);
		expect([nobody.status, nobody.body.detail]).toEqual([
			409,
			"Add an active destination before sending a test.",
		]);
		// A destination naming another subscription does not listen to this one.
		await p.webhook([{ key: "subscription_id", value: 999, operator: "exact", type: "event" }]);
		expect(
			(await p.call("POST", `/v0/subscriptions/${subscription.id}/test-delivery`)).status,
		).toBe(409);
		await p.webhook();
		await p.call("PATCH", `/v0/subscriptions/${subscription.id}`, { enabled: false });
		const disabled = await p.call("POST", `/v0/subscriptions/${subscription.id}/test-delivery`);
		expect(disabled.status).toBe(409);
		await p.call("PATCH", `/v0/subscriptions/${subscription.id}`, {
			enabled: true,
			send_test_now: false,
		});
		const statuses: number[] = [];
		for (let i = 0; i < 9; i++) {
			statuses.push(
				(await p.call("POST", `/v0/subscriptions/${subscription.id}/test-delivery`)).status,
			);
			await p.deliver();
		}
		// Every test counts, refused or not, as PostHog's throttle counts requests; one disabled is
		// refused before it. With the two above, ten in the minute; the eleventh is throttled.
		expect(statuses).toEqual([202, 202, 202, 202, 202, 202, 202, 202, 429]);
	});

	it("sends one when a subscription is made, unless told not to; and on a change only where what it sends changed", async () => {
		const p = await subscriptionsProject(fresh());
		await p.webhook();
		const one = await insight(p, "one");
		const two = await insight(p, "two");
		const made = await subscribe(p, { ...daily(one.id), send_test_now: undefined });
		expect(p.started.map((s) => s.params.trigger)).toEqual(["target_change"]);
		await p.deliver();
		await subscribe(p, daily(one.id));
		expect(p.started).toEqual([]);
		await p.call("PATCH", `/v0/subscriptions/${made.id}`, { title: "renamed" });
		expect(p.started).toEqual([]);
		await p.call("PATCH", `/v0/subscriptions/${made.id}`, { insight: two.id });
		expect(p.started.map((s) => s.params.trigger)).toEqual(["target_change"]);
		await p.deliver();
		await p.call("PATCH", `/v0/subscriptions/${made.id}`, { title: "again", send_test_now: true });
		expect(p.started).toHaveLength(1);
	});

	it("records a write's delivery skipped where nobody listens, and its date is left", async () => {
		const p = await subscriptionsProject(fresh());
		const made = await insight(p);
		const subscription = await subscribe(p, { ...daily(made.id), send_test_now: true });
		expect(p.started).toEqual([]);
		const history = await p.call("GET", `/v0/subscriptions/${subscription.id}/deliveries`);
		expect(history.body.deliveries).toEqual([
			expect.objectContaining({
				trigger_type: "target_change",
				status: "skipped",
				error: expect.objectContaining({ type: "no_destination" }),
			}),
		]);
		expect(history.body.next_cursor).toBeNull();
	});

	it("charges a test to the asking token's hour: over it, 429 hourly_budget, and a write's delivery recorded skipped", async () => {
		const files = {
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
					columns: {
						timestamp: 2_000_000,
						event: 1_000_000,
						project_id: 1_000_000,
						__ingest_ts: 1_000_000,
					},
				},
			],
		};
		const { engine, done } = madeEngine([]);
		cleanups.push(done);
		const p = await subscriptionsProject(fresh(), {
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			tableFiles: async () => files,
			env: { TOKEN_HOURLY_BYTES: "1000" },
		});
		await p.webhook();
		const token = await p.issue(["subscription:write", "query:read"]);
		const made = await insight(p);
		const subscription = await subscribe(p, { ...daily(made.id), send_test_now: true }, token);
		expect(p.started).toEqual([]);
		const history = await p.call("GET", `/v0/subscriptions/${subscription.id}/deliveries`);
		expect((history.body.deliveries as Json[])[0]).toMatchObject({
			status: "skipped",
			error: { type: "hourly_budget" },
		});
		const test = await p.call(
			"POST",
			`/v0/subscriptions/${subscription.id}/test-delivery`,
			undefined,
			token,
		);
		expect([test.status, test.body.code]).toEqual([429, "hourly_budget"]);
		// Nothing started for either.
		expect(p.started).toEqual([]);
	});

	it("pages its history newest first, 50 a page, by status", async () => {
		const p = await subscriptionsProject(fresh());
		const made = await insight(p);
		const subscription = await subscribe(p, daily(made.id));
		for (let i = 0; i < 52; i++) {
			p.later();
			p.work.subscriptions.skipAsked(subscription.id, "manual", { type: "test" }, p.now());
		}
		p.later();
		p.work.subscriptions.skipAsked(subscription.id, "target_change", { type: "x" }, p.now());
		const first = await p.call("GET", `/v0/subscriptions/${subscription.id}/deliveries`);
		const page = first.body.deliveries as Json[];
		expect(page).toHaveLength(50);
		expect(page[0]?.trigger_type).toBe("target_change");
		const second = await p.call(
			"GET",
			`/v0/subscriptions/${subscription.id}/deliveries?cursor=${first.body.next_cursor as string}`,
		);
		expect(second.body.deliveries as Json[]).toHaveLength(3);
		expect(second.body.next_cursor).toBeNull();
		const skipped = await p.call(
			"GET",
			`/v0/subscriptions/${subscription.id}/deliveries?status=completed`,
		);
		expect(skipped.body.deliveries).toEqual([]);
		expect(
			(await p.call("GET", `/v0/subscriptions/${subscription.id}/deliveries?status=lost`)).status,
		).toBe(400);
	});
});

const pageviewsOn = (day: string, n: number, plan: string): Made[] =>
	Array.from({ length: n }, (_, i) => ({
		person: `${plan}-${i}`,
		event: "$pageview",
		at: `${day} 10:00:00`,
		properties: { plan },
	}));

describe.skipIf(!hasDuckDb())("a dashboard's delivery, from the alarm to a webhook", () => {
	it("asks each chosen tile as the dashboard's answers ask it, and its webhook hears the answers", async () => {
		const { engine, done } = madeEngine([
			...pageviewsOn("2026-10-01", 2, "pro"),
			...pageviewsOn("2026-10-02", 3, "free"),
			...pageviewsOn("2026-10-03", 4, "pro"),
		]);
		cleanups.push(done);
		const p = await subscriptionsProject(fresh(), {
			at: "2026-10-05T08:00:00Z",
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		});
		const all = await insight(p, "All pageviews", { ...PAGEVIEWS, interval: "total" });
		const pro = await insight(p, "Pro pageviews", { ...PAGEVIEWS, interval: "total" });
		const dashboard = (
			await p.call("POST", "/v0/dashboards", {
				name: "Growth",
				filters: { window: { from: "2026-10-01", to: "2026-10-04" } },
			})
		).body.id as number;
		const allTile = (
			await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
				insight: all.id,
				layouts: { sm: { x: 0, y: 0, w: 6, h: 5 } },
			})
		).body.id as number;
		const proTile = (
			await p.call("POST", `/v0/dashboards/${dashboard}/create_insight_tile`, {
				insight: pro.id,
				layouts: { sm: { x: 6, y: 0, w: 6, h: 5 } },
				filters_overrides: { filters: [{ type: "event", key: "plan", value: "pro" }] },
			})
		).body.id as number;
		const subscription = await subscribe(p, {
			dashboard,
			dashboard_export_insights: [pro.id, all.id],
			frequency: "daily",
			interval: 1,
			start_date: "2026-10-01T09:00:00Z",
			send_test_now: false,
		});
		const hook = await p.webhook([
			{ key: "subscription_id", value: subscription.id, operator: "exact", type: "event" },
		]);
		expect(p.alarms.at(-1)).toBe(Date.parse("2026-10-05T09:00:00Z"));
		p.travel("2026-10-05T09:00:00Z");
		await p.tick();
		expect(p.started.map((one) => one.params)).toEqual([
			{
				project: "test",
				subscriptionId: subscription.id,
				trigger: "scheduled",
				scheduledAt: Date.parse("2026-10-05T09:00:00Z"),
			},
		]);
		const [steps] = await p.deliver();
		// Its questions asked at once, a step each, in whichever order they end.
		expect(steps?.slice(1, 3).sort()).toEqual(["ask 1", "ask 2"]);
		expect([steps?.[0], ...(steps?.slice(3) ?? [])]).toEqual(["prepare", "notify", "record"]);

		// The event: in the dashboard's reading order, each answer the dashboard's own.
		const [event] = p.emitted;
		const sent = event?.properties.insights as Json[];
		expect(sent.map((one) => [one.id, one.dashboard_tile_id, one.order])).toEqual([
			[all.id, allTile, 0],
			[pro.id, proTile, 1],
		]);
		const answers = await p.call(
			"GET",
			`/v0/dashboards/${dashboard}/answers?tile_ids=${allTile},${proTile}`,
		);
		const tiles = answers.body.tiles as Json[];
		for (const [i, one] of sent.entries()) {
			const theirs = tiles[i] as { question: Json; answer: Json };
			expect(one.question).toEqual(theirs.question);
			expect((one.answer as Json).results).toEqual(theirs.answer.results);
			expect((one.answer as { meta: Json }).meta).not.toHaveProperty("sql");
		}
		const totals = sent.map(
			(one) => ((one.answer as { results: { series: Json[] } }).results.series[0] as Json).total,
		);
		// Nine pageviews in the window; six of them pro, the tile's own filter laid.
		expect(totals).toEqual([9, 6]);
		// Queued for its webhook, the delivery's id its uuid.
		const invocation = p.queued.find((one) => one.kind === "invocation");
		expect(invocation).toMatchObject({ function_id: hook });

		// Recorded: completed, its receipt labelled, no answers kept; the date moved on.
		const history = await p.call("GET", `/v0/subscriptions/${subscription.id}/deliveries`);
		const [delivery] = history.body.deliveries as Json[];
		expect(delivery).toMatchObject({
			id: event?.uuid,
			trigger_type: "scheduled",
			scheduled_at: "2026-10-05T09:00:00Z",
			status: "completed",
			recipient_results: [
				expect.objectContaining({
					target: "Webhook hooks.example.com",
					target_id: hook,
					status: "accepted",
					display_label: `Webhook hooks.example.com · ${hook.slice(-4)}`,
				}),
			],
		});
		expect(JSON.stringify(delivery?.content_snapshot)).not.toContain("results");
		expect(
			(await p.call("GET", `/v0/subscriptions/${subscription.id}`)).body.next_delivery_date,
		).toBe("2026-10-06T09:00:00Z");
	});
});
