/**
 * A subscription's delivery as a Cloudflare Workflow instance (API.md
 * §5.40), as each PostHog delivery is a Temporal workflow
 * (`ProcessSubscriptionWorkflow`,
 * `products/exports/backend/temporal/subscriptions/workflows.py` at
 * `019dfc5109`): its phases are steps, each kept once it succeeds and
 * retried as PostHog retries the activity it stands for
 * (`temporal/subscriptions/retry_policy.py`,
 * `posthog/temporal/exports/retry_policy.py`).
 *
 * - **prepare** (PostHog's record policy): who listens asked first; then
 *   the delivery recorded and its insights resolved in the library object
 *   (`SubscriptionBook.begin`). It ends there for a subscription gone,
 *   deleted or disabled, one with nothing to send, or one nobody listens to,
 *   nothing asked.
 * - **ask**, a step an insight, all at once, as PostHog fans out an export
 *   activity an insight: its question asked as `POST /v0/query` answers it,
 *   a dashboard's tile's with the dashboard's filters and its own laid over
 *   it, as `GET /v0/dashboards/{id}/answers` lays them, as the project. A
 *   question's own error (a 4xx) is its result, never tried again, as
 *   PostHog's user query errors; any other is tried again by PostHog's
 *   export policy — ten tries, 30 seconds doubling to 15 minutes — and then
 *   is its result. An answer over 900,000 bytes is left out, so every step's
 *   result stays within a Workflow step's 1 MiB.
 * - **notify** (PostHog's send policy): `$subscription_delivered` handed to
 *   the project's internal destinations, its delivery's id its uuid, so a
 *   hand-over tried again is one event; not where the subscription was
 *   disabled or deleted meanwhile.
 * - **record** (the record policy): `completed` with a receipt per
 *   destination that took the event, `skipped` where none did, `failed`
 *   where the hand-over ran out of tries; then a scheduled delivery moves
 *   its subscription's date on.
 *
 * Each try of each step has its share of the two hours a delivery is in
 * flight (`DELIVERY_BUDGET_MS`): every try of every step, the waits between
 * them included, fits it.
 */

import type { ActiveAlertDestination } from "@plovent/alerts";
import { UTC } from "@plovent/query";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import { type LibraryDO, objectLibrary } from "./object.ts";
import type {
	DeliveredInsight,
	DeliveryBegun,
	DeliveryContext,
	DeliveryInsight,
	DeliveryResult,
	DeliveryStart,
	DeliveryStatus,
	TriggerType,
} from "./subscriptions.ts";

/** A subscription's delivery: PostHog's event name for what happened, `$<thing>_<what happened>`. */
export const SUBSCRIPTION_DELIVERED_EVENT = "$subscription_delivered";

/** The most one event carries, PostHog's bound for an internal event under Kafka's 1 MiB. */
export const MAX_EVENT_BYTES = 900_000;

/** What the alarm, or the API, starts a delivery with. */
export interface SubscriptionDeliveryParams {
	project: string;
	subscriptionId: number;
	trigger: TriggerType;
	/** When a scheduled one was due, epoch ms; null for the others. */
	scheduledAt: number | null;
}

/** An insight's question as a delivery asks it: as saved, and the layers a dashboard lays over it. */
export type AskedInsight = Pick<DeliveryInsight, "question" | "dashboard_filters" | "tile_filters">;

/** What a delivery needs of its deployment: its questions answered, who listens, its event sent. */
export interface SubscriptionDeliveryKit {
	/**
	 * The insight's question asked as `POST /v0/query` asks it, as the
	 * project: the question as asked, its layers laid, and its answer. Throws
	 * as the API throws: an error with the status and body it answers with.
	 * Each read it makes is told.
	 */
	ask(
		insight: AskedInsight,
		options: { read: (bytes: number) => void },
	): Promise<{ question: Record<string, unknown>; answer: unknown }>;
	/** The project's running internal destinations that may hear this subscription's deliveries. */
	listening(subscriptionId: number): Promise<ActiveAlertDestination[]>;
	/** The event handed to the project's internal destinations: those that took it; throws where it could not be. */
	emit(event: {
		event: string;
		properties: Record<string, unknown>;
		uuid: string;
	}): Promise<ActiveAlertDestination[]>;
}

