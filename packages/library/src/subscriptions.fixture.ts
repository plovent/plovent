/**
 * Subscriptions for the library's tests (API.md §5.40): the object's work on
 * `node:sqlite`, rows written straight to its tables as PostHog's tests write
 * models with the ORM (`Subscription.objects.create`, which computes the next
 * date as the model's `save` does), and a delivery run as its Workflow runs
 * one (`runSubscriptionDelivery`) over the object's book, each step tried as
 * its policy allows and told which try it is.
 *
 * PostHog's own factory (`create_subscription`) lives in its `ee/` tests and
 * is not read: `subscriptionRow`'s defaults are plovent's — a daily
 * subscription from 09:00 UTC on 1 January 2022 — chosen so that PostHog's
 * cases' timings hold.
 */

import type { ActiveAlertDestination } from "@plovent/alerts";
import { insightRow } from "./alerts.fixture.ts";
import { Library } from "./object.ts";
import { nextDeliveryDate, type Schedule } from "./rrule.ts";
import type { Sql } from "./sql.ts";
import {
	type AskedInsight,
	type DeliveryRun,
	type DeliverySteps,
	jsonBytes,
	runSubscriptionDelivery,
	type SubscriptionDeliveryKit,
	type SubscriptionDeliveryObject,
} from "./subscription-deliveries.ts";
import type {
	StoredDelivery,
	StoredSubscription,
	SubscriptionSettings,
	TriggerType,
} from "./subscriptions.ts";

export { insightRow };

export const PROJECT = "test";

/** The project's settings: UTC, PostHog's dates; the deployment's cap. */
export const SETTINGS: SubscriptionSettings = { timezone: "UTC", maxSubscriptions: 200 };

/** A destination that took an event: a webhook's. */
export const WEBHOOK: ActiveAlertDestination = {
	id: "0190f0aa-0000-7000-8000-00000000beef",
	name: "Webhook example.com",
	destination_type: "webhook",
};

/** A dashboard written straight to its table: its id. */
export function dashboardRow(
	library: Library,
	fields: { name?: string; deleted?: boolean; filters?: Record<string, unknown> } = {},
	now = Date.parse("2022-01-01T00:00:00Z"),
): number {
	return library.dashboards.insert({
		name: fields.name ?? "dashboard",
		description: "",
		pinned: false,
		filters: fields.filters ?? {},
		tags: [],
		creation_mode: "default",
		deleted: fields.deleted ?? false,
		created_at: now,
		created_by: "tok_1",
		agent_made: false,
		updated_at: now,
	});
}

/** An insight put on a dashboard straight in its table, PostHog's `DashboardTile.objects.create`: its id. */
export function tileRow(
	library: Library,
	dashboardId: number,
	insightId: number,
	fields: { y?: number; x?: number; filters?: Record<string, unknown>; deleted?: boolean } = {},
): number {
	return library.dashboards.insertTile({
		dashboard_id: dashboardId,
		insight_id: insightId,
		text_id: null,
		layouts: fields.y === undefined ? {} : { sm: { x: fields.x ?? 0, y: fields.y, w: 6, h: 5 } },
		color: null,
		filters_overrides: fields.filters ?? {},
		show_description: null,
		transparent_background: null,
		deleted: fields.deleted ?? false,
	});
}

/** A text put on a dashboard straight in its tables, PostHog's `Text` and its tile: the tile's id. */
export function textTileRow(
	library: Library,
	dashboardId: number,
	body: string,
	y: number,
): number {
	const now = Date.parse("2022-01-01T00:00:00Z");
	const text = library.dashboards.insertText({
		body,
		created_at: now,
		created_by: "tok_1",
		last_modified_at: now,
		last_modified_by: null,
	});
	return library.dashboards.insertTile({
		dashboard_id: dashboardId,
		insight_id: null,
		text_id: text,
		layouts: { sm: { x: 0, y, w: 6, h: 5 } },
		color: null,
		filters_overrides: {},
		show_description: null,
		transparent_background: null,
		deleted: false,
	});
}

