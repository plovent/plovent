/**
 * Subscriptions (API.md §5.40): PostHog's insight and dashboard
 * subscriptions, kept in the project's library object (`@plovent/library`),
 * which also keeps their schedule and their deliveries' history. PostHog's
 * viewset and serializers are proprietary (`ee/api/subscription.py`, not
 * read); what they take and answer is read from its MIT clients generated
 * from them (`products/subscriptions/frontend/generated/`), its MCP tool
 * definitions (`products/subscriptions/mcp/tools.yaml`) and its published
 * skill (`products/subscriptions/skills/managing-subscriptions/`), at
 * `019dfc5109`.
 *
 * A delivery here is each insight's question and answer, handed to the
 * project's internal destinations as `$subscription_delivered` (§5.25),
 * which email them where one is an email destination, its addresses the
 * project's own. So a subscription has no target: `target_type`, `target_value`,
 * `integration_id` and `invite_message` are refused, as alerts refuse
 * `subscribed_users`; and no AI report or summary. Unknown fields are
 * refused; read-only ones passed over, as DRF passes them over.
 *
 * Who may do what: `subscription:read` reads subscriptions and their
 * history, which holds no answers; making, changing or testing one needs
 * `subscription:write` and what each of its questions needs, as asking them
 * would, since its deliveries ask them. A delivery someone asks for — a
 * test, or one a write sends — is priced here and charged to the asking
 * token's hour; a scheduled one asks as the project.
 */

import {
	listeningDestinations,
	type StoredHogFunction,
	subscriptionDestinations,
} from "@plovent/destinations";
import type { FlagStore } from "@plovent/flags";
import {
	FREQUENCIES,
	isRefused,
	type LibraryClient,
	type LibraryRefusal,
	type NewSubscription,
	type Outcome,
	SET_POSITIONS,
	type StoredDelivery,
	type SubscriptionChange,
	type SubscriptionDeliveryParams,
	type SubscriptionFilter,
	type SubscriptionView,
	scheduleSummary,
	WEEKDAYS,
	type Writer,
} from "@plovent/library";
import type { Meter } from "./question.ts";
import { savedQuestionScope } from "./alerts.ts";
import { ApiError, conflict, invalid, missingScope, notConfigured, notFound } from "./errors.ts";
import { one, readParams } from "./params.ts";
import { pageParams } from "./savedinsights.ts";
import type { Scope } from "./scopes.ts";
import { iso } from "./time.ts";

/** What subscriptions need besides the library object: where their deliveries run. */
export interface SubscriptionsDeps {
	/** The `SUBSCRIPTION_DELIVERIES` Workflow. Without it, subscriptions are kept and never sent. */
	deliveries?: {
		create(options: { id: string; params: SubscriptionDeliveryParams }): Promise<unknown>;
	};
}

/** What a subscription route is answered with. */
export interface SubscriptionsContext {
	library: LibraryClient;
	/** The project's destinations: who listens, and what goes with a subscription. */
	flags: FlagStore | undefined;
	deps: SubscriptionsDeps | undefined;
	by: string;
	now: number;
	project: string;
	/** Whether the caller holds a scope its route lists. */
	holds: (scope: Scope) => boolean;
	/** One of a delivery's questions priced as its delivery would ask it: the bytes it would read, null where it cannot be priced. */
	price: (asked: {
		question: Record<string, unknown>;
		dashboard_filters: Record<string, unknown> | null;
		tile_filters: Record<string, unknown> | null;
	}) => Promise<number | null>;
	/** The asking token's hour, where tokens are kept. */
	meter: Meter | undefined;
}

const MAX_TITLE_LENGTH = 100;
const MAX_CHOSEN = 10;

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const typeName = (value: unknown): string =>
	value === null
		? "NoneType"
		: Array.isArray(value)
			? "list"
			: typeof value === "object"
				? "dict"
				: typeof value === "number"
					? Number.isInteger(value)
						? "int"
						: "float"
					: typeof value === "boolean"
						? "bool"
						: "str";

export const noSubscription = (id: string) =>
	notFound(`there is no subscription with the id ${id}`);

/** A refusal from the object, as this API answers it. */
function refused(refusal: LibraryRefusal): ApiError {
	if (refusal.status === 400) return invalid(refusal.code, refusal.detail, refusal.attr);
	if (refusal.status === 409) return conflict(refusal.detail);
	return new ApiError(refusal.status, {
		type: "invalid_request",
		code: refusal.code,
		detail: refusal.detail,
		...(refusal.attr ? { attr: refusal.attr } : {}),
	});
}

