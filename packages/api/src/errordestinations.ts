/**
 * Where error tracking's notices go (API.md §5.22): the project's internal
 * destinations that hear an issue made, reopened, spiking or past its
 * threshold, as channels a person reads and changes without writing a hog
 * function. Plovent's own, for the app's Alerts page: PostHog's error
 * tracking alerts are hog functions its app makes from sub-templates, one an
 * event, through the generic hog functions API.
 *
 * A channel is the functions of one template sending to one place with one
 * set of property filters, as an alert's destination is a group
 * (`alertdestinations.ts`): Slack's, Discord's, Teams' and email's one an
 * event, each with that event's message; a webhook's one hearing all its
 * events. A coding agent's preset (`template-coding-agent-webhook`,
 * `template-claude-code-routine`, `template-devin-session`,
 * `template-cursor-agent`) is one function with its template's filters and
 * limits, never hearing an issue made. Any other function hearing these
 * events is a channel of its own, kind `other`, turned on or off, renamed,
 * its events changed, tested or deleted here, its inputs left to
 * `/v0/hog_functions`.
 *
 * Only these four events are changed here: a function hearing others too
 * keeps them, and is changed, never deleted, where its error events go.
 */

import {
	clipFunctionName,
	EMAIL_TEMPLATE_ID,
	ERROR_TRACKING_ISSUE_CREATED,
	ERROR_TRACKING_ISSUE_REOPENED,
	ERROR_TRACKING_ISSUE_SPIKING,
	ERROR_TRACKING_ISSUE_THRESHOLD,
	ERROR_TRACKING_NOTICES,
	type InputSchema,
	internalEventGlobals,
	noticeFunction,
	type NoticeTarget,
	runnableOf,
	SLACK_WEBHOOK_TEMPLATE_ID,
	type StoredHogFunction,
	templateById,
	testInvocation,
	WatcherState,
} from "@plovent/destinations";
import type { FlagStore } from "@plovent/flags";
import { redactWebhookUrl } from "@plovent/library";
import { uuidT } from "@plovent/schema";
import {
	destinationRequestOf,
	inputValue,
	keyOf,
	openedConfigs,
	requestConfig,
	writeGroup,
} from "./alertdestinations.ts";
import { conflict, invalid, notConfigured, notFound } from "./errors.ts";
import { type DestinationsDeps, statusesOf, writeHogFunction } from "./hogfunctions.ts";

/** The four events, in the order a channel lists them. */
export const ERROR_EVENTS = [
	ERROR_TRACKING_ISSUE_CREATED,
	ERROR_TRACKING_ISSUE_REOPENED,
	ERROR_TRACKING_ISSUE_SPIKING,
	ERROR_TRACKING_ISSUE_THRESHOLD,
] as const;
const ERROR_EVENT_SET: ReadonlySet<string> = new Set(ERROR_EVENTS);

/** What a coding agent hears at most: never an issue made, which anyone's errors send. */
const AGENT_EVENTS: readonly string[] = [
	ERROR_TRACKING_ISSUE_REOPENED,
	ERROR_TRACKING_ISSUE_SPIKING,
	ERROR_TRACKING_ISSUE_THRESHOLD,
];

/** A message channel's template, by its kind: a function an event, each with its message. */
const NOTICE_KINDS = {
	slack: SLACK_WEBHOOK_TEMPLATE_ID,
	discord: "template-discord",
	teams: "template-microsoft-teams",
	email: EMAIL_TEMPLATE_ID,
} as const;

/** A coding agent's preset, by its kind: where it starts work, and its fixed host where it has one. */
const AGENT_KINDS = {
	coding_agent_webhook: { template: "template-coding-agent-webhook", host: null },
	claude_code_routine: {
		template: "template-claude-code-routine",
		host: "https://api.anthropic.com",
	},
	devin_session: { template: "template-devin-session", host: "https://api.devin.ai" },
	cursor_agent: { template: "template-cursor-agent", host: "https://api.cursor.com" },
} as const;

type NoticeKind = keyof typeof NOTICE_KINDS;
type AgentKind = keyof typeof AGENT_KINDS;
/** A channel's kind: a message channel's, a webhook's, a coding agent's, or any other function's. */
export type ErrorChannelKind = NoticeKind | "webhook" | AgentKind | "other";

