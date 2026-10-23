/**
 * A subscription's delivery as its Workflow runs it (API.md §5.40), over the
 * library object's book, its questions answered and its destinations reached
 * by a test kit, as PostHog's tests patch the exporter and the senders.
 *
 * PostHog's cases, ported from `posthog/temporal/tests/test_subscriptions_workflows.py`
 * at `019dfc5109`: the scheduler's picks (a due subscription sent, a deleted
 * one's resource, one not yet due and one disabled not); a disabled one
 * skipped; the delivery's record; the insights a delivery resolves; one end
 * to end; the date after scheduled, manual and change deliveries; a
 * question's own error asked once, a passing one asked again; a failed
 * insight carried in place; a large answer — and from
 * `products/exports/backend/temporal/subscriptions/test_insight_snapshot.py`,
 * a number that is not finite sent as null. Where PostHog renders an image
 * and emails it, a delivery here asks the question and hands the answer to
 * the project's internal destinations: assertions on emails, images and SLO
 * events are read as the event and the delivery's record, each so noted.
 * The scheduler's cases run on the object's alarm, which replaces PostHog's
 * half-hourly schedule: it sends at a subscription's own time.
 *
 * Left out: email, Slack and Teams sending and auto-disabling (there are no
 * targets), a webhook target, SLO events, the legacy payload, the
 * `max_asset_count` cases, an empty dashboard (a selection is required), and
 * AI reports and summaries.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { LibraryDO } from "./object.ts";
import type { Sql } from "./sql.ts";
import {
	ASK_STEP,
	askDelay,
	deliveredEvent,
	MAX_EVENT_BYTES,
	NOTIFY_STEP,
	RECORD_STEP,
	runSubscriptionDelivery,
	type SubscriptionDeliveryParams,
} from "./subscription-deliveries.ts";
import {
	apiError,
	bookObject,
	dashboardRow,
	deliverNow,
	deliveriesOf,
	insightRow,
	libraryOn,
	markInFlight,
	PROJECT,
	SETTINGS,
	subscriptionOf,
	subscriptionRow,
	testKit,
	testSteps,
	textTileRow,
	tileRow,
	totalAnswer,
	updateSubscriptionRow,
	WEBHOOK,
} from "./subscriptions.fixture.ts";
import { DELIVERY_BUDGET_MS, type StoredSubscription } from "./subscriptions.ts";

const at = (iso: string) => Date.parse(iso);
const NOW = at("2022-02-02T08:55:00Z");
const MINUTE = 60_000;

afterEach(() => {
	vi.useRealTimers();
});

/** A project's library object as a Worker runs it, the deliveries its alarm starts kept. */
function libraryObject() {
	const sql = nodeSql();
	const started: Array<{ id: string; params: SubscriptionDeliveryParams }> = [];
	const ctx = {
		storage: { sql, transactionSync: (write: () => unknown) => write(), setAlarm: async () => {} },
	};
	const object = new LibraryDO(
		ctx as never,
		{
			SUBSCRIPTION_DELIVERIES: {
				createBatch: async (batch: typeof started) => {
					started.push(...batch);
					return batch;
				},
			},
		} as never,
	);
	object.subscription(PROJECT, 0);
	return { sql, object, library: libraryOn(sql), started };
}

async function tick(object: LibraryDO, now: number): Promise<void> {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(now);
	try {
		await object.alarm();
	} finally {
		vi.useRealTimers();
	}
}

/** The deliveries the alarm started, each run as its Workflow runs it. */
async function runStarted(
	sql: Sql,
	library: ReturnType<typeof libraryOn>,
	started: Array<{ id: string; params: SubscriptionDeliveryParams }>,
	kit: ReturnType<typeof testKit>,
	now: number,
) {
	return Promise.all(
		started.map((one) =>
			runSubscriptionDelivery(
				testSteps(),
				bookObject(library),
				kit,
				{ ...one.params, instance: one.id },
				() => now,
			),
		),
	);
}

/** An insight with a question, as PostHog's `default_pageview_query()` gives one. */
const pageviews = (library: ReturnType<typeof libraryOn>, name = "insight", deleted = false) =>
	insightRow(
		library,
		{ name, deleted, question: { v: 1, kind: "trend", series: [{ event: "$pageview" }] } },
		at("2022-01-01T00:00:00Z"),
	);

