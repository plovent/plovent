/**
 * Subscriptions in the library object (API.md §5.40).
 *
 * PostHog's model cases that save one, ported from
 * `posthog/models/test/test_subscription_model.py` at `019dfc5109`: a
 * subscription made and its next date set; the date recomputed only when the
 * rule changes; what it sends, an insight or a dashboard; its delivery rows,
 * one an instance, gone with its insight; and the cap (`TestSubscriptionLimit`,
 * a plan's numeric limit standing for `SUBSCRIPTIONS_MAX`). The rule's own
 * cases are `rrule.test.ts`'s; a prompt, both kinds and neither are refused
 * by the API (`subscriptions.node.test.ts`). Left out: unsubscribe tokens
 * (no email here), AI windows and plans, analytics events, `delivery_config`,
 * plan tiers.
 *
 * And plovent's own: a schedule that would never deliver refused, naming its
 * field; the kind fixed; a dashboard's choice held to its tiles; a resume
 * scheduled from now, a due date kept across a change that leaves the rule;
 * the object's alarm as their schedule beside alerts'; deliveries kept 90
 * days.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import type { NewAlert } from "./alerts.ts";
import { LibraryDO } from "./object.ts";
import { isRefused, type Outcome } from "./refusals.ts";
import { nextDeliveryDate } from "./rrule.ts";
import { savepoints } from "./sql.ts";
import type { SubscriptionDeliveryParams } from "./subscription-deliveries.ts";
import {
	dashboardRow,
	deliveriesOf,
	insightRow,
	libraryOn,
	markInFlight,
	PROJECT,
	SETTINGS,
	subscriptionOf,
	subscriptionRow,
	tileRow,
} from "./subscriptions.fixture.ts";
import {
	DELIVERY_BUDGET_MS,
	type NewSubscription,
	resourceTypeOf,
	type StoredSubscription,
	type SubscriptionWritten,
} from "./subscriptions.ts";

const at = (iso: string) => Date.parse(iso);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

afterEach(() => {
	vi.useRealTimers();
});

/** What a write made, or the test fails on its refusal. */
function made<T>(outcome: Outcome<T> | null): T {
	if (outcome === null) throw new Error("nothing was there");
	if (isRefused(outcome)) throw new Error(`refused: ${JSON.stringify(outcome.refused)}`);
	return outcome;
}

/** The schedule's next date after `from`, PostHog's `set_next_delivery_date(from)`. */
const nextFrom = (subscription: StoredSubscription, now: number, from?: number) =>
	nextDeliveryDate(
		{
			frequency: subscription.frequency,
			interval: subscription.interval,
			count: subscription.count,
			byweekday: subscription.byweekday,
			bysetpos: subscription.bysetpos,
			start_date: subscription.start_date,
			until_date: subscription.until_date,
		},
		"UTC",
		now,
		from,
	);