/** The kinds a channel is made as. */
export const ERROR_CHANNEL_KINDS = [
	"slack",
	"discord",
	"teams",
	"email",
	"webhook",
	"coding_agent_webhook",
	"claude_code_routine",
	"devin_session",
	"cursor_agent",
] as const;

/** Channels a project keeps at most. */
export const MAX_ERROR_CHANNELS = 20;

/** The fields a channel is made with, and changed with (all but `type`). */
const CREATE_FIELDS = new Set([
	"type",
	"name",
	"events",
	"enabled",
	"webhook_url",
	"email_addresses",
	"inputs",
]);
const CHANGE_FIELDS = new Set([
	"name",
	"events",
	"enabled",
	"webhook_url",
	"email_addresses",
	"inputs",
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const kindOfTemplate = (template: string | null): ErrorChannelKind => {
	for (const [kind, id] of Object.entries(NOTICE_KINDS))
		if (id === template) return kind as NoticeKind;
	if (template === "template-webhook") return "webhook";
	for (const [kind, preset] of Object.entries(AGENT_KINDS)) {
		if (preset.template === template) return kind as AgentKind;
	}
	return "other";
};

const isNoticeKind = (kind: ErrorChannelKind): kind is NoticeKind => kind in NOTICE_KINDS;
const isAgentKind = (kind: ErrorChannelKind): kind is AgentKind => kind in AGENT_KINDS;

/** A function's events, by id, as its filters name them. */
const eventsOf = (fn: StoredHogFunction): string[] =>
	(fn.filters.events ?? [])
		.map((event) => (isObject(event) ? String(event.id) : ""))
		.filter((id) => id !== "");

/** Which of the four a function hears, in their order. */
const errorEventsOf = (fn: StoredHogFunction): string[] => {
	const heard = new Set(eventsOf(fn));
	return ERROR_EVENTS.filter((event) => heard.has(event));
};

/** A project's internal destinations that hear an error tracking event, oldest first. */
function errorFunctions(functions: readonly unknown[]): StoredHogFunction[] {
	return (functions as StoredHogFunction[])
		.filter(
			(fn) =>
				fn.type === "internal_destination" &&
				!fn.deleted &&
				fn.filters.source === "internal-events" &&
				errorEventsOf(fn).length > 0,
		)
		.sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** A channel: its functions, oldest first, and where it sends as kept (never shown whole). */
interface Channel {
	kind: ErrorChannelKind;
	fns: StoredHogFunction[];
	config: Record<string, unknown> | null;
}

/** The suffix a message channel's function carries after the channel's name: its event's kind. */
const SUFFIXES = ERROR_TRACKING_NOTICES.map((spec) => ` (${spec.display_kind})`);

/** A channel's name: its oldest function's, without the suffix its event gave it. */
function channelName(channel: Channel): string {
	const name = channel.fns[0]?.name ?? "";
	const suffix = SUFFIXES.find((one) => name.endsWith(one));
	return suffix ? name.slice(0, -suffix.length) : name;
}

/**
 * The project's channels for error tracking's events, in the order they
 * were made: a message channel's or a webhook's functions grouped by where
 * they send and what their properties filter; every other function alone.
 */
async function channelsOf(
	functions: readonly unknown[],
	deps: DestinationsDeps,
): Promise<Channel[]> {
	const fns = errorFunctions(functions);
	const grouped = fns.filter((fn) => {
		const kind = kindOfTemplate(fn.template_id);
		return isNoticeKind(kind) || kind === "webhook";
	});
	const configs = await openedConfigs(grouped, deps.box);
	const channels = new Map<string, Channel>();
	for (const fn of fns) {
		const kind = kindOfTemplate(fn.template_id);
		const config = configs.get(fn.id) ?? null;
		const key =
			(isNoticeKind(kind) || kind === "webhook") && config !== null
				? `${keyOf(fn.template_id as string, config)}${JSON.stringify(fn.filters.properties ?? [])}`
				: fn.id;
		const channel = channels.get(key) ?? { kind, fns: [], config };
		channel.fns.push(fn);
		channels.set(key, channel);
	}
	return [...channels.values()];
}

/** A channel's health, its functions' worst: off before disabled before degraded before healthy. */
function healthOf(
	channel: Channel,
	statuses: ReadonlyMap<string, { state: number }>,
): "healthy" | "degraded" | "disabled" | "off" {
	if (channel.fns.some((fn) => !fn.enabled)) return "off";
	const states = channel.fns.map((fn) => statuses.get(fn.id)?.state ?? WatcherState.healthy);
	if (states.some((s) => s === WatcherState.disabled || s === WatcherState.forcefully_disabled)) {
		return "disabled";
	}
	if (states.some((s) => s === WatcherState.degraded || s === WatcherState.forcefully_degraded)) {
		return "degraded";
	}
	return "healthy";
}

/** Where a channel sends, cut to its scheme and host, or its addresses; null where it can't be said. */
function whereOf(channel: Channel): { webhook_url?: string; email_addresses?: string[] } {
	const fn = channel.fns[0] as StoredHogFunction;
	if (channel.kind === "email" && Array.isArray(channel.config?.email_addresses)) {
		return { email_addresses: channel.config.email_addresses as string[] };
	}
	if (typeof channel.config?.webhook_url === "string") {
		return { webhook_url: redactWebhookUrl(channel.config.webhook_url) };
	}
	if (channel.kind === "coding_agent_webhook") {
		const url = inputValue(fn, "url");
		return typeof url === "string" ? { webhook_url: redactWebhookUrl(url) } : {};
	}
	if (isAgentKind(channel.kind)) {
		const host = AGENT_KINDS[channel.kind].host;
		return host ? { webhook_url: host } : {};
	}
	return {};
}

/** A channel as a read shows it. */
function channelJson(channel: Channel, statuses: ReadonlyMap<string, { state: number }>) {
	const heard = new Set(channel.fns.flatMap(errorEventsOf));
	return {
		id: (channel.fns[0] as StoredHogFunction).id,
		hog_function_ids: channel.fns.map((fn) => fn.id),
		name: channelName(channel),
		type: channel.kind,
		template_id: channel.fns[0]?.template_id ?? null,
		...(channel.kind === "cursor_agent"
			? {
					auto_create_pr:
						keptInputs(channel.fns[0] as StoredHogFunction).auto_create_pr?.value !== false,
				}
			: {}),
		events: ERROR_EVENTS.filter((event) => heard.has(event)),
		enabled: channel.fns.every((fn) => fn.enabled),
		status: healthOf(channel, statuses),
		...whereOf(channel),
	};
}

/** What error tracking's channels are read and written with. */
export interface ErrorDestinationsContext {
	flags?: FlagStore | undefined;
	destinations?: DestinationsDeps | undefined;
	by: string;
	now: number;
	project: string;
	siteUrl: string;
	/** Called before a write that would send anew: a limited credential's is asked of a person (§5.25). */
	review?: () => void;
}

function storesOf(c: ErrorDestinationsContext) {
	if (!c.flags || !c.destinations) {
		throw notConfigured(
			"error tracking's channels need the FLAGS and DESTINATIONS Durable Objects, which this deployment has not bound",
		);
	}
	return { flags: c.flags, deps: c.destinations };
}

/** `GET /v0/error_tracking/destinations`: each channel, where it sends cut to its host. */
export async function listErrorDestinations(c: ErrorDestinationsContext) {
	const { flags, deps } = storesOf(c);
	const channels = await channelsOf(await flags.listHogFunctions(), deps);
	const statuses = await statusesOf(
		channels.flatMap((channel) => channel.fns),
		deps.object,
	);
	return { destinations: channels.map((channel) => channelJson(channel, statuses)) };
}

/** The channel holding the function `id`, any of its own. */
async function channelAt(c: ErrorDestinationsContext, id: string) {
	const { flags, deps } = storesOf(c);
	const functions = await flags.listHogFunctions();
	const channels = await channelsOf(functions, deps);
	const channel = channels.find((one) => one.fns.some((fn) => fn.id === id));
	if (!channel) {
		throw notFound(`there is no channel for error tracking's events with the function ${id}`);
	}
	return { flags, deps, channels, channel };
}

const answerOf = async (c: ErrorDestinationsContext, ids: readonly string[]) => {
	const { destinations } = await listErrorDestinations(c);
	return destinations.find((one) => one.hog_function_ids.some((id) => ids.includes(id))) ?? null;
};

// ---------------------------------------------------------------------------
// What a request asks for.

function bodyOf(raw: unknown, fields: ReadonlySet<string>, what: string) {
	if (!isObject(raw)) throw invalid("invalid_value", "Invalid data. Expected a dictionary.");
	for (const key of Object.keys(raw)) {
		if (!fields.has(key)) throw invalid("unknown_field", `${what} does not take \`${key}\``, key);
	}
	return raw;
}

/** `name`: 1 to 200 characters, trimmed. */
function nameOf(value: unknown): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw invalid("invalid_value", "A name is 1 to 200 characters.", "name");
	}
	const name = value.trim();
	if (Array.from(name).length > 200) {
		throw invalid("invalid_value", "A name is 1 to 200 characters.", "name");
	}
	return name;
}

/** `enabled`: a boolean. */
function enabledOf(value: unknown): boolean {
	if (typeof value !== "boolean")
		throw invalid("invalid_value", "Must be a valid boolean.", "enabled");
	return value;
}

/** `events`: one to four of the four, each once; a coding agent's never an issue made. */
function eventsAsked(value: unknown, kind: ErrorChannelKind): string[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw invalid(
			"invalid_value",
			"`events` lists one or more of error tracking's four events.",
			"events",
		);
	}
	const asked = new Set<string>();
	for (const [i, one] of value.entries()) {
		if (typeof one !== "string" || !ERROR_EVENT_SET.has(one)) {
			throw invalid(
				"invalid_choice",
				`"${String(one)}" is not one of ${ERROR_EVENTS.join(", ")}.`,
				`events[${i}]`,
			);
		}
		asked.add(one);
	}
	if (isAgentKind(kind) && asked.has(ERROR_TRACKING_ISSUE_CREATED)) {
		throw invalid(
			"invalid_value",
			"A coding agent never hears `$error_tracking_issue_created`: every new issue sends it, anyone's errors among them. It hears an issue reopened, spiking or past its threshold.",
			"events",
		);
	}
	return ERROR_EVENTS.filter((event) => asked.has(event));
}