describe("test_subscriptions_workflows: the scheduler", () => {
	it("test_subscription_delivery_scheduling: those due are sent; one not yet due, or deleted, is not", async () => {
		const { sql, object, library, started } = libraryObject();
		const dashboard = dashboardRow(library, { name: "private dashboard" });
		const insight = pageviews(library, "My Test subscription");
		const tiles: number[] = [];
		for (let i = 0; i < 10; i++) {
			const tileInsight = pageviews(library, `insight ${i}`);
			tileRow(library, dashboard, tileInsight);
			tiles.push(tileInsight);
		}
		// Made at 08:30, each daily at 09:00: due within the next half hour.
		const madeAt = at("2022-02-02T08:30:00Z");
		const subscriptions = [
			subscriptionRow(sql, { insight }, madeAt),
			subscriptionRow(sql, { insight }, madeAt),
			subscriptionRow(sql, { dashboard, dashboard_export_insights: tiles.slice(0, 3) }, madeAt),
			subscriptionRow(
				sql,
				{ dashboard, dashboard_export_insights: tiles.slice(0, 3), deleted: true },
				madeAt,
			),
		];
		// One pushed an hour on, out of this run.
		updateSubscriptionRow(sql, subscriptions[2] as number, {
			start_date: at("2022-01-01T10:00:00Z"),
			next_delivery_date: at("2022-02-02T10:00:00Z"),
		});
		// PostHog's schedule runs at 08:55 and takes what is due within 15 minutes; the alarm wakes at 09:00.
		await tick(object, at("2022-02-02T09:00:00Z"));
		expect(started.map((one) => one.params.subscriptionId)).toEqual([
			subscriptions[0],
			subscriptions[1],
		]);
		const kit = testKit(() => totalAnswer(4));
		await runStarted(sql, library, started, kit, at("2022-02-02T09:00:00Z"));
		// PostHog sends two emails each: one event each here.
		const byId = (a: unknown, b: unknown) => Number(a) - Number(b);
		expect(kit.emitted.map((event) => event.properties.subscription_id).sort(byId)).toEqual(
			[subscriptions[0], subscriptions[1]].sort(byId),
		);
	});

	it("test_does_not_schedule_subscription_if_item_is_deleted: a deleted insight's or dashboard's is not sent", async () => {
		const { sql, object, library, started } = libraryObject();
		const dashboard = dashboardRow(library, { name: "private dashboard" });
		const insight = pageviews(library, "My Test subscription");
		const tile = pageviews(library);
		tileRow(library, dashboard, tile);
		const madeAt = at("2022-02-02T08:30:00Z");
		subscriptionRow(sql, { insight }, madeAt);
		subscriptionRow(sql, { dashboard, dashboard_export_insights: [tile] }, madeAt);
		// Marked deleted on their own rows, as PostHog's test saves them.
		sql.exec("UPDATE insights SET deleted = 1 WHERE id = ?", insight);
		sql.exec("UPDATE dashboards SET deleted = 1 WHERE id = ?", dashboard);
		await tick(object, at("2022-02-02T09:00:00Z"));
		expect(started).toEqual([]);
	});

	it("test_fetch_due_subscriptions_excludes_disabled: a disabled subscription is not taken", async () => {
		const { sql, object, library, started } = libraryObject();
		const dashboard = dashboardRow(library);
		const tile = pageviews(library);
		tileRow(library, dashboard, tile);
		const now = at("2022-02-02T09:00:00Z");
		const enabled = subscriptionRow(
			sql,
			{ dashboard, dashboard_export_insights: [tile], title: "enabled sub", start_date: now },
			now,
		);
		const disabled = subscriptionRow(
			sql,
			{
				dashboard,
				dashboard_export_insights: [tile],
				title: "disabled sub",
				start_date: now,
				enabled: false,
			},
			now,
		);
		// Both forced into the due window, so that being due alone would take them.
		sql.exec("UPDATE subscriptions SET next_delivery_date = ?", now);
		await tick(object, now);
		const taken = started.map((one) => one.params.subscriptionId);
		expect(taken).toContain(enabled);
		expect(taken).not.toContain(disabled);
	});
});

describe("test_validate_subscription_for_delivery", () => {
	it("valid_email_no_abort: an enabled subscription is delivered, and stays enabled", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library, "valid_email_no_abort") }, NOW);
		const run = await deliverNow(
			sql,
			library,
			id,
			testKit(() => totalAnswer(1)),
			NOW,
		);
		expect(run.status).toBe("completed");
		expect(subscriptionOf(library, id)?.enabled).toBe(true);
	});

	it("already_disabled_short_circuits: a disabled subscription is skipped, nothing asked", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(
			sql,
			{ insight: pageviews(library, "already_disabled"), enabled: false },
			NOW,
		);
		const kit = testKit(() => totalAnswer(1));
		const run = await deliverNow(sql, library, id, kit, NOW);
		expect(run).toMatchObject({ status: "skipped", reason: "disabled" });
		expect(run.steps).toEqual(["prepare"]);
		expect(kit.asked).toEqual([]);
		expect(deliveriesOf(library, id)[0]).toMatchObject({ status: "skipped", error: null });
		expect(subscriptionOf(library, id)?.enabled).toBe(false);
	});
});

