/**
 * A logs alert's notifications, as PostHog sends them (`products/logs/backend`
 * and `products/alerts/backend/logic/destination_configs.py` at
 * `019dfc5109`): the internal events a check announces with, the logs
 * scene's link among their properties, and a webhook destination's four
 * functions that deliver them, its URL redacted for reading and its fields
 * checked. Teams, Discord and email destinations say what
 * `@plovent/destinations`' notices say (`notices.ts`); Slack's are not served.
 *
 * What PostHog leaves to Python — `json.dumps`, `urlencode`, `urlsplit` — is
 * written out as CPython does it.
 */

import {
	LOGS_ALERT_AUTO_DISABLED,
	LOGS_ALERT_ERRORED,
	LOGS_ALERT_FIRING,
	LOGS_ALERT_RESOLVED,
	type LogsAlertRules,
} from "./logs-alerts.ts";
import { pythonFloat, pythonIsoformat } from "./python.ts";

// --- The logs scene's link. ---

/** `json.dumps`' escape of one character outside `' '..'~'`, as `ensure_ascii` writes it. */
function asciiEscape(char: string): string {
	const named: Record<string, string> = {
		'"': '\\"',
		"\\": "\\\\",
		"\n": "\\n",
		"\r": "\\r",
		"\t": "\\t",
		"\b": "\\b",
		"\f": "\\f",
	};
	if (named[char] !== undefined) return named[char];
	// One escape a UTF-16 unit: a character past U+FFFF is its surrogate pair.
	let escaped = "";
	for (let at = 0; at < char.length; at++) {
		escaped += `\\u${char.charCodeAt(at).toString(16).padStart(4, "0")}`;
	}
	return escaped;
}

/** Python's `json.dumps(value)`: `", "` and `": "` between items, everything outside printable ASCII escaped. */
function pythonJsonDumps(value: unknown): string {
	if (value === true) return "true";
	if (value === false) return "false";
	if (typeof value === "number") {
		if (Number.isNaN(value)) return "NaN";
		if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
		// A whole number read from JSON is Python's int; any other its float.
		return Number.isInteger(value) ? BigInt(value).toString() : pythonFloat(value);
	}
	if (typeof value === "bigint") return value.toString();
	if (typeof value === "string") return `"${value.replace(/["\\]|[^ -~]/gu, asciiEscape)}"`;
	if (Array.isArray(value)) return `[${value.map(pythonJsonDumps).join(", ")}]`;
	if (typeof value === "object" && value !== null) {
		const items = Object.entries(value).map(
			([key, item]) => `${pythonJsonDumps(key)}: ${pythonJsonDumps(item)}`,
		);
		return `{${items.join(", ")}}`;
	}
	return "null";
}

/** Python's `quote_plus`: everything but letters, digits and `_.-~` escaped, a space as `+`. */
const quotePlus = (text: string): string =>
	encodeURIComponent(text)
		.replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
		.replaceAll("%20", "+");

/** Whether the filters hold one (`_has_filter_values`): a filter, or an `any` group with one. */
function hasFilterValues(filters: unknown[] | null): boolean {
	if (!Array.isArray(filters)) return false;
	return filters.some((filter) => {
		if (typeof filter !== "object" || filter === null || !("any" in filter)) return true;
		return Array.isArray(filter.any) && filter.any.length > 0;
	});
}

/**
 * The logs scene's query string for the alert's scope and span
 * (`build_logs_url_params`): `severityLevels`, `serviceNames`, this API's
 * `filters` where PostHog has `filterGroup`, and `dateRange`, each as
 * `json.dumps` writes it, all as `urlencode` encodes them; empty without one.
 */
export function logsUrlParams(
	alert: Pick<LogsAlertRules, "severity_levels" | "service_names" | "filters">,
	dateFrom?: number,
	dateTo?: number,
): string {
	const params: [string, string][] = [];
	if (alert.severity_levels.length > 0) {
		params.push(["severityLevels", pythonJsonDumps(alert.severity_levels)]);
	}
	if (alert.service_names.length > 0) {
		params.push(["serviceNames", pythonJsonDumps(alert.service_names)]);
	}
	if (hasFilterValues(alert.filters)) params.push(["filters", pythonJsonDumps(alert.filters)]);
	if (dateFrom !== undefined || dateTo !== undefined) {
		const range: Record<string, string> = {};
		if (dateFrom !== undefined) range.date_from = pythonIsoformat(dateFrom);
		if (dateTo !== undefined) range.date_to = pythonIsoformat(dateTo);
		params.push(["dateRange", pythonJsonDumps(range)]);
	}
	return params.map(([key, value]) => `${quotePlus(key)}=${quotePlus(value)}`).join("&");
}