/** A coding agent's inputs: its template's keys alone, each a string or a boolean as its schema says. */
function agentInputsOf(
	value: unknown,
	schema: readonly InputSchema[],
	making: boolean,
): Record<string, { value: unknown }> {
	if (value === undefined && !making) return {};
	if (!isObject(value)) {
		throw invalid("invalid_value", "`inputs` is an object of the preset's inputs.", "inputs");
	}
	const byKey = new Map(schema.map((item) => [item.key, item]));
	const inputs: Record<string, { value: unknown }> = {};
	for (const [key, given] of Object.entries(value)) {
		const item = byKey.get(key);
		if (!item || (item.type !== "string" && item.type !== "boolean")) {
			throw invalid("unknown_field", `This preset does not take \`${key}\`.`, `inputs.${key}`);
		}
		if (item.type === "boolean" ? typeof given !== "boolean" : typeof given !== "string") {
			throw invalid(
				"invalid_value",
				item.type === "boolean" ? "Must be a valid boolean." : "Not a valid string.",
				`inputs.${key}`,
			);
		}
		const text = typeof given === "string" ? given.trim() : given;
		if (text === "") continue;
		inputs[key] = { value: text };
	}
	if (making) {
		for (const item of schema) {
			if (
				item.required &&
				(item.type === "string" || item.type === "boolean") &&
				item.default === undefined &&
				inputs[item.key] === undefined
			) {
				throw invalid(
					"invalid_value",
					`${item.label ?? item.key} is required.`,
					`inputs.${item.key}`,
				);
			}
		}
	}
	return inputs;
}