it("test_deliver_subscription_short_circuits_when_already_disabled: disabled while it is asked, its event is never handed over", async () => {
	const sql = nodeSql();
	const library = libraryOn(sql);
	const id = subscriptionRow(sql, { insight: pageviews(library, "Already Disabled") }, NOW);
	const kit = testKit(() => {
		updateSubscriptionRow(sql, id, { enabled: false });
		return totalAnswer(1);
	});
	const run = await deliverNow(sql, library, id, kit, NOW);
	expect(kit.emitted).toEqual([]);
	expect(run.status).toBe("skipped");
	expect(deliveriesOf(library, id)[0]?.recipient_results).toEqual([]);
});

describe("test_subscriptions_workflows: the delivery's record", () => {
	it("test_create_delivery_record_persists_row_and_idempotency_key_dedupes: one record an instance", () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const insight = pageviews(library, "Delivery record");
		const id = subscriptionRow(sql, { insight }, NOW);
		const instance = markInFlight(sql, id, "scheduled", NOW, "wf-delivery-1");
		const start = {
			subscriptionId: id,
			instance,
			trigger: "scheduled" as const,
			scheduledAt: NOW,
			listening: true,
			now: NOW,
			project: PROJECT,
		};
		const begun = library.subscriptions.begin(start, SETTINGS);
		expect("context" in begun).toBe(true);
		const [row] = deliveriesOf(library, id);
		expect(row).toMatchObject({
			subscription_id: id,
			status: "starting",
			instance: "wf-delivery-1",
			trigger_type: "scheduled",
			scheduled_at: NOW,
		});
		// PostHog's skeleton, then how many there are to send.
		const insights = row?.content_snapshot.insights as Array<Record<string, unknown>>;
		expect(insights).toHaveLength(1);
		expect(insights[0]?.short_id).toBe(library.insights.byId(insight)?.short_id);
		const again = library.subscriptions.begin({ ...start, now: NOW + MINUTE }, SETTINGS);
		expect("context" in again && again.context.delivery_id).toBe(
			"context" in begun && begun.context.delivery_id,
		);
		expect(deliveriesOf(library, id)).toHaveLength(1);
	});

	it("test_update_delivery_record_patches_status_and_results_without_touching_content: the record step writes status, receipts and its end", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library, "Update delivery") }, NOW);
		const run = await deliverNow(
			sql,
			library,
			id,
			testKit(() => totalAnswer(1)),
			NOW,
			{
				trigger: "manual",
			},
		);
		const [row] = deliveriesOf(library, id);
		expect(row?.status).toBe("completed");
		expect(row?.recipient_results).toEqual([
			{
				channel: "hog_function",
				target: WEBHOOK.name,
				target_id: WEBHOOK.id,
				template: "webhook",
				status: "accepted",
				at: "2022-02-02T08:55:00+00:00",
			},
		]);
		expect(row?.finished_at).toBe(NOW);
		// PostHog's finalizer leaves the snapshot; here it adds each insight's part, never an answer.
		expect(row?.content_snapshot.dashboard).toBeNull();
		expect(JSON.stringify(row?.content_snapshot)).not.toContain("answer");
		expect(run.delivery_id).toBe(row?.id);
	});

	it("test_update_delivery_record_none_omits_collection_fields: a record step tried again keeps what the first wrote", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library, "Omit fields") }, NOW);
		const run = await deliverNow(
			sql,
			library,
			id,
			testKit(() => totalAnswer(1)),
			NOW,
			{
				trigger: "manual",
			},
		);
		const row = deliveriesOf(library, id)[0];
		const again = library.subscriptions.finish(
			row?.instance as string,
			{
				status: "failed",
				targets: [],
				insights: [],
				error: { message: "downstream", type: "RuntimeError" },
				reads: [],
			},
			NOW + MINUTE,
			SETTINGS,
		);
		expect(again).toBe(false);
		expect(deliveriesOf(library, id)[0]).toEqual(row);
		expect(run.status).toBe("completed");
	});

	it("test_update_delivery_record_empty_lists_persist: a delivery no destination took keeps its empty receipts", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library, "Empty lists") }, NOW);
		await deliverNow(
			sql,
			library,
			id,
			testKit(() => totalAnswer(1), { targets: () => [] }),
			NOW,
			{
				trigger: "manual",
			},
		);
		expect(deliveriesOf(library, id)[0]).toMatchObject({
			status: "skipped",
			recipient_results: [],
		});
	});

	it("test_create_export_assets_persists_insight_snapshots_to_delivery_content: how many, and each insight's part", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const insight = pageviews(library, "Snap Test");
		const id = subscriptionRow(sql, { insight }, NOW);
		await deliverNow(
			sql,
			library,
			id,
			testKit(() => totalAnswer(1)),
			NOW,
		);
		const content = deliveriesOf(library, id)[0]?.content_snapshot;
		expect(content?.total_insight_count).toBe(1);
		expect(content?.insights).toEqual([
			{
				id: insight,
				short_id: library.insights.byId(insight)?.short_id,
				name: "Snap Test",
				description: "",
				dashboard_tile_id: null,
				order: 0,
			},
		]);
	});
});