// --- Notifications. ---

/**
 * A check's internal event and its properties (`_emit_alert_event`,
 * `_emit_alert_errored_event`, `_emit_auto_disabled_event`): firing and
 * resolved with the threshold, the count and the logs scene's link over the
 * span counted; errored and auto-disabled with the failure count — the
 * outcome's, the alert's where not given — and the message.
 */
export function logsAlertEvent(
	kind: "firing" | "resolved" | "errored" | "auto_disabled",
	alert: LogsAlertRules,
	detail: {
		project: string;
		now: number;
		result_count?: number | null;
		consecutive_failures?: number;
		error_message?: string | null;
		date_from?: number;
		date_to?: number;
	},
): { event: string; properties: Record<string, unknown> } {
	const triggeredAt = pythonIsoformat(detail.now);
	if (kind === "firing" || kind === "resolved") {
		return {
			event: kind === "firing" ? LOGS_ALERT_FIRING : LOGS_ALERT_RESOLVED,
			properties: {
				alert_id: alert.id,
				alert_name: alert.name,
				team_id: detail.project,
				threshold_count: alert.threshold_count,
				threshold_operator: alert.threshold_operator,
				window_minutes: alert.window_minutes,
				result_count: detail.result_count ?? null,
				filters: alert.filters,
				service_names: [...alert.service_names],
				severity_levels: [...alert.severity_levels],
				logs_url_params: logsUrlParams(alert, detail.date_from, detail.date_to),
				triggered_at: triggeredAt,
			},
		};
	}
	const failure = {
		alert_id: alert.id,
		alert_name: alert.name,
		team_id: detail.project,
		consecutive_failures: detail.consecutive_failures ?? alert.consecutive_failures,
		service_names: [...alert.service_names],
		severity_levels: [...alert.severity_levels],
		triggered_at: triggeredAt,
	};
	return kind === "errored"
		? {
				event: LOGS_ALERT_ERRORED,
				properties: { ...failure, error_message: detail.error_message ?? "" },
			}
		: {
				event: LOGS_ALERT_AUTO_DISABLED,
				properties: { ...failure, last_error_message: detail.error_message ?? "" },
			};
}