// ---------------------------------------------------------------------------
// Answers.

/** What a subscription sends, PostHog's `resource_type`. */
const resourceType = (view: SubscriptionView) =>
	view.subscription.insight_id !== null ? "insight" : "dashboard";

/** A subscription as the API answers it, in PostHog's fields and order, less what is not kept here. */
export function subscriptionJson(view: SubscriptionView) {
	const { subscription, insight, dashboard } = view;
	const at = (ms: number | null) => (ms === null ? null : iso(ms));
	return {
		id: subscription.id,
		resource_type: resourceType(view),
		dashboard: subscription.dashboard_id,
		insight: subscription.insight_id,
		insight_short_id: insight?.short_id ?? null,
		resource_name: insight
			? insight.name || insight.derived_name || null
			: (dashboard?.name ?? null),
		dashboard_export_insights: subscription.dashboard_export_insights,
		frequency: subscription.frequency,
		interval: subscription.interval,
		byweekday: subscription.byweekday,
		bysetpos: subscription.bysetpos,
		count: subscription.count,
		start_date: iso(subscription.start_date),
		until_date: at(subscription.until_date),
		created_at: iso(subscription.created_at),
		created_by: subscription.created_by,
		deleted: subscription.deleted,
		enabled: subscription.enabled,
		title: subscription.title,
		summary: scheduleSummary(subscription),
		next_delivery_date: at(subscription.next_delivery_date),
	};
}

/** A delivery as the API answers it: PostHog's history row, its receipts labelled as alerts' are. */
export function deliveryJson(delivery: StoredDelivery) {
	return {
		id: delivery.id,
		subscription: delivery.subscription_id,
		trigger_type: delivery.trigger_type,
		scheduled_at: delivery.scheduled_at === null ? null : iso(delivery.scheduled_at),
		status: delivery.status,
		content_snapshot: delivery.content_snapshot,
		// Only a destination's id, never a webhook's URL, which is its credential, tells two apart.
		recipient_results: delivery.recipient_results.map((row) => ({
			...row,
			display_label:
				row.target_id && row.template !== "slack"
					? `${row.target || "Destination"} · ${row.target_id.slice(-4)}`
					: row.target || "Destination",
		})),
		error: delivery.error,
		scanned_bytes: delivery.scanned_bytes,
		billed_bytes: delivery.billed_bytes,
		cost_usd: delivery.cost_usd,
		instance: delivery.instance,
		created_at: iso(delivery.created_at),
		last_updated_at: iso(delivery.last_updated_at),
		finished_at: delivery.finished_at === null ? null : iso(delivery.finished_at),
	};
}

// ---------------------------------------------------------------------------
// Reading a request.

/** What a write may send. */
const FIELDS = new Set([
	"insight",
	"dashboard",
	"dashboard_export_insights",
	"title",
	"frequency",
	"interval",
	"byweekday",
	"bysetpos",
	"count",
	"start_date",
	"until_date",
	"enabled",
	"deleted",
	"send_test_now",
]);

/** What a write may send and is passed over: the answer's own, as DRF passes read-only fields over. */
const READ_ONLY = new Set([
	"id",
	"resource_type",
	"insight_short_id",
	"resource_name",
	"summary",
	"next_delivery_date",
	"created_at",
	"created_by",
]);

/** PostHog's targets: there are none here. */
const TARGETS = new Set(["target_type", "target_value", "integration_id", "invite_message"]);

/** PostHog's AI reports and summaries, and the delivery options that are theirs or Slack's. */
const NOT_BUILT = new Set([
	"prompt",
	"ai_prompt_config",
	"contexts",
	"ai_query_plan_status",
	"summary_enabled",
	"summary_prompt_guide",
	"delivery_config",
]);

function bodyOf(body: unknown, what: string): Record<string, unknown> {
	if (!isObject(body)) {
		throw invalid(
			"invalid_value",
			`Invalid data. Expected a dictionary, but got ${typeName(body)}.`,
		);
	}
	for (const key of Object.keys(body)) {
		if (FIELDS.has(key) || READ_ONLY.has(key)) continue;
		if (TARGETS.has(key)) {
			throw invalid(
				"unknown_field",
				`a subscription has no \`${key}\`: its deliveries go to the project's internal destinations (\`/v0/hog_functions\`, an \`internal_destination\` hearing \`$subscription_delivered\`), an email destination among them (\`template-email\`, its addresses its \`to\` and \`cc\`)`,
				key,
			);
		}
		if (NOT_BUILT.has(key)) {
			throw invalid(
				"unknown_field",
				`\`${key}\` is PostHog's AI reports' and summaries', which are not built here: a subscription sends an insight or a dashboard`,
				key,
			);
		}
		throw invalid("unknown_field", `${what} does not take \`${key}\``, key);
	}
	return body;
}

