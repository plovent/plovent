/**
 * An alert's own destinations, insight alerts' (§5.29): PostHog's
 * alert-owned hog functions
 * (`products/alerts/backend/logic/destinations.py` and
 * `destination_configs.py` at `019dfc5109`, the message destinations at
 * `0899a94`), each destination a group of `internal_destination`s, one an
 * event it hears, all naming the alert by `alert_id`. What a request asks
 * for, read as PostHog's `validate_destination_data` reads it; what each
 * function sends to, read back (`DestinationSpec.read`); the groups a read
 * shows and a delete takes whole; and a group made all at once or not at all.
 *
 * Kinds: a webhook, Slack's, Microsoft Teams' and Discord's incoming
 * webhooks, and email to addresses the request names, sent through
 * Cloudflare's Email Service. Slack's as PostHog makes it, a workspace and a
 * channel posted to through an OAuth app, Plovent does not have: 501. A
 * Slack webhook's URL is a secret input, so what it sends to is read back
 * from its function's sealed inputs (`openedConfigs`).
 */

import {
	ALERT_DESTINATION_TYPES,
	emailAddressesOf,
	isEmailAddress,
	MAX_EMAIL_RECIPIENTS,
	type NoticeTarget,
	type SecretBox,
	SLACK_WEBHOOK_TEMPLATE_ID,
	type StoredHogFunction,
} from "@plovent/destinations";
import type { FlagStore } from "@plovent/flags";
import { MAX_DESTINATION_IDS_PER_DELETE, redactWebhookUrl } from "@plovent/library";
import { ApiError, invalid } from "./errors.ts";
import { type DestinationsDeps, writeHogFunction, type Writer } from "./hogfunctions.ts";

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The kinds an alert's destination may be, as a person reads them: PostHog's `DestinationType` labels. */
export const DESTINATION_LABELS: Readonly<Record<string, string>> = {
	slack: "Slack",
	webhook: "Webhook",
	teams: "Microsoft Teams",
	discord: "Discord",
	email: "Email",
};

/** A function's input's value, as kept. */
export function inputValue(fn: StoredHogFunction, key: string): unknown {
	const entry = (fn.inputs as Record<string, unknown> | null)?.[key];
	return isObject(entry) ? entry.value : undefined;
}

/**
 * What a destination is, read back from its function (`DestinationSpec.read`):
 * null where it cannot be. A Slack webhook's from its opened secret inputs,
 * `secrets`; null without them.
 */
export function configOf(
	fn: StoredHogFunction,
	secrets?: Record<string, unknown>,
): Record<string, unknown> | null {
	if (fn.template_id === SLACK_WEBHOOK_TEMPLATE_ID) {
		const entry = secrets?.webhookUrl;
		const url = isObject(entry) ? entry.value : undefined;
		return typeof url === "string" ? { webhook_url: url } : null;
	}
	if (fn.template_id === "template-webhook") {
		const url = inputValue(fn, "url");
		return typeof url === "string" ? { webhook_url: url } : null;
	}
	if (fn.template_id === "template-microsoft-teams" || fn.template_id === "template-discord") {
		const url = inputValue(fn, "webhookUrl");
		return typeof url === "string" ? { webhook_url: url } : null;
	}
	if (fn.template_id === "template-email") {
		const addresses = emailAddressesOf(inputValue(fn, "email"));
		return addresses.length > 0
			? { email_addresses: [...new Set(addresses.map((one) => one.toLowerCase()))].sort() }
			: null;
	}
	if (fn.template_id === "template-slack") {
		const workspace = inputValue(fn, "slack_workspace");
		const channel = inputValue(fn, "channel");
		const config = {
			...(typeof workspace === "number" && Number.isInteger(workspace)
				? { slack_workspace_id: workspace }
				: {}),
			...(typeof channel === "string" ? { slack_channel_id: channel } : {}),
		};
		return Object.keys(config).length > 0 ? config : null;
	}
	return null;
}