/** A message channel's or a webhook's target, read as an alert's destination's is. */
function targetOf(body: Record<string, unknown>, kind: NoticeKind | "webhook") {
	const request = destinationRequestOf(
		{
			...(body.webhook_url === undefined ? {} : { webhook_url: body.webhook_url }),
			...(body.email_addresses === undefined ? {} : { email_addresses: body.email_addresses }),
		},
		kind,
	);
	if (request.type === "slack_app") throw invalid("invalid_value", "webhook_url is required.");
	return request;
}

/** The kind's label, for a channel's default name. */
const LABELS: Readonly<Record<Exclude<ErrorChannelKind, "other">, string>> = {
	slack: "Slack",
	discord: "Discord",
	teams: "Microsoft Teams",
	email: "Email",
	webhook: "Webhook",
	coding_agent_webhook: "Coding agent webhook",
	claude_code_routine: "Claude Code routine",
	devin_session: "Devin",
	cursor_agent: "Cursor agent",
};

const specOf = (event: string) =>
	ERROR_TRACKING_NOTICES.find(
		(spec) => spec.event_id === event,
	) as (typeof ERROR_TRACKING_NOTICES)[number];

/** One message channel's function, for one event: its message, named for the channel and the event. */
function noticeBody(event: string, target: NoticeTarget, name: string, properties: unknown[]) {
	const spec = specOf(event);
	return {
		...noticeFunction(spec, target, { name, properties }),
		name: clipFunctionName(`${name} (${spec.display_kind})`),
		description: `Sends issue ${spec.display_kind} notifications.`,
	};
}