/** A saved insight, by its id or short id. */
function insightRefOf(value: unknown): string {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
	if (typeof value === "string" && value.trim() !== "" && value.trim().length <= 64)
		return value.trim();
	throw invalid(
		"incorrect_type",
		`Incorrect type. Expected pk value, received ${typeName(value)}.`,
		"insight",
	);
}

/** A whole number field, DRF's `IntegerField`, `min` and up. */
function wholeOf(value: unknown, attr: string, min: number): number {
	if (value === null) throw invalid("invalid_value", "This field may not be null.", attr);
	if (typeof value !== "number" || !Number.isSafeInteger(value))
		throw invalid("invalid_value", "A valid integer is required.", attr);
	if (value < min)
		throw invalid("invalid_value", `Ensure this value is greater than or equal to ${min}.`, attr);
	return value;
}

function dashboardOf(value: unknown): number {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
	throw invalid(
		"incorrect_type",
		`Incorrect type. Expected pk value, received ${typeName(value)}.`,
		"dashboard",
	);
}

/** A dashboard's chosen insights: 1 to 10 of its tiles' insights, by id, each once. */
function chosenOf(value: unknown): number[] {
	const attr = "dashboard_export_insights";
	if (!Array.isArray(value))
		throw invalid(
			"invalid_value",
			`Expected a list of items but got type "${typeName(value)}".`,
			attr,
		);
	const ids = value.map((item, i) => {
		if (typeof item !== "number" || !Number.isSafeInteger(item) || item <= 0)
			throw invalid(
				"incorrect_type",
				`Incorrect type. Expected pk value, received ${typeName(item)}.`,
				`${attr}[${i}]`,
			);
		return item;
	});
	const unique = [...new Set(ids)];
	if (unique.length === 0 || unique.length > MAX_CHOSEN) {
		throw invalid(
			"invalid_value",
			`A dashboard's subscription sends 1 to ${MAX_CHOSEN} of its tiles' insights: name them in \`dashboard_export_insights\`.`,
			attr,
		);
	}
	return unique;
}

function titleOf(value: unknown): string | null {
	if (value === null) return null;
	if (typeof value !== "string" && typeof value !== "number")
		throw invalid("invalid_value", "Not a valid string.", "title");
	const text = String(value).trim();
	if (text.length > MAX_TITLE_LENGTH)
		throw invalid(
			"invalid_value",
			`Ensure this field has no more than ${MAX_TITLE_LENGTH} characters.`,
			"title",
		);
	return text === "" ? null : text;
}

function frequencyOf(value: unknown): string {
	if (typeof value === "string" && (FREQUENCIES as readonly string[]).includes(value)) return value;
	throw invalid(
		"invalid_choice",
		value === "hourly"
			? '"hourly" is not a valid choice: PostHog dropped hourly subscriptions; a subscription delivers daily at most often.'
			: `"${typeof value === "string" ? value : JSON.stringify(value)}" is not a valid choice.`,
		"frequency",
	);
}

function weekdaysOf(value: unknown): string[] | null {
	if (value === null) return null;
	if (!Array.isArray(value))
		throw invalid(
			"invalid_value",
			`Expected a list of items but got type "${typeName(value)}".`,
			"byweekday",
		);
	value.forEach((day, i) => {
		if (typeof day !== "string" || !(WEEKDAYS as readonly string[]).includes(day))
			throw invalid(
				"invalid_choice",
				`"${typeof day === "string" ? day : JSON.stringify(day)}" is not a valid choice.`,
				`byweekday[${i}]`,
			);
	});
	return value.length === 0 ? null : (value as string[]);
}

function positionOf(value: unknown): number | null {
	if (value === null) return null;
	if (typeof value !== "number" || !(SET_POSITIONS as readonly number[]).includes(value)) {
		throw invalid(
			"invalid_value",
			"`bysetpos` is a position among a month's chosen weekdays: 1 to 4 for the first to the fourth, or -1 for the last.",
			"bysetpos",
		);
	}
	return value;
}

