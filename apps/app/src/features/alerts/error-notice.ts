/**
 * Error tracking's notices as the Alerts page's Errors tab shows them (API.md
 * §5.22): the four events in words, each kind of channel and what it asks
 * for, what's wrong with a channel as typed, and what a new channel or a
 * change sends. Pure, so its tests need no page.
 */

import type {
	ErrorChannel,
	ErrorChannelEdit,
	ErrorChannelInput,
	SpikeConfig,
	ThresholdConfig,
} from "../../lib/api.ts";
import { destinationProblem } from "./alert.ts";

export type ErrorEventId = ErrorChannel["events"][number];
export type ErrorKind = ErrorChannelInput["type"];

/** The four events, in their order, each in a few words and in a sentence. */
export const ERROR_EVENTS: ReadonlyArray<{ id: ErrorEventId; short: string; label: string }> = [
	{ id: "$error_tracking_issue_created", short: "New", label: "A new issue" },
	{ id: "$error_tracking_issue_reopened", short: "Reopened", label: "A resolved issue comes back" },
	{ id: "$error_tracking_issue_spiking", short: "Spiking", label: "An issue spikes" },
	{
		id: "$error_tracking_issue_threshold",
		short: "Past threshold",
		label: "An issue passes its threshold",
	},
];

/** A coding agent's preset's field: its key, its label, and whether it's kept secret or needed. */
export interface AgentField {
	key: string;
	label: string;
	secret?: boolean;
	required?: boolean;
	placeholder?: string;
	description?: string;
}

/** Each kind a channel is made as: its name, and a coding agent's fields. */
export const ERROR_KINDS: ReadonlyArray<{
	value: ErrorKind;
	label: string;
	agent?: readonly AgentField[];
}> = [
	{ value: "slack", label: "Slack" },
	{ value: "discord", label: "Discord" },
	{ value: "teams", label: "Microsoft Teams" },
	{ value: "email", label: "Email" },
	{ value: "webhook", label: "Webhook" },
	{
		value: "coding_agent_webhook",
		label: "Coding agent (webhook)",
		agent: [
			{ key: "url", label: "Webhook address", required: true, placeholder: "https://…" },
			{ key: "authorization", label: "Authorization header", secret: true },
			{ key: "signing_secret", label: "Signing secret", secret: true },
		],
	},
	{
		value: "claude_code_routine",
		label: "Claude Code routine",
		agent: [
			{ key: "routine_id", label: "Routine id", required: true },
			{ key: "token", label: "Token", secret: true, required: true },
		],
	},
	{
		value: "devin_session",
		label: "Devin",
		agent: [
			{ key: "org_id", label: "Organization id", required: true, placeholder: "org-…" },
			{ key: "api_key", label: "API key", secret: true, required: true },
		],
	},
	{
		value: "cursor_agent",
		label: "Cursor agent",
		agent: [
			{ key: "api_key", label: "API key", secret: true, required: true },
			{
				key: "repository",
				label: "Repository",
				required: true,
				placeholder: "https://github.com/…",
			},
			{ key: "ref", label: "Starting branch", description: "The repository's default if empty." },
		],
	},
];

/** A channel's kind in words; `other` is a function made another way. */
export const kindLabel = (kind: ErrorChannel["type"]): string =>
	ERROR_KINDS.find((one) => one.value === kind)?.label ?? "Other function";

export const isAgent = (kind: ErrorChannel["type"]): boolean =>
	ERROR_KINDS.find((one) => one.value === kind)?.agent !== undefined;

/** A coding agent's preset's test would start a real session: only its webhook is tested. */
export const testable = (kind: ErrorChannel["type"]): boolean =>
	!isAgent(kind) || kind === "coding_agent_webhook";

/** The events a new channel hears: all four, a coding agent's never a new issue. */
export const defaultEvents = (kind: ErrorKind): ErrorEventId[] =>
	ERROR_EVENTS.map((event) => event.id).filter(
		(event) => !isAgent(kind) || event !== "$error_tracking_issue_created",
	);