/**
 * A webhook's inputs beside its URL: a POST of the whole event. Only a
 * required input takes its template's default, and the template's body
 * reads `{person}`, which an internal event has none of.
 */
const WEBHOOK_INPUTS = {
	method: { value: "POST" },
	body: { value: { event: "{event}" } },
} as const;

const eventFilters = (events: readonly string[]) =>
	events.map((id) => ({ id, name: id, type: "events" }));

// ---------------------------------------------------------------------------
// Making one.

/**
 * `POST /v0/error_tracking/destinations`: a channel made, on unless
 * `enabled` is false, hearing `events` (all four unless said; a coding
 * agent's, its three). One sending where another already does is refused;
 * at most 20. The channel, as a read shows it.
 */
export async function createErrorDestination(c: ErrorDestinationsContext, raw: unknown) {
	const body = bodyOf(raw, CREATE_FIELDS, "a channel");
	const kind = body.type;
	if (typeof kind !== "string" || !(ERROR_CHANNEL_KINDS as readonly string[]).includes(kind)) {
		throw invalid(
			"invalid_choice",
			`"${String(kind)}" is not a valid choice: ${ERROR_CHANNEL_KINDS.join(", ")}.`,
			"type",
		);
	}
	const type = kind as (typeof ERROR_CHANNEL_KINDS)[number];
	const events =
		body.events === undefined
			? isAgentKind(type)
				? [...AGENT_EVENTS]
				: [...ERROR_EVENTS]
			: eventsAsked(body.events, type);
	const enabled = body.enabled === undefined ? true : enabledOf(body.enabled);
	const name = body.name === undefined ? `Issues → ${LABELS[type]}` : nameOf(body.name);
	const { flags, deps } = storesOf(c);
	const functions = await flags.listHogFunctions();
	const channels = await channelsOf(functions, deps);
	if (channels.length >= MAX_ERROR_CHANNELS) {
		throw invalid(
			"invalid_value",
			`This project already has ${MAX_ERROR_CHANNELS} channels for error tracking. Remove one to add another.`,
		);
	}
	let bodies: Record<string, unknown>[];
	if (isAgentKind(type)) {
		if (body.webhook_url !== undefined || body.email_addresses !== undefined) {
			throw invalid("invalid_value", "A coding agent's preset takes `inputs`.", "inputs");
		}
		const template = templateById(AGENT_KINDS[type].template);
		if (!template) throw notConfigured(`the ${AGENT_KINDS[type].template} template is missing`);
		const inputs = agentInputsOf(body.inputs, template.inputs_schema, true);
		bodies = [
			{
				type: "internal_destination",
				enabled,
				name: clipFunctionName(name),
				template_id: template.id,
				inputs,
				filters: { ...template.filters, events: eventFilters(events) },
			},
		];
	} else {
		if (body.inputs !== undefined) {
			throw invalid("unknown_field", "Only a coding agent's preset takes `inputs`.", "inputs");
		}
		const target = targetOf(body, type);
		const template = type === "webhook" ? "template-webhook" : NOTICE_KINDS[type];
		const wanted = keyOf(template, requestConfig(target));
		const taken = channels.some(
			(channel) =>
				channel.config !== null &&
				keyOf(channel.fns[0]?.template_id as string, channel.config) === wanted,
		);
		if (taken) throw invalid("invalid_value", "A channel already sends there.");
		bodies =
			target.type === "webhook"
				? [
						{
							type: "internal_destination",
							enabled,
							name: clipFunctionName(name),
							description: "Sends error tracking's issue notifications.",
							template_id: "template-webhook",
							inputs: { ...WEBHOOK_INPUTS, url: { value: target.webhook_url } },
							filters: { source: "internal-events", events: eventFilters(events) },
						},
					]
				: events.map((event) => ({ ...noticeBody(event, target, name, []), enabled }));
	}
	if (enabled) c.review?.();
	const ids = await writeGroup(bodies, flags, deps, writerOf(c));
	return answerOf(c, ids);
}