/** An instant a schedule names: ISO 8601 with an offset, as its zone is the project's, never guessed. */
function instantOf(value: unknown, attr: string): number {
	if (
		typeof value === "string" &&
		/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(value)
	) {
		const at = Date.parse(value);
		const year = Number(value.slice(0, 4));
		if (!Number.isNaN(at) && year >= 1970 && year <= 9999) return at;
	}
	throw invalid(
		"invalid_value",
		`\`${attr}\` must be an ISO 8601 date-time with an offset, such as \`2026-10-12T09:00:00+02:00\`, from 1970`,
		attr,
	);
}

function booleanOf(value: unknown, attr: string): boolean {
	if (typeof value !== "boolean") throw invalid("invalid_value", "Must be a valid boolean.", attr);
	return value;
}

/** A write's request, read: what the object is told, and whether to send now. */
export interface SubscriptionRequest<T> {
	input: T;
	/** `send_test_now`, where said. */
	send?: boolean;
}

/** `POST /v0/subscriptions`' body, read: one insight, or a dashboard and its chosen insights; a schedule. */
export function readNewSubscription(
	raw: unknown,
): SubscriptionRequest<Omit<NewSubscription, "by" | "now">> {
	const body = bodyOf(raw, "a subscription");
	if (
		body.insight !== undefined &&
		body.insight !== null &&
		body.dashboard !== undefined &&
		body.dashboard !== null
	)
		throw invalid(
			"invalid_value",
			"A subscription sends one insight or one dashboard, not both: send `insight`, or `dashboard` with `dashboard_export_insights`.",
		);
	const hasInsight = body.insight !== undefined && body.insight !== null;
	const hasDashboard = body.dashboard !== undefined && body.dashboard !== null;
	if (!hasInsight && !hasDashboard)
		throw invalid(
			"missing_field",
			"A subscription sends an insight or a dashboard: send `insight`, or `dashboard` with `dashboard_export_insights`.",
			"insight",
		);
	if (hasInsight && body.dashboard_export_insights !== undefined)
		throw invalid(
			"invalid_value",
			"An insight's subscription takes no `dashboard_export_insights`.",
			"dashboard_export_insights",
		);
	if (hasDashboard && body.dashboard_export_insights === undefined)
		throw invalid(
			"missing_field",
			`This field is required: a dashboard's subscription sends 1 to ${MAX_CHOSEN} of its tiles' insights.`,
			"dashboard_export_insights",
		);
	for (const field of ["frequency", "interval", "start_date"] as const) {
		if (body[field] === undefined) throw invalid("missing_field", "This field is required.", field);
	}
	if (body.deleted === true)
		throw invalid("invalid_value", "A subscription is made not deleted.", "deleted");
	return {
		input: {
			...(hasInsight ? { insight: insightRefOf(body.insight) } : {}),
			...(hasDashboard
				? {
						dashboard: dashboardOf(body.dashboard),
						dashboard_export_insights: chosenOf(body.dashboard_export_insights),
					}
				: {}),
			title: body.title === undefined ? null : titleOf(body.title),
			frequency: frequencyOf(body.frequency),
			interval: wholeOf(body.interval, "interval", 1),
			count:
				body.count === undefined || body.count === null ? null : wholeOf(body.count, "count", 1),
			byweekday: body.byweekday === undefined ? null : weekdaysOf(body.byweekday),
			bysetpos: body.bysetpos === undefined ? null : positionOf(body.bysetpos),
			start_date: instantOf(body.start_date, "start_date"),
			until_date:
				body.until_date === undefined || body.until_date === null
					? null
					: instantOf(body.until_date, "until_date"),
			enabled: body.enabled === undefined ? true : booleanOf(body.enabled, "enabled"),
		},
		...(body.send_test_now === undefined
			? {}
			: { send: booleanOf(body.send_test_now, "send_test_now") }),
	};
}

