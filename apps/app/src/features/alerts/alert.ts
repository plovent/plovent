/**
 * What the Alerts page reads and sends (API.md §5.29), apart from how it
 * looks: an alert's state in a word, its condition in a sentence, a live
 * alert's form as a draft and back, what its counter draws, and where an
 * alert's destination sends, said for a person.
 */

import * as v from "valibot";

import type {
	AlertDestination,
	AlertDestinationInput,
	AlertObject,
	LiveAlertEdit,
	LiveAlertInput,
	LiveReadingObject,
} from "../../lib/api.ts";
import { OPERATORS, type Operator, VALUELESS } from "../dashboards/filters.ts";

/** What the Alerts screen's URL holds: whether a new live alert's form is open. */
export const AlertsSearch = v.object({
	new: v.fallback(v.optional(v.boolean()), undefined),
	/** The Errors tab: where error tracking's notices go. */
	errors: v.fallback(v.optional(v.boolean()), undefined),
});
export type AlertsSearch = v.InferOutput<typeof AlertsSearch>;

/** A live alert's `live` block, as the API answers it. */
export type LiveBlock = NonNullable<AlertObject["live"]>;

export type ConditionKind = "count" | "stopped" | "spike" | "first_seen";

/** Each condition a live alert may watch for, as the form offers it. */
export const KINDS: ReadonlyArray<{ value: ConditionKind; label: string }> = [
	{ value: "count", label: "Count over a window" },
	{ value: "stopped", label: "Stopped arriving" },
	{ value: "spike", label: "Spike against the hour before" },
	{ value: "first_seen", label: "A new value of a property" },
];

/** A property filter as the form holds it: a destination's, PostHog's shape, its value typed. */
export interface FilterDraft {
	type: "event" | "person";
	key: string;
	operator: Operator;
	value: string;
}

/** A live alert's form. Numbers stay as typed until sent, so a field can be emptied and retyped. */
export interface Draft {
	name: string;
	event: string | null;
	filters: FilterDraft[];
	/** Filters the form cannot show (a cohort's, an action's): kept as they were, sent back whole. */
	kept: unknown[];
	testAccounts: boolean;
	kind: ConditionKind;
	window: string;
	above: string;
	of: "events" | "visitors";
	minCount: string;
	multiplier: string;
	property: string | null;
	propertyType: "event" | "person";
	notifyResolve: boolean;
	/** Minutes before a firing is told again; blank is never. */
	renotify: string;
}

export const EMPTY: Draft = {
	name: "",
	event: null,
	filters: [],
	kept: [],
	testAccounts: true,
	kind: "count",
	window: "5",
	above: "10",
	of: "events",
	minCount: "50",
	multiplier: "5",
	property: null,
	propertyType: "event",
	notifyResolve: true,
	renotify: "60",
};

/** The most visitors a minute keeps: a count of visitors above it can never fire. */
export const MOST_VISITORS = 1000;

/**
 * Properties that name a person, which a first-seen alert never watches, as
 * the API refuses them (API.md §5.29): these names in lower case, and any
 * holding `email`, `phone` or `password`. The API refuses those the project
 * tags `personal` or `pii` too, which the form leaves it to say.
 */
const PERSONAL = new Set([
	"email",
	"$email",
	"name",
	"$name",
	"first_name",
	"last_name",
	"full_name",
	"phone",
	"$phone",
	"phone_number",
	"$ip",
	"ip",
	"distinct_id",
	"$distinct_id",
	"$user_id",
	"user_id",
	"$device_id",
	"$anon_distinct_id",
	"$session_id",
	"$window_id",
	"address",
	"$set",
	"$set_once",
]);

/** Whether a property's name says it names a person. */
export function isPersonal(name: string): boolean {
	const lower = name.trim().toLowerCase();
	return PERSONAL.has(lower) || /e-?mail|phone|password/u.test(lower);
}

const whole = (text: string) => (/^\s*\d+\s*$/u.test(text) ? Number(text.trim()) : null);
const number = (text: string) => {
	const read = Number(text.trim());
	return text.trim() !== "" && Number.isFinite(read) ? read : null;
};

const isFilter = (filter: unknown): filter is Record<string, unknown> =>
	typeof filter === "object" && filter !== null && !Array.isArray(filter);