describe("test_subscriptions_workflows: the insights a delivery sends", () => {
	it("test_create_export_assets_creates_exported_assets: an insight's subscription asks its question", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const insight = pageviews(library, "Prep Test");
		const id = subscriptionRow(sql, { insight }, NOW);
		const kit = testKit(() => totalAnswer(1));
		await deliverNow(sql, library, id, kit, NOW);
		expect(kit.asked).toEqual([
			{
				question: library.insights.byId(insight)?.question,
				dashboard_filters: null,
				tile_filters: null,
			},
		]);
	});

	it("test_create_export_assets_dashboard_with_multiple_insights: each chosen tile's question", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const dashboard = dashboardRow(library, { name: "Multi-insight" });
		const insights = [0, 1, 2].map((i) => pageviews(library, `Insight ${i}`));
		for (const insight of insights) tileRow(library, dashboard, insight);
		const id = subscriptionRow(sql, { dashboard, dashboard_export_insights: insights }, NOW);
		const kit = testKit(() => totalAnswer(1));
		await deliverNow(sql, library, id, kit, NOW);
		expect(kit.asked).toHaveLength(3);
	});

	it("test_stale_dashboard_selection_fails_without_retrying: a choice no longer on the dashboard fails, in PostHog's words", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const dashboard = dashboardRow(library, { name: "Stale selection" });
		const active = pageviews(library, "Active");
		const stale = pageviews(library, "Removed");
		tileRow(library, dashboard, active);
		const id = subscriptionRow(sql, { dashboard, dashboard_export_insights: [stale] }, NOW);
		const kit = testKit(() => totalAnswer(1));
		const run = await deliverNow(sql, library, id, kit, NOW);
		expect(run.steps).toEqual(["prepare"]);
		const [delivery] = deliveriesOf(library, id);
		expect(delivery?.status).toBe("failed");
		expect(delivery?.error).toEqual({
			message:
				"This subscription has no available insights to export. Add insights to the dashboard or update the subscription's insight selection.",
			type: "no_exportable_insights",
			reason: "selected_insights_no_longer_available",
			resource_type: "dashboard",
			available_insight_count: 1,
			selected_insight_count: 1,
		});
		// No email here, nor an event: nothing was sent.
		expect(kit.emitted).toEqual([]);
	});

	it("test_create_export_assets_excludes_deleted_insights: a deleted insight's tile is passed over", () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const dashboard = dashboardRow(library, { name: "With deleted" });
		const insights = [0, 1, 2, 3, 4].map((i) => pageviews(library, `Insight ${i}`, i >= 2));
		for (const insight of insights) tileRow(library, dashboard, insight);
		const id = subscriptionRow(sql, { dashboard, dashboard_export_insights: insights }, NOW);
		const resolved = library.subscriptions.resolve(
			subscriptionOf(library, id) as StoredSubscription,
		);
		expect(resolved.items).toHaveLength(2);
		expect(resolved.total).toBe(2);
	});

	it("test_create_export_assets_classifies_missing_resource: an insight that is not there is a missing resource", () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const insight = pageviews(library);
		const id = subscriptionRow(sql, { insight }, NOW);
		// A subscription with no resource cannot be kept here; its insight's row gone is the nearest.
		sql.exec("DELETE FROM insights WHERE id = ?", insight);
		const resolved = library.subscriptions.resolve(
			subscriptionOf(library, id) as StoredSubscription,
		);
		expect(resolved).toMatchObject({
			reason: "missing_resource",
			resource_type: "insight",
			available_insight_count: 0,
			selected_insight_count: 0,
		});
	});

	it("test_resolve_exportable_insights_classifies_deleted_dashboard: a deleted dashboard has nothing to send", () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const dashboard = dashboardRow(library, { name: "Deleted", deleted: true });
		const id = subscriptionRow(sql, { dashboard, dashboard_export_insights: [] }, NOW);
		const resolved = library.subscriptions.resolve(
			subscriptionOf(library, id) as StoredSubscription,
		);
		expect(resolved).toMatchObject({
			items: [],
			available_insight_count: 0,
			selected_insight_count: 0,
			reason: "dashboard_deleted",
		});
	});

	it("test_resolve_exportable_insights_filters_explicit_dashboard_selection: only the chosen tiles still there", () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const dashboard = dashboardRow(library, { name: "Selected" });
		const selected = pageviews(library, "Selected");
		const other = pageviews(library, "Other");
		const stale = pageviews(library, "Stale");
		tileRow(library, dashboard, selected);
		tileRow(library, dashboard, other);
		const id = subscriptionRow(
			sql,
			{ dashboard, dashboard_export_insights: [selected, stale] },
			NOW,
		);
		const resolved = library.subscriptions.resolve(
			subscriptionOf(library, id) as StoredSubscription,
		);
		expect(resolved.items.map((item) => item.insight.id)).toEqual([selected]);
		expect(resolved).toMatchObject({
			available_insight_count: 2,
			selected_insight_count: 2,
			reason: null,
		});
	});

	it("test_create_export_assets_excludes_deleted_standalone_insight: a deleted insight's subscription has nothing to send", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const insight = pageviews(library, "deleted01", true);
		const id = subscriptionRow(sql, { insight }, NOW);
		const run = await deliverNow(
			sql,
			library,
			id,
			testKit(() => totalAnswer(1)),
			NOW,
		);
		expect(run).toMatchObject({ status: "failed", reason: "missing_resource" });
	});
});