/** `PATCH /v0/subscriptions/{id}`' body, read: only the fields it sends. */
export function readSubscriptionChange(
	raw: unknown,
): SubscriptionRequest<Omit<SubscriptionChange, "by" | "now">> {
	const body = bodyOf(raw, "a change to a subscription");
	const change: Omit<SubscriptionChange, "by" | "now"> = {};
	if (body.insight !== undefined) change.insight = insightRefOf(body.insight);
	if (body.dashboard !== undefined) change.dashboard = dashboardOf(body.dashboard);
	if (body.dashboard_export_insights !== undefined)
		change.dashboard_export_insights = chosenOf(body.dashboard_export_insights);
	if (body.title !== undefined) change.title = titleOf(body.title);
	if (body.frequency !== undefined) change.frequency = frequencyOf(body.frequency);
	if (body.interval !== undefined) change.interval = wholeOf(body.interval, "interval", 1);
	if (body.count !== undefined)
		change.count = body.count === null ? null : wholeOf(body.count, "count", 1);
	if (body.byweekday !== undefined) change.byweekday = weekdaysOf(body.byweekday);
	if (body.bysetpos !== undefined) change.bysetpos = positionOf(body.bysetpos);
	if (body.start_date !== undefined) {
		if (body.start_date === null)
			throw invalid("invalid_value", "This field may not be null.", "start_date");
		change.start_date = instantOf(body.start_date, "start_date");
	}
	if (body.until_date !== undefined)
		change.until_date = body.until_date === null ? null : instantOf(body.until_date, "until_date");
	if (body.enabled !== undefined) change.enabled = booleanOf(body.enabled, "enabled");
	if (body.deleted !== undefined) change.deleted = booleanOf(body.deleted, "deleted");
	return {
		input: change,
		...(body.send_test_now === undefined
			? {}
			: { send: booleanOf(body.send_test_now, "send_test_now") }),
	};
}

/** A subscription's id in a path: a whole number. */
export function subscriptionIdOf(raw: string): number {
	if (!/^[1-9][0-9]{0,14}$/.test(raw)) throw noSubscription(raw);
	return Number(raw);
}

// ---------------------------------------------------------------------------
// Scopes: a subscription asks its questions, so making, changing or testing
// one needs what each of them needs.

/** Each scope these questions need, held, or 403 naming the first that is not. */
function asksHeld(
	questions: ReadonlyArray<Record<string, unknown>>,
	holds: (scope: Scope) => boolean,
) {
	for (const question of questions) {
		const scope = savedQuestionScope(question);
		if (!holds(scope)) throw missingScope(scope);
	}
}

/** The questions a write would have its deliveries ask: those it names, else those it has. */
async function questionsOfWrite(
	library: LibraryClient,
	write: { insight?: string; dashboard_export_insights?: number[] },
	current: SubscriptionView | null,
): Promise<Array<Record<string, unknown>>> {
	if (write.insight !== undefined) {
		const insight = await library.insight(write.insight);
		return insight ? [insight.question] : [];
	}
	if (write.dashboard_export_insights !== undefined)
		return (await library.insightsById(write.dashboard_export_insights)).map((one) => one.question);
	return current?.questions ?? [];
}

// ---------------------------------------------------------------------------
// Deliveries someone asks for.

/** Why a delivery someone asked for was not started, for a write to record and a test to answer. */
type NotSent = { status: number; error: Record<string, unknown>; detail: string };

/** The subscription's listeners, its destinations' — none without the flags object. */
async function listenersOf(ctx: SubscriptionsContext, id: number) {
	return listeningDestinations(ctx.flags ? await ctx.flags.listHogFunctions() : [], id);
}

/**
 * A delivery someone asked for, priced at the request and charged to the
 * asking token's hour, then started as its Workflow instance: its delivery's
 * id; or why it was not, the delivery recorded where there is one to record.
 */