describe("TestSubscription", () => {
	// PostHog's class travels to 2022-01-01.
	const NOW = at("2022-01-01T00:00:00Z");

	/** PostHog's `_create_insight_subscription`: weekly, every 2 weeks, from 2022-01-01, on a new insight. */
	function createInsightSubscription(fields: Partial<NewSubscription> = {}) {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const insight = insightRow(library);
		const outcome = library.subscriptions.create(
			{
				by: "tok_1",
				now: NOW,
				insight: String(insight),
				title: "My Subscription",
				frequency: "weekly",
				interval: 2,
				count: null,
				byweekday: null,
				bysetpos: null,
				start_date: at("2022-01-01T00:00:00Z"),
				until_date: null,
				enabled: true,
				...fields,
			},
			SETTINGS,
		);
		return { sql, library, insight, written: made<SubscriptionWritten>(outcome) };
	}

	it("test_creation: a subscription made, its next date its rule's", () => {
		const { written } = createInsightSubscription();
		const subscription = written.subscription.subscription;
		expect(subscription.title).toBe("My Subscription");
		expect(nextFrom(subscription, NOW, at("2022-01-02T00:00:00Z"))).toBe(
			at("2022-01-15T00:00:00Z"),
		);
	});

	it("test_update_next_delivery_date_on_save: a new subscription's next date is set, and ahead", () => {
		const { written } = createInsightSubscription();
		expect(written.subscription.subscription.next_delivery_date).toBeGreaterThanOrEqual(NOW);
	});

	it("test_only_updates_next_delivery_date_if_rrule_changes: a title leaves the date, a start moves it", () => {
		const { library, written } = createInsightSubscription();
		const id = written.subscription.subscription.id;
		const old = subscriptionOf(library, id)?.next_delivery_date;
		expect(old).not.toBeNull();
		// A change that does affect it.
		made(
			library.subscriptions.update(
				id,
				{ by: "tok_1", now: NOW, start_date: at("2023-01-01T00:00:00Z") },
				SETTINGS,
			),
		);
		const moved = subscriptionOf(library, id)?.next_delivery_date;
		expect(moved).not.toBe(old);
		// One that does not: PostHog's test changes the recipients too, which there are none of here.
		made(
			library.subscriptions.update(id, { by: "tok_1", now: NOW, title: "My new title" }, SETTINGS),
		);
		expect(subscriptionOf(library, id)?.next_delivery_date).toBe(moved);
	});

	describe("test_resource_type_derived_from_relation", () => {
		it("insight_relation: an insight's subscription sends an insight", () => {
			const { library, written } = createInsightSubscription();
			expect(resourceTypeOf(written.subscription.subscription)).toBe("insight");
			// Read back, as PostHog's `refresh_from_db`.
			expect(
				resourceTypeOf(
					subscriptionOf(library, written.subscription.subscription.id) as StoredSubscription,
				),
			).toBe("insight");
		});

		it("dashboard_relation: a dashboard's subscription sends a dashboard", () => {
			const sql = nodeSql();
			const library = libraryOn(sql);
			const dashboard = dashboardRow(library);
			const insight = insightRow(library);
			tileRow(library, dashboard, insight);
			const written = made(
				library.subscriptions.create(
					{
						by: "tok_1",
						now: NOW,
						dashboard,
						dashboard_export_insights: [insight],
						title: null,
						frequency: "weekly",
						interval: 1,
						count: null,
						byweekday: null,
						bysetpos: null,
						start_date: at("2022-01-01T00:00:00Z"),
						until_date: null,
						enabled: true,
					},
					SETTINGS,
				),
			);
			expect(resourceTypeOf(written.subscription.subscription)).toBe("dashboard");
			expect(
				resourceTypeOf(
					subscriptionOf(library, written.subscription.subscription.id) as StoredSubscription,
				),
			).toBe("dashboard");
		});
	});

	/** A delivery begun for a subscription marked in flight, as its Workflow's first step begins one. */
	function begin(library: ReturnType<typeof libraryOn>, id: number, instance: string, now = NOW) {
		return library.subscriptions.begin(
			{
				subscriptionId: id,
				instance,
				trigger: "scheduled",
				scheduledAt: now,
				listening: true,
				now,
				project: PROJECT,
			},
			SETTINGS,
		);
	}

	it("test_subscription_delivery_creation: a delivery begins `starting`, nothing yet recorded", () => {
		const { sql, library, written } = createInsightSubscription();
		const id = written.subscription.subscription.id;
		const instance = markInFlight(sql, id, "scheduled", NOW);
		const begun = begin(library, id, instance);
		expect("context" in begun).toBe(true);
		const [delivery] = deliveriesOf(library, id);
		expect(delivery).toMatchObject({
			status: "starting",
			subscription_id: id,
			instance,
			error: null,
			recipient_results: [],
			finished_at: null,
		});
	});

	it("test_duplicate_idempotency_key_raises: one delivery an instance", () => {
		const { sql, library, written } = createInsightSubscription();
		const id = written.subscription.subscription.id;
		const instance = markInFlight(sql, id, "scheduled", NOW);
		begin(library, id, instance);
		expect(() =>
			sql.exec(
				`INSERT INTO subscription_deliveries (id, subscription_id, instance, trigger_type, status, content_snapshot,
					created_at, last_updated_at) VALUES ('another', ?, ?, 'scheduled', 'starting', '{}', ?, ?)`,
				id,
				instance,
				NOW,
				NOW,
			),
		).toThrow(/UNIQUE/);
	});

	it("test_distinct_idempotency_keys_create_two_rows: two instances, two deliveries", () => {
		const { sql, library, written } = createInsightSubscription();
		const id = written.subscription.subscription.id;
		const first = begin(library, id, markInFlight(sql, id, "scheduled", NOW, "run-1"));
		const second = begin(library, id, markInFlight(sql, id, "scheduled", NOW, "run-2"));
		const ids = [first, second].map((one) => ("context" in one ? one.context.delivery_id : null));
		expect(ids[0]).not.toBe(ids[1]);
		expect(deliveriesOf(library, id)).toHaveLength(2);
	});

	it("test_subscription_delivery_get_or_create_idempotency: the same instance begun twice is one delivery", () => {
		const { sql, library, written } = createInsightSubscription();
		const id = written.subscription.subscription.id;
		const instance = markInFlight(sql, id, "scheduled", NOW);
		const first = begin(library, id, instance);
		const again = begin(library, id, instance);
		expect("context" in first && "context" in again).toBe(true);
		expect("context" in first && first.context.delivery_id).toBe(
			"context" in again && again.context.delivery_id,
		);
		expect(deliveriesOf(library, id)).toHaveLength(1);
	});

	it("test_subscription_delivery_cascades_on_subscription_delete: deleting its insight takes it and its deliveries", () => {
		const { sql, library, insight, written } = createInsightSubscription();
		const id = written.subscription.subscription.id;
		begin(library, id, markInFlight(sql, id, "scheduled", NOW));
		expect(deliveriesOf(library, id)).toHaveLength(1);
		// PostHog deletes the insight's row; here its soft delete takes the subscription, as PostHog's does.
		library.updateInsight(String(insight), { by: "tok_1", now: NOW, deleted: true });
		expect(subscriptionOf(library, id)).toBeNull();
		expect(
			sql.exec<{ n: number }>("SELECT count(*) AS n FROM subscription_deliveries").toArray()[0]?.n,
		).toBe(0);
	});
});

