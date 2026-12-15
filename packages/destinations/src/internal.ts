/**
 * Internal events: what Plovent itself emits for destinations to hear, an
 * insight alert firing, failing to evaluate, or turned off, matched to the
 * project's `internal_destination`s as PostHog's CDP matches its internal
 * events (`nodejs/src/cdp/consumers/cdp-internal-event.consumer.ts`,
 * `getInternalEventFilterEventIds` in `nodejs/src/cdp/schema/hogflow.ts` and
 * `convertInternalEventToHogFunctionInvocationGlobals` in
 * `nodejs/src/cdp/utils.ts`, at `6e7cc9f`): a function is considered only
 * where its filters name internal events, every one by a non-empty id, with
 * no action or warehouse filters, and the event among them; then its
 * compiled filters run as any function's. Each match is queued as ingest
 * queues an event's, and the consumer runs it as it runs any function. An
 * internal event is never stored as an event, as PostHog's are not.
 *
 * And what an alert's receipts and its deletion read of its destinations
 * (`products/alerts/backend/logic/destinations.py`,
 * `products/alerts/backend/activity_logging.py`): a destination named as a
 * person reads it, its webhook's URL reduced to the host, since the URL is
 * the credential.
 */

import {
	type DestinationMessage,
	type DispatchDeps,
	invocationsOf,
	type InvocationMessage,
	MatchTally,
	type OutcomeMessage,
	queueable,
	sendAll,
} from "./dispatch.ts";
import type { StoredHogFunction } from "./hogfunction.ts";
import type { InvocationGlobals } from "./types.ts";

/** An insight alert fired: PostHog's `INSIGHT_ALERT_FIRING_EVENT`. */
export const INSIGHT_ALERT_FIRING = "$insight_alert_firing";
/** An insight alert's check failed, the first of a streak: where PostHog emails its owners. */
export const INSIGHT_ALERT_ERRORED = "$insight_alert_errored";
/** An insight alert was turned off, its configuration no longer valid: where PostHog emails its owners. */
export const INSIGHT_ALERT_AUTO_DISABLED = "$insight_alert_auto_disabled";

/**
 * A live alert's condition began to hold, held again past its renotify
 * wait, or a first-seen alert saw new values (API.md §5.29): Plovent's own,
 * named after PostHog's `…_alert_firing`. `@plovent/alerts` names it too.
 */
export const LIVE_ALERT_FIRING = "$live_alert_firing";
/** A live alert's condition no longer holds, where its owner asked to hear it. */
export const LIVE_ALERT_RESOLVED = "$live_alert_resolved";
/** A live alert stopped judging, or could not: the first of a streak. */
export const LIVE_ALERT_ERRORED = "$live_alert_errored";

/** An AI evaluation was turned off by a run's failure: where PostHog emails its members (API.md §5.43). */
export const AI_EVALUATION_AUTO_DISABLED = "$ai_evaluation_auto_disabled";

/** A saved experiment's metric made a variant newly significant, by a day's point: PostHog's (API.md §5.39). */
export const EXPERIMENT_METRIC_SIGNIFICANT = "$experiment_metric_significant";

/** A subscription's delivery: its insights' questions and answers (API.md §5.40). PostHog has none: its subscriptions email images. */
export const SUBSCRIPTION_DELIVERED = "$subscription_delivered";

/** The week's findings digest computed (API.md §5.58): its status, prose and findings' sentences, numbers templated. */
export const FINDINGS_DIGEST = "$findings_digest";

/**
 * A form submitted on the project's site (API.md §5.65): its fields' values,
 * which no stored event carries. Reserved
 * (`RESERVED_INTERNAL_EVENTS`): only a destination the forms API made hears
 * it, so its values reach no destination a credential without
 * `form_submission:read` made. Spam is never told.
 */
export const FORM_SUBMISSION = "$form_submission";

/**
 * Where `$form_submission` carries what people wrote, `fields` and
 * `fields_text`, while it waits: sealed with the deployment's
 * `ENCRYPTION_KEY`, bound to the project and the submission, so the
 * destinations queue, its dead-letter queue and the dead letters kept in the
 * bucket hold none of it in the clear. The consumer opens it as it runs the
 * destination (`openFormValues`), in memory alone.
 */