async function sendAsked(
	ctx: SubscriptionsContext,
	view: SubscriptionView,
	trigger: "manual" | "target_change",
): Promise<{ delivery_id: string } | NotSent> {
	const id = view.subscription.id;
	const workflow = ctx.deps?.deliveries;
	if (!workflow)
		return {
			status: 404,
			error: { type: "not_configured" },
			detail:
				"a subscription's deliveries run on the SUBSCRIPTION_DELIVERIES Workflow, which this deployment has not bound",
		};
	if ((await listenersOf(ctx, id)).length === 0) {
		const error = {
			type: "no_destination",
			message:
				"No running internal destination hears `$subscription_delivered` for this subscription, so nothing was asked.",
		};
		await ctx.library.skipSubscriptionDelivery(id, trigger, error, ctx.now);
		return { status: 409, error, detail: "Add an active destination before sending a test." };
	}
	// Priced as its delivery would ask, each question dry; one that cannot be priced counts nothing.
	let bytes = 0;
	for (const asked of await ctx.library.subscriptionAsks(id)) {
		try {
			bytes += (await ctx.price(asked)) ?? 0;
		} catch {
			// Its delivery answers it with its own error, unpriced.
		}
	}
	const meter = ctx.meter;
	if (meter) {
		const used = await meter.used();
		if (used >= meter.budget || used + bytes > meter.budget) {
			const detail = `this token has read ${used} bytes this hour, and this delivery would take it to about ${used + bytes}: its budget is ${meter.budget} bytes an hour, and resets at ${new Date(meter.resets).toISOString()}`;
			const error = { type: "hourly_budget", message: detail };
			await ctx.library.skipSubscriptionDelivery(id, trigger, error, ctx.now);
			return { status: 429, error, detail };
		}
	}
	const started = await ctx.library.startSubscriptionDelivery(id, trigger, ctx.now);
	if (isRefused(started))
		return {
			status: started.refused.status,
			error: { type: "conflict" },
			detail: started.refused.detail,
		};
	if (meter && bytes > 0) meter.charge(bytes);
	try {
		await workflow.create({
			id: started.instance,
			params: { project: ctx.project, subscriptionId: id, trigger, scheduledAt: null },
		});
	} catch (error) {
		console.error(
			"subscription delivery not started",
			id,
			error instanceof Error ? error.message : "error",
		);
		const failure = {
			type: "not_started",
			message: "The Workflows service would not start this delivery.",
		};
		await ctx.library.abandonSubscriptionDelivery(started.instance, failure, ctx.now);
		return {
			status: 503,
			error: failure,
			detail: "Unable to start the test delivery. Try again shortly.",
		};
	}
	return { delivery_id: started.delivery_id };
}

const viewOf = (
	outcome: Outcome<{ subscription: SubscriptionView; sends: boolean }> | null,
	id: string,
) => {
	if (!outcome) throw noSubscription(id);
	if (isRefused(outcome)) throw refused(outcome.refused);
	return outcome;
};

/** `POST /v0/subscriptions`: one made, its first delivery sent unless `send_test_now: false`. */
export async function createSubscription(
	ctx: SubscriptionsContext,
	request: SubscriptionRequest<Omit<NewSubscription, "by" | "now">>,
	writer: Writer,
) {
	asksHeld(await questionsOfWrite(ctx.library, request.input, null), ctx.holds);
	const made = viewOf(await ctx.library.createSubscription({ ...request.input, ...writer }), "");
	if (request.send !== false && made.subscription.subscription.enabled)
		await sendAsked(ctx, made.subscription, "target_change");
	return subscriptionJson(made.subscription);
}

/** A subscription not deleted, or 404. */
async function visible(ctx: SubscriptionsContext, raw: string): Promise<SubscriptionView> {
	const view = await ctx.library.subscription(subscriptionIdOf(raw));
	if (!view) throw noSubscription(raw);
	return view;
}

/**
 * `PATCH /v0/subscriptions/{id}`: changed, a delivery sent where it says
 * `send_test_now: true`, or, unsaid, where what it sends changed or it was
 * resumed; `deleted: true` soft-deletes it, `false` restores it.
 */
export async function updateSubscription(
	ctx: SubscriptionsContext,
	raw: string,
	request: SubscriptionRequest<Omit<SubscriptionChange, "by" | "now">>,
	writer: Writer,
) {
	const id = subscriptionIdOf(raw);
	// A deleted one is found only to be restored, as an insight is.
	const current = await ctx.library.subscription(id, request.input.deleted === false);
	if (!current) throw noSubscription(raw);
	asksHeld(await questionsOfWrite(ctx.library, request.input, current), ctx.holds);
	const changed = viewOf(
		await ctx.library.updateSubscription(id, { ...request.input, ...writer }),
		raw,
	);
	const subscription = changed.subscription.subscription;
	if ((request.send ?? changed.sends) && subscription.enabled && !subscription.deleted)
		await sendAsked(ctx, changed.subscription, "target_change");
	return subscriptionJson(changed.subscription);
}

/** `GET /v0/subscriptions/{id}`. */
export async function subscriptionAt(ctx: SubscriptionsContext, raw: string) {
	return subscriptionJson(await visible(ctx, raw));
}

/**
 * `POST /v0/subscriptions/{id}/test-delivery`, PostHog's `test_delivery`:
 * one `manual` delivery, its date left. 202 with its delivery's id; 409 for
 * one disabled, one with a delivery under way, or nobody listening; ten a
 * minute a project, PostHog's throttle, and the asking token's hour (429).
 */