/**
 * What each of `owned` sends to, by its id: `configOf`, a Slack webhook's
 * read from its sealed inputs where `box` can open them, null where not.
 */
export async function openedConfigs(
	owned: readonly StoredHogFunction[],
	box: SecretBox | null,
): Promise<Map<string, Record<string, unknown> | null>> {
	const configs = new Map<string, Record<string, unknown> | null>();
	for (const fn of owned) {
		let secrets: Record<string, unknown> | undefined;
		if (fn.template_id === SLACK_WEBHOOK_TEMPLATE_ID && fn.encrypted_inputs && box) {
			secrets = await box.open(fn.encrypted_inputs, fn.id).catch(() => undefined);
		}
		configs.set(fn.id, configOf(fn, secrets));
	}
	return configs;
}

/** A destination's group key, PostHog's `alert_destination_group_key`: its template, and what it sends to. */
export const keyOf = (template: string, config: Record<string, unknown> | null) =>
	JSON.stringify([
		template,
		config === null
			? null
			: Object.entries(config).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	]);

export interface DestinationGroup {
	type: string;
	config: Record<string, unknown> | null;
	ids: string[];
	enabled: boolean;
}

/**
 * An alert's destinations as groups, PostHog's
 * `list_alert_destination_groups`: functions of one template sending to one
 * place, a template whose any function cannot be read all one group; in
 * the order they were made, each group's ids sorted.
 */
export function destinationGroups(
	owned: readonly StoredHogFunction[],
	configs?: ReadonlyMap<string, Record<string, unknown> | null>,
): DestinationGroup[] {
	const read = (fn: StoredHogFunction) => (configs ? (configs.get(fn.id) ?? null) : configOf(fn));
	const unreadable = new Set(
		owned.filter((fn) => read(fn) === null).map((fn) => fn.template_id as string),
	);
	const groups = new Map<string, DestinationGroup>();
	for (const fn of owned) {
		const template = fn.template_id as string;
		const config = unreadable.has(template) ? null : read(fn);
		const key = keyOf(template, config);
		const group = groups.get(key) ?? {
			type: ALERT_DESTINATION_TYPES[template] as string,
			config,
			ids: [],
			enabled: true,
		};
		group.ids.push(fn.id);
		group.enabled &&= fn.enabled;
		groups.set(key, group);
	}
	return [...groups.values()].map((group) => ({ ...group, ids: group.ids.sort() }));
}

/** A group as a read shows it: a webhook's URL cut to its scheme and host, which carry no secret. */
export function groupJson(group: DestinationGroup) {
	const config = Object.fromEntries(
		Object.entries(group.config ?? {})
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, value]) => [
				key,
				key === "webhook_url" && typeof value === "string" ? redactWebhookUrl(value) : value,
			]),
	);
	return { hog_function_ids: group.ids, enabled: group.enabled, type: group.type, ...config };
}

// ---------------------------------------------------------------------------
// A request for one.

/** The fields a destination request may send. */
export const DESTINATION_FIELDS = new Set([
	"type",
	"slack_workspace_id",
	"slack_channel_id",
	"slack_channel_name",
	"webhook_url",
	"email_addresses",
]);

const notNull = (value: unknown, attr: string) => {
	if (value === null) throw invalid("invalid_value", "This field may not be null.", attr);
};

/** Django's `URLValidator`, as far as a webhook needs it: a scheme it takes, and a host. */
function isUrl(value: string): boolean {
	if (/\s/.test(value)) return false;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (!["http:", "https:", "ftp:", "ftps:"].includes(url.protocol)) return false;
	const host = url.hostname;
	return (
		host === "localhost" ||
		/^\[[0-9a-f:.]+\]$/i.test(host) ||
		/^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
		/^([a-z0-9-]+\.)+[a-z][a-z0-9-]*\.?$/i.test(host)
	);
}

/**
 * The URLs each chat template takes, as their code checks them: a URL its
 * code would refuse at every send is refused when it is made.
 */