export const SEALED_FORM_VALUES = "$sealed_values";

const formValuesBinding = (project: string, submission: string) =>
	`form-values:${project}:${submission}`;

/** What people wrote, sealed for the queue: the properties with `fields` and `fields_text` in `SEALED_FORM_VALUES`. */
export async function sealFormValues(
	box: { seal<T>(value: T, boundTo: string): Promise<string> },
	project: string,
	properties: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const { fields, fields_text, ...rest } = properties;
	return {
		...rest,
		[SEALED_FORM_VALUES]: await box.seal(
			{ fields, fields_text },
			formValuesBinding(project, String(properties.submission_id ?? "")),
		),
	};
}

/**
 * An event's properties with what people wrote opened, where it was sealed
 * (`sealFormValues`); as they are otherwise. Throws where it cannot be
 * opened: without the key, or sealed for another submission or project.
 */
export async function openFormValues(
	box: { open<T>(sealed: string, boundTo: string): Promise<T> } | null,
	project: string,
	event: string,
	properties: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const sealed = properties[SEALED_FORM_VALUES];
	if (event !== FORM_SUBMISSION || typeof sealed !== "string") return properties;
	if (!box) throw new Error("a form's values are sealed, and the ENCRYPTION_KEY secret is not set");
	const opened = await box.open<{ fields?: unknown; fields_text?: unknown }>(
		sealed,
		formValuesBinding(project, String(properties.submission_id ?? "")),
	);
	const { [SEALED_FORM_VALUES]: _sealed, ...rest } = properties;
	return { ...rest, fields: opened.fields ?? {}, fields_text: opened.fields_text ?? "" };
}

/**
 * Error tracking's issues as exceptions arrive (API.md §5.22): one made, a
 * resolved one reopened (by an exception or a person), one spiking. PostHog's
 * cymbal emits them from its pipeline; here the issues object does. And
 * Plovent's own: one past its threshold of occurrences and visitors in a
 * window, the counterpart of Cloudflare Workers Issues' occurrence-threshold
 * automation.
 */
export const ERROR_TRACKING_ISSUE_CREATED = "$error_tracking_issue_created";
export const ERROR_TRACKING_ISSUE_REOPENED = "$error_tracking_issue_reopened";
export const ERROR_TRACKING_ISSUE_SPIKING = "$error_tracking_issue_spiking";
export const ERROR_TRACKING_ISSUE_THRESHOLD = "$error_tracking_issue_threshold";

/**
 * A change request made, waiting for a person to decide it (API.md §5.45):
 * Plovent's own, where PostHog emails and notifies its approvers in its app.
 */
export const CHANGE_REQUEST_CREATED = "$change_request_created";

/**
 * A change request decided (API.md §5.45): approved and made, approved and
 * not made, or denied, by whom and what they said. Plovent's own, told
 * wherever its request was, so whoever was told one waits hears what came
 * of it.
 */
export const CHANGE_REQUEST_DECIDED = "$change_request_decided";

/**
 * A gap an agent reported (API.md §5.48): a tool it needed missing, one that
 * failed in a way it could not act on, or docs that misled it. Plovent's own,
 * where PostHog's MCP captures `$mcp_missing_capability` as an event.
 */
export const AGENT_GAP_REPORTED = "$agent_gap_reported";

/**
 * A tool agents call started failing (API.md §5.48), an MCP tool or a REST
 * operation: told once a tool, then again after 30 minutes. Plovent's own,
 * where PostHog's "A tool call failed" hears `$mcp_tool_call` events.
 */
export const AGENT_TOOL_FAILED = "$agent_tool_failed";

/**
 * A tool told failing answered again (API.md §5.48): told once for each
 * failure told, by its first answer after it. Plovent's own, after PostHog's
 * warehouse syncs' `…-recovered`.
 */
export const AGENT_TOOL_RECOVERED = "$agent_tool_recovered";

/** PostHog's `isInternalErrorTrackingEvent`, and Plovent's threshold: the events whose exception's properties are spread for filters. */
const ERROR_TRACKING_EVENTS: ReadonlySet<string> = new Set([
	ERROR_TRACKING_ISSUE_CREATED,
	ERROR_TRACKING_ISSUE_REOPENED,
	ERROR_TRACKING_ISSUE_SPIKING,
	ERROR_TRACKING_ISSUE_THRESHOLD,
]);