it("test_deliver_subscription_workflow_end_to_end: asked, sent, recorded under one delivery's id", async () => {
	const sql = nodeSql();
	const library = libraryOn(sql);
	const id = subscriptionRow(sql, { insight: pageviews(library, "E2E Test") }, NOW);
	const kit = testKit(() => totalAnswer(7));
	const run = await deliverNow(sql, library, id, kit, NOW);
	expect(run.steps).toEqual(["prepare", "ask 1", "notify", "record"]);
	const [delivery] = deliveriesOf(library, id);
	expect(delivery?.status).toBe("completed");
	// PostHog's emails each carry the delivery's id: here the one event does, as its uuid too.
	expect(kit.emitted).toHaveLength(1);
	expect(kit.emitted[0]?.uuid).toBe(delivery?.id);
	expect(kit.emitted[0]?.properties.delivery_id).toBe(delivery?.id);
});

describe("test_subscriptions_workflows: the date after a delivery", () => {
	it("test_scheduled_delivery_updates_next_delivery_date: a scheduled delivery moves the date on", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(
			sql,
			{ insight: pageviews(library, "Sched Test") },
			at("2022-02-01T12:00:00Z"),
		);
		const original = subscriptionOf(library, id)?.next_delivery_date;
		expect(original).toBe(at("2022-02-02T09:00:00Z"));
		await deliverNow(
			sql,
			library,
			id,
			testKit(() => totalAnswer(1)),
			at("2022-02-02T09:00:00Z"),
		);
		expect(subscriptionOf(library, id)?.next_delivery_date).toBe(at("2022-02-03T09:00:00Z"));
	});

	it("test_manual_send_uses_regular_template_not_invite: a test leaves the date", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library, "Manual Test") }, NOW);
		const original = subscriptionOf(library, id)?.next_delivery_date;
		const kit = testKit(() => totalAnswer(1));
		await deliverNow(sql, library, id, kit, NOW, { trigger: "manual" });
		expect(kit.emitted[0]?.properties.trigger_type).toBe("manual");
		expect(subscriptionOf(library, id)?.next_delivery_date).toBe(original);
	});

	it("test_new_subscription_sends_invite_email: a delivery a change sends leaves the date", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library, "Invite Test") }, NOW);
		const original = subscriptionOf(library, id)?.next_delivery_date;
		const kit = testKit(() => totalAnswer(1));
		await deliverNow(sql, library, id, kit, NOW, { trigger: "target_change" });
		expect(kit.emitted[0]?.properties.trigger_type).toBe("target_change");
		expect(subscriptionOf(library, id)?.next_delivery_date).toBe(original);
	});
});

describe("test_export_error_slo_outcome", () => {
	/** PostHog's `_make_export_counter`: an asking that fails so many times, then answers. */
	const failingThen = (fails: number, error: () => Error) =>
		testKit((_insight, asked) => {
			if (asked <= fails) throw error();
			return totalAnswer(1);
		});

	it.each([
		[
			"user_error_slo_success",
			() => apiError(400, "invalid_value", "this question cannot be answered"),
			999,
			1,
		],
		[
			"transient_error_retries_then_succeeds",
			() => apiError(503, "unavailable", "Basin SQL is busy"),
			2,
			3,
		],
		[
			"user_query_error_no_retry",
			() => apiError(422, "over_budget", "this question would read too much"),
			999,
			1,
		],
		[
			"user_query_error_no_retry (Plovent's 501: not built here)",
			() => apiError(501, "not_implemented", "this filter is not built"),
			999,
			1,
		],
	] as const)("%s", async (_name, error, fails, calls) => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library, "SLO Test") }, NOW);
		const kit = failingThen(fails, error);
		const run = await deliverNow(sql, library, id, kit, NOW);
		expect(kit.asked).toHaveLength(calls);
		// PostHog's SLO outcome is a success either way: the delivery completes, its error carried in place.
		expect(run.status).toBe("completed");
	});
});