export async function testSubscriptionDelivery(ctx: SubscriptionsContext, raw: string) {
	const view = await visible(ctx, raw);
	asksHeld(view.questions, ctx.holds);
	if (!ctx.deps?.deliveries)
		throw notConfigured(
			"a subscription's deliveries run on the SUBSCRIPTION_DELIVERIES Workflow, which this deployment has not bound",
		);
	if (!view.subscription.enabled)
		throw conflict("This subscription is disabled: enable it before sending a test.");
	const admitted = await ctx.library.admitSubscriptionTest(ctx.now);
	if ("retryAt" in admitted) {
		const seconds = Math.max(1, Math.ceil((admitted.retryAt - ctx.now) / 1000));
		throw new ApiError(
			429,
			{
				type: "throttled_error",
				code: "throttled",
				detail: `Request was throttled. Expected available in ${seconds} seconds.`,
			},
			{ "retry-after": String(seconds) },
		);
	}
	if ((await listenersOf(ctx, view.subscription.id)).length === 0)
		throw conflict("Add an active destination before sending a test.");
	const until = view.subscription.test_in_flight_until;
	if (view.subscription.test_in_flight !== null && until !== null && until > ctx.now)
		throw conflict("A delivery of this subscription is already in progress.");
	const sent = await sendAsked(ctx, view, "manual");
	if ("delivery_id" in sent) return { delivery_id: sent.delivery_id };
	if (sent.status === 429) {
		throw new ApiError(429, {
			type: "throttled_error",
			code: "hourly_budget",
			detail: sent.detail,
		});
	}
	if (sent.status === 409) throw conflict(sent.detail);
	throw new ApiError(sent.status, {
		type: sent.status >= 500 ? "server_error" : "invalid_request",
		code: sent.status >= 500 ? "unavailable" : String(sent.error.type),
		detail: sent.detail,
	});
}

// ---------------------------------------------------------------------------
// Lists.

const LIST_PARAMS = [
	"insight",
	"insights",
	"dashboard",
	"dashboard_tiles",
	"resource_type",
	"created_by",
	"search",
	"limit",
	"offset",
];

/** A whole number a list parameter names. */
function idParamOf(params: URLSearchParams, name: string): number | undefined {
	const raw = one(params, name, 16);
	if (raw === undefined) return undefined;
	if (!/^[0-9]{1,15}$/.test(raw))
		throw invalid("invalid_value", `\`${name}\` is an id, a whole number`, name);
	return Number(raw);
}

/** Whether every word of a search is in one of a subscription's names, DRF's `SearchFilter`. */
function found(view: SubscriptionView, search: string): boolean {
	const names = [
		view.subscription.title,
		view.insight?.name,
		view.insight?.derived_name,
		view.dashboard?.name,
	].flatMap((name) => (name ? [name.toLowerCase()] : []));
	return search
		.toLowerCase()
		.split(/[\s,]+/)
		.filter(Boolean)
		.every((term) => names.some((name) => name.includes(term)));
}

/**
 * `GET /v0/subscriptions`, PostHog's list: newest first; by `insight`,
 * `insights` (comma-separated), `dashboard`, `dashboard_tiles` (on an insight
 * that is a tile of that dashboard), `resource_type`, `created_by` (a
 * token's id); `search` in the title and the insight's or dashboard's names.
 * `{"subscriptions": […], "has_more"}`, a page at a time.
 */
export async function listSubscriptions(ctx: SubscriptionsContext, url: URL) {
	if (url.searchParams.has("target_type"))
		throw invalid(
			"unknown_field",
			"a subscription has no `target_type`: its deliveries go to the project's internal destinations",
			"target_type",
		);
	const params = readParams(url, LIST_PARAMS);
	const filter: SubscriptionFilter = {};
	const insight = idParamOf(params, "insight");
	if (insight !== undefined) filter.insight = insight;
	const insights = one(params, "insights", 2000);
	if (insights !== undefined) {
		const ids = insights
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean);
		if (!ids.every((part) => /^[0-9]{1,15}$/.test(part)))
			throw invalid(
				"invalid_value",
				"`insights` is a comma-separated list of insights' ids",
				"insights",
			);
		filter.insights = ids.map(Number);
	}
	const dashboard = idParamOf(params, "dashboard");
	if (dashboard !== undefined) filter.dashboard = dashboard;
	const tiles = idParamOf(params, "dashboard_tiles");
	if (tiles !== undefined) filter.dashboard_tiles = tiles;
	const kind = one(params, "resource_type", 16);
	if (kind !== undefined) {
		if (kind !== "insight" && kind !== "dashboard")
			throw invalid(
				"invalid_choice",
				`"${kind}" is not a valid choice: a subscription sends an \`insight\` or a \`dashboard\`.`,
				"resource_type",
			);
		filter.resource_type = kind;
	}
	const createdBy = one(params, "created_by", 200);
	if (createdBy !== undefined) filter.created_by = createdBy;
	const search = one(params, "search", 200);
	const { limit, offset } = pageParams(params);
	const all = (await ctx.library.listSubscriptions(filter)).filter(
		(view) => search === undefined || found(view, search),
	);
	return {
		subscriptions: all.slice(offset, offset + limit).map(subscriptionJson),
		has_more: all.length > offset + limit,
	};
}

