/**
 * Conversions from a server (API.md §5.61, the internal plan's F6):
 * `POST /v0/conversions`, an order, a signed contract or a CRM's closed deal,
 * with its revenue, sent by the customer's own server, landing as an event
 * every experiment, the global holdout and findings count.
 *
 * PostHog-compatible capture stays as it was: its project token is public,
 * on every page, so it can't vouch for revenue. Here the credential is an API
 * token holding `conversion:write` by name (the `conversions` template), and,
 * where the project asks, a Standard Webhooks signature too.
 *
 * - **Signed**, where sent or required: `webhook-id`, `webhook-timestamp`
 *   and `webhook-signature` (Standard Webhooks 1.0.0, `v1,` HMAC-SHA256 over
 *   `id.timestamp.body` under a `whsec_` secret), the timestamp within
 *   `SIGNATURE_TOLERANCE_S` of now, as Stripe's libraries default. The
 *   timestamp is when the request was sent, never when the conversion
 *   happened, so a backfill of last month's orders is signed today.
 * - **Deduplicated per project for a week**: each conversion is known by
 *   its event name and `event_id`, as Meta's Conversions API pairs them, and
 *   the same one sent again within `CONVERSION_KEEP_MS` is `duplicate`,
 *   whichever request or identity it comes with (`ConversionsDO`). Its event's
 *   uuid is derived from the same key, so capture's own deduplicator agrees.
 * - **Its own time**: `timestamp`, when it happened, may be any time past
 *   and up to a day ahead, as capture clamps; never the signature's.
 * - **Batches, each answered**: `accepted`, `duplicate`, `rejected` with its
 *   reason, or `retry` (another request is storing the same one, or ingest
 *   did not take it); 503 where any is `retry`, so a sender that only reads
 *   the status sends the batch again, and what it took is then `duplicate`.
 * - **Identity, in order**: `distinct_id`; else `plovent_id`, the browser's
 *   own id passed through a form's hidden field; else `email_sha256`, the
 *   hex SHA-256 of the trimmed, lower-cased email, matched against the emails
 *   the project's identified people set, where the project turned matching
 *   on. None given, or none matched, is `rejected`: never a new visitor of its
 *   own.
 * - **Never a person's properties**: `$set`, `$set_once` and `$unset` are
 *   refused, and every conversion is sent `$process_person_profile: false`,
 *   so it makes and changes no person. The plan's open question, decided: a
 *   server key that could set them could rename anyone the site knows, and
 *   identify does that already, from the site.
 */

import type { SecretBox } from "@plovent/secrets";
import { COOKIELESS_SENTINEL } from "@plovent/wire-posthog";
import * as v from "valibot";
import { ApiError, conflict, invalid, json, notConfigured, tooLarge } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { rawBody } from "./webhooks.ts";

/** The most conversions one request carries. */
export const MAX_CONVERSIONS = 100;

/** The most bytes one request's body carries. */
export const MAX_CONVERSIONS_BYTES = 512 * 1024;

/** How far a signature's timestamp may be from now, either way: Stripe's libraries' default. */
export const SIGNATURE_TOLERANCE_S = 300;

/** How long a conversion taken is a duplicate when sent again: a week. */
export const CONVERSION_KEEP_MS = 7 * 24 * 3_600_000;

/** How far ahead a conversion's time may be: capture's own clamp (`@plovent/wire-posthog`'s clock). */
export const FUTURE_MS = 23 * 3_600_000;

/** The event a conversion is stored as unless it names its own. */
export const CONVERSION_EVENT = "$conversion";

/** How long a rotated-out signing secret still verifies unless said, and the most it may. */
export const DEFAULT_PREVIOUS_HOURS = 24;
export const MAX_PREVIOUS_HOURS = 7 * 24;

/** The `$lib` a conversion is stored with. */
export const CONVERSIONS_LIB = "plovent-conversions";

/** Properties a conversion may not carry: a person's, an identity's, and those Plovent sets. */
const RESERVED = new Set([
	"$set",
	"$set_once",
	"$unset",
	"$process_person_profile",
	"$anon_distinct_id",
	"$device_id",
	"$groups",
	"$group_set",
	"$cookieless_mode",
	"$ignore_sent_at",
	"$lib",
	"$lib_version",
	"distinct_id",
	"token",
	"revenue",
	"currency",
]);