describe("test_partial_export_failure_delivers_successful_assets", () => {
	it.each([
		["non_user_error_sets_slo_error_type", () => new Error("ClickHouse connection timeout"), 10],
		["user_error_keeps_slo_success", () => apiError(400, "invalid_value", "Invalid query"), 1],
	] as const)(
		"%s: the failed insight goes in place, the others answered",
		async (_name, error, tries) => {
			const sql = nodeSql();
			const library = libraryOn(sql);
			const dashboard = dashboardRow(library, { name: "partial fail" });
			const insights = [0, 1, 2].map((i) =>
				insightRow(
					library,
					{ name: `Insight ${i}`, question: { v: 1, kind: "trend", series: [{ event: `e${i}` }] } },
					NOW,
				),
			);
			for (const [i, insight] of insights.entries()) tileRow(library, dashboard, insight, { y: i });
			const id = subscriptionRow(sql, { dashboard, dashboard_export_insights: insights }, NOW);
			let failed = 0;
			const kit = testKit((insight) => {
				if ((insight.question.series as Array<{ event: string }>)[0]?.event === "e0") {
					failed++;
					throw error();
				}
				return totalAnswer(1);
			});
			const run = await deliverNow(sql, library, id, kit, NOW);
			expect(failed).toBe(tries);
			expect(run.status).toBe("completed");
			const sent = kit.emitted[0]?.properties.insights as Array<Record<string, unknown>>;
			expect(sent).toHaveLength(3);
			expect(
				sent.map((one) => ("error" in one ? "error" : "answer" in one ? "answer" : "?")),
			).toEqual(["error", "answer", "answer"]);
			const recorded = deliveriesOf(library, id)[0]?.content_snapshot.insights as Array<
				Record<string, unknown>
			>;
			expect(recorded.map((one) => "error" in one)).toEqual([true, false, false]);
		},
	);
});

it("test_workflow_survives_large_insight_snapshot: an answer past one event's size is sent without it", async () => {
	const sql = nodeSql();
	const library = libraryOn(sql);
	const id = subscriptionRow(sql, { insight: pageviews(library, "Large Report") }, NOW);
	// PostHog's repro: 50,000 rows of 7 short columns, about 4 MB.
	const rows = Array.from({ length: 50_000 }, () => [
		"01-Apr-26",
		"google",
		"cpc",
		"campaign-slug-1234",
		"TXN1234567",
		1,
		12.34,
	]);
	const kit = testKit(() => ({
		kind: "sql",
		columns: ["Date", "source", "medium", "campaign", "transactionID", "Orders", "Revenue"],
		results: rows,
	}));
	const run = await deliverNow(sql, library, id, kit, NOW, { trigger: "manual" });
	expect(run.status).toBe("completed");
	const [sent] = (kit.emitted[0]?.properties.insights ?? []) as Array<Record<string, unknown>>;
	expect(sent).toMatchObject({ omitted: "too_large" });
	expect(sent).not.toHaveProperty("answer");
	expect(deliveriesOf(library, id)[0]?.content_snapshot.insights).toEqual([
		expect.objectContaining({ omitted: "too_large" }),
	]);
});

it("test_serialize_insight_result_non_finite_floats_become_null: a number that is not finite reaches a destination as null", async () => {
	const sql = nodeSql();
	const library = libraryOn(sql);
	const id = subscriptionRow(sql, { insight: pageviews(library) }, NOW);
	const kit = testKit(() => ({
		kind: "sql",
		columns: ["a", "b", "c", "d"],
		results: [
			[Number.NaN, 1.0, Number.POSITIVE_INFINITY],
			["Final: $pageview", 0, 0.0, Number.NaN],
		],
	}));
	await deliverNow(sql, library, id, kit, NOW, { trigger: "manual" });
	const [sent] = (kit.emitted[0]?.properties.insights ?? []) as Array<{
		answer: { results: unknown };
	}>;
	expect(sent?.answer.results).toEqual([
		[null, 1, null],
		["Final: $pageview", 0, 0, null],
	]);
});

// ---------------------------------------------------------------------------
// Plovent's own.