export interface SubscriptionFields {
	insight?: number;
	dashboard?: number;
	dashboard_export_insights?: number[];
	title?: string | null;
	frequency?: string;
	interval?: number;
	count?: number | null;
	byweekday?: string[] | null;
	bysetpos?: number | null;
	start_date?: number;
	until_date?: number | null;
	enabled?: boolean;
	deleted?: boolean;
	/** Where given, kept as given, as PostHog's tests set it; else the rule's next after now. */
	next_delivery_date?: number | null;
	created_at?: number;
}

/**
 * A subscription written straight to its table, PostHog's
 * `Subscription.objects.create`: checked by nothing, its next date the
 * rule's next after now, as the model's `save` computes it. Its id.
 */
export function subscriptionRow(
	sql: Sql,
	fields: SubscriptionFields,
	now = Date.parse("2022-01-01T00:00:00Z"),
	zone = "UTC",
): number {
	const schedule: Schedule = {
		frequency: fields.frequency ?? "daily",
		interval: fields.interval ?? 1,
		count: fields.count ?? null,
		byweekday: fields.byweekday ?? null,
		bysetpos: fields.bysetpos ?? null,
		start_date: fields.start_date ?? Date.parse("2022-01-01T09:00:00Z"),
		until_date: fields.until_date ?? null,
	};
	const next =
		fields.next_delivery_date !== undefined
			? fields.next_delivery_date
			: nextDeliveryDate(schedule, zone, now);
	sql.exec(
		`INSERT INTO subscriptions (insight_id, dashboard_id, title, frequency, interval, count, byweekday, bysetpos,
			start_date, until_date, next_delivery_date, enabled, deleted, created_at, created_by, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		fields.insight ?? null,
		fields.dashboard ?? null,
		fields.title === undefined ? "My Subscription" : fields.title,
		schedule.frequency,
		schedule.interval,
		schedule.count,
		schedule.byweekday === null ? null : JSON.stringify(schedule.byweekday),
		schedule.bysetpos,
		schedule.start_date,
		schedule.until_date,
		next,
		fields.enabled === false ? 0 : 1,
		fields.deleted ? 1 : 0,
		fields.created_at ?? now,
		"tok_1",
		fields.created_at ?? now,
	);
	const id = sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").toArray()[0]?.id ?? 0;
	for (const [position, insightId] of (fields.dashboard_export_insights ?? []).entries()) {
		sql.exec(
			"INSERT INTO subscription_insights (subscription_id, insight_id, position) VALUES (?, ?, ?)",
			id,
			insightId,
			position,
		);
	}
	return id;
}

/** Columns of a subscription changed straight in its table, PostHog's `filter(...).update(...)`. */
export function updateSubscriptionRow(sql: Sql, id: number, fields: Record<string, unknown>): void {
	for (const [column, value] of Object.entries(fields)) {
		const stored = typeof value === "boolean" ? (value ? 1 : 0) : value;
		sql.exec(`UPDATE subscriptions SET ${column} = ? WHERE id = ?`, stored, id);
	}
}

/** The subscription as kept. */
export const subscriptionOf = (library: Library, id: number): StoredSubscription | null =>
	library.subscriptions.row(id);

/** Its deliveries, newest first. */
export const deliveriesOf = (library: Library, id: number): StoredDelivery[] =>
	library.subscriptions.deliveries(id, { limit: 500 }).deliveries;

/** The object's book, as a delivery's Workflow asks it through the object's client. */
export function bookObject(
	library: Library,
	settings: SubscriptionSettings = SETTINGS,
): SubscriptionDeliveryObject {
	const book = library.subscriptions;
	return {
		beginSubscriptionDelivery: async (start) => book.begin(start, settings),
		subscriptionDeliveryWanted: async (id) => book.wanted(id),
		finishSubscriptionDelivery: async (instance, result, now) =>
			book.finish(instance, result, now, settings),
	};
}

/** The most a Workflow keeps of a step's result: past it, the step fails. */
const MAX_STEP_RESULT_BYTES = 1024 * 1024;

/**
 * Steps as a Workflow runs them, with no waiting: each tried as its policy
 * allows, told which try it is, its result held to a Workflow's 1 MiB, its
 * name logged each time it ends, `failed` where it threw.
 */
export function testSteps(log: string[] = []): DeliverySteps {
	return {
		async do(name, config, run) {
			const tries = (config.retries?.limit ?? 0) + 1;
			let failure: unknown;
			for (let attempt = 1; attempt <= tries; attempt++) {
				try {
					const value = await run({ attempt });
					if (jsonBytes(value ?? null) > MAX_STEP_RESULT_BYTES)
						throw new Error(`${name}'s result is over the 1 MiB a Workflow keeps of a step's`);
					log.push(name);
					return value;
				} catch (error) {
					log.push(`${name} failed`);
					failure = error;
				}
			}
			throw failure;
		},
	};
}

/** What a delivery's kit was asked and sent. */
export interface KitLog {
	asked: AskedInsight[];
	emitted: Array<{ event: string; properties: Record<string, unknown>; uuid: string }>;
}

/**
 * A kit whose questions are answered by `answer` — its saved question, as
 * the test's own `ask` would lay and ask it — whose listeners are `listening`
 * and whose events reach `targets`, logging what it was asked and sent.
 */
export function testKit(
	answer: (insight: AskedInsight, asked: number) => unknown,
	options: {
		targets?: (sent: number) => ActiveAlertDestination[] | Promise<ActiveAlertDestination[]>;
		listening?: ActiveAlertDestination[];
		reads?: number;
	} = {},
): SubscriptionDeliveryKit & KitLog {
	const asked: AskedInsight[] = [];
	const emitted: KitLog["emitted"] = [];
	return {
		asked,
		emitted,
		ask: async (insight, { read }) => {
			asked.push(insight);
			const out = await answer(insight, asked.length);
			if (options.reads !== undefined) read(options.reads);
			return { question: insight.question, answer: out };
		},
		listening: async () => options.listening ?? [WEBHOOK],
		emit: async (event) => {
			emitted.push(event);
			return options.targets ? options.targets(emitted.length) : [WEBHOOK];
		},
	};
}

/** A delivery's Workflow instance, marked in flight on its subscription as its start marks it. */
export function markInFlight(
	sql: Sql,
	id: number,
	trigger: TriggerType,
	now: number,
	instance = trigger === "scheduled"
		? `subscription-${id}-${now}`
		: `subscription-${id}-${trigger}-${now}`,
): string {
	sql.exec(
		trigger === "scheduled"
			? "UPDATE subscriptions SET in_flight = ?, in_flight_until = ? WHERE id = ?"
			: "UPDATE subscriptions SET test_in_flight = ?, test_in_flight_until = ? WHERE id = ?",
		instance,
		now + 2 * 60 * 60_000,
		id,
	);
	return instance;
}

/**
 * One delivery of a subscription, now, as its Workflow runs it, marked in
 * flight first as the alarm or the API marks it: what it recorded, and the
 * steps it ran, in order.
 */
export async function deliverNow(
	sql: Sql,
	library: Library,
	id: number,
	kit: SubscriptionDeliveryKit,
	now: number,
	options: { trigger?: TriggerType; scheduledAt?: number | null; instance?: string } = {},
): Promise<DeliveryRun & { steps: string[] }> {
	const trigger = options.trigger ?? "scheduled";
	const scheduledAt =
		options.scheduledAt !== undefined
			? options.scheduledAt
			: trigger === "scheduled"
				? (library.subscriptions.row(id)?.next_delivery_date ?? null)
				: null;
	const instance = options.instance ?? markInFlight(sql, id, trigger, now);
	const log: string[] = [];
	const run = await runSubscriptionDelivery(
		testSteps(log),
		bookObject(library),
		kit,
		{ project: PROJECT, subscriptionId: id, trigger, scheduledAt, instance },
		() => now,
	);
	return { ...run, steps: log };
}

/** A trend's answer as `/v0/query` gives it, of one series' total. */
export const totalAnswer = (total: number, label = "$pageview") => ({
	kind: "trend",
	results: {
		periods: ["2022-02-01T00:00:00Z"],
		series: [{ series: 0, label, event: label, math: "total", values: [total], total }],
	},
	meta: { sql: "SELECT 1", cached: false },
});

/** An error as the API throws one: its status, and its body's code and detail. */
export const apiError = (status: number, code: string, detail: string): Error =>
	Object.assign(new Error(detail), {
		status,
		body: { type: status >= 500 ? "server_error" : "invalid_request", code, detail },
	});

/** A fresh object's work on this SQL. */
export const libraryOn = (sql: Sql) => new Library(sql);
