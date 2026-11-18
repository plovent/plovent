/**
 * What each ad platform's sender is (`meta.ts`, `google.ts`, `openai.ts`,
 * `microsoft.ts`): how it reads its destination's settings, builds one
 * event from a conversion by its own rules, makes a batch's request, and
 * reads what the platform answered. `deliver.ts` sends with them alike.
 */

import type { Fetcher } from "../fetch.ts";
import type { Conversion } from "./conversion.ts";

/** One event as the platform takes it, and the name it was sent under. */
export type Built =
	| { ok: true; event: Record<string, unknown>; name: string }
	| { ok: false; reason: string };

export interface PlatformRequest {
	url: string;
	headers: Record<string, string>;
	body: string;
}

/**
 * What the platform said of a batch:
 *
 * - `accepted`: taken, but for the events it named (`rejected`, by index in
 *   the batch); `resend` where it took fewer than it named no fault in, so
 *   the rest are sent once more (their dedupe keys make that safe).
 * - `invalid`: the batch refused for its events' content, the events it
 *   named, if any, by index, the rest to be sent again without them; where
 *   it named none, the batch is halved until the bad ones are alone.
 * - `retry`: nothing to read of the events: a credential or setting
 *   refused, a limit, an outage. The queue sends them again later, then
 *   its dead letters, so a fixed token delivers what waited.
 */
export type Verdict =
	| { kind: "accepted"; rejected: Map<number, string>; resend?: true; warnings: string[] }
	| { kind: "invalid"; rejected: Map<number, string>; detail: string }
	| { kind: "retry"; detail: string };

/** How `test_conversion` checks a destination: a true dry run, a visible test event, or Plovent's own validation. */
export type CheckKind = "validate_only" | "test_event" | "local";

/** A test send: Google's and OpenAI's validate-only flag, Meta's test event code. */
export interface TestMode {
	validateOnly?: true;
	testEventCode?: string;
}

export interface RequestDeps {
	fetch: Fetcher;
	now: () => number;
	test?: TestMode;
}

export interface Platform<Settings> {
	/** The template a destination is made from. */
	templateId: string;
	/** As logs and answers name it. */
	name: string;
	/** Events a request takes at most. */
	maxBatch: number;
	/** How old an event may be when sent, ms; one within an hour of it is sent alone. */
	maxAgeMs?: number;
	/** How far ahead of now an event's time may be, ms. */
	maxAheadMs?: number;
	/** What `test_conversion` runs here. */
	check: CheckKind;
	/**
	 * Whether the platform takes the visitor's consent to advertising with
	 * each event (Google's `consent`, Microsoft's `adStorageConsent`): where
	 * it does not, an event whose ad user data is denied is not sent at all.
	 */
	consentField: boolean;
	/** The destination's inputs read and checked; a string says what is wrong. */
	settings(inputs: Readonly<Record<string, unknown>>): Settings | string;
	build(conversion: Conversion, settings: Settings, now: number): Promise<Built>;
	/** A batch's request; `{retry}` where it cannot be made yet (a credential refused). */
	request(
		events: readonly Record<string, unknown>[],
		settings: Settings,
		deps: RequestDeps,
	): Promise<PlatformRequest | { retry: string }>;
	verdict(status: number | null, body: unknown, size: number, error: Error | null): Verdict;
}

/** A string setting, trimmed; undefined where unset or blank. */
export function setting(
	inputs: Readonly<Record<string, unknown>>,
	key: string,
): string | undefined {
	const value = inputs[key];
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

/** A dictionary setting's string values, by key. */
export function names(
	inputs: Readonly<Record<string, unknown>>,
	key: string,
): Record<string, string> {
	const value = inputs[key];
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
	return Object.fromEntries(
		Object.entries(value).flatMap(([from, to]) =>
			typeof to === "string" && to.trim() !== "" ? [[from, to.trim()]] : [],
		),
	);
}

/** A response's text as JSON where it is, else as it came. */
export function parsed(text: string | null): unknown {
	if (text === null || text === "") return null;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return text;
	}
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** Where an answer names nothing of the events: an outage, a limit, or a refused credential. */
export function transient(
	status: number | null,
	error: Error | null,
	name: string,
): Verdict | null {
	if (status === null)
		return { kind: "retry", detail: `${name} did not answer: ${error?.message ?? "no response"}` };
	if (status === 408 || status === 429 || status >= 500)
		return { kind: "retry", detail: `${name} answered ${status}: sent again later` };
	return null;
}

/** Indexes a refusal names as `events[3]` or `data[3]`, anywhere in its text. */
export function indexesIn(text: string, field: string, size: number): number[] {
	const found = new Set<number>();
	for (const match of text.matchAll(new RegExp(`${field}\\[(\\d+)\\]`, "g"))) {
		const index = Number(match[1]);
		if (index < size) found.add(index);
	}
	return [...found];
}