/** The library object, as a delivery asks it. */
export interface SubscriptionDeliveryObject {
	beginSubscriptionDelivery(start: DeliveryStart): Promise<DeliveryBegun>;
	subscriptionDeliveryWanted(subscriptionId: number): Promise<boolean>;
	finishSubscriptionDelivery(
		instance: string,
		result: DeliveryResult,
		now: number,
	): Promise<boolean>;
}

/** What `step.do` is: a Workflow's, or a test's; each try told which it is, from 1. */
export interface DeliverySteps {
	do<T>(
		name: string,
		config: WorkflowStepConfig,
		run: (ctx: { attempt: number }) => Promise<T>,
	): Promise<T>;
}

/** PostHog's record policy: three tries, 5 seconds doubling. Its first step and its last. */
export const RECORD_STEP: WorkflowStepConfig = {
	retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
	timeout: "45 seconds",
};

/** PostHog's export policy: ten tries. */
export const ASK_TRIES = 10;

/**
 * PostHog's export policy's waits: 30 seconds, doubling, at most 15
 * minutes, after the try that failed (`attempt`, from 1).
 */
export const askDelay = ({ ctx }: { ctx: { attempt: number } }): number =>
	Math.min(30_000 * 2 ** (Math.max(1, ctx.attempt) - 1), 15 * 60_000);

/** The ask step: PostHog's export policy, each try three minutes. */
export const ASK_STEP: WorkflowStepConfig = {
	retries: { limit: ASK_TRIES - 1, delay: askDelay },
	timeout: "3 minutes",
};

/** PostHog's send policy: five tries, 10 seconds doubling; a queue's hand-over takes far less than its five minutes a try. */
export const NOTIFY_STEP: WorkflowStepConfig = {
	retries: { limit: 4, delay: "10 seconds", backoff: "exponential" },
	timeout: "1 minute",
};

/** An insight's question, asked: its answer, its error, or its answer left out. */
export type AskedAnswer = { question: Record<string, unknown>; reads: number[] } & (
	| { answer: unknown }
	| { error: Record<string, unknown> }
	| { omitted: "too_large" }
);

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const utf8 = new TextEncoder();
/** A value's size as JSON, in UTF-8 bytes. */
export const jsonBytes = (value: unknown): number => utf8.encode(JSON.stringify(value)).length;

/** An error's status, where it carries one: the API's errors do. */
const statusOf = (error: unknown): number | null => {
	const status = isObject(error) ? error.status : undefined;
	return typeof status === "number" ? status : null;
};

/**
 * Whether an error is the question's own, PostHog's user query errors:
 * another try answers it no better. A 4xx but a timeout or a throttle, and
 * a 501, what this API has not built.
 */
const questionsOwn = (error: unknown): boolean => {
	const status = statusOf(error);
	return (
		status === 501 ||
		(status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429)
	);
};

/** An error in this API's layout: the API's own body, or a fault, named, not dumped. */
function errorBody(error: unknown): Record<string, unknown> {
	const body = isObject(error) ? error.body : undefined;
	if (isObject(body) && typeof body.code === "string") return body;
	console.error(
		"a subscription's question failed",
		error instanceof Error ? `${error.name}: ${error.message}` : "error",
	);
	return {
		type: "server_error",
		code: "internal",
		detail: "something went wrong on the server; its logs say what",
	};
}

/** An answer as an event carries it: JSON's, a value that is not finite null, less the SQL it was asked as. */
function sent(answer: unknown): unknown {
	const kept = JSON.parse(JSON.stringify(answer ?? null)) as unknown;
	if (isObject(kept) && isObject(kept.meta) && "sql" in kept.meta) {
		const { sql: _sql, ...meta } = kept.meta;
		return { ...kept, meta };
	}
	return kept;
}