describe("a delivery (Plovent's own)", () => {
	it("sends $subscription_delivered: the subscription, its dashboard, each insight's question and answer in reading order", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const dashboard = dashboardRow(library, {
			name: "Growth",
			filters: { window: { from: "-30d" } },
		});
		const low = pageviews(library, "Signups");
		const high = pageviews(library, "Pageviews");
		const highTile = tileRow(library, dashboard, high, { y: 0 });
		const lowTile = tileRow(library, dashboard, low, {
			y: 5,
			filters: { filter_test_accounts: true },
		});
		const id = subscriptionRow(
			sql,
			{
				dashboard,
				dashboard_export_insights: [low, high],
				title: null,
				frequency: "weekly",
				byweekday: ["monday"],
			},
			at("2022-01-31T12:00:00Z"),
		);
		const due = at("2022-02-07T09:00:00Z");
		// The tile with its own filters answers 1, the other 2.
		const kit = testKit(
			(insight) => totalAnswer(Object.keys(insight.tile_filters ?? {}).length > 0 ? 1 : 2),
			{ reads: 0 },
		);
		await deliverNow(sql, library, id, kit, due);
		// The dashboard's filters and each tile's, laid as its answers lay them.
		expect(kit.asked.map((one) => [one.dashboard_filters, one.tile_filters])).toEqual([
			[{ window: { from: "-30d" } }, {}],
			[{ window: { from: "-30d" } }, { filter_test_accounts: true }],
		]);
		const event = kit.emitted[0];
		expect(event?.event).toBe("$subscription_delivered");
		const delivery = deliveriesOf(library, id)[0];
		expect(event?.properties).toEqual({
			subscription_id: id,
			subscription_title: "Growth",
			resource_type: "dashboard",
			summary: "sent every week on Monday",
			trigger_type: "scheduled",
			delivery_id: delivery?.id,
			scheduled_at: "2022-02-07T09:00:00Z",
			next_delivery_date: "2022-02-14T09:00:00Z",
			project_name: PROJECT,
			dashboard: { id: dashboard, name: "Growth" },
			total_insight_count: 2,
			insights: [
				{
					id: high,
					short_id: library.insights.byId(high)?.short_id,
					name: "Pageviews",
					description: "",
					dashboard_tile_id: highTile,
					order: 0,
					question: library.insights.byId(high)?.question,
					// `meta.sql` is the API's diagnostic, left out.
					answer: { ...totalAnswer(2), meta: { cached: false } },
				},
				{
					id: low,
					short_id: library.insights.byId(low)?.short_id,
					name: "Signups",
					description: "",
					dashboard_tile_id: lowTile,
					order: 1,
					question: library.insights.byId(low)?.question,
					answer: { ...totalAnswer(1), meta: { cached: false } },
				},
			],
		});
	});

	it("fills an event in order up to 900,000 bytes: an insight that would pass it goes without its answer", () => {
		const big = "x".repeat(500_000);
		const context = {
			delivery_id: "d",
			trigger_type: "manual" as const,
			scheduled_at: null,
			subscription: {
				id: 1,
				title: "t",
				resource_type: "dashboard" as const,
				summary: "sent every day",
				next_delivery_date: null,
			},
			dashboard: { id: 1, name: "d" },
			total_insight_count: 3,
			project: PROJECT,
			insights: [1, 2, 3].map((n) => ({
				id: n,
				short_id: `s${n}`,
				name: `i${n}`,
				description: "",
				dashboard_tile_id: n,
				order: n - 1,
				question: { v: 1, kind: "trend" },
				dashboard_filters: {},
				tile_filters: {},
			})),
		};
		const answers = [big, big, "small"].map((value) => ({
			question: { v: 1, kind: "trend" },
			answer: { value },
			reads: [],
		}));
		const { properties, insights } = deliveredEvent(context, answers);
		const sent = properties.insights as Array<Record<string, unknown>>;
		expect(sent.map((one) => ("answer" in one ? "answer" : one.omitted))).toEqual([
			"answer",
			"too_large",
			"answer",
		]);
		expect(insights.map((one) => one.omitted ?? null)).toEqual([null, "too_large", null]);
		expect(new TextEncoder().encode(JSON.stringify(properties)).length).toBeLessThanOrEqual(
			MAX_EVENT_BYTES,
		);
	});

	it("asks nothing where nobody listens, and records the delivery skipped", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library) }, at("2022-02-01T12:00:00Z"));
		const kit = testKit(() => totalAnswer(1), { listening: [] });
		const run = await deliverNow(sql, library, id, kit, at("2022-02-02T09:00:00Z"));
		expect(run).toMatchObject({ status: "skipped", reason: "no_destination" });
		expect(kit.asked).toEqual([]);
		expect(deliveriesOf(library, id)[0]?.error).toMatchObject({ type: "no_destination" });
		// Still a scheduled delivery: its date moves on.
		expect(subscriptionOf(library, id)?.next_delivery_date).toBe(at("2022-02-03T09:00:00Z"));
	});

	it("fails a delivery whose hand-over ran out of tries, and still moves a scheduled one's date on", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library) }, at("2022-02-01T12:00:00Z"));
		const kit = testKit(() => totalAnswer(1), {
			targets: () => {
				throw new Error("the queue said no");
			},
		});
		const run = await deliverNow(sql, library, id, kit, at("2022-02-02T09:00:00Z"));
		expect(run.status).toBe("failed");
		expect(run.steps.filter((step) => step === "notify failed")).toHaveLength(5);
		expect(deliveriesOf(library, id)[0]?.error).toMatchObject({ type: "hand_over_failed" });
		expect(subscriptionOf(library, id)?.next_delivery_date).toBe(at("2022-02-03T09:00:00Z"));
		expect(subscriptionOf(library, id)?.in_flight).toBeNull();
	});

	it("skips a scheduled delivery whose subscription was paused after it started, leaving its date", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library) }, at("2022-02-01T12:00:00Z"));
		const due = at("2022-02-02T09:00:00Z");
		const instance = markInFlight(sql, id, "scheduled", due);
		library.subscriptions.update(id, { by: "tok_1", now: due + MINUTE, enabled: false }, SETTINGS);
		const kit = testKit(() => totalAnswer(1));
		const run = await deliverNow(sql, library, id, kit, due + 2 * MINUTE, {
			instance,
			scheduledAt: due,
		});
		expect(run).toMatchObject({ status: "skipped", reason: "disabled" });
		expect(kit.asked).toEqual([]);
		// Its mark released and its date where the pause left it: a resume schedules from its own now.
		expect(subscriptionOf(library, id)).toMatchObject({ in_flight: null, next_delivery_date: due });
	});

	it("numbers each insight by its tile's place among those its dashboard shows, texts too, a deleted insight's not", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const dashboard = dashboardRow(library, { name: "Numbered" });
		const gone = pageviews(library, "Gone", true);
		const first = pageviews(library, "First");
		const second = pageviews(library, "Second");
		tileRow(library, dashboard, gone, { y: 0 });
		textTileRow(library, dashboard, "Read this first", 5);
		tileRow(library, dashboard, first, { y: 10 });
		tileRow(library, dashboard, second, { y: 15 });
		const id = subscriptionRow(sql, { dashboard, dashboard_export_insights: [second, first] }, NOW);
		const kit = testKit(() => totalAnswer(1));
		await deliverNow(sql, library, id, kit, NOW, { trigger: "manual" });
		const sent = (kit.emitted[0]?.properties.insights ?? []) as Array<{
			id: number;
			order: number;
		}>;
		expect(sent.map((one) => [one.id, one.order])).toEqual([
			[first, 1],
			[second, 2],
		]);
		// As the dashboard numbers its tiles, and its answers with them.
		expect(
			library.dashboard(dashboard)?.tiles.map((one) => [one.insight?.id ?? null, one.order]),
		).toEqual([
			[null, 0],
			[first, 1],
			[second, 2],
		]);
	});

	it("ends a delivery whose mark another now holds, sending nothing", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library) }, NOW);
		markInFlight(sql, id, "scheduled", NOW, "the-newer-one");
		const kit = testKit(() => totalAnswer(1));
		const run = await deliverNow(sql, library, id, kit, NOW, { instance: "the-older-one" });
		expect(run).toMatchObject({ status: "skipped", reason: "superseded" });
		expect(kit.emitted).toEqual([]);
		expect(deliveriesOf(library, id)).toEqual([]);
	});

	it("records what its questions read: bytes, Basin SQL's 10 MB a query billed, and dollars", async () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const id = subscriptionRow(sql, { insight: pageviews(library) }, NOW);
		await deliverNow(
			sql,
			library,
			id,
			testKit(() => totalAnswer(1), { reads: 1_000 }),
			NOW,
		);
		expect(deliveriesOf(library, id)[0]).toMatchObject({
			scanned_bytes: 1_000,
			billed_bytes: 10_000_000,
			cost_usd: 10_000_000 * (2.5 / 1e12),
		});
		const cached = subscriptionRow(sql, { insight: pageviews(library) }, NOW);
		await deliverNow(
			sql,
			library,
			cached,
			testKit(() => totalAnswer(1)),
			NOW,
		);
		// Every answer cached: nothing read, nothing billed.
		expect(deliveriesOf(library, cached)[0]).toMatchObject({
			scanned_bytes: null,
			billed_bytes: null,
			cost_usd: null,
		});
	});

	it("tries each step as PostHog tries its activity, every try within the two hours in flight", () => {
		expect(RECORD_STEP.retries).toMatchObject({
			limit: 2,
			delay: "5 seconds",
			backoff: "exponential",
		});
		expect(NOTIFY_STEP.retries).toMatchObject({
			limit: 4,
			delay: "10 seconds",
			backoff: "exponential",
		});
		expect(ASK_STEP.retries?.limit).toBe(9);
		// PostHog's export policy: 30 seconds, doubling, at most 15 minutes.
		const waits = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((attempt) => askDelay({ ctx: { attempt } }));
		expect(waits).toEqual([30, 60, 120, 240, 480, 900, 900, 900, 900].map((s) => s * 1000));
		const seconds = (duration: string) => {
			const [n, unit] = duration.split(" ");
			return Number(n) * (unit?.startsWith("minute") ? 60 : 1);
		};
		const tries = (config: typeof RECORD_STEP) => (config.retries?.limit ?? 0) + 1;
		const backoff = (first: number, n: number) =>
			Array.from({ length: n - 1 }, (_, i) => first * 2 ** i).reduce((a, b) => a + b, 0);
		const worst =
			2 *
				(tries(RECORD_STEP) * seconds(RECORD_STEP.timeout as string) +
					backoff(5, tries(RECORD_STEP))) +
			(tries(ASK_STEP) * seconds(ASK_STEP.timeout as string) +
				waits.reduce((a, b) => a + b, 0) / 1000) +
			(tries(NOTIFY_STEP) * seconds(NOTIFY_STEP.timeout as string) +
				backoff(10, tries(NOTIFY_STEP)));
		expect(worst * 1000).toBeLessThan(DELIVERY_BUDGET_MS);
	});
});