/** What CPython's `urlsplit` reads of a URL's scheme and authority; null where it raises. */
function splitUrl(
	value: string,
): { scheme: string; hostname: string | null; port: string | null } | null {
	// Leading C0 controls and spaces stripped, tabs and newlines removed.
	let start = 0;
	while (start < value.length && value.charCodeAt(start) <= 0x20) start++;
	let url = value.slice(start).replace(/[\t\r\n]/g, "");
	let scheme = "";
	const colon = url.indexOf(":");
	if (colon > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(url.slice(0, colon))) {
		scheme = url.slice(0, colon).toLowerCase();
		url = url.slice(colon + 1);
	}
	let netloc = "";
	if (url.startsWith("//")) {
		const end = url.slice(2).search(/[/?#]/);
		netloc = end === -1 ? url.slice(2) : url.slice(2, 2 + end);
		if (netloc.includes("[") !== netloc.includes("]")) return null;
		if (netloc.includes("[") && !bracketedNetlocIsValid(netloc)) return null;
		if (/[\u0080-￿]/.test(netloc)) {
			// Characters such as U+2100 that NFKC turns into a delimiter (`_checknetloc`).
			const bare = netloc.replace(/[@:#?]/g, "");
			const normalized = bare.normalize("NFKC");
			if (normalized !== bare && /[/?#@:]/.test(normalized)) return null;
		}
	}
	const [hostname, port] = hostinfo(netloc);
	if (hostname === "") return { scheme, hostname: null, port };
	const percent = hostname.indexOf("%");
	const lowered =
		percent === -1
			? hostname.toLowerCase()
			: `${hostname.slice(0, percent).toLowerCase()}${hostname.slice(percent)}`;
	return { scheme, hostname: lowered, port };
}

/** A netloc's host and port as `urlsplit`'s `_hostinfo` takes them apart: the port null where empty. */
function hostinfo(netloc: string): [string, string | null] {
	const info = netloc.slice(netloc.lastIndexOf("@") + 1);
	const open = info.indexOf("[");
	let host: string;
	let rest: string;
	if (open !== -1) {
		const bracketed = info.slice(open + 1);
		const close = bracketed.indexOf("]");
		host = close === -1 ? bracketed : bracketed.slice(0, close);
		const after = close === -1 ? "" : bracketed.slice(close + 1);
		const portAt = after.indexOf(":");
		rest = portAt === -1 ? "" : after.slice(portAt + 1);
	} else {
		const portAt = info.indexOf(":");
		host = portAt === -1 ? info : info.slice(0, portAt);
		rest = portAt === -1 ? "" : info.slice(portAt + 1);
	}
	return [host, rest === "" ? null : rest];
}

/** `_check_bracketed_netloc`: nothing before the bracket, a port after it, and an IPv6 or IPvFuture host in it. */
function bracketedNetlocIsValid(netloc: string): boolean {
	const info = netloc.slice(netloc.lastIndexOf("@") + 1);
	const open = info.indexOf("[");
	let host: string;
	if (open !== -1) {
		if (open > 0) return false;
		const close = info.indexOf("]");
		host = close === -1 ? info.slice(1) : info.slice(1, close);
		const after = close === -1 ? "" : info.slice(close + 1);
		if (after !== "" && !after.startsWith(":")) return false;
	} else {
		host = info.split(":")[0] ?? "";
	}
	if (host.startsWith("v")) return /^v[a-fA-F0-9]+\..+$/.test(host);
	return isIpv6(host);
}

/** Python's dotted IPv4: four decimal octets to 255, no leading zeros. */
const isIpv4 = (text: string) =>
	text.split(".").length === 4 &&
	text.split(".").every((octet) => /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255);

/** Python's `IPv6Address(text)` reads it: one `::` at most, an IPv4 tail, a zone after `%`. */
function isIpv6(text: string): boolean {
	const percent = text.indexOf("%");
	if (percent !== -1 && (percent === text.length - 1 || text.indexOf("%", percent + 1) !== -1)) {
		return false;
	}
	const parts = (percent === -1 ? text : text.slice(0, percent)).split(":");
	if (parts.length < 3) return false;
	const tail = parts.at(-1) ?? "";
	if (tail.includes(".")) {
		if (!isIpv4(tail)) return false;
		parts.splice(-1, 1, "0", "0");
	}
	if (parts.length > 9) return false;
	const skips = parts.slice(1, -1).flatMap((part, i) => (part === "" ? [i + 1] : []));
	if (skips.length > 1) return false;
	const [skip] = skips;
	if (skip === undefined) {
		if (parts.length !== 8 || parts[0] === "" || parts.at(-1) === "") return false;
	} else {
		const high = parts[0] === "" ? skip - 1 : skip;
		const low = parts.at(-1) === "" ? parts.length - skip - 2 : parts.length - skip - 1;
		if ((parts[0] === "" && high !== 0) || (parts.at(-1) === "" && low !== 0)) return false;
		if (high + low > 7) return false;
	}
	return parts.every((part) => part === "" || /^[0-9A-Fa-f]{1,4}$/.test(part));
}

/** A webhook's URL cut to what tells two apart, its scheme, host and port (`_redact_url`): the path, query and userinfo carry its secret. */
export function redactWebhookUrl(url: string): string {
	const split = splitUrl(url);
	if (split === null) return "<redacted>";
	const { scheme, hostname, port } = split;
	if (port !== null && (!/^[0-9]+$/.test(port) || Number(port) > 65_535)) return "<redacted>";
	if (scheme === "" || hostname === null) return "<redacted>";
	return port === null ? `${scheme}://${hostname}` : `${scheme}://${hostname}:${Number(port)}`;
}

const WEBHOOK_HEADERS = { "Content-Type": "application/json", "X-PostHog-Webhook-Version": "1" };
const HOG_FUNCTION_NAME_MAX_LENGTH = 400;

const FIRE_RESOLVE_DATA = {
	alert_id: "{event.properties.alert_id}",
	alert_name: "{event.properties.alert_name}",
	result_count: "{event.properties.result_count}",
	threshold_count: "{event.properties.threshold_count}",
	threshold_operator: "{event.properties.threshold_operator}",
	window_minutes: "{event.properties.window_minutes}",
	service_names: "{event.properties.service_names}",
	severity_levels: "{event.properties.severity_levels}",
	logs_url: "{project.url}/logs?{event.properties.logs_url_params}",
	alert_url: "{project.url}/logs/alerts/{event.properties.alert_id}",
};

const FAILURE_DATA = {
	alert_id: "{event.properties.alert_id}",
	alert_name: "{event.properties.alert_name}",
	consecutive_failures: "{event.properties.consecutive_failures}",
	service_names: "{event.properties.service_names}",
	severity_levels: "{event.properties.severity_levels}",
	alert_url: "{project.url}/logs/alerts/{event.properties.alert_id}",
};

/** Each kind's event, the words its function's name uses, and its webhook's body (`EVENT_KIND_CONFIG`). */
const WEBHOOK_KINDS = [
	[LOGS_ALERT_FIRING, "firing", "logs_alert.firing", FIRE_RESOLVE_DATA],
	[LOGS_ALERT_RESOLVED, "resolved", "logs_alert.resolved", FIRE_RESOLVE_DATA],
	[
		LOGS_ALERT_AUTO_DISABLED,
		"auto-disabled",
		"logs_alert.auto_disabled",
		{ ...FAILURE_DATA, last_error_message: "{event.properties.last_error_message}" },
	],
	[
		LOGS_ALERT_ERRORED,
		"errored",
		"logs_alert.errored",
		{ ...FAILURE_DATA, error_message: "{event.properties.error_message}" },
	],
] as const;

/** A function's name, at most 400 characters, as Python counts them (`clip_hog_function_name`). */
function clipName(name: string): string {
	const characters = Array.from(name);
	if (characters.length <= HOG_FUNCTION_NAME_MAX_LENGTH) return name;
	return `${characters.slice(0, HOG_FUNCTION_NAME_MAX_LENGTH - 1).join("")}…`;
}

/**
 * A webhook destination's four `internal_destination` functions, one a kind
 * — firing, resolved, broken, errored — each taking its event for this
 * alert alone (`build_alert_destination_config` with `WebhookDestination`).
 */
export function logsAlertWebhookFunctions(
	alert: { id: string; name: string },
	webhookUrl: string,
): Array<{
	type: "internal_destination";
	enabled: true;
	name: string;
	description: string;
	template_id: "template-webhook";
	filters: Record<string, unknown>;
	inputs: Record<string, { value: unknown }>;
}> {
	const hostname = splitUrl(webhookUrl)?.hostname ?? "destination";
	return WEBHOOK_KINDS.map(([event, display, type, data]) => ({
		type: "internal_destination",
		enabled: true,
		filters: {
			source: "internal-events",
			events: [{ id: event, type: "events" }],
			properties: [{ key: "alert_id", value: alert.id, operator: "exact", type: "event" }],
		},
		name: clipName(`Logs alert — ${alert.name} (${display}) → Webhook ${hostname}`),
		description: `Sends ${display} notifications for logs alert "${alert.name}".`,
		template_id: "template-webhook",
		inputs: {
			body: {
				value: {
					id: "{event.uuid}",
					type,
					timestamp: "{event.properties.triggered_at}",
					data: { ...data },
				},
			},
			url: { value: webhookUrl },
			headers: { value: { ...WEBHOOK_HEADERS } },
		},
	}));
}

/** The destinations logs alerts take, their names as a person reads them, and what each requires. */
const LOGS_DESTINATION_TYPES = [
	["slack", "Slack", ["slack_workspace_id", "slack_channel_id"]],
	["webhook", "Webhook", ["webhook_url"]],
	["teams", "Microsoft Teams", ["webhook_url"]],
] as const;

/** Python's truthiness of a JSON value. */
const truthy = (value: unknown): boolean => {
	if (value === undefined || value === null || value === false || value === 0 || value === "") {
		return false;
	}
	if (Array.isArray(value)) return value.length > 0;
	return typeof value !== "object" || Object.keys(value).length > 0;
};

/**
 * A destination's refusal (`validate_destination_data`), or null: a type logs
 * alerts take, and its required fields. A field, where one is to blame.
 */
export function validateLogsAlertDestination(
	data: Record<string, unknown>,
): { field: string | null; message: string } | null {
	const spec = LOGS_DESTINATION_TYPES.find(([type]) => type === data.type);
	if (spec === undefined) {
		const choices = LOGS_DESTINATION_TYPES.map(([type, label]) => `${label} (${type})`).join(", ");
		return { field: "type", message: `Choose a supported destination type: ${choices}.` };
	}
	const [, label, required] = spec;
	const missing = required.filter((field) => !truthy(data[field]));
	const [first] = missing;
	if (first === undefined) return null;
	if (missing.length === 1) {
		return { field: first, message: `${first} is required for ${label} destinations.` };
	}
	return { field: null, message: `${label} destinations require ${missing.join(" and ")}.` };
}