/** What a conversion's verdict was, by its key's object (`ConversionsDO`). */
export type ConversionVerdict = "new" | "copy" | "busy";

/** A wire event as ingest takes it: what a server SDK would send. */
export interface ConversionWire {
	event: string;
	uuid: string;
	distinct_id: string;
	timestamp: string;
	properties: Record<string, unknown>;
}

/** What the deployment gives the conversions routes (`apps/edge-self`): the objects, ingest and keys. */
export interface ConversionsDeps {
	claim(
		project: string,
		keys: readonly string[],
	): Promise<{
		verdicts: ConversionVerdict[];
		/** Those ingest took, by index, kept a week; the rest let go. */
		settle(taken: ReadonlySet<number>): Promise<void>;
	}>;
	match(project: string, keys: readonly string[]): Promise<(string | null)[]>;
	/** The project's email match key for an email's SHA-256; null where the deployment holds no key. */
	emailKey: ((project: string, sha256: string) => Promise<string>) | null;
	readSettings(project: string): Promise<string | null>;
	writeSettings(project: string, body: string, expected: string | null): Promise<boolean>;
	/** What seals the signing secrets; null where the deployment holds no key. */
	box: SecretBox | null;
	/** Stores the events as capture would, each answered by its uuid; over the day's quota, said. */
	ingest(
		project: { id: string; token: string },
		events: readonly ConversionWire[],
	): Promise<{ over_limit: boolean; outcomes: ReadonlyMap<string, string> }>;
}

/** What one request is answered with. */
export interface ConversionsAsked {
	deps: ConversionsDeps | undefined;
	project: { id: string; token: string };
	now: number;
	random?: (bytes: number) => Uint8Array;
}

/** A signing secret as kept: sealed, and when it stops verifying. */
interface KeptSecret {
	id: string;
	sealed: string;
	created_at: number;
	expires_at: number | null;
}

interface Settings {
	email_match: boolean;
	signatures: "optional" | "required";
	secrets: KeptSecret[];
}

const DEFAULTS: Settings = { email_match: false, signatures: "optional", secrets: [] };

function settingsOf(body: string | null): Settings {
	if (body === null) return { ...DEFAULTS, secrets: [] };
	try {
		const read = JSON.parse(body) as Partial<Settings>;
		return {
			email_match: read.email_match === true,
			signatures: read.signatures === "required" ? "required" : "optional",
			secrets: Array.isArray(read.secrets) ? read.secrets : [],
		};
	} catch {
		return { ...DEFAULTS, secrets: [] };
	}
}