const writerOf = (c: ErrorDestinationsContext) => ({
	by: c.by,
	now: c.now,
	newId: () => uuidT(c.now),
});

// ---------------------------------------------------------------------------
// Changing one.

/** A function's plain inputs as a write sends them back: each value, the secret ones left to be kept. */
function keptInputs(fn: StoredHogFunction): Record<string, { value: unknown }> {
	const out: Record<string, { value: unknown }> = {};
	for (const [key, entry] of Object.entries((fn.inputs ?? {}) as Record<string, unknown>)) {
		if (isObject(entry) && "value" in entry) out[key] = { value: entry.value };
	}
	return out;
}

/** A message channel's function sent somewhere else: its webhook, or its addresses, its message kept. */
function retargeted(
	fn: StoredHogFunction,
	target: NoticeTarget | { type: "webhook"; webhook_url: string },
) {
	const inputs = keptInputs(fn);
	if (target.type === "webhook") inputs.url = { value: target.webhook_url };
	else if (target.type === "email") {
		const message = isObject(inputs.email?.value) ? inputs.email.value : {};
		const [to = "", ...rest] = target.email_addresses;
		const { cc: _cc, ...kept } = message;
		inputs.email = {
			value: {
				...kept,
				to: { email: to, name: "" },
				...(rest.length ? { cc: rest.join(", ") } : {}),
			},
		};
	} else inputs.webhookUrl = { value: target.webhook_url };
	return inputs;
}

/**
 * `PATCH /v0/error_tracking/destinations/{id}`: the channel holding the
 * function `id` renamed, turned on or off, its events changed, or sent
 * somewhere else — a message channel's or a webhook's `webhook_url` or
 * `email_addresses`, a coding agent's `inputs` (a secret one kept unless
 * given). An event added to a message channel makes its function, with its
 * message; one taken away deletes it, or, where a function hears other
 * events too, takes it out of its filters. The channel, as a read shows it.
 */