describe("TestSubscriptionLimit", () => {
	const NOW = at("2022-01-01T00:00:00Z");
	const newOne = (insight: number): NewSubscription => ({
		by: "tok_1",
		now: NOW,
		insight: String(insight),
		title: null,
		frequency: "daily",
		interval: 1,
		count: null,
		byweekday: null,
		bysetpos: null,
		start_date: at("2022-01-01T00:00:00Z"),
		until_date: null,
		enabled: true,
	});

	describe("test_paid_org_numeric_limit (the plan's limit as SUBSCRIPTIONS_MAX)", () => {
		it.each([
			["under_limit", 3, 2, null],
			["at_limit", 3, 3, "3"],
			["over_limit", 3, 4, "3"],
			["zero_allowance", 0, 0, "0"],
		] as const)("%s", (_name, limit, count, expected) => {
			const sql = nodeSql();
			const library = libraryOn(sql);
			const insight = insightRow(library);
			for (let i = 0; i < count; i++) subscriptionRow(sql, { insight }, NOW);
			const outcome = library.subscriptions.create(newOne(insight), {
				timezone: "UTC",
				maxSubscriptions: limit,
			});
			if (expected === null) {
				expect(isRefused(outcome)).toBe(false);
				return;
			}
			expect(isRefused(outcome)).toBe(true);
			if (isRefused(outcome)) {
				expect(outcome.refused.detail).toBe(
					`Your team has reached the limit of ${limit} subscriptions.`,
				);
				expect(outcome.refused.detail).toContain(expected);
			}
		});
	});

	it("test_soft_deleted_excluded_from_count: a deleted subscription frees its place, a paused one does not", () => {
		const sql = nodeSql();
		const library = libraryOn(sql);
		const insight = insightRow(library);
		const settings = { timezone: "UTC", maxSubscriptions: 5 };
		for (let i = 0; i < 5; i++) subscriptionRow(sql, { insight, enabled: i !== 0 }, NOW);
		expect(isRefused(library.subscriptions.create(newOne(insight), settings))).toBe(true);
		sql.exec("UPDATE subscriptions SET deleted = 1");
		expect(isRefused(library.subscriptions.create(newOne(insight), settings))).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// plovent's own.

describe("a subscription's writes (plovent's own)", () => {
	const NOW = at("2026-10-07T12:00:00Z");
	const base = (insight: number): NewSubscription => ({
		by: "tok_1",
		now: NOW,
		insight: String(insight),
		title: null,
		frequency: "daily",
		interval: 1,
		count: null,
		byweekday: null,
		bysetpos: null,
		start_date: at("2026-10-01T09:00:00Z"),
		until_date: null,
		enabled: true,
	});

	it.each([
		["until_date", { until_date: at("2026-10-05T00:00:00Z") }],
		["count", { count: 3 }],
		["byweekday", { interval: 7, byweekday: ["friday"] }],
	] as const)("refuses a schedule that would never deliver, naming %s", (attr, fields) => {
		const library = libraryOn(nodeSql());
		const outcome = library.subscriptions.create(
			{ ...base(insightRow(library)), ...fields } as NewSubscription,
			SETTINGS,
		);
		expect(isRefused(outcome) && outcome.refused).toMatchObject({
			status: 400,
			attr,
		});
		expect(isRefused(outcome) && outcome.refused.detail).toContain("never deliver");
	});

	it("keeps its kind: an insight's takes no dashboard, a dashboard's no insight", () => {
		const library = libraryOn(nodeSql());
		const insight = insightRow(library);
		const dashboard = dashboardRow(library);
		tileRow(library, dashboard, insight);
		const one = made(library.subscriptions.create(base(insight), SETTINGS)).subscription
			.subscription;
		const refused = library.subscriptions.update(
			one.id,
			{ by: "tok_1", now: NOW, dashboard, dashboard_export_insights: [insight] },
			SETTINGS,
		);
		expect(refused && isRefused(refused) && refused.refused.attr).toBe("dashboard");
		const other = made(
			library.subscriptions.create(
				{ ...base(insight), insight: undefined, dashboard, dashboard_export_insights: [insight] },
				SETTINGS,
			),
		).subscription.subscription;
		const again = library.subscriptions.update(
			other.id,
			{ by: "tok_1", now: NOW, insight: String(insight) },
			SETTINGS,
		);
		expect(again && isRefused(again) && again.refused.attr).toBe("insight");
	});

	it("holds a dashboard's chosen insights to its live tiles' insights, none deleted", () => {
		const library = libraryOn(nodeSql());
		const dashboard = dashboardRow(library);
		const on = insightRow(library);
		const off = insightRow(library);
		const gone = insightRow(library, { deleted: true });
		tileRow(library, dashboard, on);
		tileRow(library, dashboard, gone);
		const outcome = library.subscriptions.create(
			{ ...base(on), insight: undefined, dashboard, dashboard_export_insights: [on, off, gone] },
			SETTINGS,
		);
		expect(isRefused(outcome) && outcome.refused).toMatchObject({
			attr: "dashboard_export_insights",
			detail: `\`dashboard_export_insights\` must name insights on this dashboard's tiles, none of them deleted: ${[off, gone].sort((a, b) => a - b).join(", ")} are not.`,
		});
	});

	it("schedules a resumed subscription from now: a pause is not caught up", () => {
		const library = libraryOn(nodeSql());
		const one = made(library.subscriptions.create(base(insightRow(library)), SETTINGS)).subscription
			.subscription;
		expect(one.next_delivery_date).toBe(at("2026-10-08T09:00:00Z"));
		made(library.subscriptions.update(one.id, { by: "tok_1", now: NOW, enabled: false }, SETTINGS));
		// Paused, it keeps its date; the alarm passes it by.
		expect(subscriptionOf(library, one.id)?.next_delivery_date).toBe(at("2026-10-08T09:00:00Z"));
		const later = at("2026-10-12T08:50:00Z");
		const resumed = made(
			library.subscriptions.update(one.id, { by: "tok_1", now: later, enabled: true }, SETTINGS),
		);
		expect(resumed.sends).toBe(true);
		// Within 15 minutes of now is never scheduled: the 12th's 09:00 is passed over.
		expect(subscriptionOf(library, one.id)?.next_delivery_date).toBe(at("2026-10-13T09:00:00Z"));
	});

	it("keeps a due date across a change that leaves its rule: the delivery due is not passed over", () => {
		const library = libraryOn(nodeSql());
		const one = made(library.subscriptions.create(base(insightRow(library)), SETTINGS)).subscription
			.subscription;
		expect(one.next_delivery_date).toBe(at("2026-10-08T09:00:00Z"));
		// The 8th's 09:00 has come, its delivery not yet started, when the title changes.
		const late = at("2026-10-08T09:05:00Z");
		made(
			library.subscriptions.update(one.id, { by: "tok_1", now: late, title: "Daily" }, SETTINGS),
		);
		expect(subscriptionOf(library, one.id)?.next_delivery_date).toBe(at("2026-10-08T09:00:00Z"));
		// A change to the rule schedules it again, from now.
		made(library.subscriptions.update(one.id, { by: "tok_1", now: late, interval: 2 }, SETTINGS));
		expect(subscriptionOf(library, one.id)?.next_delivery_date).toBe(at("2026-10-09T09:00:00Z"));
	});

	it("sends on a write only where what it sends changed, or it was resumed", () => {
		const library = libraryOn(nodeSql());
		const dashboard = dashboardRow(library);
		const [a, b] = [insightRow(library), insightRow(library)];
		tileRow(library, dashboard, a as number);
		tileRow(library, dashboard, b as number);
		const one = made(
			library.subscriptions.create(
				{
					...base(a as number),
					insight: undefined,
					dashboard,
					dashboard_export_insights: [a as number],
				},
				SETTINGS,
			),
		);
		expect(one.sends).toBe(true);
		const id = one.subscription.subscription.id;
		const titled = made(
			library.subscriptions.update(id, { by: "tok_1", now: NOW, title: "x" }, SETTINGS),
		);
		expect(titled.sends).toBe(false);
		const same = made(
			library.subscriptions.update(
				id,
				{ by: "tok_1", now: NOW, dashboard_export_insights: [a as number] },
				SETTINGS,
			),
		);
		expect(same.sends).toBe(false);
		const chosen = made(
			library.subscriptions.update(
				id,
				{ by: "tok_1", now: NOW, dashboard_export_insights: [b as number, a as number] },
				SETTINGS,
			),
		);
		expect(chosen.sends).toBe(true);
		expect(chosen.subscription.subscription.dashboard_export_insights).toEqual([b, a]);
	});

	it("restores a deleted subscription within the cap, and finds it only to restore it", () => {
		const library = libraryOn(nodeSql());
		const insight = insightRow(library);
		const one = made(library.subscriptions.create(base(insight), SETTINGS)).subscription
			.subscription;
		made(library.subscriptions.update(one.id, { by: "tok_1", now: NOW, deleted: true }, SETTINGS));
		expect(library.subscriptions.get(one.id)).toBeNull();
		expect(
			library.subscriptions.update(one.id, { by: "tok_1", now: NOW, title: "x" }, SETTINGS),
		).toBeNull();
		made(library.subscriptions.create(base(insight), { timezone: "UTC", maxSubscriptions: 1 }));
		const over = library.subscriptions.update(
			one.id,
			{ by: "tok_1", now: NOW, deleted: false },
			{ timezone: "UTC", maxSubscriptions: 1 },
		);
		expect(over && isRefused(over)).toBe(true);
		made(library.subscriptions.update(one.id, { by: "tok_1", now: NOW, deleted: false }, SETTINGS));
		expect(library.subscriptions.get(one.id)).not.toBeNull();
	});
});

// ---------------------------------------------------------------------------
// The object's alarm, as their schedule.

interface Started {
	id: string;
	params: SubscriptionDeliveryParams;
}

function objectWith(options: { deliveries?: "none" | "failing" } = {}) {
	const sql = nodeSql();
	const alarms: number[] = [];
	const started: Started[] = [];
	let failing = options.deliveries === "failing";
	const ctx = {
		storage: {
			sql,
			transactionSync: savepoints(sql),
			setAlarm: async (time: number) => {
				alarms.push(time);
			},
		},
	};
	const env =
		options.deliveries === "none"
			? {}
			: {
					SUBSCRIPTION_DELIVERIES: {
						createBatch: async (batch: Started[]) => {
							if (failing) throw new Error("the Workflows service said no");
							// Idempotent: an instance already started is passed over.
							const fresh = batch.filter((one) => !started.some((s) => s.id === one.id));
							started.push(...fresh);
							return fresh.map((one) => ({ id: one.id }));
						},
					},
					ALERT_CHECKS: { create: async () => ({}) },
				};
	const object = new LibraryDO(ctx as never, env as never);
	// The object learns its project on its first call, as the API's first call tells it.
	object.subscription(PROJECT, 0);
	const library = libraryOn(sql);
	return {
		sql,
		object,
		library,
		alarms,
		started,
		recover: () => {
			failing = false;
		},
	};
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

describe("the alarm, as subscriptions' schedule (plovent's own)", () => {
	const NOW = at("2026-10-07T08:00:00Z");
	const DUE = at("2026-10-07T09:00:00Z");
	const daily = (insight: string, now = NOW): NewSubscription => ({
		by: "tok_1",
		now,
		insight,
		title: null,
		frequency: "daily",
		interval: 1,
		count: null,
		byweekday: null,
		bysetpos: null,
		start_date: at("2026-10-01T09:00:00Z"),
		until_date: null,
		enabled: true,
	});

	it("starts each due subscription once, at its time, as an instance named for it and when it was due", async () => {
		const { object, library, alarms, started } = objectWith();
		const id = made(await object.createSubscription(PROJECT, daily(String(insightRow(library)))))
			.subscription.subscription.id;
		// Armed for its time, any minute: PostHog's runs at :00 and :30.
		expect(alarms.at(-1)).toBe(DUE);
		await tick(object, DUE - MINUTE);
		expect(started).toEqual([]);
		await tick(object, DUE);
		expect(started).toEqual([
			{
				id: `subscription-${id}-${DUE}`,
				params: { project: PROJECT, subscriptionId: id, trigger: "scheduled", scheduledAt: DUE },
			},
		]);
		// In flight: never started twice; the alarm wakes when its two hours run out.
		await tick(object, DUE + MINUTE);
		expect(started).toHaveLength(1);
		expect(alarms.at(-1)).toBe(DUE + DELIVERY_BUDGET_MS);
	});

	it("tries a start the Workflows service refused again a minute later, as the same delivery", async () => {
		const { object, library, alarms, started, recover } = objectWith({ deliveries: "failing" });
		const id = made(await object.createSubscription(PROJECT, daily(String(insightRow(library)))))
			.subscription.subscription.id;
		await tick(object, DUE);
		expect(started).toEqual([]);
		expect(alarms.at(-1)).toBe(DUE + MINUTE);
		recover();
		await tick(object, DUE + MINUTE);
		expect(started.map((one) => one.id)).toEqual([`subscription-${id}-${DUE}`]);
	});

	it("starts one whose delivery ran out its two hours anew, under a new name", async () => {
		const { object, library, started } = objectWith();
		const id = made(await object.createSubscription(PROJECT, daily(String(insightRow(library)))))
			.subscription.subscription.id;
		await tick(object, DUE);
		const late = DUE + DELIVERY_BUDGET_MS;
		await tick(object, late);
		expect(started.map((one) => one.id)).toEqual([
			`subscription-${id}-${DUE}`,
			`subscription-${id}-${DUE}-${late}`,
		]);
	});

	it("starts nothing without SUBSCRIPTION_DELIVERIES, and wakes only to prune", async () => {
		const { object, library, alarms } = objectWith({ deliveries: "none" });
		made(await object.createSubscription(PROJECT, daily(String(insightRow(library)))));
		expect(alarms).toEqual([]);
	});

	it("is one alarm with alerts': it wakes for whichever is due first", async () => {
		const { object, library, alarms } = objectWith();
		const insight = insightRow(library);
		const alert: NewAlert = {
			by: "tok_1",
			now: NOW,
			insight,
			name: "an alert",
			enabled: true,
			condition: { type: "absolute_value" },
			config: { type: "TrendsAlertConfig", series_index: 0 },
			threshold: { configuration: { type: "absolute", bounds: { upper: 10 } } },
			detector_config: null,
			calculation_interval: "daily",
			evaluation_delay_intervals: 0,
			skip_weekend: false,
			schedule_restriction: null,
			schedule_start_time: "23:00",
			snoozed_until: null,
		};
		await object.createAlert(PROJECT, alert);
		const alertAt = alarms.at(-1) as number;
		made(await object.createSubscription(PROJECT, daily(String(insight))));
		expect(alarms.at(-1)).toBe(Math.min(alertAt, DUE));
	});

	it("passes over a deleted dashboard's subscription, and an insight deleted with it; restored, both are due at once", async () => {
		const { sql, object, library, started } = objectWith();
		const dashboard = dashboardRow(library);
		const insight = insightRow(library);
		tileRow(library, dashboard, insight);
		const onDashboard = subscriptionRow(
			sql,
			{ dashboard, dashboard_export_insights: [insight], start_date: at("2026-10-01T09:00:00Z") },
			NOW,
		);
		const onInsight = subscriptionRow(
			sql,
			{ insight, start_date: at("2026-10-01T09:00:00Z") },
			NOW,
		);
		library.updateDashboard(dashboard, {
			by: "tok_1",
			now: NOW,
			deleted: true,
			delete_insights: true,
		});
		await tick(object, DUE);
		expect(started).toEqual([]);
		// The insight's soft delete with its dashboard is PostHog's `delete_insights`: its subscriptions are kept.
		expect(subscriptionOf(library, onInsight)).not.toBeNull();
		library.updateDashboard(dashboard, { by: "tok_1", now: DUE + DAY, deleted: false });
		await tick(object, DUE + DAY);
		const byId = (a: number, b: number) => a - b;
		expect(started.map((one) => one.params.subscriptionId).sort(byId)).toEqual(
			[onDashboard, onInsight].sort(byId),
		);
	});

	it("sets the alarm at once when a dashboard is restored with an overdue subscription", async () => {
		const { object, library, alarms } = objectWith();
		const dashboard = dashboardRow(library);
		const insight = insightRow(library);
		tileRow(library, dashboard, insight);
		made(
			await object.createSubscription(PROJECT, {
				...daily(String(insight)),
				insight: undefined,
				dashboard,
				dashboard_export_insights: [insight],
			}),
		);
		await object.updateDashboard(PROJECT, dashboard, { by: "tok_1", now: NOW, deleted: true });
		const restored = DUE + DAY;
		await object.updateDashboard(PROJECT, dashboard, {
			by: "tok_1",
			now: restored,
			deleted: false,
		});
		expect(alarms.at(-1)).toBe(restored);
	});

	it("keeps deliveries 90 days, pruned once a day", async () => {
		const { sql, object, library } = objectWith();
		const id = subscriptionRow(sql, { insight: insightRow(library) }, NOW);
		const old = NOW - 91 * DAY;
		for (const [n, when] of [old, NOW - DAY].entries()) {
			sql.exec(
				`INSERT INTO subscription_deliveries (id, subscription_id, instance, trigger_type, status, content_snapshot,
					created_at, last_updated_at) VALUES (?, ?, ?, 'manual', 'completed', '{}', ?, ?)`,
				`d${n}`,
				id,
				`i${n}`,
				when,
				when,
			);
		}
		await tick(object, NOW);
		expect(deliveriesOf(library, id).map((one) => one.id)).toEqual(["d1"]);
	});
});
