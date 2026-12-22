/**
 * A recording's timeline as the panel beside the player lists it
 * (`timeline.ts`): what the API's `GET /v0/recordings/{id}/timeline` answers,
 * read without the page, so that it can be tested where there is none.
 *
 * Its entries are read loosely, by the names the API's other answers use:
 * a list under `timeline`, `entries`, `events` or `items`; each one's time as
 * `timestamp` (ISO 8601 or epoch ms) or `offset_ms` from the session's start;
 * its kind as `kind` or `type`; and what to say of it from its kind's own
 * fields (an exception's type and message, a request's status, a flag's
 * answer), else the first of `label`, `title`, `message`, `text`, `url`,
 * `href`, `selector`, `name`, `event`, `screen` and `tag`.
 * A failed request's `trace_id`, where the recording kept one, is kept too:
 * the panel links it to Cloudflare's traces.
 */

/** An entry as the panel lists it. */
export interface Entry {
	/** When, epoch ms. */
	at: number;
	kind: string;
	label: string;
	/** A request's W3C trace id, which Cloudflare's traces are found by. */
	traceId?: string;
	/** A page's address, where the entry is one. */
	url?: string;
	/** An exception's error tracking issue, which the app has a page for. */
	issueId?: string;
	/** It and its repeats, where it came more than once. */
	count?: number;
}

/** What the panel's filter sorts entries into. */
export type Group = "page" | "action" | "problem" | "event";

/**
 * Cloudflare's traces view, in the account the dashboard asks for: where the
 * API's `…/cloudflare` answer names none in the project's own.
 */
export const CLOUDFLARE_TRACES = "https://dash.cloudflare.com/?to=/:account/observability/traces";

const TRACE_ID = /^(?!0{32}$)[0-9a-f]{32}$/;

/** The traces view the API's `…/cloudflare` answer names, where it is the dashboard's; else the default. */
export function tracesUrlOf(answer: unknown): string {
	const traces = isObject(answer) ? answer.traces : undefined;
	return typeof traces === "string" && traces.startsWith("https://dash.cloudflare.com/")
		? traces
		: CLOUDFLARE_TRACES;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const LISTS = ["timeline", "entries", "events", "items"];
const LABELS = [
	"label",
	"title",
	"message",
	"text",
	"url",
	"href",
	"selector",
	"name",
	"event",
	"screen",
	"tag",
];

/** Kinds as the panel names them; any other by its own name. */
const KINDS: Readonly<Record<string, string>> = {
	page: "Page view",
	left: "Left",
	pageview: "Page view",
	$pageview: "Page view",
	page_view: "Page view",
	navigation: "Page view",
	click: "Click",
	$autocapture: "Click",
	rageclick: "Rage click",
	$rageclick: "Rage click",
	rage_click: "Rage click",
	dead_click: "Dead click",
	submit: "Form sent",
	change: "Field changed",
	flag: "Flag",
	event: "Event",
	error: "Error",
	exception: "Error",
	$exception: "Error",
	console: "Console error",
	console_error: "Console error",
	console_warning: "Console warning",
	request: "Failed request",
	failed_request: "Failed request",
	network: "Failed request",
};

/** A kind's name for people. */
export const kindName = (kind: string): string =>
	KINDS[kind] ?? (kind.replace(/^\$/, "").replaceAll("_", " ") || "Event");

const GROUPS: Readonly<Record<string, Group>> = {
	"Page view": "page",
	Left: "page",
	Click: "action",
	"Rage click": "problem",
	"Dead click": "problem",
	"Form sent": "action",
	"Field changed": "action",
	Error: "problem",
	"Console error": "problem",
	"Console warning": "problem",
	"Failed request": "problem",
};

/** Which of the panel's filters an entry is under: the site's own events and flags where no other. */
export const groupOf = (kind: string): Group => GROUPS[kindName(kind)] ?? "event";

function timeOf(item: Record<string, unknown>, start: number): number | null {
	const stamp = item.timestamp ?? item.at ?? item.time;
	if (typeof stamp === "number" && Number.isFinite(stamp)) return stamp;
	if (typeof stamp === "string") {
		const parsed = Date.parse(stamp);
		if (!Number.isNaN(parsed)) return parsed;
	}
	const offset = item.offset_ms ?? item.offset;
	return typeof offset === "number" && Number.isFinite(offset) ? start + offset : null;
}

const words = (...parts: unknown[]) =>
	parts
		.filter((part) => (typeof part === "string" && part !== "") || typeof part === "number")
		.join(" ");

function labelOf(item: Record<string, unknown>): string {
	if (item.kind === "exception" && typeof item.type === "string" && item.type !== "")
		return typeof item.message === "string" && item.message !== ""
			? `${item.type}: ${item.message}`
			: item.type;
	if (item.kind === "network") {
		// A request with no answer has the status 0, which says nothing to a person.
		const status = item.status === 0 ? "no answer" : item.status;
		return words(item.method, status, item.url);
	}
	if (item.kind === "flag" && typeof item.flag === "string")
		return item.value === undefined ? item.flag : `${item.flag}: ${String(item.value)}`;
	for (const key of LABELS) {
		const value = item[key];
		if (typeof value === "string" && value.trim() !== "") return value.trim();
	}
	return "";
}

/** The answer's entries, in time order: any it cannot place in time is left out. */
export function entriesOf(answer: unknown, start: number): Entry[] {
	const list = Array.isArray(answer)
		? answer
		: isObject(answer)
			? LISTS.map((key) => answer[key]).find(Array.isArray)
			: undefined;
	if (!list) return [];
	const entries: Entry[] = [];
	for (const item of list) {
		if (!isObject(item)) continue;
		const at = timeOf(item, start);
		if (at === null) continue;
		const said = item.kind ?? item.type ?? item.event;
		const kind = said === "console" && item.level === "warn" ? "console_warning" : said;
		const trace = typeof item.trace_id === "string" ? item.trace_id.toLowerCase() : "";
		entries.push({
			at,
			kind: typeof kind === "string" ? kind : "",
			label: labelOf(item),
			...(TRACE_ID.test(trace) ? { traceId: trace } : {}),
			...(kind === "page" && typeof item.url === "string" ? { url: item.url } : {}),
			...(typeof item.issue_id === "string" && item.issue_id !== ""
				? { issueId: item.issue_id }
				: {}),
			...(typeof item.count === "number" && item.count > 1 ? { count: item.count } : {}),
		});
	}
	return entries.sort((a, b) => a.at - b.at);
}

/** `m:ss`, or `h:mm:ss` from an hour. */
export function clock(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const s = String(seconds % 60).padStart(2, "0");
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}:${s}`;
	return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${s}`;
}