export async function updateErrorDestination(
	c: ErrorDestinationsContext,
	id: string,
	raw: unknown,
) {
	const body = bodyOf(raw, CHANGE_FIELDS, "a change to a channel");
	const { flags, deps, channels, channel } = await channelAt(c, id);
	const { kind } = channel;
	const name = body.name === undefined ? channelName(channel) : nameOf(body.name);
	const enabled = body.enabled === undefined ? null : enabledOf(body.enabled);
	const heard: string[] = ERROR_EVENTS.filter((event) =>
		channel.fns.some((fn) => errorEventsOf(fn).includes(event)),
	);
	const events = body.events === undefined ? heard : eventsAsked(body.events, kind);
	const retargeting = body.webhook_url !== undefined || body.email_addresses !== undefined;
	if (retargeting && !(isNoticeKind(kind) || kind === "webhook")) {
		throw invalid(
			"invalid_value",
			kind === "other"
				? "This channel's inputs are changed with PATCH /v0/hog_functions/{id}."
				: "A coding agent's preset takes `inputs`.",
		);
	}
	if (body.inputs !== undefined && !isAgentKind(kind)) {
		throw invalid("unknown_field", "Only a coding agent's preset takes `inputs`.", "inputs");
	}
	let target: NoticeTarget | { type: "webhook"; webhook_url: string } | null = null;
	if (retargeting) {
		target = targetOf(body, kind as NoticeKind | "webhook");
		const template = channel.fns[0]?.template_id as string;
		const wanted = keyOf(template, requestConfig(target));
		if (
			channels.some(
				(other) =>
					other !== channel &&
					other.config !== null &&
					keyOf(other.fns[0]?.template_id as string, other.config) === wanted,
			)
		) {
			throw invalid("invalid_value", "A channel already sends there.");
		}
	}
	const agentInputs =
		isAgentKind(kind) && body.inputs !== undefined
			? agentInputsOf(
					body.inputs,
					templateById(AGENT_KINDS[kind].template)?.inputs_schema ?? [],
					false,
				)
			: null;
	const added = events.filter((event) => !heard.includes(event));
	const turnsOn = enabled === true && channel.fns.some((fn) => !fn.enabled);
	const on = enabled ?? channel.fns.every((fn) => fn.enabled);
	// What would send anew is asked of a person first, before anything is written.
	if (on && (turnsOn || added.length > 0 || target !== null || agentInputs !== null)) c.review?.();

	const writer = writerOf(c);
	const wanted = new Set(events);
	const kept: StoredHogFunction[] = [];
	for (const fn of channel.fns) {
		const own = eventsOf(fn);
		const others = own.filter((event) => !ERROR_EVENT_SET.has(event));
		const mine = own.filter((event) => ERROR_EVENT_SET.has(event) && wanted.has(event));
		if (mine.length === 0 && others.length === 0) {
			await writeHogFunction({ enabled: false, deleted: true }, fn, flags, deps, writer);
			continue;
		}
		const change: Record<string, unknown> = {};
		const perEvent = isNoticeKind(kind) && errorEventsOf(fn).length === 1;
		const fnName = clipFunctionName(
			perEvent ? `${name} (${specOf(errorEventsOf(fn)[0] as string).display_kind})` : name,
		);
		if (body.name !== undefined && fnName !== fn.name) change.name = fnName;
		if (enabled !== null && enabled !== fn.enabled) change.enabled = enabled;
		if (mine.length + others.length !== own.length) {
			change.filters = {
				...fn.filters,
				events: (fn.filters.events ?? []).filter(
					(event) =>
						isObject(event) &&
						(others.includes(String(event.id)) || mine.includes(String(event.id))),
				),
			};
		}
		if (target !== null) change.inputs = retargeted(fn, target);
		if (agentInputs !== null) change.inputs = { ...keptInputs(fn), ...agentInputs };
		if (Object.keys(change).length > 0) {
			kept.push(await writeHogFunction(stripCompiled(change), fn, flags, deps, writer));
		} else kept.push(fn);
	}
	// Events added: a message channel's own function for each, with its message; else the oldest
	// function hears them.
	const madeIds: string[] = [];
	if (added.length > 0) {
		if (isNoticeKind(kind)) {
			const where =
				target ??
				(channel.config === null
					? null
					: kind === "email"
						? {
								type: "email" as const,
								email_addresses: channel.config.email_addresses as string[],
							}
						: { type: kind, webhook_url: channel.config.webhook_url as string });
			if (where === null || where.type === "webhook") {
				throw conflict(
					"Where this channel sends can't be read, so no function can be made for another event. Delete it and make it again.",
				);
			}
			const properties = (channel.fns[0]?.filters.properties ?? []) as unknown[];
			madeIds.push(
				...(await writeGroup(
					added.map((event) => ({ ...noticeBody(event, where, name, properties), enabled: on })),
					flags,
					deps,
					writer,
				)),
			);
		} else {
			const first = kept[0] ?? channel.fns[0];
			if (!first) throw conflict("This channel has no function left to hear its events.");
			const current = (await flags.getHogFunction(first.id)) as unknown as StoredHogFunction;
			await writeHogFunction(
				{
					filters: {
						...stripFilters(current.filters),
						events: [...(current.filters.events ?? []), ...eventFilters(added)],
					},
				},
				current,
				flags,
				deps,
				writer,
			);
		}
	}
	return answerOf(c, [...channel.fns.map((fn) => fn.id), ...madeIds]);
}

