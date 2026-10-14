/**
 * Subscriptions (API.md §5.40): PostHog's `Subscription` and its
 * `SubscriptionDelivery` (`products/exports/backend/models/subscription.py`
 * at `019dfc5109`), kept in the project's library object beside the
 * insights and dashboards they send, as alerts are, so that what PostHog
 * does across its tables is one transaction here: an insight's soft delete
 * takes its subscriptions and their history with it, a dashboard's chosen
 * insights are checked against its tiles as they are, and a delivery reads
 * its subscription, insights and dashboard as one.
 *
 * The schedule is PostHog's rule (`rrule.ts`) in the project's zone, its
 * next date recomputed only when the rule changes, as PostHog's `save`
 * recomputes it; a resumed subscription is scheduled from now, a pause not
 * caught up. The object's alarm, the alerts' schedule, is theirs too: each
 * due subscription is marked in flight and started as a Workflow instance
 * (`subscription-deliveries.ts`), which asks each of its insights'
 * questions and hands the answers to the project's internal destinations as
 * `$subscription_delivered`. Deliveries are kept 90 days, without answers.
 *
 * What a write sends is read by the API; this refuses what only the stored
 * state can refuse — an insight or dashboard that is not there, insights
 * not on the dashboard, a schedule that would never deliver, the cap — and
 * keeps the rest.
 */

import { type ActiveAlertDestination, type AlertDelivery, deliveryReceipts } from "@plovent/alerts";
import { MIN_BILLED_BYTES, PRICE_PER_BYTE } from "@plovent/query";
import { uuidT } from "@plovent/schema";
import type { DashboardsState, StoredDashboard, StoredTile } from "./dashboards.ts";
import type { InsightsState, StoredInsight } from "./insights.ts";
import { sortByLayout } from "./layouts.ts";
import { type LibraryRefusal, type Outcome, refuse, written } from "./refusals.ts";
import {
	neverOnItsWeekday,
	nextDeliveryDate,
	type Schedule,
	scheduleKey,
	scheduleSummary,
} from "./rrule.ts";
import { parsed, type Sql, type Transact } from "./sql.ts";

/** The subscriptions' tables, as migration 10 makes them. Times are epoch ms, JSON is text. */
export const SUBSCRIPTION_TABLES: readonly string[] = [
	`CREATE TABLE subscriptions (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		insight_id INTEGER,
		dashboard_id INTEGER,
		title TEXT,
		frequency TEXT NOT NULL,
		interval INTEGER NOT NULL DEFAULT 1,
		count INTEGER,
		byweekday TEXT,
		bysetpos INTEGER,
		start_date INTEGER NOT NULL,
		until_date INTEGER,
		next_delivery_date INTEGER,
		enabled INTEGER NOT NULL DEFAULT 1,
		deleted INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		in_flight TEXT,
		in_flight_until INTEGER,
		start_retry INTEGER NOT NULL DEFAULT 0,
		test_in_flight TEXT,
		test_in_flight_until INTEGER,
		CHECK ((insight_id IS NULL) <> (dashboard_id IS NULL))
	)`,
	"CREATE INDEX subscriptions_by_insight ON subscriptions (insight_id) WHERE insight_id IS NOT NULL",
	"CREATE INDEX subscriptions_by_dashboard ON subscriptions (dashboard_id) WHERE dashboard_id IS NOT NULL",
	`CREATE TABLE subscription_insights (
		subscription_id INTEGER NOT NULL,
		insight_id INTEGER NOT NULL,
		position INTEGER NOT NULL,
		PRIMARY KEY (subscription_id, insight_id)
	) WITHOUT ROWID`,
	`CREATE TABLE subscription_deliveries (
		id TEXT PRIMARY KEY,
		subscription_id INTEGER NOT NULL,
		instance TEXT NOT NULL UNIQUE,
		trigger_type TEXT NOT NULL,
		scheduled_at INTEGER,
		status TEXT NOT NULL,
		content_snapshot TEXT NOT NULL,
		recipient_results TEXT NOT NULL DEFAULT '[]',
		error TEXT,
		scanned_bytes INTEGER,
		billed_bytes INTEGER,
		cost_usd REAL,
		created_at INTEGER NOT NULL,
		last_updated_at INTEGER NOT NULL,
		finished_at INTEGER
	)`,
	"CREATE INDEX subscription_deliveries_by_subscription ON subscription_deliveries (subscription_id, created_at, id)",
	"CREATE TABLE subscription_test_deliveries (at INTEGER NOT NULL)",
	"CREATE TABLE subscription_jobs (name TEXT PRIMARY KEY, at INTEGER NOT NULL)",
];

/** How a delivery started: PostHog's `SubscriptionTriggerType`. */
export const TRIGGER_TYPES = ["scheduled", "manual", "target_change"] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