/** A destination's property filter the form can show: an event's or a person's, an operator it names. */
function filterDraftOf(filter: unknown): FilterDraft | null {
	if (!isFilter(filter)) return null;
	const { type, key, operator = "exact", value } = filter;
	if ((type !== "event" && type !== "person") || typeof key !== "string") return null;
	if (typeof operator !== "string" || !(operator in OPERATORS)) return null;
	const shown = Array.isArray(value) && value.length === 1 ? value[0] : value;
	if (
		shown !== undefined &&
		shown !== null &&
		typeof shown !== "string" &&
		typeof shown !== "number"
	)
		return null;
	return { type, key, operator: operator as Operator, value: shown == null ? "" : String(shown) };
}

/** A filter as a destination's filters take it: a comparison's value a number, none where valueless. */
export function propertyOf(filter: FilterDraft): Record<string, unknown> {
	const base = { key: filter.key, type: filter.type, operator: filter.operator };
	if (VALUELESS.includes(filter.operator)) return base;
	const compared = filter.operator === "gt" || filter.operator === "lt";
	return { ...base, value: compared ? (number(filter.value) ?? filter.value) : filter.value };
}

/** A live alert's draft, from the alert as kept. */
export function draftOf(alert: AlertObject): Draft {
	const live = alert.live;
	if (!live) return EMPTY;
	const properties = Array.isArray(live.filters.properties) ? live.filters.properties : [];
	const shown = properties.map(filterDraftOf);
	const condition = live.condition as Record<string, unknown>;
	const kind = condition.kind as ConditionKind;
	const text = (value: unknown, otherwise: string) =>
		typeof value === "number" ? String(value) : otherwise;
	return {
		...EMPTY,
		name: alert.name,
		event: live.event,
		filters: shown.filter((one) => one !== null),
		kept: properties.filter((_, i) => shown[i] === null),
		testAccounts: live.filters.filter_test_accounts !== false,
		kind,
		window: text(condition.window_minutes, kind === "stopped" ? "30" : EMPTY.window),
		above: text(condition.above, EMPTY.above),
		of: condition.of === "visitors" ? "visitors" : "events",
		minCount: text(condition.min_count, EMPTY.minCount),
		multiplier: text(condition.multiplier, EMPTY.multiplier),
		property: typeof condition.property === "string" ? condition.property : null,
		propertyType: condition.property_type === "person" ? "person" : "event",
		notifyResolve: alert.notify_resolve !== false,
		renotify:
			alert.renotify_interval_minutes === null || alert.renotify_interval_minutes === undefined
				? ""
				: String(alert.renotify_interval_minutes),
	};
}

/** What's wrong with each field, by its name: nothing where it can be sent. */
export function problemsOf(draft: Draft): Partial<Record<keyof Draft | "filter", string>> {
	const problems: Partial<Record<keyof Draft | "filter", string>> = {};
	if (draft.name.length > 255) problems.name = "At most 255 characters.";
	if (draft.event === "$exception") {
		problems.event = "Errors alert of their own, on the Errors page: pick another event.";
	}
	const minutes = whole(draft.window);
	if (draft.kind === "count" && (minutes === null || minutes < 1 || minutes > 60)) {
		problems.window = "A whole number of minutes, 1 to 60.";
	}
	if (draft.kind === "stopped" && (minutes === null || minutes < 5 || minutes > 60)) {
		problems.window = "A whole number of minutes, 5 to 60.";
	}
	if (draft.kind === "count") {
		const above = whole(draft.above);
		if (above === null || above < 1) problems.above = "A whole number, 1 or more.";
		else if (draft.of === "visitors" && above > MOST_VISITORS) {
			problems.above = `A minute keeps ${MOST_VISITORS.toLocaleString("en-US")} visitors at most: ask for that many or fewer.`;
		}
	}
	if (draft.kind === "spike") {
		const least = whole(draft.minCount);
		if (least === null || least < 1) problems.minCount = "A whole number, 1 or more.";
		const times = number(draft.multiplier);
		if (times === null || times <= 1 || times > 1000) {
			problems.multiplier = "More than 1, and 1,000 at most.";
		}
	}
	if (draft.kind === "first_seen" && draft.property !== null && isPersonal(draft.property)) {
		problems.property =
			"A new value is told in the notice: pick a property that names no one, never an email, a phone or an IP address.";
	}
	if (draft.filters.some((one) => one.key === "")) {
		problems.filter = "Pick a property for each filter, or take the filter out.";
	} else if (
		draft.filters.some((one) => !VALUELESS.includes(one.operator) && one.value.trim() === "")
	) {
		problems.filter = "Give each filter a value, or take the filter out.";
	}
	const renotify = draft.renotify.trim() === "" ? null : whole(draft.renotify);
	if (draft.renotify.trim() !== "" && (renotify === null || renotify < 1 || renotify > 10_080)) {
		problems.renotify = "A whole number of minutes, 1 to 10,080 (a week), or blank for never.";
	}
	return problems;
}