/** Filters as a write sends them: the compiled bytecode left for the save to make again. */
function stripFilters(filters: StoredHogFunction["filters"]): Record<string, unknown> {
	const {
		bytecode: _bytecode,
		bytecode_error: _error,
		...rest
	} = filters as Record<string, unknown>;
	return rest;
}

function stripCompiled(change: Record<string, unknown>): Record<string, unknown> {
	return isObject(change.filters)
		? { ...change, filters: stripFilters(change.filters as StoredHogFunction["filters"]) }
		: change;
}

// ---------------------------------------------------------------------------
// Deleting and testing one.

/**
 * `DELETE /v0/error_tracking/destinations/{id}`: the channel's functions
 * turned off and deleted, kept as a hog function's deletion keeps it; a
 * function hearing other events too keeps them, without error tracking's.
 */
export async function deleteErrorDestination(c: ErrorDestinationsContext, id: string) {
	const { flags, deps, channel } = await channelAt(c, id);
	const writer = writerOf(c);
	for (const fn of channel.fns) {
		const others = (fn.filters.events ?? []).filter(
			(event) => isObject(event) && !ERROR_EVENT_SET.has(String(event.id)),
		);
		await writeHogFunction(
			others.length === 0
				? { enabled: false, deleted: true }
				: { filters: { ...stripFilters(fn.filters), events: others } },
			fn,
			flags,
			deps,
			writer,
		);
	}
}

/** What a test says of an issue: made up, and said to be. */
function testEvent(event: string) {
	return {
		event,
		properties: {
			issue_id: "00000000-0000-4000-8000-000000000000",
			name: "[TEST] TypeError",
			description:
				"Cannot read properties of undefined (reading 'total'). A test from Plovent: no action is needed.",
			status: "active",
			severity: null,
			first_party: true,
			is_test: true,
			occurrences: 5,
			visitors: 3,
			window_minutes: 60,
			current_bucket_value: 600,
			computed_baseline: 40,
			top_frames: [],
		},
	};
}

/** The presets a test would start real work with: a coding agent's session, never sent as a test. */
const STARTS_WORK: ReadonlySet<ErrorChannelKind> = new Set([
	"claude_code_routine",
	"devin_session",
	"cursor_agent",
]);

/**
 * `POST /v0/error_tracking/destinations/{id}/test`: one made-up notice,
 * marked a test, sent for real through the channel's function for its
 * first event, as kept — so it goes only where a person already chose.
 * Never a Claude Code routine's, Devin's or Cursor's, which would start a
 * session: 409.
 */
export async function testErrorDestination(
	c: ErrorDestinationsContext,
	id: string,
	admit: () => Promise<void>,
) {
	const { deps, channel } = await channelAt(c, id);
	if (STARTS_WORK.has(channel.kind)) {
		throw conflict(
			"A test of a coding agent's preset would start a real session. Its next real alert starts one; its logs say what was sent.",
		);
	}
	const fn = channel.fns[0] as StoredHogFunction;
	const event = errorEventsOf(fn)[0] as string;
	const runnable = await runnableOf(fn, c.project, deps.box);
	const globals = internalEventGlobals(
		{ id: c.project, name: c.project, siteUrl: c.siteUrl },
		testEvent(event),
		c.now,
		() => crypto.randomUUID(),
	);
	await admit();
	const outcome = await testInvocation(runnable, globals, {
		mock: false,
		fetch: deps.fetch,
		...(deps.email ? { email: deps.email } : {}),
		invocationId: crypto.randomUUID(),
		now: () => c.now,
	});
	return {
		hog_function_id: fn.id,
		event,
		status: outcome.status,
		errors: outcome.errors,
	};
}