const CHAT_URLS: Readonly<Record<string, readonly RegExp[]>> = {
	slack: [/^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/-]+$/],
	discord: [/^https:\/\/discord\.com\/api\/webhooks\/.*/],
	teams: [
		/^https:\/\/[^/]+.logic.azure.com:443\/workflows\/[^/]+\/triggers\/manual\/paths\/invoke?.*/,
		/^https:\/\/[^/]+.webhook.office.com\/webhookb2\/[^/]+\/IncomingWebhook\/[^/]+\/[^/]+/,
		/^https:\/\/[^/]+.powerautomate.com\/[^/]+/,
		/^https:\/\/[^/]+.flow.microsoft.com\/[^/]+/,
		/^https:\/\/[^/]+.environment.api.powerplatform.com(:443)?\/powerautomate\/automations\/direct\/(.*\/)?workflows\/.*/,
	],
};

const CHAT_URL_HELP: Readonly<Record<string, string>> = {
	slack: "a Slack incoming webhook: https://hooks.slack.com/services/…",
	discord: "a Discord channel's webhook: https://discord.com/api/webhooks/…",
	teams:
		"a Teams channel's Workflows (Power Automate) webhook, or an Office 365 connector's: https://….logic.azure.com:443/workflows/…, https://….webhook.office.com/webhookb2/…, https://….powerautomate.com/…, https://….flow.microsoft.com/… or https://….environment.api.powerplatform.com/powerautomate/…",
};

/** `email_addresses`: one to 50 addresses, as a list, each once. */
function emailAddressesOfBody(value: unknown): string[] {
	notNull(value, "email_addresses");
	if (!Array.isArray(value)) {
		throw invalid("invalid_value", "Expected a list of email addresses.", "email_addresses");
	}
	const addresses: string[] = [];
	for (const [i, one] of value.entries()) {
		const address = typeof one === "string" ? one.trim() : "";
		if (!isEmailAddress(address)) {
			throw invalid("invalid_value", "Enter a valid email address.", `email_addresses[${i}]`);
		}
		if (!addresses.some((seen) => seen.toLowerCase() === address.toLowerCase())) {
			addresses.push(address);
		}
	}
	if (addresses.length > MAX_EMAIL_RECIPIENTS) {
		throw invalid(
			"invalid_value",
			`Ensure this field has no more than ${MAX_EMAIL_RECIPIENTS} elements: Cloudflare's Email Service sends to at most ${MAX_EMAIL_RECIPIENTS}.`,
			"email_addresses",
		);
	}
	return addresses;
}

/** What a destination request asks for, read: its kind, and where it sends; `slack_app`, PostHog's Slack. */
export type DestinationRequest =
	| { type: "slack_app" }
	| { type: "webhook"; webhook_url: string }
	| NoticeTarget;

/**
 * A destination request's body, PostHog's `…CreateDestinationSerializer`
 * and `validate_destination_data`: a kind it takes, and what that kind
 * needs. `choiceOf` reads the kind in the caller's words. Slack with
 * `webhook_url` is an incoming webhook's; without, PostHog's, a workspace
 * and a channel, checked as PostHog checks them.
 */
