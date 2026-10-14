/**
 * A span that failed, as `$ai_is_error`, `$ai_error` and `$ai_http_status`.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: rust/capture/src/otel/error_status.rs.
 * `$ai_error` is as PostHog PR #104841 has it, at its head
 * a8cd6edcadc3792704064dc0825a4474cceddb86: the PR is open, so this is ahead
 * of its merge, as the project keeps to PostHog's latest.
 *
 * One difference from the Rust, forced by JavaScript numbers: PostHog reads a
 * status from an integer attribute and not from a float one, and once
 * converted the two cannot be told apart, so a float status of 429.0 counts
 * here where PostHog would skip it. Real instrumentations record integers.
 */

import { attributesToMap } from "./attributes.ts";
import { type Span, STATUS_CODE_ERROR, type TimedEvent } from "./model.ts";

/** Where an error's type and message may be, in the order they are looked for. */
const ERROR_MESSAGE_KEYS = [
	["exception.type", "exception.message"],
	["error.type", "error.message"],
] as const;

/** `$ai_error` when nothing names the error: it says how to name one. */
const MISSING_ERROR_MESSAGE =
	"Span reported an error without a message. Record an exception event, or set exception.message on the span.";

const HTTP_STATUS_KEYS = [
	"$ai_http_status",
	"http.response.status_code",
	"http.status_code",
	"http.status",
	"status_code",
	"error.status_code",
	"exception.status_code",
];

function isHttpStatus(status: number): boolean {
	return Number.isInteger(status) && status >= 100 && status <= 599;
}

function httpStatusFromValue(value: unknown): number | null {
	if (typeof value === "number")
		return Number.isSafeInteger(value) && isHttpStatus(value) ? value : null;
	if (typeof value === "string" && /^[+-]?\d+$/.test(value)) {
		const status = Number(value);
		return isHttpStatus(status) ? status : null;
	}
	return null;
}

function httpStatusFromAttrs(attrs: Record<string, unknown>): number | null {
	for (const key of HTTP_STATUS_KEYS) {
		const status = httpStatusFromValue(attrs[key]);
		if (status !== null) return status;
	}
	return null;
}

function isWordChar(char: string | undefined): boolean {
	return char !== undefined && /^[A-Za-z0-9_]$/.test(char);
}