/** A page's cursor: the last delivery's time and id, opaque. */
const cursorOf = (delivery: StoredDelivery) =>
	btoa(JSON.stringify([delivery.created_at, delivery.id]))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");

function afterCursor(raw: string): { created_at: number; id: string } {
	try {
		const text = atob(raw.replaceAll("-", "+").replaceAll("_", "/"));
		const [createdAt, id] = JSON.parse(text) as [unknown, unknown];
		if (typeof createdAt === "number" && typeof id === "string")
			return { created_at: createdAt, id };
	} catch {
		// Refused below.
	}
	throw invalid("invalid_value", "`cursor` is a `next_cursor` this list gave", "cursor");
}

/**
 * `GET /v0/subscriptions/{id}/deliveries`: its history, newest first, 50 a
 * page, `cursor` from the page before's `next_cursor`, `status` to filter.
 */
export async function subscriptionDeliveries(ctx: SubscriptionsContext, raw: string, url: URL) {
	const view = await visible(ctx, raw);
	const params = readParams(url, ["cursor", "status"]);
	const status = one(params, "status", 16);
	if (status !== undefined && !["starting", "completed", "failed", "skipped"].includes(status))
		throw invalid("invalid_choice", `"${status}" is not a valid choice.`, "status");
	const cursor = one(params, "cursor", 400);
	const page = await ctx.library.subscriptionDeliveries(view.subscription.id, {
		...(status === undefined ? {} : { status: status as StoredDelivery["status"] }),
		...(cursor === undefined ? {} : { before: afterCursor(cursor) }),
		limit: 50,
	});
	const last = page.deliveries.at(-1);
	return {
		deliveries: page.deliveries.map(deliveryJson),
		next_cursor: page.has_more && last ? cursorOf(last) : null,
	};
}

/** `GET /v0/subscriptions/{id}/deliveries/{delivery_id}`. */
export async function subscriptionDeliveryAt(
	ctx: SubscriptionsContext,
	raw: string,
	deliveryId: string,
) {
	const view = await visible(ctx, raw);
	const delivery = await ctx.library.subscriptionDelivery(view.subscription.id, deliveryId);
	if (!delivery)
		throw notFound(`there is no delivery with the id ${deliveryId} of this subscription`);
	return deliveryJson(delivery);
}

// ---------------------------------------------------------------------------
// What goes with an insight.

/**
 * An insight's change, and its subscriptions' destinations after it: those
 * the change took with it — deleted with the insight — have theirs
 * soft-deleted, as an alert's are. How many destinations went.
 */
export async function withSubscriptionsSwept<T>(
	library: LibraryClient,
	flags: FlagStore | undefined,
	ref: string,
	now: number,
	change: () => Promise<T>,
): Promise<{ changed: T; swept: number }> {
	const insight = await library.insight(ref, true);
	const before = insight ? await library.subscriptionIdsOnInsight(insight.id) : [];
	const changed = await change();
	if (before.length === 0 || !insight || !flags) return { changed, swept: 0 };
	const after = new Set(await library.subscriptionIdsOnInsight(insight.id));
	const gone = before.filter((id) => !after.has(id));
	if (gone.length === 0) return { changed, swept: 0 };
	let swept = 0;
	for (const fn of subscriptionDestinations(
		await flags.listHogFunctions(),
		gone,
	) as StoredHogFunction[]) {
		await flags.putHogFunction({
			...fn,
			enabled: false,
			deleted: true,
			updated_at: now,
		} as unknown as Parameters<FlagStore["putHogFunction"]>[0]);
		swept++;
	}
	return { changed, swept };
}