export function destinationRequestOf(
	body: Record<string, unknown>,
	type: string,
): DestinationRequest {
	if (body.slack_workspace_id !== undefined) {
		// DRF's `IntegerField`: a whole number, or its digits.
		const value = body.slack_workspace_id;
		notNull(value, "slack_workspace_id");
		let n = Number.NaN;
		if (typeof value === "number") n = value;
		else if (typeof value === "string") {
			const digits = value.replace(/\.0*\s*$/, "");
			if (/^\s*[+-]?\d+\s*$/.test(digits)) n = Number(digits);
		}
		if (!Number.isSafeInteger(n)) {
			throw invalid("invalid_value", "A valid integer is required.", "slack_workspace_id");
		}
	}
	for (const key of ["slack_channel_id", "slack_channel_name"] as const) {
		const value = body[key];
		if (value === undefined) continue;
		notNull(value, key);
		if (typeof value !== "string" && typeof value !== "number") {
			throw invalid("invalid_value", "Not a valid string.", key);
		}
		if (key === "slack_channel_id" && String(value).trim() === "") {
			throw invalid("invalid_value", "This field may not be blank.", key);
		}
	}
	let webhookUrl: string | undefined;
	if (body.webhook_url !== undefined) {
		notNull(body.webhook_url, "webhook_url");
		if (typeof body.webhook_url !== "string") {
			throw invalid("invalid_value", "Not a valid string.", "webhook_url");
		}
		webhookUrl = body.webhook_url.trim();
		if (webhookUrl === "") {
			throw invalid("invalid_value", "This field may not be blank.", "webhook_url");
		}
		if (!isUrl(webhookUrl)) throw invalid("invalid_value", "Enter a valid URL.", "webhook_url");
	}
	const addresses =
		body.email_addresses === undefined ? undefined : emailAddressesOfBody(body.email_addresses);
	const slackApp = type === "slack" && webhookUrl === undefined;
	if (type === "slack" && webhookUrl !== undefined) {
		const named = (["slack_workspace_id", "slack_channel_id", "slack_channel_name"] as const).find(
			(key) => body[key] !== undefined,
		);
		if (named) {
			throw invalid(
				"invalid_value",
				"A Slack destination is an incoming webhook's `webhook_url`, or a workspace and a channel: send one, not both.",
				named,
			);
		}
	}
	const needs = slackApp
		? (["slack_workspace_id", "slack_channel_id"] as const)
		: type === "email"
			? (["email_addresses"] as const)
			: (["webhook_url"] as const);
	const missing = needs.filter((field) =>
		field === "email_addresses" ? !addresses?.length : !body[field],
	);
	const label = DESTINATION_LABELS[type] as string;
	if (missing.length === 1) {
		const field = missing[0] as string;
		throw invalid("invalid_value", `${field} is required for ${label} destinations.`, field);
	}
	if (missing.length > 1) {
		throw invalid("invalid_value", `${label} destinations require ${missing.join(" and ")}.`);
	}
	if (slackApp) return { type: "slack_app" };
	if (type === "email") return { type: "email", email_addresses: addresses as string[] };
	const url = webhookUrl as string;
	const patterns = CHAT_URLS[type];
	if (patterns && !patterns.some((pattern) => pattern.test(url))) {
		throw invalid(
			"invalid_value",
			`Enter the URL of ${CHAT_URL_HELP[type] as string}.`,
			"webhook_url",
		);
	}
	return type === "webhook"
		? { type: "webhook", webhook_url: url }
		: { type: type as "slack" | "discord" | "teams", webhook_url: url };
}

/** PostHog's Slack's refusal: a workspace and a channel post through an OAuth app Plovent does not have. */
export function slackNotBuilt(what: string): ApiError {
	return new ApiError(501, {
		type: "invalid_request",
		code: "not_implemented",
		detail: `${what}'s Slack destinations by workspace and channel post through a Slack app with OAuth, which Plovent does not have. Send a Slack incoming webhook's URL instead: \`{"type": "slack", "webhook_url": "https://hooks.slack.com/services/…"}\`.`,
	});
}

/** The config a group of this request would read back as, for its duplicate check. */
export function requestConfig(request: Exclude<DestinationRequest, { type: "slack_app" }>) {
	return request.type === "email"
		? {
				email_addresses: [
					...new Set(request.email_addresses.map((one) => one.toLowerCase())),
				].sort(),
			}
		: { webhook_url: request.webhook_url };
}

/** The template a request's functions are made from: Slack's, its incoming webhook's. */
export const TEMPLATE_OF: Readonly<Record<string, string>> = {
	...Object.fromEntries(
		Object.entries(ALERT_DESTINATION_TYPES).map(([template, type]) => [type, template]),
	),
	slack: SLACK_WEBHOOK_TEMPLATE_ID,
};

