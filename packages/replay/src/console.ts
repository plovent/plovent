/**
 * The console lines a recording carries, `rrweb/console@1` plugin events,
 * counted by level as PostHog counts them for a project that captures them,
 * and each made the line PostHog stores for search: its level and its
 * strings (REPLAY.md §4).
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2:
 * `nodejs/src/ingestion/pipelines/sessionreplay/sessions/session-console-log-recorder.ts`,
 * and `sanitizeForUTF8` of `nodejs/src/common/utils/strings.ts`.
 */

import { EventType, type SnapshotEvent } from "./rrweb.ts";

export type ConsoleLevel = "info" | "warn" | "error";

const LEVELS: Readonly<Record<string, ConsoleLevel>> = {
	info: "info",
	count: "info",
	timeEnd: "info",
	warn: "warn",
	countReset: "warn",
	error: "error",
	assert: "error",
	// Really these should be info, but nobody should have to think about it.
	log: "info",
	trace: "info",
	dir: "info",
	dirxml: "info",
	group: "info",
	groupCollapsed: "info",
	debug: "info",
	timeLog: "info",
};

/** A console method's level: anything unknown, or not a string, is info. */
export function consoleLevel(level: unknown): ConsoleLevel {
	return (typeof level === "string" && Object.hasOwn(LEVELS, level) && LEVELS[level]) || "info";
}

/** A console plugin event's payload, `{level, trace, payload}`, or null for any other event. */
function consolePayloadOf(event: SnapshotEvent): { level?: unknown; payload?: unknown } | null {
	const data = event.data;
	if (event.type !== EventType.Plugin || data === null || typeof data !== "object") return null;
	const { plugin, payload } = data as { plugin?: unknown; payload?: unknown };
	if (plugin !== "rrweb/console@1") return null;
	return payload !== null && typeof payload === "object" ? payload : {};
}

/** The level of a console plugin event, or null for any other event. */
export function consoleLevelOf(event: SnapshotEvent): ConsoleLevel | null {
	const payload = consolePayloadOf(event);
	return payload === null ? null : consoleLevel(payload.level);
}

/** Each string PostHog keeps of a line is cut to this many UTF-16 units. */
const MAX_PART_LENGTH = 2999;

/** A surrogate without its other half. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Text as UTF-8 can hold it: each lone surrogate U+FFFD, as encoding it does. */
export function wellFormed(text: string): string {
	return text.replace(LONE_SURROGATE, "\uFFFD");
}

/**
 * A line's message, as PostHog makes it: the payload's strings, empty ones
 * left out, each cut to 2,999 units, joined by spaces. Nothing of a payload
 * that is not a list, as posthog-ios sends. posthog-js sends each argument as
 * its JSON, so a string keeps its quotes, as it does in PostHog.
 */
export function consoleMessage(payload: unknown): string {
	if (!Array.isArray(payload)) return "";
	return payload
		.filter((part): part is string => typeof part === "string" && part !== "")
		.map((part) => wellFormed(part.substring(0, MAX_PART_LENGTH)))
		.join(" ");
}

/** A console line, as PostHog stores one for search. */
export interface ConsoleLine {
	/** Epoch ms: the event's, skew corrected. */
	timestamp: number;
	level: ConsoleLevel;
	message: string;
}

/** The line a console plugin event is, or null for any other event. */
export function consoleLineOf(event: SnapshotEvent): ConsoleLine | null {
	const payload = consolePayloadOf(event);
	if (payload === null) return null;
	return {
		timestamp: event.timestamp,
		level: consoleLevel(payload.level),
		message: consoleMessage(payload.payload),
	};
}

/** Lines, each level and message once, where it first came: what PostHog stores of a request. */
export function distinctLines(lines: readonly ConsoleLine[]): ConsoleLine[] {
	const seen = new Set<string>();
	return lines.filter((line) => {
		const print = `${line.level}-${line.message}`;
		if (seen.has(print)) return false;
		seen.add(print);
		return true;
	});
}