/** One insight's question, asked in its own step, as PostHog exports each insight in its own activity. */
function askStep(
	steps: DeliverySteps,
	kit: SubscriptionDeliveryKit,
	insight: DeliveryInsight,
	index: number,
): Promise<AskedAnswer> {
	return steps.do(`ask ${index + 1}`, ASK_STEP, async (ctx) => {
		const reads: number[] = [];
		const read = (bytes: number) => {
			reads.push(bytes);
		};
		try {
			const asked = await kit.ask(
				{
					question: insight.question,
					dashboard_filters: insight.dashboard_filters,
					tile_filters: insight.tile_filters,
				},
				{ read },
			);
			const answer = sent(asked.answer);
			return jsonBytes(answer) > MAX_EVENT_BYTES
				? { question: asked.question, omitted: "too_large" as const, reads }
				: { question: asked.question, answer, reads };
		} catch (error) {
			// Its own error, or the last try's: its result, kept, never asked again.
			if (questionsOwn(error) || ctx.attempt >= ASK_TRIES)
				return { question: insight.question, error: errorBody(error), reads };
			throw error;
		}
	});
}

const iso = (at: number | null) => (at === null ? null : UTC.iso(at));

/**
 * The event a delivery sends, and each insight's part as its record keeps
 * it: the subscription, what it sends and why, and each insight in order
 * with its question and answer, or error, or `omitted`. Insights fill the
 * event in order: one whose answer would take it past 900,000 bytes goes
 * without its answer.
 */
export function deliveredEvent(
	context: DeliveryContext,
	asked: readonly AskedAnswer[],
): { properties: Record<string, unknown>; insights: DeliveredInsight[] } {
	const properties: Record<string, unknown> = {
		subscription_id: context.subscription.id,
		subscription_title: context.subscription.title,
		resource_type: context.subscription.resource_type,
		summary: context.subscription.summary,
		trigger_type: context.trigger_type,
		delivery_id: context.delivery_id,
		scheduled_at: iso(context.scheduled_at),
		next_delivery_date: iso(context.subscription.next_delivery_date),
		project_name: context.project,
		dashboard: context.dashboard,
		total_insight_count: context.total_insight_count,
		insights: [],
	};
	let size = jsonBytes(properties);
	const entries: Array<Record<string, unknown>> = [];
	const insights: DeliveredInsight[] = [];
	for (const [i, insight] of context.insights.entries()) {
		const result = asked[i];
		const kept: DeliveredInsight = {
			id: insight.id,
			short_id: insight.short_id,
			name: insight.name,
			description: insight.description,
			dashboard_tile_id: insight.dashboard_tile_id,
			order: insight.order,
		};
		const question = result?.question ?? insight.question;
		let entry: Record<string, unknown>;
		if (result && "answer" in result) entry = { ...kept, question, answer: result.answer };
		else if (result && "error" in result) {
			entry = { ...kept, question, error: result.error };
			kept.error = result.error;
		} else {
			entry = { ...kept, question, omitted: "too_large" };
			kept.omitted = "too_large";
		}
		const comma = entries.length > 0 ? 1 : 0;
		let bytes = jsonBytes(entry) + comma;
		if ("answer" in entry && size + bytes > MAX_EVENT_BYTES) {
			const { answer: _answer, ...bare } = entry;
			entry = { ...bare, omitted: "too_large" };
			kept.omitted = "too_large";
			bytes = jsonBytes(entry) + comma;
		}
		entries.push(entry);
		insights.push(kept);
		size += bytes;
	}
	properties.insights = entries;
	return { properties, insights };
}

/** How a delivery went, for whoever ran it: what it recorded. */
export interface DeliveryRun {
	status: DeliveryStatus;
	delivery_id: string | null;
	reason?: string;
}