function depsOf(asked: ConversionsAsked): ConversionsDeps {
	if (!asked.deps) {
		throw notConfigured(
			"conversions need the CONVERSIONS Durable Object, which this deployment has not bound",
		);
	}
	return asked.deps;
}

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer | Uint8Array): string {
	return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function fromBase64(text: string): Uint8Array | null {
	try {
		return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
	} catch {
		return null;
	}
}

/**
 * A conversion's key: the hex SHA-256 of its project, event name and
 * `event_id`. What it is deduplicated by, and what its uuid is made from.
 */
export async function conversionKey(
	project: string,
	event: string,
	eventId: string,
): Promise<string> {
	return hex(
		await crypto.subtle.digest("SHA-256", encoder.encode(`${project}\0${event}\0${eventId}`)),
	);
}

/**
 * The uuid a conversion is stored with: RFC 9562's version 8 (custom), its
 * bits the key's, so the same conversion is always the same event.
 */
export function conversionUuid(key: string): string {
	const digits = key.slice(0, 32).split("");
	digits[12] = "8";
	digits[16] = ((Number.parseInt(digits[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
	const h = digits.join("");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// --- Signatures ---------------------------------------------------------------------------

/** The headers Standard Webhooks signs with. */
export const SIGNATURE_HEADERS = ["webhook-id", "webhook-timestamp", "webhook-signature"] as const;

const signatureRefused = (code: string, detail: string) =>
	new ApiError(
		401,
		{ type: "authentication_error", code, detail },
		{ "www-authenticate": 'Bearer realm="plovent"' },
	);

async function hmacKey(secret: string): Promise<CryptoKey | null> {
	const raw = secret.startsWith("whsec_") ? fromBase64(secret.slice("whsec_".length)) : null;
	if (!raw || raw.length < 24 || raw.length > 64) return null;
	return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [
		"sign",
		"verify",
	]);
}

/** A Standard Webhooks `v1` signature of a body, base64: how a sender signs one. */
export async function signConversions(
	secret: string,
	id: string,
	timestamp: number,
	body: string | Uint8Array,
): Promise<string> {
	const key = await hmacKey(secret);
	if (!key) throw new Error("not a `whsec_` secret of 24 to 64 bytes");
	const text = typeof body === "string" ? body : new TextDecoder().decode(body);
	return base64(
		new Uint8Array(
			await crypto.subtle.sign("HMAC", key, encoder.encode(`${id}.${timestamp}.${text}`)),
		),
	);
}

/**
 * The request's signature checked against the project's live secrets: none
 * sent passes where the project does not require one; one sent is checked
 * whatever the project says, so a wrong one is never taken unsigned.
 * Each candidate is checked with `crypto.subtle.verify`, which compares in
 * constant time.
 */
async function checkSignature(
	request: Request,
	raw: Uint8Array,
	settings: Settings,
	opened: () => Promise<readonly string[]>,
	now: number,
): Promise<"signed" | "unsigned"> {
	const id = request.headers.get("webhook-id");
	const timestamp = request.headers.get("webhook-timestamp");
	const signature = request.headers.get("webhook-signature");
	if (id === null && timestamp === null && signature === null) {
		if (settings.signatures === "required") {
			throw signatureRefused(
				"signature_required",
				"this project requires conversions signed with Standard Webhooks headers: `webhook-id`, `webhook-timestamp` and `webhook-signature`",
			);
		}
		return "unsigned";
	}
	if (id === null || timestamp === null || signature === null || id === "" || id.includes(".")) {
		throw signatureRefused(
			"signature_invalid",
			"a signature needs all three of `webhook-id` (without a `.`), `webhook-timestamp` and `webhook-signature`",
		);
	}
	if (!/^\d{1,12}$/.test(timestamp)) {
		throw signatureRefused("signature_invalid", "`webhook-timestamp` is whole seconds since 1970");
	}
	const sentS = Number(timestamp);
	if (Math.abs(now / 1000 - sentS) > SIGNATURE_TOLERANCE_S) {
		throw signatureRefused(
			"signature_expired",
			`\`webhook-timestamp\` is more than ${SIGNATURE_TOLERANCE_S} seconds from now: it is when the request was sent, not when the conversion happened, which is each conversion's \`timestamp\``,
		);
	}
	// Opened only for a request that is signed: one the box cannot open fails no other.
	const secrets = await opened();
	if (secrets.length === 0) {
		throw signatureRefused(
			"signature_unverifiable",
			"this project has no signing secret to check a signature with: make one with `POST /v0/conversions/signing_secrets`, or send none",
		);
	}
	const signed = new Uint8Array([...encoder.encode(`${id}.${timestamp}.`), ...raw]);
	const candidates = signature
		.split(" ")
		.filter((part) => part.startsWith("v1,"))
		.map((part) => fromBase64(part.slice(3)))
		.filter((bytes): bytes is Uint8Array => bytes !== null && bytes.length === 32);
	for (const secret of secrets) {
		const key = await hmacKey(secret);
		if (!key) continue;
		for (const candidate of candidates) {
			if (await crypto.subtle.verify("HMAC", key, candidate, signed)) return "signed";
		}
	}
	throw signatureRefused("signature_invalid", "no `v1` signature matches a live signing secret");
}

const boundTo = (project: string, id: string) => `conversions-signing:${project}:${id}`;

async function liveSecrets(
	deps: ConversionsDeps,
	project: string,
	settings: Settings,
	now: number,
): Promise<string[]> {
	const live = settings.secrets.filter((one) => one.expires_at === null || one.expires_at > now);
	if (live.length === 0 || !deps.box) return [];
	const box = deps.box;
	// Each on its own: one sealed under a key this deployment no longer holds is left out, said in
	// the log, and the others still check, rather than every request failing for it.
	const opened = await Promise.all(
		live.map(async (one) => {
			try {
				return (await box.open<{ secret: string }>(one.sealed, boundTo(project, one.id))).secret;
			} catch {
				console.error("a conversions signing secret could not be opened", project, one.id);
				return null;
			}
		}),
	);
	return opened.filter((secret): secret is string => secret !== null);
}

// --- One conversion -------------------------------------------------------------------------

export type ConversionStatus = "accepted" | "duplicate" | "rejected" | "retry";

export interface ConversionResult {
	index: number;
	event_id: string | null;
	status: ConversionStatus;
	reason?: string;
	detail?: string;
	uuid?: string;
	matched_by?: "distinct_id" | "plovent_id" | "email";
}

interface Candidate {
	index: number;
	event_id: string;
	event: string;
	timestamp: number;
	distinct_id: string | null;
	plovent_id: string | null;
	email_sha256: string | null;
	revenue: number | null;
	currency: string | null;
	source: string;
	properties: Record<string, unknown>;
}

class Refused extends Error {
	readonly reason: string;
	readonly detail: string;
	constructor(reason: string, detail: string) {
		super(detail);
		this.reason = reason;
		this.detail = detail;
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const FIELDS = new Set([
	"event_id",
	"event",
	"timestamp",
	"distinct_id",
	"plovent_id",
	"email_sha256",
	"revenue",
	"currency",
	"source",
	"properties",
]);

function idOf(value: unknown, field: string): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string" || value.trim() === "" || value.length > 200) {
		throw new Refused(`${field}_invalid`, `\`${field}\` is text of 1 to 200 characters`);
	}
	if (value === COOKIELESS_SENTINEL) {
		throw new Refused(
			"cookieless_id",
			`\`${field}\` is the cookieless placeholder every visitor before consent shares, not one visitor's: leave it out, or send the email's hash`,
		);
	}
	return value.trim();
}

function candidateOf(raw: unknown, index: number, now: number): Candidate {
	if (!isObject(raw)) throw new Refused("not_an_object", "each conversion is a JSON object");
	for (const key of Object.keys(raw)) {
		if (!FIELDS.has(key)) {
			throw new Refused(
				"unknown_field",
				`\`${key}\` is no field of a conversion: put what you want kept in \`properties\``,
			);
		}
	}
	const eventIdRaw = raw.event_id;
	const eventId =
		typeof eventIdRaw === "number" && Number.isSafeInteger(eventIdRaw)
			? String(eventIdRaw)
			: eventIdRaw;
	if (eventId === undefined || eventId === null) {
		throw new Refused(
			"event_id_missing",
			"every conversion needs an `event_id`, the same each time it is sent: an order's or a deal's id",
		);
	}
	if (typeof eventId !== "string" || eventId.trim() === "" || eventId.length > 200) {
		throw new Refused(
			"event_id_invalid",
			"`event_id` is text of 1 to 200 characters, or a whole number",
		);
	}
	const event = raw.event ?? CONVERSION_EVENT;
	if (
		typeof event !== "string" ||
		event.trim() === "" ||
		event.length > 200 ||
		(event.startsWith("$") && event !== CONVERSION_EVENT)
	) {
		throw new Refused(
			"event_invalid",
			`\`event\` is the conversion's name, 1 to 200 characters: \`${CONVERSION_EVENT}\` unless sent, and none other starting with \`$\``,
		);
	}
	let timestamp = now;
	if (raw.timestamp !== undefined && raw.timestamp !== null) {
		const at =
			typeof raw.timestamp === "number"
				? raw.timestamp
				: typeof raw.timestamp === "string" && /^\d{4}-\d{2}-\d{2}T/.test(raw.timestamp)
					? Date.parse(raw.timestamp)
					: Number.NaN;
		if (!Number.isFinite(at) || at < Date.UTC(2000, 0, 1)) {
			throw new Refused(
				"timestamp_invalid",
				"`timestamp` is when the conversion happened: an ISO 8601 time with its offset, or epoch milliseconds",
			);
		}
		if (at - now > FUTURE_MS) {
			throw new Refused("timestamp_in_future", "`timestamp` is more than a day ahead of now");
		}
		timestamp = at;
	}
	const distinctId = idOf(raw.distinct_id, "distinct_id");
	const ploventId = idOf(raw.plovent_id, "plovent_id");
	let emailSha256: string | null = null;
	if (raw.email_sha256 !== undefined && raw.email_sha256 !== null) {
		if (typeof raw.email_sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(raw.email_sha256)) {
			throw new Refused(
				"email_sha256_invalid",
				"`email_sha256` is the hex SHA-256 of the email trimmed and lower-cased, 64 characters: never the email itself",
			);
		}
		emailSha256 = raw.email_sha256.toLowerCase();
	}
	if (distinctId === null && ploventId === null && emailSha256 === null) {
		throw new Refused(
			"identity_missing",
			"a conversion names whose it is: `distinct_id`, `plovent_id` (the browser's id from a hidden form field) or `email_sha256`",
		);
	}
	let revenue: number | null = null;
	if (raw.revenue !== undefined && raw.revenue !== null) {
		if (typeof raw.revenue !== "number" || !Number.isFinite(raw.revenue)) {
			throw new Refused("revenue_invalid", "`revenue` is a number: negative for a refund");
		}
		revenue = raw.revenue;
	}
	let currency: string | null = null;
	if (raw.currency !== undefined && raw.currency !== null) {
		if (typeof raw.currency !== "string" || !/^[A-Za-z]{3}$/.test(raw.currency)) {
			throw new Refused("currency_invalid", "`currency` is an ISO 4217 code, three letters: `USD`");
		}
		currency = raw.currency.toUpperCase();
	}
	let source = "server";
	if (raw.source !== undefined && raw.source !== null) {
		if (typeof raw.source !== "string" || !/^[a-z0-9_.-]{1,64}$/i.test(raw.source)) {
			throw new Refused(
				"source_invalid",
				"`source` names what sent it, 1 to 64 letters, digits, `_`, `.` or `-`: `crm`, `stripe`",
			);
		}
		source = raw.source.toLowerCase();
	}
	const properties = raw.properties ?? {};
	if (!isObject(properties)) throw new Refused("properties_invalid", "`properties` is an object");
	for (const key of Object.keys(properties)) {
		if (key === "$set" || key === "$set_once" || key === "$unset") {
			throw new Refused(
				"person_properties_not_allowed",
				"a conversion sets no person's properties: set them where the person is identified, from the site or a server SDK's `identify`",
			);
		}
		if (RESERVED.has(key) || key.startsWith("$conversion_")) {
			throw new Refused(
				"reserved_property",
				`\`properties.${key}\` is Plovent's to set${key === "revenue" || key === "currency" ? `: send it as the conversion's own \`${key}\`` : ""}`,
			);
		}
	}
	return {
		index,
		event_id: eventId,
		event,
		timestamp,
		distinct_id: distinctId,
		plovent_id: ploventId,
		email_sha256: emailSha256,
		revenue,
		currency,
		source,
		properties,
	};
}

/** The conversions a body holds: a list, `{conversions: [...]}`, or one alone. */
function listOf(body: unknown): unknown[] {
	const list = Array.isArray(body)
		? body
		: isObject(body) && Array.isArray(body.conversions) && Object.keys(body).length === 1
			? body.conversions
			: isObject(body) && "event_id" in body
				? [body]
				: null;
	if (list === null) {
		throw invalid(
			"invalid_body",
			'the body is a conversion, a list of them, or `{"conversions": [...]}`',
		);
	}
	if (list.length === 0)
		throw invalid("invalid_body", "the body holds no conversion", "conversions");
	if (list.length > MAX_CONVERSIONS) {
		throw invalid(
			"too_many_conversions",
			`a request carries at most ${MAX_CONVERSIONS} conversions: split the rest into more`,
			"conversions",
		);
	}
	return list;
}

/** `POST /v0/conversions` (§5.61). */
export async function sendConversions(
	asked: ConversionsAsked,
	request: Request,
): Promise<Response> {
	const deps = depsOf(asked);
	const { now, project } = asked;
	const raw = await rawBody(request, MAX_CONVERSIONS_BYTES);
	if (raw === null) throw tooLarge(MAX_CONVERSIONS_BYTES);
	const settings = settingsOf(await deps.readSettings(project.id));
	const signed = await checkSignature(
		request,
		raw,
		settings,
		() => liveSecrets(deps, project.id, settings, now),
		now,
	);
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder().decode(raw)) as unknown;
	} catch {
		throw invalid("invalid_json", "the body is not JSON");
	}
	const list = listOf(body);

	const results: ConversionResult[] = [];
	const candidates: { candidate: Candidate; key: string }[] = [];
	const seen = new Set<string>();
	for (const [index, item] of list.entries()) {
		const eventId = isObject(item) && typeof item.event_id === "string" ? item.event_id : null;
		try {
			const candidate = candidateOf(item, index, now);
			const key = await conversionKey(project.id, candidate.event, candidate.event_id);
			if (seen.has(key)) {
				results[index] = {
					index,
					event_id: candidate.event_id,
					status: "duplicate",
					reason: "in_batch",
					uuid: conversionUuid(key),
				};
				continue;
			}
			seen.add(key);
			candidates.push({ candidate, key });
		} catch (error) {
			if (!(error instanceof Refused)) throw error;
			results[index] = {
				index,
				event_id: eventId,
				status: "rejected",
				reason: error.reason,
				detail: error.detail,
			};
		}
	}

	// Whose each is: its distinct id, its browser's id, else its email's match.
	const resolved: {
		candidate: Candidate;
		key: string;
		distinctId: string;
		by: ConversionResult["matched_by"];
	}[] = [];
	const byEmail: { candidate: Candidate; key: string }[] = [];
	for (const one of candidates) {
		const { candidate } = one;
		if (candidate.distinct_id !== null) {
			resolved.push({ ...one, distinctId: candidate.distinct_id, by: "distinct_id" });
		} else if (candidate.plovent_id !== null) {
			resolved.push({ ...one, distinctId: candidate.plovent_id, by: "plovent_id" });
		} else byEmail.push(one);
	}
	if (byEmail.length > 0) {
		const refuse = (reason: string, detail: string) => {
			for (const { candidate, key } of byEmail) {
				results[candidate.index] = {
					index: candidate.index,
					event_id: candidate.event_id,
					status: "rejected",
					reason,
					detail,
					uuid: conversionUuid(key),
				};
			}
		};
		if (!settings.email_match) {
			refuse(
				"email_match_off",
				'this project matches no emails: turn it on with `PATCH /v0/conversions/settings` `{"email_match": true}`, or send a `distinct_id` or `plovent_id`',
			);
		} else if (!deps.emailKey) {
			refuse(
				"email_match_unavailable",
				"matching emails needs the deployment's ENCRYPTION_KEY, which it has not set",
			);
		} else {
			const emailKey = deps.emailKey;
			const keys = await Promise.all(
				byEmail.map(({ candidate }) => emailKey(project.id, candidate.email_sha256 as string)),
			);
			const matched = await deps.match(project.id, keys);
			for (const [i, one] of byEmail.entries()) {
				const distinctId = matched[i];
				if (distinctId) {
					resolved.push({ ...one, distinctId, by: "email" });
					continue;
				}
				results[one.candidate.index] = {
					index: one.candidate.index,
					event_id: one.candidate.event_id,
					status: "rejected",
					reason: "no_match",
					detail:
						"no identified person of this project set this email since matching was on: send a `distinct_id` or `plovent_id`",
					uuid: conversionUuid(one.key),
				};
			}
		}
	}

	if (resolved.length > 0) {
		let claim: Awaited<ReturnType<ConversionsDeps["claim"]>>;
		try {
			claim = await deps.claim(
				project.id,
				resolved.map((one) => one.key),
			);
		} catch (error) {
			console.error("conversions not claimed", error instanceof Error ? error.message : "error");
			for (const one of resolved) {
				results[one.candidate.index] = {
					index: one.candidate.index,
					event_id: one.candidate.event_id,
					status: "retry",
					reason: "unavailable",
					uuid: conversionUuid(one.key),
				};
			}
			return answer(results, signed);
		}
		const fresh: { at: number; one: (typeof resolved)[number]; wire: ConversionWire }[] = [];
		for (const [at, one] of resolved.entries()) {
			const verdict = claim.verdicts[at];
			const base = {
				index: one.candidate.index,
				event_id: one.candidate.event_id,
				uuid: conversionUuid(one.key),
				matched_by: one.by,
			};
			if (verdict === "copy") results[one.candidate.index] = { ...base, status: "duplicate" };
			else if (verdict === "busy") {
				results[one.candidate.index] = {
					...base,
					status: "retry",
					reason: "in_flight",
					detail: "another request is storing this conversion now: send it again shortly",
				};
			} else fresh.push({ at, one, wire: wireOf(one.candidate, one.key, one.distinctId, one.by) });
		}
		const taken = new Set<number>();
		if (fresh.length > 0) {
			let ingested: Awaited<ReturnType<ConversionsDeps["ingest"]>> | null = null;
			try {
				ingested = await deps.ingest(
					project,
					fresh.map((one) => one.wire),
				);
			} catch (error) {
				console.error("conversions not ingested", error instanceof Error ? error.message : "error");
			}
			for (const { at, one, wire } of fresh) {
				const base = {
					index: one.candidate.index,
					event_id: one.candidate.event_id,
					uuid: wire.uuid,
					matched_by: one.by,
				};
				const outcome = ingested?.outcomes.get(wire.uuid);
				if (ingested === null || outcome === "unsent" || outcome === "too_many") {
					results[one.candidate.index] = { ...base, status: "retry", reason: "not_stored" };
				} else if (ingested.over_limit) {
					results[one.candidate.index] = {
						...base,
						status: "rejected",
						reason: "over_quota",
						detail: "the project is over its daily event quota: send it again tomorrow",
					};
				} else if (outcome === "too_big" || outcome === "dropped") {
					results[one.candidate.index] = {
						...base,
						status: "rejected",
						reason: outcome,
						detail:
							outcome === "too_big"
								? "the event is too big to store"
								: "ingest refused its distinct id: one PostHog refuses, such as `anonymous`",
					};
				} else {
					taken.add(at);
					results[one.candidate.index] = { ...base, status: "accepted" };
				}
			}
		}
		await claim.settle(taken);
	}
	return answer(results, signed);
}

function wireOf(
	candidate: Candidate,
	key: string,
	distinctId: string,
	by: ConversionResult["matched_by"],
): ConversionWire {
	return {
		event: candidate.event,
		uuid: conversionUuid(key),
		distinct_id: distinctId,
		timestamp: new Date(candidate.timestamp).toISOString(),
		properties: {
			...candidate.properties,
			...(candidate.revenue === null ? {} : { revenue: candidate.revenue }),
			...(candidate.currency === null ? {} : { currency: candidate.currency }),
			// Read as its person's alone where ingest is told it is a server's conversion
			// (`serverConversions`), so the person's email and first click ids go with it to the ad
			// platforms' destinations; personless for any other caller, never made or changed.
			$process_person_profile: false,
			$lib: CONVERSIONS_LIB,
			$conversion_event_id: candidate.event_id,
			$conversion_source: candidate.source,
			$conversion_matched_by: by,
			// The email's hash it named, as §5.63 sends it to Meta and OpenAI: this endpoint's to set.
			...(candidate.email_sha256 === null
				? {}
				: { $conversion_email_sha256: candidate.email_sha256 }),
		},
	};
}

function answer(results: readonly ConversionResult[], signed: "signed" | "unsigned"): Response {
	const count = (status: ConversionStatus) => results.filter((one) => one.status === status).length;
	const retry = count("retry");
	return json(
		{
			accepted: count("accepted"),
			duplicate: count("duplicate"),
			rejected: count("rejected"),
			retry,
			signed: signed === "signed",
			results,
		},
		retry > 0 ? 503 : 200,
		retry > 0 ? { "retry-after": "5" } : {},
	);
}

// --- Settings and signing secrets ---------------------------------------------------------

/** The settings as answered: never a secret. */
function settingsJson(settings: Settings, deps: ConversionsDeps, now: number) {
	return {
		email_match: settings.email_match,
		email_match_available: deps.emailKey !== null,
		signatures: settings.signatures,
		signing_secrets: settings.secrets
			.filter((one) => one.expires_at === null || one.expires_at > now)
			.map((one) => ({
				id: one.id,
				created_at: new Date(one.created_at).toISOString(),
				expires_at: one.expires_at === null ? null : new Date(one.expires_at).toISOString(),
			})),
		signing_available: deps.box !== null,
		tolerance_seconds: SIGNATURE_TOLERANCE_S,
		dedupe_days: CONVERSION_KEEP_MS / 86_400_000,
		max_batch: MAX_CONVERSIONS,
	};
}

/** `GET /v0/conversions/settings`. */
export async function conversionSettings(asked: ConversionsAsked) {
	const deps = depsOf(asked);
	return settingsJson(settingsOf(await deps.readSettings(asked.project.id)), deps, asked.now);
}

/** A settings change, kept against what was read, and read again where another got there first. */
async function changeKept(
	deps: ConversionsDeps,
	project: string,
	change: (settings: Settings) => Promise<Settings> | Settings,
): Promise<Settings> {
	for (let attempt = 0; attempt < 5; attempt++) {
		const read = await deps.readSettings(project);
		const next = await change(settingsOf(read));
		if (await deps.writeSettings(project, JSON.stringify(next), read)) return next;
	}
	throw conflict(
		"the conversions settings changed five times while this change was made: send it again",
	);
}

export const ConversionSettingsChange = v.strictObject({
	email_match: v.optional(
		v.pipe(
			v.boolean(),
			v.description(
				"Match a conversion's `email_sha256` against the emails identified people set (off unless turned on)",
			),
		),
	),
	signatures: v.optional(
		v.pipe(
			v.picklist(["optional", "required"]),
			v.description("`required`: a conversion unsigned is refused; `optional`: checked where sent"),
		),
	),
});

/** `PATCH /v0/conversions/settings`. */
export async function changeConversionSettings(asked: ConversionsAsked, body: unknown) {
	const deps = depsOf(asked);
	const parsed = v.safeParse(ConversionSettingsChange, body);
	if (!parsed.success) throw problemOf(parsed.issues, "conversions settings");
	const asks = parsed.output;
	if (asks.email_match === true && !deps.emailKey) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "email_match_unavailable",
			detail: "matching emails needs the deployment's ENCRYPTION_KEY, which it has not set",
			attr: "email_match",
		});
	}
	const kept = await changeKept(deps, asked.project.id, (settings) => {
		const live = settings.secrets.some(
			(one) => one.expires_at === null || one.expires_at > asked.now,
		);
		if (asks.signatures === "required" && !live) {
			throw new ApiError(409, {
				type: "invalid_request",
				code: "no_signing_secret",
				detail:
					"requiring signatures needs a signing secret to sign with: make one with `POST /v0/conversions/signing_secrets` first",
				attr: "signatures",
			});
		}
		return {
			...settings,
			...(asks.email_match === undefined ? {} : { email_match: asks.email_match }),
			...(asks.signatures === undefined ? {} : { signatures: asks.signatures }),
		};
	});
	return settingsJson(kept, deps, asked.now);
}