/** Whether the draft can be sent: an event, a property where one is watched, and no problem. */
export const sendable = (draft: Draft) =>
	draft.event !== null &&
	(draft.kind !== "first_seen" || draft.property !== null) &&
	Object.keys(problemsOf(draft)).length === 0;

/** The condition as the API takes it. */
function conditionOf(draft: Draft): LiveAlertInput["live"]["condition"] {
	switch (draft.kind) {
		case "count":
			return {
				kind: "count",
				window_minutes: whole(draft.window) ?? 5,
				above: whole(draft.above) ?? 1,
				of: draft.of,
			};
		case "stopped":
			return { kind: "stopped", window_minutes: whole(draft.window) ?? 30 };
		case "spike":
			return {
				kind: "spike",
				min_count: whole(draft.minCount) ?? 50,
				multiplier: number(draft.multiplier) ?? 5,
			};
		case "first_seen":
			return {
				kind: "first_seen",
				property: draft.property ?? "",
				property_type: draft.propertyType,
			};
	}
}

/** The `live` block a draft sends: always whole, as a change sends it. */
export function liveOf(draft: Draft): LiveAlertInput["live"] {
	return {
		event: draft.event ?? "",
		filters: {
			properties: [...draft.filters.map(propertyOf), ...(draft.kept as Record<string, unknown>[])],
			filter_test_accounts: draft.testAccounts,
		},
		condition: conditionOf(draft),
	};
}

/** A name that says what it watches, where none is given. */
export const nameOf = (draft: Draft) =>
	draft.name.trim() || (draft.event ? conditionSentence(liveOf(draft)) : "");

const renotifyOf = (draft: Draft) =>
	draft.renotify.trim() === "" ? null : (whole(draft.renotify) ?? 60);

/** A new live alert, as `POST /v0/alerts` takes it. */
export const inputOf = (draft: Draft): LiveAlertInput => ({
	name: nameOf(draft),
	calculation_interval: "live",
	live: liveOf(draft),
	notify_resolve: draft.notifyResolve,
	renotify_interval_minutes: renotifyOf(draft),
});

/**
 * What changed of a live alert, as `PATCH /v0/alerts/{id}` takes it: its
 * `live` whole where any of it changed, which starts it over; its name and
 * how it tells, which do not.
 */
export function editOf(alert: AlertObject, draft: Draft): LiveAlertEdit {
	const before = draftOf(alert);
	const change: LiveAlertEdit = {};
	if (nameOf(draft) !== alert.name) change.name = nameOf(draft);
	if (JSON.stringify(liveOf(draft)) !== JSON.stringify(liveOf(before))) change.live = liveOf(draft);
	if (draft.notifyResolve !== before.notifyResolve) change.notify_resolve = draft.notifyResolve;
	if (renotifyOf(draft) !== renotifyOf(before)) {
		change.renotify_interval_minutes = renotifyOf(draft);
	}
	return change;
}