/** Where a delivery stands: PostHog's `SubscriptionDelivery.Status`. */
export const DELIVERY_STATUSES = ["starting", "completed", "failed", "skipped"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** `SUBSCRIPTIONS_MAX` unless set, as `ALERTS_MAX`: PostHog's plans' limits are a deployment's here. */
export const DEFAULT_MAX_SUBSCRIPTIONS = 200;
/** The most insights a delivery sends: a dashboard's selection, PostHog's `max 10`. */
export const MAX_SUBSCRIPTION_INSIGHTS = 10;
/** How long a delivery may run, PostHog's child workflow's `execution_timeout`: what it is in flight for. */
export const DELIVERY_BUDGET_MS = 2 * 60 * 60_000;
/** How long deliveries are kept, as destinations' logs are. */
export const DELIVERY_RETENTION_DAYS = 90;
/** PostHog's test delivery throttle: 10 a minute a project. */
export const SUBSCRIPTION_TESTS_PER_MINUTE = 10;
/** A page of a subscription's deliveries, PostHog's cursor page. */
export const DELIVERIES_PAGE = 50;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** How long after a Workflow would not start one is tried again. */
const START_RETRY_MS = MINUTE_MS;

/** PostHog's words for a delivery with nothing to send (`ProcessSubscriptionWorkflow`). */
export const NO_EXPORTABLE_INSIGHTS_MESSAGE =
	"This subscription has no available insights to export. Add insights to the dashboard or update the subscription's insight selection.";

/** Why a delivery had nothing to send: PostHog's `NoExportableInsightsReason`. */
export type NoExportableReason =
	| "dashboard_deleted"
	| "empty_dashboard"
	| "missing_resource"
	| "selected_insights_no_longer_available";

export interface StoredSubscription {
	id: number;
	/** What it sends: one insight, or a dashboard's chosen insights. Never both. */
	insight_id: number | null;
	dashboard_id: number | null;
	/** A dashboard's chosen insights, in the order given: PostHog's `dashboard_export_insights`. */
	dashboard_export_insights: number[];
	title: string | null;
	frequency: string;
	interval: number;
	count: number | null;
	byweekday: string[] | null;
	bysetpos: number | null;
	start_date: number;
	until_date: number | null;
	/** The server's: when it next delivers, null for never. */
	next_delivery_date: number | null;
	enabled: boolean;
	deleted: boolean;
	created_at: number;
	/** The token's id, or `oauth:<id>`. */
	created_by: string;
	updated_at: number;
	/** The scheduled delivery running, and until when it may: one at a time. */
	in_flight: string | null;
	in_flight_until: number | null;
	/** The test or change delivery running, and until when it may: one at a time, beside a scheduled one. */
	test_in_flight: string | null;
	test_in_flight_until: number | null;
}

/** What a subscription sends, beside it: what the API names it by. */
export interface SubscriptionView {
	subscription: StoredSubscription;
	insight: {
		id: number;
		short_id: string;
		name: string | null;
		derived_name: string | null;
		question: Record<string, unknown>;
		deleted: boolean;
	} | null;
	dashboard: { id: number; name: string | null; deleted: boolean } | null;
	/** The questions it would ask, its dashboard's chosen insights' not deleted: for the scopes asking them needs. */
	questions: Array<Record<string, unknown>>;
}

/** A delivery, as kept: PostHog's `SubscriptionDelivery`, without its answers. */
export interface StoredDelivery {
	/** UUIDT. */
	id: string;
	subscription_id: number;
	/** Its Workflow instance: PostHog's idempotency key. */
	instance: string;
	trigger_type: TriggerType;
	scheduled_at: number | null;
	status: DeliveryStatus;
	/** PostHog's keys less the answers: the dashboard, each insight's ids, name, tile and error. */
	content_snapshot: Record<string, unknown>;
	/** A receipt per destination that took its event, as alerts' are. */
	recipient_results: AlertDelivery[];
	error: Record<string, unknown> | null;
	/** What its questions read, and Basin SQL's bill for that; null where it asked nothing. */
	scanned_bytes: number | null;
	billed_bytes: number | null;
	cost_usd: number | null;
	created_at: number;
	last_updated_at: number;
	finished_at: number | null;
}

/** The deployment's settings subscriptions are kept with. */
export interface SubscriptionSettings {
	/** The project's zone, which schedules run in: UTC unless set. */
	timezone: string;
	maxSubscriptions: number;
}

/** A new subscription, its fields read by the API. */
export interface NewSubscription {
	by: string;
	now: number;
	/** One insight, by id or short id; or a dashboard and its chosen insights. */
	insight?: string;
	dashboard?: number;
	dashboard_export_insights?: number[];
	title: string | null;
	frequency: string;
	interval: number;
	count: number | null;
	byweekday: string[] | null;
	bysetpos: number | null;
	start_date: number;
	until_date: number | null;
	enabled: boolean;
}

/** A change to a subscription: only what is sent. `deleted` soft-deletes it, or with false restores it. */
export interface SubscriptionChange {
	by: string;
	now: number;
	insight?: string;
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
}

/** A write's subscription, and what it changed that sends a delivery when `send_test_now` is not said. */
export interface SubscriptionWritten {
	subscription: SubscriptionView;
	/** Its insight, dashboard or chosen insights changed, or it was resumed. */
	sends: boolean;
}

export type SubscriptionOutcome = Outcome<SubscriptionWritten>;

/** Which subscriptions a list asks for: every one of these holds. Newest first. */
export interface SubscriptionFilter {
	insight?: number;
	insights?: readonly number[];
	dashboard?: number;
	/** On an insight that is a live tile of this dashboard. */
	dashboard_tiles?: number;
	resource_type?: "insight" | "dashboard";
	created_by?: string;
}

/** A due subscription the alarm started. */
export interface StartedDelivery {
	subscriptionId: number;
	/** Its Workflow instance: the subscription and when it was due. */
	instance: string;
	due: number;
}

/** What a delivery's first step is told. */
export interface DeliveryStart {
	subscriptionId: number;
	instance: string;
	trigger: TriggerType;
	/** When a scheduled one was due. */
	scheduledAt: number | null;
	/** Whether any running internal destination may hear it: none, and nothing is asked. */
	listening: boolean;
	now: number;
	/** The project, which the event names. */
	project: string;
}

/** An insight a delivery asks, as its event names it, and what to ask: its question and the layers over it. */
export interface DeliveryInsight {
	id: number;
	short_id: string;
	name: string;
	description: string;
	dashboard_tile_id: number | null;
	/** Its tile's place among the dashboard's, in reading order; 0 for an insight's. */
	order: number;
	question: Record<string, unknown>;
	dashboard_filters: Record<string, unknown> | null;
	tile_filters: Record<string, unknown> | null;
}

/** What a delivery's Workflow asks and sends. */
export interface DeliveryContext {
	delivery_id: string;
	trigger_type: TriggerType;
	scheduled_at: number | null;
	subscription: {
		id: number;
		/** Its title, else what it sends: PostHog's `display_name`. */
		title: string;
		resource_type: "insight" | "dashboard";
		summary: string;
		/** When it next delivers, after this one. */
		next_delivery_date: number | null;
	};
	dashboard: { id: number; name: string | null } | null;
	/** The insights there were to send, before the cap: PostHog's `total_insight_count`. */
	total_insight_count: number;
	insights: DeliveryInsight[];
	project: string;
}

/** A delivery's first step: what to ask and send, or how it ended there. */
export type DeliveryBegun =
	| { context: DeliveryContext }
	| { ended: { delivery_id: string | null; status: DeliveryStatus; reason: string } };

/** An insight's part of a delivery, as its record keeps it: never its answer. */
export interface DeliveredInsight {
	id: number;
	short_id: string;
	name: string;
	description: string;
	dashboard_tile_id: number | null;
	order: number;
	/** Its question's error, in this API's layout. */
	error?: Record<string, unknown>;
	/** Sent without its answer: over what one event carries. */
	omitted?: "too_large";
}

/** How a delivery ended, its last step's to record. */
export interface DeliveryResult {
	status: "completed" | "skipped" | "failed";
	/** The destinations that took its event. */
	targets: ActiveAlertDestination[];
	insights: DeliveredInsight[];
	error: Record<string, unknown> | null;
	/** Bytes each read of its questions read, none where every answer was cached. */
	reads: number[];
}

/** What the API answers for a delivery started from a request. */
export interface DeliveryStarted {
	delivery_id: string;
	instance: string;
}

export interface DeliveryPageQuery {
	status?: DeliveryStatus;
	/** The last delivery of the page before: newer ones are passed over. */
	before?: { created_at: number; id: string };
	limit: number;
}

interface SubscriptionRow extends Record<string, SqlStorageValue> {
	id: number;
	insight_id: number | null;
	dashboard_id: number | null;
	title: string | null;
	frequency: string;
	interval: number;
	count: number | null;
	byweekday: string | null;
	bysetpos: number | null;
	start_date: number;
	until_date: number | null;
	next_delivery_date: number | null;
	enabled: number;
	deleted: number;
	created_at: number;
	created_by: string;
	updated_at: number;
	in_flight: string | null;
	in_flight_until: number | null;
	start_retry: number;
	test_in_flight: string | null;
	test_in_flight_until: number | null;
}

interface DeliveryRow extends Record<string, SqlStorageValue> {
	id: string;
	subscription_id: number;
	instance: string;
	trigger_type: string;
	scheduled_at: number | null;
	status: string;
	content_snapshot: string;
	recipient_results: string;
	error: string | null;
	scanned_bytes: number | null;
	billed_bytes: number | null;
	cost_usd: number | null;
	created_at: number;
	last_updated_at: number;
	finished_at: number | null;
}

const deliveryOf = (row: DeliveryRow): StoredDelivery => ({
	id: row.id,
	subscription_id: row.subscription_id,
	instance: row.instance,
	trigger_type: row.trigger_type as TriggerType,
	scheduled_at: row.scheduled_at,
	status: row.status as DeliveryStatus,
	content_snapshot: parsed(row.content_snapshot, {}),
	recipient_results: parsed(row.recipient_results, []),
	error: parsed(row.error, null),
	scanned_bytes: row.scanned_bytes,
	billed_bytes: row.billed_bytes,
	cost_usd: row.cost_usd,
	created_at: row.created_at,
	last_updated_at: row.last_updated_at,
	finished_at: row.finished_at,
});

const json = (value: unknown): string | null => (value === null ? null : JSON.stringify(value));

/** What a subscription sends, PostHog's `derive_resource_type`: an insight, else a dashboard. */
export const resourceTypeOf = (
	subscription: Pick<StoredSubscription, "insight_id" | "dashboard_id">,
): "insight" | "dashboard" => (subscription.insight_id !== null ? "insight" : "dashboard");

const scheduleOf = (subscription: StoredSubscription): Schedule => ({
	frequency: subscription.frequency,
	interval: subscription.interval,
	count: subscription.count,
	byweekday: subscription.byweekday,
	bysetpos: subscription.bysetpos,
	start_date: subscription.start_date,
	until_date: subscription.until_date,
});

/** An insight's name as a delivery shows it: its name, else its derived name, else nothing. */
const insightName = (insight: Pick<StoredInsight, "name" | "derived_name">) =>
	insight.name || insight.derived_name || "";

/**
 * Why a schedule would never deliver, naming its field, as a write is
 * refused: a daily rule every so many weeks off its weekday; an end before
 * its next occurrence; a count used up. Null where it delivers.
 */
function neverDelivers(
	schedule: Schedule,
	zone: string,
	now: number,
): { detail: string; attr: string } | null {
	if (neverOnItsWeekday(schedule, zone)) {
		return {
			detail: `A daily schedule every ${schedule.interval} days falls on the start date's weekday every time, and \`byweekday\` leaves it out: it would never deliver.`,
			attr: "byweekday",
		};
	}
	if (nextDeliveryDate(schedule, zone, now) !== null) return null;
	if (
		schedule.until_date !== null &&
		nextDeliveryDate({ ...schedule, until_date: null }, zone, now) !== null
	) {
		return {
			detail: "`until_date` ends the schedule before its next delivery: it would never deliver.",
			attr: "until_date",
		};
	}
	if (schedule.count !== null) {
		return {
			detail:
				"Each of the schedule's `count` deliveries is in the past, counted from `start_date`: it would never deliver.",
			attr: "count",
		};
	}
	return { detail: "The schedule would never deliver.", attr: "start_date" };
}

/** The subscriptions, their schedule and their deliveries, over the object's SQL. */
export class SubscriptionBook {
	private readonly sql: Sql;
	private readonly transact: Transact;
	private readonly insights: InsightsState;
	private readonly dashboards: DashboardsState;

	constructor(sql: Sql, transact: Transact, insights: InsightsState, dashboards: DashboardsState) {
		this.sql = sql;
		this.transact = transact;
		this.insights = insights;
		this.dashboards = dashboards;
	}

	// ---- Rows -----------------------------------------------------------------

	private selection(id: number): number[] {
		return this.sql
			.exec<{ insight_id: number }>(
				"SELECT insight_id FROM subscription_insights WHERE subscription_id = ? ORDER BY position",
				id,
			)
			.toArray()
			.map((row) => row.insight_id);
	}

	private subscriptionOf(row: SubscriptionRow): StoredSubscription {
		return {
			id: row.id,
			insight_id: row.insight_id,
			dashboard_id: row.dashboard_id,
			dashboard_export_insights: row.dashboard_id === null ? [] : this.selection(row.id),
			title: row.title,
			frequency: row.frequency,
			interval: row.interval,
			count: row.count,
			byweekday: parsed(row.byweekday, null),
			bysetpos: row.bysetpos,
			start_date: row.start_date,
			until_date: row.until_date,
			next_delivery_date: row.next_delivery_date,
			enabled: row.enabled === 1,
			deleted: row.deleted === 1,
			created_at: row.created_at,
			created_by: row.created_by,
			updated_at: row.updated_at,
			in_flight: row.in_flight,
			in_flight_until: row.in_flight_until,
			test_in_flight: row.test_in_flight,
			test_in_flight_until: row.test_in_flight_until,
		};
	}

	/** One subscription as kept, deleted or not. */
	row(id: number): StoredSubscription | null {
		const row = this.sql
			.exec<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", id)
			.toArray()[0];
		return row ? this.subscriptionOf(row) : null;
	}

	private put(subscription: StoredSubscription): void {
		this.sql.exec(
			`UPDATE subscriptions SET insight_id = ?, dashboard_id = ?, title = ?, frequency = ?, interval = ?,
				count = ?, byweekday = ?, bysetpos = ?, start_date = ?, until_date = ?, next_delivery_date = ?,
				enabled = ?, deleted = ?, updated_at = ?, in_flight = ?, in_flight_until = ?, test_in_flight = ?,
				test_in_flight_until = ?
			 WHERE id = ?`,
			subscription.insight_id,
			subscription.dashboard_id,
			subscription.title,
			subscription.frequency,
			subscription.interval,
			subscription.count,
			json(subscription.byweekday),
			subscription.bysetpos,
			subscription.start_date,
			subscription.until_date,
			subscription.next_delivery_date,
			subscription.enabled ? 1 : 0,
			subscription.deleted ? 1 : 0,
			subscription.updated_at,
			subscription.in_flight,
			subscription.in_flight_until,
			subscription.test_in_flight,
			subscription.test_in_flight_until,
			subscription.id,
		);
	}

	private putSelection(id: number, insightIds: readonly number[]): void {
		this.sql.exec("DELETE FROM subscription_insights WHERE subscription_id = ?", id);
		for (const [position, insightId] of [...new Set(insightIds)].entries()) {
			this.sql.exec(
				"INSERT INTO subscription_insights (subscription_id, insight_id, position) VALUES (?, ?, ?)",
				id,
				insightId,
				position,
			);
		}
	}

	/** A subscription with what it sends beside it. */
	viewOf(subscription: StoredSubscription): SubscriptionView {
		const insight =
			subscription.insight_id === null ? null : this.insights.byId(subscription.insight_id, true);
		const dashboard =
			subscription.dashboard_id === null
				? null
				: this.dashboards.get(subscription.dashboard_id, true);
		const chosen =
			subscription.dashboard_id === null
				? []
				: subscription.dashboard_export_insights.flatMap((id) => {
						const one = this.insights.byId(id);
						return one ? [one.question] : [];
					});
		return {
			subscription,
			insight: insight
				? {
						id: insight.id,
						short_id: insight.short_id,
						name: insight.name,
						derived_name: insight.derived_name,
						question: insight.question,
						deleted: insight.deleted,
					}
				: null,
			dashboard: dashboard
				? { id: dashboard.id, name: dashboard.name, deleted: dashboard.deleted }
				: null,
			questions: insight ? [insight.question] : chosen,
		};
	}

	// ---- Reads ----------------------------------------------------------------

	/** One subscription, with what it sends; a deleted one only where asked. */
	get(id: number, includeDeleted = false): SubscriptionView | null {
		const subscription = this.row(id);
		return subscription && (includeDeleted || !subscription.deleted)
			? this.viewOf(subscription)
			: null;
	}

	/** Every subscription not deleted that a list asks for, newest first. */
	list(filter: SubscriptionFilter = {}): SubscriptionView[] {
		if (filter.insights?.length === 0) return [];
		const where = ["subscriptions.deleted = 0"];
		const bindings: unknown[] = [];
		if (filter.insight !== undefined) {
			where.push("subscriptions.insight_id = ?");
			bindings.push(filter.insight);
		}
		if (filter.insights !== undefined) {
			where.push("subscriptions.insight_id IN (SELECT value FROM json_each(?))");
			bindings.push(JSON.stringify(filter.insights));
		}
		if (filter.dashboard !== undefined) {
			where.push("subscriptions.dashboard_id = ?");
			bindings.push(filter.dashboard);
		}
		if (filter.dashboard_tiles !== undefined) {
			where.push(
				"subscriptions.insight_id IN (SELECT insight_id FROM tiles WHERE dashboard_id = ? AND deleted = 0 AND insight_id IS NOT NULL)",
			);
			bindings.push(filter.dashboard_tiles);
		}
		if (filter.resource_type !== undefined) {
			where.push(
				filter.resource_type === "insight"
					? "subscriptions.insight_id IS NOT NULL"
					: "subscriptions.dashboard_id IS NOT NULL",
			);
		}
		if (filter.created_by !== undefined) {
			where.push("subscriptions.created_by = ?");
			bindings.push(filter.created_by);
		}
		return this.sql
			.exec<SubscriptionRow>(
				`SELECT * FROM subscriptions WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC`,
				...bindings,
			)
			.toArray()
			.map((row) => this.viewOf(this.subscriptionOf(row)));
	}

	/** The ids of an insight's subscriptions, deleted ones too. */
	idsOnInsight(insightId: number): number[] {
		return this.sql
			.exec<{ id: number }>(
				"SELECT id FROM subscriptions WHERE insight_id = ? ORDER BY id",
				insightId,
			)
			.toArray()
			.map((row) => row.id);
	}

	/** A page of a subscription's deliveries, newest first, with whether there are more. */
	deliveries(
		subscriptionId: number,
		query: DeliveryPageQuery,
	): { deliveries: StoredDelivery[]; has_more: boolean } {
		const where = ["subscription_id = ?"];
		const bindings: unknown[] = [subscriptionId];
		if (query.status !== undefined) {
			where.push("status = ?");
			bindings.push(query.status);
		}
		if (query.before !== undefined) {
			where.push("(created_at < ? OR (created_at = ? AND id < ?))");
			bindings.push(query.before.created_at, query.before.created_at, query.before.id);
		}
		const rows = this.sql
			.exec<DeliveryRow>(
				`SELECT * FROM subscription_deliveries WHERE ${where.join(" AND ")}
				 ORDER BY created_at DESC, id DESC LIMIT ?`,
				...bindings,
				query.limit + 1,
			)
			.toArray()
			.map(deliveryOf);
		return { deliveries: rows.slice(0, query.limit), has_more: rows.length > query.limit };
	}

	/** One delivery of a subscription. */
	delivery(subscriptionId: number, deliveryId: string): StoredDelivery | null {
		const row = this.sql
			.exec<DeliveryRow>(
				"SELECT * FROM subscription_deliveries WHERE id = ? AND subscription_id = ?",
				deliveryId,
				subscriptionId,
			)
			.toArray()[0];
		return row ? deliveryOf(row) : null;
	}

	/** A delivery by its Workflow instance. */
	deliveryByInstance(instance: string): StoredDelivery | null {
		const row = this.sql
			.exec<DeliveryRow>("SELECT * FROM subscription_deliveries WHERE instance = ?", instance)
			.toArray()[0];
		return row ? deliveryOf(row) : null;
	}

	// ---- Writes ---------------------------------------------------------------

	/** The insight a write names, by id or short id: one of the project's, not deleted. */
	private targetInsight(ref: string): StoredInsight {
		const insight = this.insights.find(ref);
		if (!insight)
			throw refuse(
				400,
				"does_not_exist",
				`Invalid pk "${ref}" - object does not exist.`,
				"insight",
			);
		return insight;
	}

	private targetDashboard(id: number): StoredDashboard {
		const dashboard = this.dashboards.get(id);
		if (!dashboard)
			throw refuse(
				400,
				"does_not_exist",
				`Invalid pk "${id}" - object does not exist.`,
				"dashboard",
			);
		return dashboard;
	}

	/** A dashboard's chosen insights, each the insight of one of its live tiles and not deleted. */
	private checkSelection(dashboardId: number, chosen: readonly number[]): void {
		const on = new Set(
			this.dashboards
				.tilesOf(dashboardId)
				.flatMap((tile) =>
					tile.insight_id !== null && this.insights.byId(tile.insight_id) ? [tile.insight_id] : [],
				),
		);
		const off = [...new Set(chosen)].filter((id) => !on.has(id)).sort((a, b) => a - b);
		if (off.length > 0) {
			throw refuse(
				400,
				"invalid_value",
				`\`dashboard_export_insights\` must name insights on this dashboard's tiles, none of them deleted: ${off.join(", ")} ${off.length === 1 ? "is" : "are"} not.`,
				"dashboard_export_insights",
			);
		}
	}

	/** The project's cap, counted where a write adds a subscription not deleted: paused ones count. */
	private checkCap(settings: SubscriptionSettings, except?: number): void {
		const kept =
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM subscriptions WHERE deleted = 0 AND id != ?",
					except ?? -1,
				)
				.toArray()[0]?.n ?? 0;
		if (kept >= settings.maxSubscriptions) {
			throw refuse(
				400,
				"invalid_value",
				`Your team has reached the limit of ${settings.maxSubscriptions} subscriptions.`,
			);
		}
	}

	/** The next date of a schedule a write keeps, or the refusal of one that would never deliver. */
	private scheduled(schedule: Schedule, settings: SubscriptionSettings, now: number): number {
		const never = neverDelivers(schedule, settings.timezone, now);
		if (never) throw refuse(400, "invalid_value", never.detail, never.attr);
		return nextDeliveryDate(schedule, settings.timezone, now) as number;
	}

	/**
	 * A subscription made: one insight, or a dashboard and 1 to 10 of its
	 * tiles' insights; its next date from its rule, as PostHog's `save` sets
	 * it on create; refused where the schedule would never deliver, or past
	 * the cap.
	 */
	create(input: NewSubscription, settings: SubscriptionSettings): SubscriptionOutcome {
		return written(this.transact, () => {
			const insight = input.insight === undefined ? null : this.targetInsight(input.insight);
			const dashboard =
				input.dashboard === undefined ? null : this.targetDashboard(input.dashboard);
			if (dashboard) this.checkSelection(dashboard.id, input.dashboard_export_insights ?? []);
			const schedule: Schedule = {
				frequency: input.frequency,
				interval: input.interval,
				count: input.count,
				byweekday: input.byweekday,
				bysetpos: input.bysetpos,
				start_date: input.start_date,
				until_date: input.until_date,
			};
			const next = this.scheduled(schedule, settings, input.now);
			this.checkCap(settings);
			this.sql.exec(
				`INSERT INTO subscriptions (insight_id, dashboard_id, title, frequency, interval, count, byweekday,
					bysetpos, start_date, until_date, next_delivery_date, enabled, deleted, created_at, created_by,
					updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
				insight?.id ?? null,
				dashboard?.id ?? null,
				input.title,
				schedule.frequency,
				schedule.interval,
				schedule.count,
				json(schedule.byweekday),
				schedule.bysetpos,
				schedule.start_date,
				schedule.until_date,
				next,
				input.enabled ? 1 : 0,
				input.now,
				input.by,
				input.now,
			);
			const id =
				this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").toArray()[0]?.id ?? 0;
			if (dashboard) this.putSelection(id, input.dashboard_export_insights ?? []);
			return { subscription: this.viewOf(this.row(id) as StoredSubscription), sends: true };
		});
	}

	/**
	 * A subscription changed: its kind fixed; its insight, dashboard or
	 * chosen insights checked as they are; its next date recomputed only
	 * where its rule changed, as PostHog's `save` recomputes it, or from now
	 * where it is resumed, so a pause is not caught up; refused where a
	 * changed or resumed schedule would never deliver. `deleted: true`
	 * soft-deletes it; `false` restores it, within the cap. Null for no such
	 * subscription.
	 */
	update(
		id: number,
		change: SubscriptionChange,
		settings: SubscriptionSettings,
	): SubscriptionOutcome | null {
		return written(this.transact, () => {
			const current = this.row(id);
			if (!current || (current.deleted && change.deleted !== false)) return null;
			const now = change.now;
			if (
				current.insight_id !== null &&
				(change.dashboard !== undefined || change.dashboard_export_insights !== undefined)
			) {
				throw refuse(
					400,
					"invalid_value",
					"A subscription's kind is fixed when it is made: this one sends an insight, and takes no dashboard.",
					change.dashboard !== undefined ? "dashboard" : "dashboard_export_insights",
				);
			}
			if (current.dashboard_id !== null && change.insight !== undefined) {
				throw refuse(
					400,
					"invalid_value",
					"A subscription's kind is fixed when it is made: this one sends a dashboard, and takes no insight.",
					"insight",
				);
			}
			const insight = change.insight === undefined ? null : this.targetInsight(change.insight);
			const dashboardId =
				change.dashboard === undefined
					? current.dashboard_id
					: this.targetDashboard(change.dashboard).id;
			const chosen = change.dashboard_export_insights ?? current.dashboard_export_insights;
			if (
				dashboardId !== null &&
				(change.dashboard !== undefined || change.dashboard_export_insights !== undefined)
			)
				this.checkSelection(dashboardId, chosen);
			let next: StoredSubscription = {
				...current,
				...(insight ? { insight_id: insight.id } : {}),
				dashboard_id: dashboardId,
				dashboard_export_insights: dashboardId === null ? [] : chosen,
				...(change.title !== undefined ? { title: change.title } : {}),
				...(change.frequency !== undefined ? { frequency: change.frequency } : {}),
				...(change.interval !== undefined ? { interval: change.interval } : {}),
				...(change.count !== undefined ? { count: change.count } : {}),
				...(change.byweekday !== undefined ? { byweekday: change.byweekday } : {}),
				...(change.bysetpos !== undefined ? { bysetpos: change.bysetpos } : {}),
				...(change.start_date !== undefined ? { start_date: change.start_date } : {}),
				...(change.until_date !== undefined ? { until_date: change.until_date } : {}),
				...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
				...(change.deleted !== undefined ? { deleted: change.deleted } : {}),
				updated_at: now,
			};
			const resumed = next.enabled && !current.enabled;
			const ruleChanged = scheduleKey(scheduleOf(next)) !== scheduleKey(scheduleOf(current));
			if (ruleChanged || resumed) {
				next = {
					...next,
					next_delivery_date: this.scheduled(scheduleOf(next), settings, now),
				};
			}
			if (current.deleted && !next.deleted) this.checkCap(settings, id);
			this.put(next);
			if (next.dashboard_id !== null && change.dashboard_export_insights !== undefined)
				this.putSelection(id, chosen);
			const sourceChanged =
				(insight !== null && insight.id !== current.insight_id) ||
				dashboardId !== current.dashboard_id ||
				(change.dashboard_export_insights !== undefined &&
					JSON.stringify([...new Set(chosen)]) !==
						JSON.stringify(current.dashboard_export_insights));
			return {
				subscription: this.viewOf(this.row(id) as StoredSubscription),
				sends: sourceChanged || resumed,
			};
		});
	}

	/**
	 * An insight's subscriptions deleted, paused and soft-deleted ones too,
	 * with their deliveries, PostHog's insight delete: inside the insight's
	 * write. Their ids.
	 */
	removeForInsight(insightId: number): number[] {
		const ids = this.idsOnInsight(insightId);
		if (ids.length === 0) return [];
		const theirs = "subscription_id IN (SELECT id FROM subscriptions WHERE insight_id = ?)";
		this.sql.exec(`DELETE FROM subscription_deliveries WHERE ${theirs}`, insightId);
		this.sql.exec(`DELETE FROM subscription_insights WHERE ${theirs}`, insightId);
		this.sql.exec("DELETE FROM subscriptions WHERE insight_id = ?", insightId);
		return ids;
	}

	// ---- Insights to send -----------------------------------------------------

	/**
	 * What a delivery sends, PostHog's `_resolve_exportable_insights`: an
	 * insight subscription's insight, unless deleted; a dashboard's live
	 * tiles' insights not deleted, in reading order, those chosen where there
	 * is a choice, or every one where there is none; ten at most. Why there is
	 * nothing, where there is nothing.
	 */
	resolve(subscription: StoredSubscription): {
		items: Array<{ insight: StoredInsight; tile: StoredTile | null; order: number }>;
		total: number;
		available_insight_count: number;
		selected_insight_count: number;
		reason: NoExportableReason | null;
		resource_type: "insight" | "dashboard";
		dashboard: StoredDashboard | null;
	} {
		if (subscription.dashboard_id !== null) {
			const dashboard = this.dashboards.get(subscription.dashboard_id, true);
			const none = { items: [], total: 0, dashboard, resource_type: "dashboard" as const };
			if (!dashboard || dashboard.deleted)
				return {
					...none,
					available_insight_count: 0,
					selected_insight_count: 0,
					reason: "dashboard_deleted",
				};
			const live = this.dashboards.tilesOf(dashboard.id);
			const insights = new Map(
				this.insights
					.byIds(live.flatMap((tile) => (tile.insight_id === null ? [] : [tile.insight_id])))
					.map((insight) => [insight.id, insight]),
			);
			// Reading order among every tile shown, texts too: each tile's `order`, as the dashboard's answers number them.
			const shown = sortByLayout(
				live.filter((tile) => tile.insight_id === null || insights.has(tile.insight_id)),
			);
			const pairs = shown.flatMap((tile, order) => {
				const insight = tile.insight_id === null ? undefined : insights.get(tile.insight_id);
				return insight ? [{ insight, tile, order }] : [];
			});
			const chosen = subscription.dashboard_export_insights;
			if (chosen.length > 0) {
				const wanted = new Set(chosen);
				const picked = pairs.filter((pair) => wanted.has(pair.insight.id));
				return {
					items: picked.slice(0, MAX_SUBSCRIPTION_INSIGHTS),
					total: picked.length,
					dashboard,
					resource_type: "dashboard",
					available_insight_count: pairs.length,
					selected_insight_count: wanted.size,
					reason: picked.length > 0 ? null : "selected_insights_no_longer_available",
				};
			}
			return {
				items: pairs.slice(0, MAX_SUBSCRIPTION_INSIGHTS),
				total: pairs.length,
				dashboard,
				resource_type: "dashboard",
				available_insight_count: pairs.length,
				selected_insight_count: 0,
				reason: pairs.length > 0 ? null : "empty_dashboard",
			};
		}
		const insight =
			subscription.insight_id === null ? null : this.insights.byId(subscription.insight_id);
		return insight
			? {
					items: [{ insight, tile: null, order: 0 }],
					total: 1,
					dashboard: null,
					resource_type: "insight",
					available_insight_count: 1,
					selected_insight_count: 0,
					reason: null,
				}
			: {
					items: [],
					total: 0,
					dashboard: null,
					resource_type: "insight",
					available_insight_count: 0,
					selected_insight_count: 0,
					reason: "missing_resource",
				};
	}

	/** What a delivery of it would ask now: each insight's question and the layers over it, in order. */
	asks(
		id: number,
	): Array<Pick<DeliveryInsight, "question" | "dashboard_filters" | "tile_filters">> {
		const subscription = this.row(id);
		if (!subscription) return [];
		const { items, dashboard } = this.resolve(subscription);
		return items.map(({ insight, tile }) => ({
			question: insight.question,
			dashboard_filters: dashboard ? dashboard.filters : null,
			tile_filters: tile ? tile.filters_overrides : null,
		}));
	}

	/** What a subscription's deliveries are called by: its title, else its insight's or dashboard's name, PostHog's `display_name`. */
	private titleOf(subscription: StoredSubscription): string {
		if (subscription.title) return subscription.title;
		if (subscription.insight_id !== null) {
			const insight = this.insights.byId(subscription.insight_id, true);
			return (insight && insightName(insight)) || "Untitled insight";
		}
		const dashboard =
			subscription.dashboard_id === null
				? null
				: this.dashboards.get(subscription.dashboard_id, true);
		return dashboard?.name || "Dashboard";
	}

	/** PostHog's `build_initial_content_snapshot`: the dashboard, an insight's ids and name, no count yet. */
	private skeleton(subscription: StoredSubscription): Record<string, unknown> {
		const dashboard =
			subscription.dashboard_id === null
				? null
				: this.dashboards.get(subscription.dashboard_id, true);
		const insight =
			subscription.insight_id === null ? null : this.insights.byId(subscription.insight_id, true);
		return {
			dashboard: dashboard ? { id: dashboard.id, name: dashboard.name } : null,
			insights: insight
				? [
						{
							id: insight.id,
							short_id: insight.short_id,
							name: insightName(insight),
							description: insight.description ?? "",
						},
					]
				: [],
			total_insight_count: 0,
		};
	}

	private insertDelivery(
		subscription: StoredSubscription,
		instance: string,
		trigger: TriggerType,
		scheduledAt: number | null,
		now: number,
		status: DeliveryStatus = "starting",
		error: Record<string, unknown> | null = null,
	): string {
		const id = uuidT(now);
		this.sql.exec(
			`INSERT INTO subscription_deliveries (id, subscription_id, instance, trigger_type, scheduled_at, status,
				content_snapshot, error, created_at, last_updated_at, finished_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			subscription.id,
			instance,
			trigger,
			scheduledAt,
			status,
			JSON.stringify(this.skeleton(subscription)),
			json(error),
			now,
			now,
			status === "starting" ? null : now,
		);
		return id;
	}

	/** A delivery ended where it stands, its subscription's mark released and, for a scheduled one, its date moved on. */
	private end(
		delivery: StoredDelivery,
		update: {
			status: Exclude<DeliveryStatus, "starting">;
			error?: Record<string, unknown> | null;
			content?: Record<string, unknown>;
			receipts?: AlertDelivery[];
			cost?: { scanned_bytes: number; billed_bytes: number; cost_usd: number } | null;
		},
		now: number,
		settings: Pick<SubscriptionSettings, "timezone">,
	): void {
		this.sql.exec(
			`UPDATE subscription_deliveries SET status = ?, error = ?, content_snapshot = ?, recipient_results = ?,
				scanned_bytes = ?, billed_bytes = ?, cost_usd = ?, last_updated_at = ?, finished_at = ?
			 WHERE id = ?`,
			update.status,
			json(update.error ?? null),
			JSON.stringify(update.content ?? delivery.content_snapshot),
			JSON.stringify(update.receipts ?? []),
			update.cost?.scanned_bytes ?? null,
			update.cost?.billed_bytes ?? null,
			update.cost?.cost_usd ?? null,
			now,
			now,
			delivery.id,
		);
		const subscription = this.row(delivery.subscription_id);
		if (!subscription) return;
		const mine =
			delivery.trigger_type === "scheduled"
				? subscription.in_flight === delivery.instance
				: subscription.test_in_flight === delivery.instance;
		let next = subscription;
		if (mine) {
			next =
				delivery.trigger_type === "scheduled"
					? { ...next, in_flight: null, in_flight_until: null }
					: { ...next, test_in_flight: null, test_in_flight_until: null };
		}
		// PostHog's `advance_next_delivery_date`: a scheduled delivery moves the date on, failed or not,
		// from when it was due, unless the subscription is disabled; tests and changes leave it.
		if (
			delivery.trigger_type === "scheduled" &&
			mine &&
			subscription.enabled &&
			delivery.scheduled_at !== null
		) {
			next = {
				...next,
				next_delivery_date: nextDeliveryDate(
					scheduleOf(subscription),
					settings.timezone,
					now,
					delivery.scheduled_at,
				),
			};
		}
		if (next !== subscription) this.put(next);
	}

	// ---- A delivery -------------------------------------------------------------

	/**
	 * A delivery's first step, PostHog's `create_delivery_record`,
	 * `validate_subscription_for_delivery` and `create_export_assets` in one:
	 * its record made, or found, by its instance; a subscription gone, or
	 * whose mark another delivery now holds, ends it with nothing written; a
	 * deleted or disabled one is skipped; its insights resolved, none failing
	 * it in PostHog's words; nobody listening skips it, nothing asked. Else
	 * what to ask and send.
	 */
	begin(start: DeliveryStart, settings: Pick<SubscriptionSettings, "timezone">): DeliveryBegun {
		return this.transact(() => {
			const found = this.deliveryByInstance(start.instance);
			if (found && found.status !== "starting") {
				return {
					ended: { delivery_id: found.id, status: found.status, reason: "already recorded" },
				};
			}
			const subscription = this.row(start.subscriptionId);
			if (!subscription) return { ended: { delivery_id: null, status: "skipped", reason: "gone" } };
			const mark =
				start.trigger === "scheduled" ? subscription.in_flight : subscription.test_in_flight;
			if (mark !== start.instance) {
				if (found)
					this.end(
						found,
						{ status: "skipped", error: { type: "superseded" } },
						start.now,
						settings,
					);
				return {
					ended: { delivery_id: found?.id ?? null, status: "skipped", reason: "superseded" },
				};
			}
			const id =
				found?.id ??
				this.insertDelivery(
					subscription,
					start.instance,
					start.trigger,
					start.scheduledAt,
					start.now,
				);
			const delivery = this.deliveryByInstance(start.instance) as StoredDelivery;
			if (subscription.deleted || !subscription.enabled) {
				this.end(delivery, { status: "skipped" }, start.now, settings);
				return {
					ended: {
						delivery_id: id,
						status: "skipped",
						reason: subscription.deleted ? "deleted" : "disabled",
					},
				};
			}
			const resolved = this.resolve(subscription);
			if (resolved.reason !== null) {
				this.end(
					delivery,
					{
						status: "failed",
						error: {
							message: NO_EXPORTABLE_INSIGHTS_MESSAGE,
							type: "no_exportable_insights",
							reason: resolved.reason,
							resource_type: resolved.resource_type,
							available_insight_count: resolved.available_insight_count,
							selected_insight_count: resolved.selected_insight_count,
						},
					},
					start.now,
					settings,
				);
				return { ended: { delivery_id: id, status: "failed", reason: resolved.reason } };
			}
			if (!start.listening) {
				this.end(
					delivery,
					{
						status: "skipped",
						error: {
							type: "no_destination",
							message:
								"No running internal destination hears `$subscription_delivered` for this subscription, so nothing was asked.",
						},
					},
					start.now,
					settings,
				);
				return { ended: { delivery_id: id, status: "skipped", reason: "no_destination" } };
			}
			// PostHog's `_persist_content_snapshot`: how many there were to send, before the cap.
			this.sql.exec(
				"UPDATE subscription_deliveries SET content_snapshot = ? WHERE id = ?",
				JSON.stringify({ ...delivery.content_snapshot, total_insight_count: resolved.total }),
				id,
			);
			const dashboard = resolved.dashboard;
			const schedule = scheduleOf(subscription);
			return {
				context: {
					delivery_id: id,
					trigger_type: start.trigger,
					scheduled_at: start.scheduledAt,
					subscription: {
						id: subscription.id,
						title: this.titleOf(subscription),
						resource_type: resolved.resource_type,
						summary: scheduleSummary(schedule),
						next_delivery_date:
							start.trigger === "scheduled" && start.scheduledAt !== null
								? nextDeliveryDate(schedule, settings.timezone, start.now, start.scheduledAt)
								: subscription.next_delivery_date,
					},
					dashboard: dashboard ? { id: dashboard.id, name: dashboard.name } : null,
					total_insight_count: resolved.total,
					insights: resolved.items.map(({ insight, tile, order }) => ({
						id: insight.id,
						short_id: insight.short_id,
						name: insightName(insight),
						description: insight.description ?? "",
						dashboard_tile_id: tile?.id ?? null,
						order,
						question: insight.question,
						dashboard_filters: dashboard ? dashboard.filters : null,
						tile_filters: tile ? tile.filters_overrides : null,
					})),
					project: start.project,
				},
			};
		});
	}

	/** Whether a delivery under way may still hand its event over: its subscription there, not deleted, enabled. */
	wanted(subscriptionId: number): boolean {
		const subscription = this.row(subscriptionId);
		return subscription !== null && subscription.enabled && !subscription.deleted;
	}

	/**
	 * A delivery's last step, PostHog's `update_delivery_record` and
	 * `advance_next_delivery_date`: its status, each insight's part without
	 * its answer, a receipt per destination that took its event, and what its
	 * questions read; then its subscription's mark released and, for a
	 * scheduled one, its date moved on. Once: a delivery recorded already is
	 * left as it is.
	 */
	finish(
		instance: string,
		result: DeliveryResult,
		now: number,
		settings: Pick<SubscriptionSettings, "timezone">,
	): boolean {
		return this.transact(() => {
			const delivery = this.deliveryByInstance(instance);
			if (!delivery || delivery.status !== "starting") return false;
			const reads = result.reads.filter((bytes) => bytes > 0);
			const billed = reads.reduce((sum, bytes) => sum + Math.max(bytes, MIN_BILLED_BYTES), 0);
			this.end(
				delivery,
				{
					status: result.status,
					error: result.error,
					content: {
						...delivery.content_snapshot,
						insights: result.insights,
						total_insight_count:
							(delivery.content_snapshot.total_insight_count as number | undefined) || 0,
					},
					receipts: deliveryReceipts(result.targets, { at: now, accepted: true }),
					cost:
						reads.length === 0
							? null
							: {
									scanned_bytes: reads.reduce((sum, bytes) => sum + bytes, 0),
									billed_bytes: billed,
									cost_usd: billed * PRICE_PER_BYTE,
								},
				},
				now,
				settings,
			);
			return true;
		});
	}

	// ---- Deliveries asked for -------------------------------------------------

	/**
	 * A test delivery admitted, PostHog's ten a minute a project. Otherwise,
	 * when the next is allowed.
	 */
	admitTest(now: number): { admitted: true } | { retryAt: number } {
		return this.transact(() => {
			this.sql.exec("DELETE FROM subscription_test_deliveries WHERE at <= ?", now - MINUTE_MS);
			const recent = this.sql
				.exec<{ at: number }>("SELECT at FROM subscription_test_deliveries ORDER BY at")
				.toArray();
			if (recent.length >= SUBSCRIPTION_TESTS_PER_MINUTE)
				return { retryAt: (recent[0]?.at ?? now) + MINUTE_MS };
			this.sql.exec("INSERT INTO subscription_test_deliveries (at) VALUES (?)", now);
			return { admitted: true as const };
		});
	}

	/**
	 * A delivery someone asked for — a test, or one a write sends — marked in
	 * flight and recorded `starting`, for its Workflow to take up: one at a
	 * time a subscription, as PostHog's workflow ids allow. Refused while
	 * another runs (409).
	 */
	startAsked(
		subscriptionId: number,
		trigger: Exclude<TriggerType, "scheduled">,
		now: number,
	): Outcome<DeliveryStarted> {
		return written(this.transact, () => {
			const subscription = this.row(subscriptionId);
			if (!subscription || subscription.deleted)
				throw refuse(404, "not_found", `there is no subscription with the id ${subscriptionId}`);
			if (
				subscription.test_in_flight !== null &&
				subscription.test_in_flight_until !== null &&
				subscription.test_in_flight_until > now
			) {
				throw refuse(409, "conflict", "A delivery of this subscription is already in progress.");
			}
			const instance = `subscription-${subscription.id}-${trigger === "manual" ? "manual" : "change"}-${uuidT(now)}`;
			this.put({
				...subscription,
				test_in_flight: instance,
				test_in_flight_until: now + DELIVERY_BUDGET_MS,
			});
			const id = this.insertDelivery(subscription, instance, trigger, null, now);
			return { delivery_id: id, instance };
		});
	}

	/** A delivery asked for that never started: failed, its subscription's mark released. */
	abandon(instance: string, error: Record<string, unknown>, now: number, timezone: string): void {
		this.transact(() => {
			const delivery = this.deliveryByInstance(instance);
			if (delivery && delivery.status === "starting")
				this.end(delivery, { status: "failed", error }, now, { timezone });
		});
	}

	/** A delivery someone asked for and could not pay for, recorded skipped: nothing asked. */
	skipAsked(
		subscriptionId: number,
		trigger: Exclude<TriggerType, "scheduled">,
		error: Record<string, unknown>,
		now: number,
	): string | null {
		return this.transact(() => {
			const subscription = this.row(subscriptionId);
			if (!subscription) return null;
			const instance = `subscription-${subscription.id}-${trigger === "manual" ? "manual" : "change"}-${uuidT(now)}`;
			return this.insertDelivery(subscription, instance, trigger, null, now, "skipped", error);
		});
	}

	// ---- The schedule ---------------------------------------------------------

	/**
	 * The due subscriptions marked in flight, PostHog's
	 * `fetch_due_subscriptions_activity` and its child workflows: every one
	 * enabled and not deleted whose insight or dashboard stands, due, not in
	 * flight, the longest overdue first. Each is started as an instance named
	 * for it and when it was due, so a start tried again is the same delivery;
	 * one whose last start ran out its time is started anew. With `start`
	 * false nothing is: there is no Workflow to start them with.
	 */
	prepare(now: number, start = true): StartedDelivery[] {
		if (!start) return [];
		return this.transact(() => {
			const rows = this.sql
				.exec<SubscriptionRow>(
					`SELECT subscriptions.* FROM subscriptions
					 LEFT JOIN insights ON insights.id = subscriptions.insight_id
					 LEFT JOIN dashboards ON dashboards.id = subscriptions.dashboard_id
					 WHERE subscriptions.enabled = 1 AND subscriptions.deleted = 0
					 AND subscriptions.next_delivery_date IS NOT NULL AND subscriptions.next_delivery_date <= ?
					 AND (subscriptions.in_flight_until IS NULL OR subscriptions.in_flight_until <= ?)
					 AND (subscriptions.insight_id IS NULL OR insights.deleted = 0)
					 AND (subscriptions.dashboard_id IS NULL OR dashboards.deleted = 0)
					 ORDER BY subscriptions.next_delivery_date, subscriptions.id`,
					now,
					now,
				)
				.toArray();
			return rows.map((row) => {
				const subscription = this.subscriptionOf(row);
				const dueAt = subscription.next_delivery_date as number;
				const named = `subscription-${subscription.id}-${dueAt}`;
				// Its last start ran out its time, never refused: a new one, so that one, if it ever runs, is superseded.
				const lapsed = subscription.in_flight?.startsWith(named) === true && row.start_retry === 0;
				const instance = lapsed ? `${named}-${now}` : named;
				this.put({
					...subscription,
					in_flight: instance,
					in_flight_until: now + DELIVERY_BUDGET_MS,
				});
				this.sql.exec("UPDATE subscriptions SET start_retry = 0 WHERE id = ?", subscription.id);
				return { subscriptionId: subscription.id, instance, due: dueAt };
			});
		});
	}

	/** A delivery its Workflow would not start: tried again in a minute, under the same name. */
	retryLater(subscriptionId: number, instance: string, now: number): void {
		this.sql.exec(
			"UPDATE subscriptions SET in_flight_until = ?, start_retry = 1 WHERE id = ? AND in_flight = ?",
			now + START_RETRY_MS,
			subscriptionId,
			instance,
		);
	}

	/** Deliveries past their 90 days deleted, once a day: how many. */
	prune(now: number): number {
		return this.transact(() => {
			const last =
				this.sql
					.exec<{ at: number }>("SELECT at FROM subscription_jobs WHERE name = 'prune'")
					.toArray()[0]?.at ?? null;
			if (last !== null && now < last + DAY_MS) return 0;
			const before =
				this.sql
					.exec<{ n: number }>("SELECT count(*) AS n FROM subscription_deliveries")
					.toArray()[0]?.n ?? 0;
			this.sql.exec(
				"DELETE FROM subscription_deliveries WHERE created_at < ? AND status != 'starting'",
				now - DELIVERY_RETENTION_DAYS * DAY_MS,
			);
			const after =
				this.sql
					.exec<{ n: number }>("SELECT count(*) AS n FROM subscription_deliveries")
					.toArray()[0]?.n ?? 0;
			this.sql.exec(
				"INSERT INTO subscription_jobs (name, at) VALUES ('prune', ?) ON CONFLICT (name) DO UPDATE SET at = excluded.at",
				now,
			);
			return before - after;
		});
	}

	/**
	 * When the alarm should next wake for subscriptions: the earliest next
	 * date of one that would be due, or the end of a running delivery's time;
	 * and the next daily prune while there are deliveries. Null for nothing.
	 */
	nextAlarm(now: number, starting = true): number | null {
		const times: number[] = [];
		if (starting) {
			const row = this.sql
				.exec<{ at: number | null }>(
					`SELECT min(CASE WHEN subscriptions.in_flight_until IS NOT NULL AND subscriptions.in_flight_until > ?
						THEN subscriptions.in_flight_until ELSE subscriptions.next_delivery_date END) AS at
					 FROM subscriptions
					 LEFT JOIN insights ON insights.id = subscriptions.insight_id
					 LEFT JOIN dashboards ON dashboards.id = subscriptions.dashboard_id
					 WHERE subscriptions.enabled = 1 AND subscriptions.deleted = 0
					 AND subscriptions.next_delivery_date IS NOT NULL
					 AND (subscriptions.insight_id IS NULL OR insights.deleted = 0)
					 AND (subscriptions.dashboard_id IS NULL OR dashboards.deleted = 0)`,
					now,
				)
				.toArray()[0];
			if (row?.at !== null && row?.at !== undefined) times.push(Math.max(row.at, now));
		}
		const kept =
			this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM subscription_deliveries").toArray()[0]
				?.n ?? 0;
		if (kept > 0) {
			const last =
				this.sql
					.exec<{ at: number }>("SELECT at FROM subscription_jobs WHERE name = 'prune'")
					.toArray()[0]?.at ?? null;
			times.push(last === null ? now : Math.max(last + DAY_MS, now));
		}
		return times.length > 0 ? Math.min(...times) : null;
	}
}

/** The deployment's subscription settings from its variables: the zone as given, checked by the caller. */
export function subscriptionSettingsOf(
	env: { SUBSCRIPTIONS_MAX?: string | number },
	timezone: string,
): SubscriptionSettings {
	const n = Number(env.SUBSCRIPTIONS_MAX ?? DEFAULT_MAX_SUBSCRIPTIONS);
	return {
		timezone,
		maxSubscriptions: Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_SUBSCRIPTIONS,
	};
}

export type { LibraryRefusal as SubscriptionRefusal };