/** One delivery, start to end: the steps above, over the object and the deployment given. */
export async function runSubscriptionDelivery(
	steps: DeliverySteps,
	object: SubscriptionDeliveryObject,
	kit: SubscriptionDeliveryKit,
	params: SubscriptionDeliveryParams & { instance: string },
	now: () => number = Date.now,
): Promise<DeliveryRun> {
	const begun = await steps.do("prepare", RECORD_STEP, async () => {
		const listening = (await kit.listening(params.subscriptionId)).length > 0;
		return object.beginSubscriptionDelivery({
			subscriptionId: params.subscriptionId,
			instance: params.instance,
			trigger: params.trigger,
			scheduledAt: params.scheduledAt,
			listening,
			now: now(),
			project: params.project,
		});
	});
	if ("ended" in begun) {
		return {
			status: begun.ended.status,
			delivery_id: begun.ended.delivery_id,
			reason: begun.ended.reason,
		};
	}
	const { context } = begun;
	const asked = await Promise.all(
		context.insights.map((insight, index) => askStep(steps, kit, insight, index)),
	);
	const delivered = deliveredEvent(context, asked);
	let status: DeliveryResult["status"];
	let targets: ActiveAlertDestination[] = [];
	let error: Record<string, unknown> | null = null;
	try {
		const handed = await steps.do("notify", NOTIFY_STEP, async () => {
			if (!(await object.subscriptionDeliveryWanted(context.subscription.id)))
				return { wanted: false, targets: [] as ActiveAlertDestination[] };
			return {
				wanted: true,
				targets: await kit.emit({
					event: SUBSCRIPTION_DELIVERED_EVENT,
					properties: delivered.properties,
					uuid: context.delivery_id,
				}),
			};
		});
		targets = handed.targets;
		status = handed.wanted && targets.length > 0 ? "completed" : "skipped";
		if (!handed.wanted)
			error = {
				type: "disabled",
				message: "The subscription was disabled or deleted before its event was sent.",
			};
	} catch (failure) {
		status = "failed";
		error = {
			type: "hand_over_failed",
			message:
				`The event could not be handed to the destinations: ${failure instanceof Error ? failure.message : String(failure)}`.slice(
					0,
					500,
				),
		};
	}
	await steps.do("record", RECORD_STEP, () =>
		object.finishSubscriptionDelivery(
			params.instance,
			{
				status,
				targets,
				insights: delivered.insights,
				error,
				reads: asked.flatMap((one) => one.reads),
			},
			now(),
		),
	);
	return { status, delivery_id: context.delivery_id };
}

/** The library object a delivery runs against, from the object's client. */
export function subscriptionDeliveryObject(
	library: ReturnType<typeof objectLibrary>,
): SubscriptionDeliveryObject {
	return {
		beginSubscriptionDelivery: (start) => library.beginSubscriptionDelivery(start),
		subscriptionDeliveryWanted: (id) => library.subscriptionDeliveryWanted(id),
		finishSubscriptionDelivery: (instance, result, now) =>
			library.finishSubscriptionDelivery(instance, result, now),
	};
}

export interface SubscriptionDeliveryEnv {
	LIBRARY?: DurableObjectNamespace<LibraryDO>;
}

/**
 * The Workflow class a Worker exports, given how a project's questions are
 * asked, who listens and how its internal events are sent, from the
 * Worker's bindings.
 */
export function subscriptionDeliveryWorkflow<Env extends SubscriptionDeliveryEnv>(
	kit: (env: Env, project: string) => SubscriptionDeliveryKit,
) {
	return class SubscriptionDeliveryWorkflow extends WorkflowEntrypoint<
		Env,
		SubscriptionDeliveryParams
	> {
		override async run(
			event: WorkflowEvent<SubscriptionDeliveryParams>,
			step: WorkflowStep,
		): Promise<void> {
			const { LIBRARY } = this.env;
			if (!LIBRARY) throw new Error("a subscription's delivery needs the LIBRARY object");
			const params = event.payload;
			const steps: DeliverySteps = {
				do: (name, config, run) => step.do(name, config, run as never) as never,
			};
			await runSubscriptionDelivery(
				steps,
				subscriptionDeliveryObject(objectLibrary(LIBRARY, params.project)),
				kit(this.env, params.project),
				{ ...params, instance: event.instanceId },
			);
		}
	};
}