const plural = (n: number, one: string, many = `${one}s`) =>
	`${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** A live alert's condition in a sentence: what fires it. */
export function conditionSentence(live: Pick<LiveBlock, "event" | "condition">): string {
	const c = live.condition as Record<string, unknown>;
	const event = live.event;
	switch (c.kind) {
		case "count": {
			const above = Number(c.above);
			const what = c.of === "visitors" ? "visitors" : `${event} events`;
			const by = c.of === "visitors" ? ` doing ${event}` : "";
			return `${above.toLocaleString("en-US")} or more ${what}${by} in ${plural(Number(c.window_minutes), "minute")}`;
		}
		case "stopped":
			return `No ${event} events for ${plural(Number(c.window_minutes), "minute")}`;
		case "spike":
			return `${event} spikes: ${Number(c.min_count ?? 50).toLocaleString("en-US")} or more in 5 minutes, over ${Number(c.multiplier ?? 5).toLocaleString("en-US")}× the hour before`;
		case "first_seen":
			return `A new ${String(c.property)} on ${event}`;
		default:
			return event;
	}
}

/** How often an insight alert is checked, in words. */
export const CADENCES: Readonly<Record<string, string>> = {
	live: "Live",
	real_time: "Every 2 minutes",
	every_15_minutes: "Every 15 minutes",
	hourly: "Hourly",
	daily: "Daily",
	weekly: "Weekly",
	monthly: "Monthly",
};

export type Tone = "error" | "warning" | "info" | "secondary" | "outline";

/** An alert's state in a word, and its badge's tone: off before anything it last decided. */
export function stateOf(alert: Pick<AlertObject, "enabled" | "state">): {
	label: string;
	tone: Tone;
} {
	if (!alert.enabled) return { label: "Off", tone: "outline" };
	switch (alert.state) {
		case "Firing":
			return { label: "Firing", tone: "error" };
		case "Errored":
			return { label: "Errored", tone: "warning" };
		case "Snoozed":
			return { label: "Snoozed", tone: "info" };
		default:
			return { label: "Not firing", tone: "secondary" };
	}
}

/** Firing alerts first, then errored, then the rest, each kind newest first as listed. */
export function byUrgency(list: readonly AlertObject[]): AlertObject[] {
	const rank = (alert: AlertObject) =>
		!alert.enabled ? 3 : alert.state === "Firing" ? 0 : alert.state === "Errored" ? 1 : 2;
	return [...list].sort((a, b) => rank(a) - rank(b));
}

/** Where an alert's own destination may send. */
export type ChannelKind = NonNullable<AlertDestinationInput["type"]>;

/** A destination's kind as a person reads it. */
export const CHANNELS: Readonly<Record<ChannelKind, string>> = {
	slack: "Slack",
	webhook: "Webhook",
	teams: "Microsoft Teams",
	discord: "Discord",
	email: "Email",
};

/** Where a destination sends, as far as can be said without its credential. */
export function whereOf(destination: AlertDestination): string {
	if (destination.email_addresses?.length) return destination.email_addresses.join(", ");
	if (destination.slack_channel_id)
		return `Workspace ${destination.slack_workspace_id} · ${destination.slack_channel_id}`;
	if (destination.webhook_url) return destination.webhook_url.replace(/^https:\/\//u, "");
	return "";
}

/** A destination's health in a word, and its badge's tone. */
export function healthOf(destination: Pick<AlertDestination, "status">): {
	label: string;
	tone: Tone;
} {
	switch (destination.status) {
		case "degraded":
			return { label: "Failing", tone: "warning" };
		case "disabled":
			return { label: "Stopped after failures", tone: "error" };
		case "off":
			return { label: "Off", tone: "outline" };
		default:
			return { label: "Working", tone: "secondary" };
	}
}

/** The host each kind's incoming webhook is on, said beside its field. */
const HOOK_HOSTS: Partial<Record<string, RegExp>> = {
	slack: /^https:\/\/hooks\.slack\.com\/services\//u,
	discord: /^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//u,
};

/** What's wrong with a destination as typed, before the API is asked. */
export function destinationProblem(type: string, address: string): string | undefined {
	const text = address.trim();
	if (text === "") return undefined;
	if (type === "email") {
		const addresses = text.split(/[\s,;]+/u).filter(Boolean);
		if (addresses.length > 50) return "50 addresses at most.";
		const wrong = addresses.find((one) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(one));
		return wrong ? `${wrong} isn't an email address.` : undefined;
	}
	if (!text.startsWith("https://")) return "An https:// address.";
	const host = HOOK_HOSTS[type];
	if (host && !host.test(text)) {
		return type === "slack"
			? "A Slack incoming webhook's address: https://hooks.slack.com/services/…"
			: "A Discord channel's webhook: https://discord.com/api/webhooks/…";
	}
	return undefined;
}