/** What a channel hears, in a few words: "New, Spiking". */
export const heardOf = (channel: Pick<ErrorChannel, "events">): string =>
	ERROR_EVENTS.filter((event) => channel.events.includes(event.id))
		.map((event) => event.short)
		.join(", ");

/** A channel as the form holds it. */
export interface ChannelDraft {
	kind: ErrorKind;
	name: string;
	/** A webhook's address, or email addresses separated by commas; blank on a change keeps it. */
	address: string;
	/** A coding agent's fields; a secret left blank on a change keeps it. */
	inputs: Record<string, string>;
	autoCreatePR: boolean;
	events: ErrorEventId[];
}

export const newDraft = (kind: ErrorKind = "slack"): ChannelDraft => ({
	kind,
	name: "",
	address: "",
	inputs: {},
	autoCreatePR: true,
	events: defaultEvents(kind),
});

/** A channel's draft for a change: its name and events; where it sends, blank, kept unless typed. */
export const draftOf = (channel: ErrorChannel): ChannelDraft => ({
	kind: channel.type === "other" ? "webhook" : channel.type,
	name: channel.name,
	address: "",
	inputs: {},
	autoCreatePR: channel.auto_create_pr ?? true,
	events: [...channel.events],
});

/** What's wrong with a draft, by field (`name`, `address`, `events` or an agent's input); empty where it can be sent. */
export function draftProblems(draft: ChannelDraft, changing: boolean): Record<string, string> {
	const problems: Record<string, string> = {};
	if (draft.name.trim().length > 200) problems.name = "200 characters at most.";
	if (draft.events.length === 0) problems.events = "Pick at least one.";
	const agent = ERROR_KINDS.find((one) => one.value === draft.kind)?.agent;
	if (agent) {
		for (const field of agent) {
			const value = (draft.inputs[field.key] ?? "").trim();
			if (field.required && !changing && value === "") problems[field.key] = "Needed.";
			if (field.key === "url" && value !== "" && !value.startsWith("https://")) {
				problems[field.key] = "An https:// address.";
			}
		}
		return problems;
	}
	const address = draft.address.trim();
	if (address === "" && !changing) {
		problems.address = draft.kind === "email" ? "At least one address." : "An address is needed.";
	} else {
		const wrong = destinationProblem(draft.kind, address);
		if (wrong) problems.address = wrong;
	}
	return problems;
}

/** Where a draft sends, as the API takes it: a webhook's address, or email's addresses. */
function whereOfDraft(
	draft: ChannelDraft,
): Pick<ErrorChannelInput, "webhook_url" | "email_addresses"> {
	const address = draft.address.trim();
	if (address === "" || isAgent(draft.kind)) return {};
	return draft.kind === "email"
		? { email_addresses: address.split(/[\s,;]+/u).filter(Boolean) }
		: { webhook_url: address };
}

/** A coding agent's fields as typed, blanks left out. */
function inputsOfDraft(
	draft: ChannelDraft,
	current?: ErrorChannel,
): Record<string, string | boolean> | undefined {
	if (!isAgent(draft.kind)) return undefined;
	const typed = Object.entries(draft.inputs)
		.map(([key, value]) => [key, value.trim()] as const)
		.filter(([, value]) => value !== "");
	const inputs: Record<string, string | boolean> = Object.fromEntries(typed);
	if (
		draft.kind === "cursor_agent" &&
		(!current || (current.auto_create_pr ?? true) !== draft.autoCreatePR)
	)
		inputs.auto_create_pr = draft.autoCreatePR;
	return Object.keys(inputs).length ? inputs : undefined;
}

/** A new channel, as `POST /v0/error_tracking/destinations` takes it. */
export function channelOf(draft: ChannelDraft): ErrorChannelInput {
	const inputs = inputsOfDraft(draft);
	return {
		type: draft.kind,
		...(draft.name.trim() ? { name: draft.name.trim() } : {}),
		events: draft.events,
		...whereOfDraft(draft),
		...(inputs ? { inputs } : {}),
	};
}