/** The internal events emitted here: what an internal destination may name. */
export const INTERNAL_ALERT_EVENTS = [
	INSIGHT_ALERT_FIRING,
	INSIGHT_ALERT_ERRORED,
	INSIGHT_ALERT_AUTO_DISABLED,
	LIVE_ALERT_FIRING,
	LIVE_ALERT_RESOLVED,
	LIVE_ALERT_ERRORED,
	AI_EVALUATION_AUTO_DISABLED,
	EXPERIMENT_METRIC_SIGNIFICANT,
	SUBSCRIPTION_DELIVERED,
	FINDINGS_DIGEST,
	ERROR_TRACKING_ISSUE_CREATED,
	ERROR_TRACKING_ISSUE_REOPENED,
	ERROR_TRACKING_ISSUE_SPIKING,
	ERROR_TRACKING_ISSUE_THRESHOLD,
	CHANGE_REQUEST_CREATED,
	CHANGE_REQUEST_DECIDED,
	AGENT_GAP_REPORTED,
	AGENT_TOOL_FAILED,
	AGENT_TOOL_RECOVERED,
	FORM_SUBMISSION,
] as const;

/**
 * Internal events only the product that emits them may consume, PostHog's
 * `RESERVED_INTERNAL_EVENTS` (`posthog/cdp/internal_events.py`): their
 * properties carry that product's data.
 */
export const RESERVED_INTERNAL_EVENTS: ReadonlySet<string> = new Set([
	"$workflow_step_resume",
	FORM_SUBMISSION,
]);

/** An internal event, PostHog's `InternalEventEvent`. */
export interface InternalEvent {
	event: string;
	properties: Record<string, unknown>;
	/** The project's, `team_{project}`, unless given. */
	distinct_id?: string;
	/** A new one unless given. */
	uuid?: string;
	/** ISO 8601; now unless given. */
	timestamp?: string;
}

/**
 * A destination as a receipt names it: its display name, with any URL in it
 * reduced to its host, and its kind from its template (`webhook`, `slack`,
 * `discord`, `teams`, `email`), null where its template is none of those. PostHog's
 * `ActiveAlertDestination`.
 */