export const SigningSecretRequest = v.strictObject({
	previous_valid_hours: v.optional(
		v.pipe(
			v.number(),
			v.integer(),
			v.minValue(0),
			v.maxValue(MAX_PREVIOUS_HOURS),
			v.description(
				`How long the secrets before it still verify: ${DEFAULT_PREVIOUS_HOURS} unless said, at most ${MAX_PREVIOUS_HOURS} (Stripe's longest), 0 to stop them now`,
			),
		),
	),
});

/** `POST /v0/conversions/signing_secrets`: a new secret, shown once; the ones before kept a while. */
export async function newSigningSecret(asked: ConversionsAsked, body: unknown): Promise<Response> {
	const deps = depsOf(asked);
	const parsed = v.safeParse(SigningSecretRequest, body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "signing secret request");
	const box = deps.box;
	if (!box) {
		throw notConfigured(
			"signing secrets are kept sealed by the deployment's ENCRYPTION_KEY, which it has not set",
		);
	}
	const { now, project } = asked;
	const random = asked.random ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));
	const secret = `whsec_${base64(random(32))}`;
	const id = `ss_${hex(random(8))}`;
	const sealed = await box.seal({ secret }, boundTo(project.id, id));
	const until = now + (parsed.output.previous_valid_hours ?? DEFAULT_PREVIOUS_HOURS) * 3_600_000;
	const kept = await changeKept(deps, project.id, (settings) => ({
		...settings,
		secrets: [
			...settings.secrets
				.filter((one) => one.expires_at === null || one.expires_at > now)
				.map((one) => ({
					...one,
					expires_at: one.expires_at === null ? until : Math.min(one.expires_at, until),
				}))
				.filter((one) => one.expires_at > now),
			{ id, sealed, created_at: now, expires_at: null },
		],
	}));
	return json(
		{
			id,
			secret,
			created_at: new Date(now).toISOString(),
			settings: settingsJson(kept, deps, now),
		},
		201,
	);
}
