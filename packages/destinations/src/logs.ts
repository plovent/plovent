/**
 * A function's logs, as PostHog writes them (`nodejs/src/cdp/utils.ts` at
 * `6e7cc9f`): arguments joined with `, `, every configured secret masked as
 * `***REDACTED***`, and cut at 10,000 characters.
 */

import type { InputSchema, Inputs, LogEntry, LogLevel } from "./types.ts";

export const MAX_LOG_LENGTH = 10_000;
const TRUNCATION_SUFFIX = "... (truncated)";
const REDACTED = "***REDACTED***";

/** Keys whose value is a credential however it was built, e.g. a derived Basic `Authorization`. */
const LOGGED_CREDENTIAL_KEY =
	/authorization|cookie|token|secret|password|passcode|credential|api[-_]?key|private[-_]?key|signing[-_]?key/i;

/** Header names that carry a credential, in a free-form dictionary input. */
const CREDENTIAL_HEADER_NAMES =
	/^(authorization|proxy-authorization|cookie|x-api-key|api-?key|x-auth-token|auth-?token|access-?token|x-auth|token|secret|x-secret)$/i;

/** Lone surrogates as U+FFFD, as a round trip through UTF-8 leaves them. */
function wellFormed(text: string): string {
	return new TextDecoder().decode(new TextEncoder().encode(text));
}

/**
 * Every value a function was configured with that must not be shown: its
 * secret inputs, inputs named like a credential, and credential headers in a
 * dictionary input (`getSensitiveValues`).
 */
export function sensitiveValues(
	schema: readonly InputSchema[],
	inputs: Record<string, unknown>,
): string[] {
	const values: string[] = [];
	const collectStrings = (value: unknown, depth = 0): void => {
		if (!value || typeof value !== "object" || depth > 10) return;
		for (const nested of Object.values(value)) {
			if (typeof nested === "string") values.push(nested);
			else collectStrings(nested, depth + 1);
		}
	};
	const collectCredentialHeaders = (value: unknown): void => {
		if (!value || typeof value !== "object") return;
		for (const [key, nested] of Object.entries(value)) {
			if (typeof nested !== "string" || !CREDENTIAL_HEADER_NAMES.test(key.trim())) continue;
			values.push(nested);
			// Sent as "Bearer abc", usually quoted back as "abc".
			const withoutScheme = nested.replace(/^(bearer|basic|token)\s+/i, "");
			if (withoutScheme !== nested) values.push(withoutScheme);
		}
	};
	for (const item of schema) {
		if (item.type === "dictionary" && !item.secret) collectCredentialHeaders(inputs[item.key]);
		if (
			item.secret ||
			LOGGED_CREDENTIAL_KEY.test(item.key) ||
			item.type === "integration" ||
			item.type === "integration_multi" ||
			item.type === "push_subscription"
		) {
			const value = inputs[item.key];
			if (typeof value === "string") values.push(value);
			else if (item.type === "integration_multi" && Array.isArray(value)) {
				for (const integration of value) collectStrings(integration);
			} else if (
				(item.type === "dictionary" ||
					item.type === "integration" ||
					item.type === "push_subscription") &&
				typeof value === "object"
			) {
				collectStrings(value);
			}
		}
	}
	return values.filter((value) => value.trim() !== "");
}

/** The sensitive values in a function's configuration, before any template renders. */
export function configuredSensitiveValues(
	schema: readonly InputSchema[],
	inputs: Inputs,
	encryptedInputs: Inputs,
): string[] {
	const configured = Object.fromEntries(
		Object.entries({ ...inputs, ...encryptedInputs }).map(([key, input]) => [key, input?.value]),
	);
	return sensitiveValues(schema, configured);
}