// ---------------------------------------------------------------------------
// Making and deleting.

/** Functions written all at once or not at all: those made already deleted again. The ids made. */
export async function writeGroup(
	bodies: readonly Record<string, unknown>[],
	flags: FlagStore,
	deps: DestinationsDeps,
	writer: Writer,
): Promise<string[]> {
	const made: StoredHogFunction[] = [];
	try {
		for (const body of bodies) made.push(await writeHogFunction(body, null, flags, deps, writer));
	} catch (error) {
		for (const fn of made) {
			await flags.putHogFunction({
				...fn,
				enabled: false,
				deleted: true,
				updated_at: writer.now,
			} as unknown as Parameters<FlagStore["putHogFunction"]>[0]);
		}
		throw error;
	}
	return made.map((fn) => fn.id);
}

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** A UUID as Python prints one: lower case, dashed. */
function uuidOf(value: unknown, attr: string): string {
	if (typeof value !== "string" || !UUID.test(value.trim())) {
		throw invalid("invalid_value", "Must be a valid UUID.", attr);
	}
	const hex = value.trim().replace(/-/g, "").toLowerCase();
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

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

/** `hog_function_ids` as a delete names them: a list of UUIDs, at least one. */
export function deletedIdsOf(listed: unknown): string[] {
	if (listed === undefined) {
		throw invalid("missing_field", "This field is required.", "hog_function_ids");
	}
	notNull(listed, "hog_function_ids");
	if (!Array.isArray(listed)) {
		throw invalid(
			"invalid_value",
			`Expected a list of items but got type "${typeName(listed)}".`,
			"hog_function_ids",
		);
	}
	if (listed.length === 0) {
		throw invalid("invalid_value", "This list may not be empty.", "hog_function_ids");
	}
	return listed.map((one, i) => uuidOf(one, `hog_function_ids[${i}]`));
}

/**
 * Destinations deleted by whole groups, PostHog's `soft_delete_alert_destinations`:
 * no more ids than max(100, the largest group), each the alert's, no group
 * named in part; disabled and deleted, kept. How many went.
 */
export async function deleteGroups(
	flags: FlagStore,
	owned: readonly StoredHogFunction[],
	ids: readonly string[],
	now: number,
	configs?: ReadonlyMap<string, Record<string, unknown> | null>,
): Promise<number> {
	const groups = destinationGroups(owned, configs);
	const largest = Math.max(0, ...groups.map((group) => group.ids.length));
	if (ids.length > Math.max(MAX_DESTINATION_IDS_PER_DELETE, largest)) {
		throw invalid("invalid_value", "Too many destination IDs.", "hog_function_ids");
	}
	const unique = new Set(ids);
	const ownedIds = new Set(owned.map((fn) => fn.id.toLowerCase()));
	const strangers = [...unique].filter((one) => !ownedIds.has(one)).sort();
	if (strangers.length > 0) {
		throw invalid(
			"invalid_value",
			`These HogFunctions do not belong to this alert: ${strangers.join(", ")}. Refresh the alert and try again.`,
			"hog_function_ids",
		);
	}
	for (const group of groups) {
		const named = group.ids.filter((one) => unique.has(one.toLowerCase())).length;
		if (named > 0 && named < group.ids.length) {
			throw invalid(
				"invalid_value",
				group.config !== null
					? "Delete all destinations in this group together."
					: "Some destinations of this type have settings that can no longer be read. To delete any of them, remove every destination of this type together.",
				"hog_function_ids",
			);
		}
	}
	for (const fn of owned.filter((one) => unique.has(one.id.toLowerCase()))) {
		await flags.putHogFunction({
			...fn,
			enabled: false,
			deleted: true,
			updated_at: now,
		} as unknown as Parameters<FlagStore["putHogFunction"]>[0]);
	}
	return unique.size;
}