/** What a draft changes of a channel: only what differs, where it sends only where typed. */
export function changeOf(channel: ErrorChannel, draft: ChannelDraft): ErrorChannelEdit {
	const change: ErrorChannelEdit = {};
	const name = draft.name.trim();
	if (name !== "" && name !== channel.name) change.name = name;
	const events = ERROR_EVENTS.map((event) => event.id).filter((id) => draft.events.includes(id));
	if (events.join() !== channel.events.join()) change.events = events;
	if (channel.type !== "other") {
		Object.assign(change, whereOfDraft({ ...draft, kind: channel.type }));
		const inputs = inputsOfDraft({ ...draft, kind: channel.type }, channel);
		if (inputs) change.inputs = inputs;
	}
	return change;
}

/** Where a channel sends, as far as can be said without its credential. */
export function sendsTo(channel: Pick<ErrorChannel, "webhook_url" | "email_addresses">): string {
	if (channel.email_addresses?.length) return channel.email_addresses.join(", ");
	if (channel.webhook_url) return channel.webhook_url.replace(/^https:\/\//u, "");
	return "";
}

/** The threshold's numbers as typed, each 1 to its most. */
export const THRESHOLD_FIELDS: ReadonlyArray<{
	key: "occurrences" | "visitors" | "window_minutes";
	label: string;
	max: number;
	default: number;
}> = [
	{ key: "occurrences", label: "Occurrences", max: 1_000_000, default: 5 },
	{ key: "visitors", label: "From visitors", max: 100, default: 3 },
	{ key: "window_minutes", label: "Within minutes", max: 10_080, default: 60 },
];

export const SPIKE_FIELDS: ReadonlyArray<{
	key: "threshold" | "multiplier" | "snooze_duration_minutes";
	label: string;
	default: number;
}> = [
	{ key: "threshold", label: "Exceptions in 5 minutes", default: 500 },
	{ key: "multiplier", label: "Times its baseline", default: 10 },
	{ key: "snooze_duration_minutes", label: "Then quiet for minutes", default: 10 },
];

/** A whole number from 1 to `max` as typed, or why it isn't one. */
export function wholeOf(text: string, max = Number.MAX_SAFE_INTEGER): number | string {
	const trimmed = text.trim().replace(/[,\s]/gu, "");
	if (!/^\d+$/u.test(trimmed)) return "A whole number.";
	const n = Number(trimmed);
	if (n < 1) return "At least 1.";
	if (n > max) return `${max.toLocaleString("en-US")} at most.`;
	return n;
}

/** What a numbers form changes: each typed number that differs from what's kept, or the problems. */
export function numbersChange<K extends string>(
	fields: ReadonlyArray<{ key: K; max?: number }>,
	typed: Readonly<Record<K, string>>,
	kept: Readonly<Record<K, number>>,
): { change: Partial<Record<K, number>>; problems: Partial<Record<K, string>> } {
	const change: Partial<Record<K, number>> = {};
	const problems: Partial<Record<K, string>> = {};
	for (const field of fields) {
		const value = wholeOf(typed[field.key], field.max);
		if (typeof value === "string") problems[field.key] = value;
		else if (value !== kept[field.key]) change[field.key] = value;
	}
	return { change, problems };
}

/** The threshold in a sentence. */
export const thresholdSentence = (config: ThresholdConfig): string =>
	`An issue tells its channels when it reaches ${config.occurrences.toLocaleString("en-US")} ${config.occurrences === 1 ? "occurrence" : "occurrences"} from ${config.visitors} ${config.visitors === 1 ? "visitor" : "visitors"} within ${config.window_minutes} ${config.window_minutes === 1 ? "minute" : "minutes"}, once a window.`;

/** Spike detection in a sentence. */
export const spikeSentence = (config: SpikeConfig): string =>
	`An issue spikes when its exceptions in five minutes reach ${config.threshold.toLocaleString("en-US")} and ${config.multiplier} times its baseline from the hour before; it then says nothing more for ${config.snooze_duration_minutes} ${config.snooze_duration_minutes === 1 ? "minute" : "minutes"}.`;