export interface InternalEventTarget {
	id: string;
	name: string;
	destination_type: string | null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A filter list that is not there, or empty: what PostHog's consumer lets stand beside internal events. */
const absentOrEmpty = (value: unknown) =>
	value === undefined || (Array.isArray(value) && value.length === 0);

/**
 * The internal events a function's filters name, or null where they are not
 * filters the internal-events consumer takes: another source, no events, an
 * event without a non-empty id, or action or warehouse filters, which that
 * stream cannot evaluate (`getInternalEventFilterEventIds`).
 */
export function internalEventIds(filters: unknown): string[] | null {
	if (!isObject(filters)) return null;
	const { source, events, actions, data_warehouse } = filters;
	if (source !== "internal-events" || !Array.isArray(events) || events.length === 0) return null;
	if (!absentOrEmpty(actions) || !absentOrEmpty(data_warehouse)) return null;
	const ids = events.map((event) => (isObject(event) ? event.id : null));
	return ids.every((id): id is string => typeof id === "string" && id.trim().length > 0)
		? ids
		: null;
}

/**
 * What a function reads of an internal event, PostHog's
 * `convertInternalEventToHogFunctionInvocationGlobals`: the project, and the
 * event with no element chain, no capture time and no URL; no person. An
 * error tracking event's exception properties are spread under its own, so a
 * destination's filters can read them (its "KLUDGE", PostHog `5593f28637`);
 * and, Plovent's, its issue's link, `issue_url`, where the API serves it.
 */
export function internalEventGlobals(
	project: { id: string; name: string; siteUrl: string },
	event: InternalEvent,
	now: number,
	uuid: () => string,
): InvocationGlobals {
	let properties = event.properties;
	if (ERROR_TRACKING_EVENTS.has(event.event)) {
		const spread = properties.exception_props;
		if (isObject(spread)) {
			const { exception_props: _spread, ...own } = properties;
			properties = { ...spread, ...own };
		}
		if (typeof properties.issue_id === "string" && properties.issue_url === undefined)
			properties = { ...properties, issue_url: issueUrl(project, properties.issue_id) };
	}
	return {
		project: {
			id: project.id,
			name: project.name,
			url: `${project.siteUrl}/project/${project.id}`,
		},
		event: {
			uuid: event.uuid ?? uuid(),
			event: event.event,
			elements_chain: "",
			distinct_id: event.distinct_id ?? `team_${project.id}`,
			properties,
			timestamp: event.timestamp ?? new Date(now).toISOString(),
			captured_at: null,
			url: "",
		},
	};
}

/** Where the API serves an issue: what an agent with the project's token reads it at. */
export const issueUrl = (project: { id: string; siteUrl: string }, issueId: string): string =>
	`${project.siteUrl}/v0/error_tracking/issues/${encodeURIComponent(issueId)}?project=${encodeURIComponent(project.id)}`;

/** Whether a function runs on internal events: an internal destination, enabled and not deleted. */
const runsOnInternalEvents = (fn: StoredHogFunction) =>
	fn.type === "internal_destination" && fn.enabled && !fn.deleted;

/**
 * What one internal event makes of the project's functions: an invocation
 * for each running internal destination whose filters name the event and
 * pass, what the filters counted and logged, and the functions matched, in
 * order.
 */
export function matchInternalEvent(
	project: string,
	event: InternalEvent,
	functions: readonly StoredHogFunction[],
	context: { name: string; siteUrl: string; now: number; uuid: () => string; once?: boolean },
): { invocations: InvocationMessage[]; outcome: OutcomeMessage; matched: StoredHogFunction[] } {
	const considered = functions.filter(
		(fn) =>
			runsOnInternalEvents(fn) && (internalEventIds(fn.filters)?.includes(event.event) ?? false),
	);
	const tally = new MatchTally(context.now);
	const globals = internalEventGlobals(
		{ id: project, name: context.name, siteUrl: context.siteUrl },
		event,
		context.now,
		context.uuid,
	);
	const invocations = invocationsOf(project, globals, considered, context, tally);
	const ids = new Set(invocations.map((invocation) => invocation.function_id));
	return {
		invocations,
		outcome: tally.outcome(project),
		matched: considered.filter((fn) => ids.has(fn.id)),
	};
}

export interface InternalEventsDeps {
	/** The project's functions that run, from the definitions copy, as ingest's dispatcher reads them. */
	functions(project: string, now: number): Promise<readonly unknown[]>;
	/** Where queued messages go. */
	send(messages: DestinationMessage[]): Promise<void>;
	/** Where an invocation too big to queue is put; without it, it is dropped and counted. */
	spill?: DispatchDeps["spill"];
	/** The project's name and the deployment's public origin, for the globals' links. */
	project(project: string): { name: string; siteUrl: string };
	now?: () => number;
	uuid?: () => string;
}

export interface InternalEvents {
	/**
	 * The event handed to every running internal destination it matches: a
	 * target per destination whose invocation the queue accepted; none where
	 * nothing matched. Throws where the queue, or R2, refused. Told `once`,
	 * for an event that may be handed here twice (a shard's notice its queue
	 * delivers again), each invocation has the id the event's uuid gives it,
	 * and the consumer runs it once (`InvocationMessage.once`).
	 */
	emit(
		project: string,
		event: InternalEvent,
		options?: { once?: boolean },
	): Promise<InternalEventTarget[]>;
}

/** Internal events matched and queued for the destinations' consumer. */
export function internalEvents(deps: InternalEventsDeps): InternalEvents {
	const uuid = deps.uuid ?? (() => crypto.randomUUID());
	return {
		async emit(project, event, options) {
			const now = deps.now?.() ?? Date.now();
			const functions = (await deps.functions(project, now)) as StoredHogFunction[];
			const { name, siteUrl } = deps.project(project);
			const matched = matchInternalEvent(project, event, functions, {
				name,
				siteUrl,
				now,
				uuid,
				// Only an event that names itself can be told once: its uuid is the id's first part.
				...(options?.once && event.uuid ? { once: true } : {}),
			});
			// What the filters counted goes too, as ingest sends it, matched or not.
			const { messages, queued } = await queueable(project, matched, deps.spill, now);
			if (messages.length > 0) await sendAll(messages, deps.send);
			const sent = new Set(queued.map((invocation) => invocation.function_id));
			return matched.matched.filter((fn) => sent.has(fn.id)).map(internalEventTarget);
		},
	};
}

// ---------------------------------------------------------------------------
// An alert's destinations.

/**
 * PostHog's alert destination templates, by template id, and the kind each
 * makes (`SPEC_BY_TEMPLATE_ID`); Plovent's Slack, to an incoming webhook,
 * where PostHog's posts through its OAuth app; and email, which PostHog
 * sends an alert's subscribed users and Plovent sends through an email
 * destination.
 */
export const ALERT_DESTINATION_TYPES: Readonly<Record<string, string>> = {
	"template-slack": "slack",
	"template-slack-webhook": "slack",
	"template-webhook": "webhook",
	"template-discord": "discord",
	"template-microsoft-teams": "teams",
	"template-email": "email",
};

/**
 * A URL's host as Python's `urlsplit(value).hostname` reads it: after any
 * `user:password@`, before any port, in lower case; "destination" where it
 * has none (`url_hostname`).
 */
export function urlHostname(value: string): string {
	const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.exec(value);
	const rest = scheme ? value.slice(scheme[0].length) : value;
	if (!rest.startsWith("//")) return "destination";
	const netloc = rest.slice(2).split(/[/?#]/, 1)[0] ?? "";
	// Python refuses a bracket without its pair: `Invalid IPv6 URL`.
	if (netloc.includes("[") !== netloc.includes("]")) return "destination";
	const hostinfo = netloc.slice(netloc.lastIndexOf("@") + 1);
	const open = hostinfo.indexOf("[");
	let hostname: string;
	if (open >= 0) {
		const bracketed = hostinfo.slice(open + 1);
		const close = bracketed.indexOf("]");
		hostname = close < 0 ? bracketed : bracketed.slice(0, close);
		// Python refuses a bracketed host that is not an IPv6 address, or a future one's.
		if (!/^(?:[0-9a-fA-F.]*:[0-9a-fA-F:.]*(?:%.+)?|v[0-9a-fA-F]+\..+)$/.test(hostname))
			return "destination";
	} else {
		const colon = hostinfo.indexOf(":");
		hostname = colon < 0 ? hostinfo : hostinfo.slice(0, colon);
	}
	if (hostname === "") return "destination";
	// A scoped IPv6 address's zone keeps its case.
	const percent = hostname.indexOf("%");
	return percent < 0
		? hostname.toLowerCase()
		: `${hostname.slice(0, percent).toLowerCase()}${hostname.slice(percent)}`;
}

/**
 * Every URL in a name: a scheme glued to a word is still one, quotes inside
 * it do not end it, and it ends on a character that is not punctuation, so
 * what follows it stays (`_URL_IN_NAME_RE`).
 */
const URL_IN_NAME = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S*[^\s'".,;:!?)\]}>]/g;

/** A free-text name with every URL in it replaced by its host (`redact_urls_in_name`). */
export const redactUrlsInName = (name: string): string =>
	name.replace(URL_IN_NAME, (url) => urlHostname(url));

const NAME_SEPARATOR = " → ";

/**
 * A destination's name as a receipt shows it (`_destination_display_name`):
 * names read "<product> — <alert> (<kind>) → <destination>", so the part
 * after the last arrow, its URLs reduced to their hosts; "Destination" for
 * a function without a name.
 */
export function destinationDisplayName(name: string | null | undefined): string {
	if (!name) return "Destination";
	const at = name.lastIndexOf(NAME_SEPARATOR);
	const destination = at < 0 ? name : name.slice(at + NAME_SEPARATOR.length);
	return redactUrlsInName(destination || name);
}

/** A function as a receipt names it. */
export const internalEventTarget = (
	fn: Pick<StoredHogFunction, "id" | "name" | "template_id">,
): InternalEventTarget => ({
	id: fn.id,
	name: destinationDisplayName(fn.name),
	destination_type: fn.template_id ? (ALERT_DESTINATION_TYPES[fn.template_id] ?? null) : null,
});

/** Whether a function's filters' properties name the alert, `{"key": "alert_id", "value": id}`, as JSON containment reads them. */
function namesAlert(fn: StoredHogFunction, alertId: string): boolean {
	const properties = (fn.filters as { properties?: unknown } | null | undefined)?.properties;
	return (
		Array.isArray(properties) &&
		properties.some(
			(property) => isObject(property) && property.key === "alert_id" && property.value === alertId,
		)
	);
}

/**
 * An alert's destinations, PostHog's `cleanup_alert_hog_functions`: the
 * project's internal destinations, on or off, not deleted, whose filters'
 * properties name the alert. What deleting the alert disables and deletes.
 */
export function alertDestinations(
	functions: readonly unknown[],
	alertId: string,
): StoredHogFunction[] {
	return (functions as StoredHogFunction[]).filter(
		(fn) => fn.type === "internal_destination" && !fn.deleted && namesAlert(fn, alertId),
	);
}

/**
 * The alert's destinations that hear it, PostHog's
 * `list_active_alert_destinations`: those enabled whose filters name one of
 * these events, `$insight_alert_firing` unless others are given, each as a
 * receipt names it. What a test delivery counts.
 */
export function activeAlertDestinations(
	functions: readonly unknown[],
	alertId: string,
	events: readonly string[] = [INSIGHT_ALERT_FIRING],
): InternalEventTarget[] {
	return alertDestinations(functions, alertId)
		.filter(
			(fn) =>
				fn.enabled &&
				(fn.filters.events ?? []).some(
					(event) => isObject(event) && typeof event.id === "string" && events.includes(event.id),
				),
		)
		.map(internalEventTarget);
}

// ---------------------------------------------------------------------------
// A subscription's destinations (API.md §5.40).

/**
 * The subscriptions a function's filters name by `subscription_id`, each as
 * text, as its compiled filter compares them; and whether one names it other
 * than exactly, which only running the filter can decide.
 */
function subscriptionsNamed(fn: StoredHogFunction): { ids: Set<string>; other: boolean } {
	const ids = new Set<string>();
	let other = false;
	const properties = (fn.filters as { properties?: unknown } | null | undefined)?.properties;
	for (const property of Array.isArray(properties) ? properties : []) {
		if (!isObject(property) || property.key !== "subscription_id") continue;
		if (property.operator !== undefined && property.operator !== "exact") {
			other = true;
			continue;
		}
		for (const value of Array.isArray(property.value) ? property.value : [property.value]) {
			if (typeof value === "number" || typeof value === "string") ids.add(String(value).trim());
		}
	}
	return { ids, other };
}

/**
 * Who may hear a subscription's deliveries, asked before anything is: the
 * project's internal destinations, enabled and not deleted, whose filters
 * name `$subscription_delivered`, and name this subscription by
 * `subscription_id`, or name none, every subscription's then. One naming it
 * some other way than exactly may hear it: its filters decide when the event
 * is sent. Each as a receipt names it.
 */
export function listeningDestinations(
	functions: readonly unknown[],
	subscriptionId: number,
): InternalEventTarget[] {
	return (functions as StoredHogFunction[])
		.filter((fn) => {
			if (!runsOnInternalEvents(fn)) return false;
			if (!(internalEventIds(fn.filters)?.includes(SUBSCRIPTION_DELIVERED) ?? false)) return false;
			const named = subscriptionsNamed(fn);
			return named.other || named.ids.size === 0 || named.ids.has(String(subscriptionId));
		})
		.map(internalEventTarget);
}

/**
 * A subscription's own destinations, as an alert's are: internal
 * destinations, on or off, not deleted, whose filters name only these
 * subscriptions by `subscription_id`, exactly. What deleting them with
 * their insight deletes; one naming another subscription too is kept.
 */
export function subscriptionDestinations(
	functions: readonly unknown[],
	subscriptionIds: readonly number[],
): StoredHogFunction[] {
	const gone = new Set(subscriptionIds.map(String));
	return (functions as StoredHogFunction[]).filter((fn) => {
		if (fn.type !== "internal_destination" || fn.deleted) return false;
		const named = subscriptionsNamed(fn);
		return !named.other && named.ids.size > 0 && [...named.ids].every((id) => gone.has(id));
	});
}