/** Every sensitive value in `message`, raw or JSON-escaped, as `***REDACTED***`, in one pass. */
export function redactSensitiveValues(message: string, values?: readonly string[]): string {
	if (!message || typeof message !== "string" || !values?.length) return message;
	const variants = new Set<string>();
	for (const value of values) {
		if (typeof value !== "string" || !value) continue;
		variants.add(value);
		variants.add(JSON.stringify(value).slice(1, -1));
	}
	if (variants.size === 0) return message;
	const pattern = new RegExp(
		[...variants]
			.sort((a, b) => b.length - a.length)
			.map((variant) => variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join("|"),
		"g",
	);
	return message.replace(pattern, REDACTED);
}

/** Arguments as a log line: joined with `, `, masked, and cut where too long. */
export function sanitizeLogMessage(
	args: readonly unknown[],
	values?: readonly string[],
	maxLength = MAX_LOG_LENGTH,
): string {
	let message = redactSensitiveValues(
		args.map((arg) => (typeof arg !== "string" ? JSON.stringify(arg) : arg)).join(", "),
		values,
	);
	let truncateAt = maxLength;
	if (truncateAt > 0 && truncateAt < message.length + TRUNCATION_SUFFIX.length) {
		const at = message.charCodeAt(truncateAt);
		const before = message.charCodeAt(truncateAt - 1);
		// Never between the halves of a surrogate pair.
		if ((before & 0xfc00) === 0xd800 || (at & 0xfc00) === 0xdc00) {
			truncateAt--;
			if (truncateAt > 0 && (message.charCodeAt(truncateAt - 1) & 0xfc00) === 0xd800) truncateAt--;
		}
		message = wellFormed(message.slice(0, truncateAt) + TRUNCATION_SUFFIX);
	}
	return message;
}

/**
 * A log line as it may be kept: cut as `sanitizeLogMessage` cuts one, where
 * it is longer than any line that cut leaves. A line made without it — an
 * error's text, a filter's failure — is held to the same length, and one
 * already cut is left as it is.
 */
export function keptLogMessage(message: string): string {
	return message.length > MAX_LOG_LENGTH + TRUNCATION_SUFFIX.length
		? sanitizeLogMessage([message])
		: message;
}

/** Masks a caught error's message, keeping the error. */
export function redactError(error: unknown, values: readonly string[]): unknown {
	if (typeof error === "string") return redactSensitiveValues(error, values);
	if (error instanceof Error) {
		const message = redactSensitiveValues(error.message, values);
		try {
			error.message = message;
		} catch {
			return new Error(message);
		}
	}
	return error;
}

/**
 * A logged object's strings masked before it is encoded: a value that is
 * itself JSON, like a request body, is otherwise escaped again and no longer
 * matches the escaped secret. A credential-named key is masked whatever it holds.
 */
function serializeRedacted(arg: unknown, values: readonly string[]): unknown {
	if (typeof arg === "string") return arg;
	return JSON.stringify(arg, (key, value) => {
		if (typeof value !== "string") return value;
		return key && LOGGED_CREDENTIAL_KEY.test(key) ? REDACTED : redactSensitiveValues(value, values);
	});
}

/**
 * A `JSON.stringify` replacer masking what a credential-named key holds: a
 * header the code built from a secret, such as Basic authentication's
 * base64, which no configured value matches.
 */
export const credentialKeysMasked = (key: string, value: unknown): unknown =>
	key && typeof value === "string" && LOGGED_CREDENTIAL_KEY.test(key) ? REDACTED : value;

export type AddLog = (level: LogLevel, ...args: unknown[]) => void;

/** Logs to `logs`; with sensitive values, every argument masked (`createAddLogFunction`). */
export function addLogTo(
	logs: LogEntry[],
	now: () => number = Date.now,
	values?: readonly string[],
): AddLog {
	return (level, ...args) => {
		const logged = values ? args.map((arg) => serializeRedacted(arg, values)) : args;
		logs.push({ level, timestamp: now(), message: sanitizeLogMessage(logged, values) });
	};
}

/**
 * Logs ordered by time, equal times nudged a millisecond apart: PostHog's
 * log table keeps one row per time (`fixLogDeduplication`).
 */
export function orderedLogs<T extends { timestamp: number }>(logs: T[]): T[] {
	const sorted = [...logs].sort((a, b) => a.timestamp - b.timestamp);
	let previous = (sorted[0]?.timestamp ?? 0) - 1;
	return sorted.map((log) => {
		const timestamp = log.timestamp <= previous ? previous + 1 : log.timestamp;
		previous = timestamp;
		return { ...log, timestamp };
	});
}