/** ASCII-only lowercasing, so indices into the result stay indices into the input. */
function asciiLower(text: string): string {
	return text.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

function hasMarkerBoundaries(text: string, index: number, marker: string): boolean {
	const before = index === 0 || !isWordChar(text[index - 1]);
	const after = !isWordChar(text[index + marker.length]);
	return before && after;
}

function stripWordPrefix(text: string, prefix: string): string | null {
	const trimmed = text.trimStart();
	const lower = asciiLower(trimmed);
	if (lower.startsWith(prefix) && hasMarkerBoundaries(lower, 0, prefix)) {
		return trimmed.slice(prefix.length);
	}
	return null;
}

function httpStatusAtStart(text: string): number | null {
	const trimmed = text.trimStart();
	if (!/^[0-9]{3}/.test(trimmed)) return null;
	if (isWordChar(trimmed[3])) return null;
	const status = Number(trimmed.slice(0, 3));
	return isHttpStatus(status) ? status : null;
}

function httpStatusAfterSeparator(text: string, allowBareNumber: boolean): number | null {
	const trimmed = text.trimStart();
	if (trimmed.startsWith("://")) return null;
	if (trimmed.startsWith(":") || trimmed.startsWith("="))
		return httpStatusAtStart(trimmed.slice(1));
	return allowBareNumber ? httpStatusAtStart(trimmed) : null;
}

function httpStatusAfterStatusMarker(text: string): number | null {
	const afterCode = stripWordPrefix(text, "code");
	if (afterCode !== null) return httpStatusAfterSeparator(afterCode, true);
	return httpStatusAfterSeparator(text, false);
}

function httpStatusAfterHttpMarker(text: string): number | null {
	const afterStatus = stripWordPrefix(text, "status");
	if (afterStatus !== null) return httpStatusAfterStatusMarker(afterStatus);
	return httpStatusAfterSeparator(text, true);
}

function findStatusAfterMarker(
	text: string,
	lower: string,
	marker: string,
	parser: (text: string) => number | null,
): number | null {
	let offset = 0;
	for (;;) {
		const index = lower.indexOf(marker, offset);
		if (index === -1) return null;
		const markerEnd = index + marker.length;
		if (hasMarkerBoundaries(lower, index, marker)) {
			const status = parser(text.slice(markerEnd));
			if (status !== null) return status;
		}
		offset = markerEnd;
	}
}

/** An HTTP status named in an error message, when one is named unambiguously. */
export function httpStatusFromText(text: string): number | null {
	const lower = asciiLower(text);
	return (
		findStatusAfterMarker(text, lower, "status_code", (rest) =>
			httpStatusAfterSeparator(rest, true),
		) ??
		findStatusAfterMarker(text, lower, "status code", (rest) =>
			httpStatusAfterSeparator(rest, true),
		) ??
		findStatusAfterMarker(text, lower, "status", httpStatusAfterStatusMarker) ??
		findStatusAfterMarker(text, lower, "http", httpStatusAfterHttpMarker)
	);
}

function httpStatusFromErrorAttrs(attrs: Record<string, unknown>): number | null {
	for (const key of ["exception.message", "error.message"]) {
		const value = attrs[key];
		if (typeof value !== "string") continue;
		const status = httpStatusFromText(value);
		if (status !== null) return status;
	}
	return null;
}

function latestExceptionEvent(span: Span): TimedEvent | null {
	for (let i = span.events.length - 1; i >= 0; i--) {
		const event = span.events[i] as TimedEvent;
		if (
			event.name === "exception" ||
			event.attributes.some((kv) => kv.key === "exception.message" || kv.key === "exception.type")
		) {
			return event;
		}
	}
	return null;
}

/** `type: message`, or whichever of the two is there, from the first pair that has either. */
function errorMessageFromAttrs(attrs: Record<string, unknown>): string | null {
	for (const [typeKey, messageKey] of ERROR_MESSAGE_KEYS) {
		const errorType = nonEmptyString(attrs[typeKey]);
		const message = nonEmptyString(attrs[messageKey]);
		if (errorType && message) return `${errorType}: ${message}`;
		if (message) return message;
		if (errorType) return errorType;
	}
	return null;
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

export function applyErrorStatusProperties(span: Span, properties: Record<string, unknown>): void {
	if (span.status === null || span.status.code !== STATUS_CODE_ERROR) return;
	const status = span.status;

	properties.$ai_is_error = true;

	// The newest exception event, then the span's own attributes — never the
	// resource's, which `properties` holds too and which may describe some
	// other failure — then the status message.
	if (!Object.hasOwn(properties, "$ai_error")) {
		const exception = latestExceptionEvent(span);
		properties.$ai_error =
			(exception ? errorMessageFromAttrs(attributesToMap(exception.attributes)) : null) ??
			errorMessageFromAttrs(attributesToMap(span.attributes)) ??
			(status.message !== "" ? status.message : null) ??
			MISSING_ERROR_MESSAGE;
	}

	if (!Object.hasOwn(properties, "$ai_http_status")) {
		const exception = latestExceptionEvent(span);
		let eventStatus: number | null = null;
		if (exception) {
			const attrs = attributesToMap(exception.attributes);
			eventStatus = httpStatusFromAttrs(attrs) ?? httpStatusFromErrorAttrs(attrs);
		}
		properties.$ai_http_status =
			eventStatus ?? httpStatusFromAttrs(properties) ?? httpStatusFromText(status.message) ?? 500;
	}
}