/** A destination as `POST /v0/alerts/{id}/destinations` takes it. */
export function destinationOf(type: ChannelKind, address: string): AlertDestinationInput {
	return type === "email"
		? {
				type,
				email_addresses: address
					.trim()
					.split(/[\s,;]+/u)
					.filter(Boolean),
			}
		: { type, webhook_url: address.trim() };
}

/** The minutes a live alert's counter draws: each minute's events, or its visitors where counted. */
export const perMinute = (reading: LiveReadingObject) =>
	reading.minutes.map((minute) => minute.visitors ?? minute.count);

/**
 * What a live alert's counter draws, and the line across it: a count's sum
 * over its window at each minute, against what fires it, or where it counts
 * visitors, each minute's, which can't be summed and so have no line; a stop's the same,
 * against what its window expects; a spike's five-minute spans, against
 * what the current one must pass; a first-seen alert's minutes, no line.
 */
export function counterOf(reading: LiveReadingObject): {
	values: number[];
	line: number | null;
	lineLabel: string | null;
	unit: string;
} {
	const minutes = perMinute(reading);
	const condition = reading.condition as Record<string, unknown>;
	const windowed = (size: number) =>
		minutes.map((_, i) =>
			minutes.slice(Math.max(0, i - size + 1), i + 1).reduce((a, b) => a + b, 0),
		);
	if (condition.kind === "count" && condition.of === "visitors") {
		// Visitors over a window are distinct ones: a minute's can't be summed into it.
		return { values: minutes, line: null, lineLabel: null, unit: "visitors a minute" };
	}
	if (condition.kind === "count") {
		const size = Number(condition.window_minutes);
		return {
			values: windowed(size),
			line: reading.threshold ?? Number(condition.above),
			lineLabel: "fires at",
			unit: `in ${plural(size, "minute")}`,
		};
	}
	if (condition.kind === "stopped") {
		const size = Number(condition.window_minutes);
		return {
			values: windowed(size),
			line: reading.expected ?? null,
			lineLabel: reading.expected === undefined ? null : "expected",
			unit: `in ${plural(size, "minute")}`,
		};
	}
	if (condition.kind === "spike") {
		// Five-minute spans aligned to the clock, as the alert judges them: the oldest partial span dropped.
		const start = minutes.length % 5;
		const spans: number[] = [];
		for (let i = start; i < minutes.length; i += 5) {
			spans.push(minutes.slice(i, i + 5).reduce((a, b) => a + b, 0));
		}
		const before = spans.slice(-12, -1);
		const mean = before.length ? before.reduce((a, b) => a + b, 0) / before.length : 0;
		const least = Number(condition.min_count ?? 50);
		const times = Number(condition.multiplier ?? 5);
		return {
			values: spans,
			line: Math.max(least, Math.floor(mean * times) + 1),
			lineLabel: "spikes at",
			unit: "in 5 minutes",
		};
	}
	return { values: minutes, line: null, lineLabel: null, unit: "a minute" };
}

/** A notice's kind in a word, and its badge's tone. */
export const NOTICE_KINDS: Readonly<Record<string, { label: string; tone: Tone }>> = {
	firing: { label: "Firing", tone: "error" },
	resolved: { label: "Resolved", tone: "secondary" },
	errored: { label: "Errored", tone: "warning" },
	held: { label: "Held", tone: "info" },
};

/** Whether a notice went, in words. */
export function noticeStatus(notice: LiveReadingObject["notices"][number]): string {
	if (notice.status === "sent") return "Sent";
	if (notice.status === "retrying")
		return `Retrying (${plural(notice.attempts, "try", "tries")} failed)`;
	return "Waiting";
}

/** Snoozes the page offers, as `snoozed_until` takes them. */
export const SNOOZES: ReadonlyArray<{ value: string; label: string }> = [
	{ value: "1h", label: "1 hour" },
	{ value: "4h", label: "4 hours" },
	{ value: "1d", label: "1 day" },
	{ value: "1w", label: "1 week" },
];

/** Whether a snooze is running now. */
export const snoozed = (alert: Pick<AlertObject, "snoozed_until">, now = Date.now()) =>
	alert.snoozed_until !== null && Date.parse(alert.snoozed_until) > now;
