/**
 * A function's `fetch`, after PostHog's CDP (at `6e7cc9f`): the call's
 * arguments checked into a request (`async-functions/fetch-handler.ts`), the
 * request refused where it names no public HTTP host
 * (`common/utils/request.ts`), signed per Standard Webhooks
 * (`utils/standard-webhooks.ts`), sent with a 3-second limit and no redirects
 * followed, its answer read to 1 MiB (Plovent's own limit: PostHog reads it
 * whole), and its failure judged worth another attempt or not
 * (`utils/cdp-fetch.ts`, `services/hog-executor-async.service.ts`); or,
 * with Plovent's own `'retry': false`, sent once.
 *
 * A Worker resolves names itself, so the address checks PostHog makes after
 * DNS are made here only on addresses written into the URL.
 */

import type { FetchRequest, FunctionInput } from "./types.ts";

/** PostHog's `EXTERNAL_REQUEST_THIRD_PARTY_TIMEOUT_MS`. */
export const FETCH_TIMEOUT_MS = 3_000;
/** PostHog's `CDP_FETCH_RETRIES`: attempts in all. */
export const FETCH_RETRIES = 3;
/** PostHog's `CDP_FETCH_BACKOFF_BASE_MS` and `CDP_FETCH_BACKOFF_MAX_MS`. */
export const FETCH_BACKOFF_BASE_MS = 1_000;
export const FETCH_BACKOFF_MAX_MS = 30_000;

export const RETRIABLE_STATUS_CODES = [408, 429, 500, 502, 503, 504];

/** The URL is not one to fetch: refused before any connection, never retried. */
export class InvalidRequestError extends Error {
	override name = "InvalidRequestError";
}

/** The URL names an address that is not public: refused, never retried. */
export class SecureRequestError extends Error {
	override name = "SecureRequestError";
}

/** A `webhook-id` the code gives: what it signs and sends, nothing a header could break on. */
const WEBHOOK_ID = /^[A-Za-z0-9_-]{1,256}$/;

/** A `fetch(url, options)` call's arguments as the request it makes (the fetch handler). */
export function fetchRequest(args: readonly unknown[], webhookId: () => string): FetchRequest {
	const [url, given] = args as [unknown, Record<string, unknown> | undefined];
	const options = given ?? undefined;
	const method = options?.method || "POST";
	const headers = (options?.headers as Record<string, unknown> | undefined) || {
		"Content-Type": "application/json",
	};
	const body = options?.body
		? typeof options.body === "string"
			? options.body
			: JSON.stringify(options.body)
		: options?.body;
	if (typeof url !== "string") throw new Error(`fetch: url must be a string, got ${typeof url}`);
	if (typeof method !== "string")
		throw new Error(`fetch: method must be a string, got ${typeof method}`);
	if (body !== undefined && body !== null && typeof body !== "string") {
		throw new Error("fetch: body must be a string");
	}
	const request: FetchRequest = {
		url,
		method,
		headers: Object.fromEntries(
			Object.entries(headers).filter(([, value]) => typeof value === "string"),
		) as Record<string, string>,
	};
	if (typeof body === "string") request.body = body;
	const standardWebhooks = options?.standard_webhooks as
		| { secret_input?: unknown; webhook_id?: unknown }
		| undefined;
	if (standardWebhooks) {
		if (typeof standardWebhooks.secret_input !== "string") {
			throw new Error("fetch: standard_webhooks.secret_input must be a string");
		}
		const given = standardWebhooks.webhook_id;
		if (
			given !== undefined &&
			given !== null &&
			!(typeof given === "string" && WEBHOOK_ID.test(given))
		) {
			throw new Error(
				"fetch: standard_webhooks.webhook_id must be 1 to 256 letters, digits, _ or -",
			);
		}
		// One id per call, kept across its retries: the receiver dedupes on it. Plovent's
		// own: the code may give its own, the same for one delivery however often it is made.
		request.standard_webhooks = {
			secret_input: standardWebhooks.secret_input,
			webhook_id: typeof given === "string" ? given : webhookId(),
		};
	}
	if (options?.aws_sigv4) throw new Error("fetch: AWS SigV4 signing is not supported");
	if (options?.retry === false) request.retry = false;
	return request;
}

// ---- Where a request may go ---------------------------------------------

function ipv4Octets(text: string): number[] | null {
	const parts = text.split(".");
	if (parts.length !== 4) return null;
	const octets = parts.map((part) =>
		/^(0|[1-9][0-9]{0,2})$/.test(part) ? Number(part) : Number.NaN,
	);
	return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
}

function inRange(octets: number[], base: number[], bits: number): boolean {
	let remaining = bits;
	for (let i = 0; i < 4 && remaining > 0; i++) {
		const take = Math.min(8, remaining);
		const mask = (0xff << (8 - take)) & 0xff;
		if (((octets[i] as number) & mask) !== ((base[i] as number) & mask)) return false;
		remaining -= take;
	}
	return true;
}

/** Every IPv4 range ipaddr.js does not call unicast, as PostHog's `isGlobalIPv4` refuses them. */
const IPV4_SPECIAL: [number[], number][] = [
	[[0, 0, 0, 0], 8],
	[[10, 0, 0, 0], 8],
	[[100, 64, 0, 0], 10],
	[[127, 0, 0, 0], 8],
	[[169, 254, 0, 0], 16],
	[[172, 16, 0, 0], 12],
	[[192, 0, 0, 0], 24],
	[[192, 0, 2, 0], 24],
	[[192, 88, 99, 0], 24],
	[[192, 168, 0, 0], 16],
	[[198, 18, 0, 0], 15],
	[[198, 51, 100, 0], 24],
	[[203, 0, 113, 0], 24],
	[[224, 0, 0, 0], 4],
	[[240, 0, 0, 0], 4],
];

function isGlobalIPv4(octets: number[]): boolean {
	return !IPV4_SPECIAL.some(([base, bits]) => inRange(octets, base, bits));
}

/** An IPv6 literal's eight groups, or null. */
function ipv6Groups(text: string): number[] | null {
	let address = text;
	let tail: number[] = [];
	const lastColon = address.lastIndexOf(":");
	const dotted = ipv4Octets(address.slice(lastColon + 1));
	if (dotted !== null) {
		tail = [
			((dotted[0] as number) << 8) | (dotted[1] as number),
			((dotted[2] as number) << 8) | (dotted[3] as number),
		];
		address = `${address.slice(0, lastColon + 1)}0:0`;
	}
	const halves = address.split("::");
	if (halves.length > 2) return null;
	const parse = (part: string) => (part === "" ? [] : part.split(":"));
	const head = parse(halves[0] as string);
	const rest = halves.length === 2 ? parse(halves[1] as string) : [];
	const missing = 8 - head.length - rest.length;
	if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
	const all = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...rest];
	if (!all.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group))) return null;
	const groups = all.map((group) => Number.parseInt(group, 16));
	if (tail.length === 2) {
		groups[6] = tail[0] as number;
		groups[7] = tail[1] as number;
	}
	return groups;
}

/** Global unicast IPv6: what ipaddr.js calls unicast. */
function isGlobalIPv6(groups: number[]): boolean {
	const [a = 0, b = 0] = groups;
	if (groups.every((group) => group === 0)) return false; // unspecified
	if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return false; // loopback
	if ((a & 0xffc0) === 0xfe80) return false; // link-local
	if ((a & 0xff00) === 0xff00) return false; // multicast
	if ((a & 0xfe00) === 0xfc00) return false; // unique local
	if (a === 0x2001 && b === 0x0db8) return false; // documentation
	if (a === 0x2001 && b === 0) return false; // Teredo
	if (a === 0x2002) return false; // 6to4
	if (a === 0x0064 && b === 0xff9b) return false; // NAT64
	if (a === 0x0100 && groups.slice(1, 4).every((group) => group === 0)) return false; // discard
	return true;
}

/** Refuses a URL that is not HTTP(S) or that names a non-public address (`validateUrl`). */
export function checkUrl(url: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new InvalidRequestError("Invalid URL");
	}
	if (!parsed.hostname) throw new InvalidRequestError("No hostname");
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new InvalidRequestError("Scheme must be either HTTP or HTTPS");
	}
	const host = parsed.hostname.toLowerCase();
	if (host === "localhost" || host.endsWith(".localhost")) {
		throw new SecureRequestError("Hostname is not allowed");
	}
	const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	const v4 = ipv4Octets(bare);
	if (v4 !== null) {
		if (!isGlobalIPv4(v4)) throw new SecureRequestError("Hostname is not allowed");
		return parsed;
	}
	const v6 = bare.includes(":") ? ipv6Groups(bare) : null;
	if (v6 !== null) {
		const mapped = v6.slice(0, 5).every((group) => group === 0) && v6[5] === 0xffff;
		if (mapped) {
			const octets = [
				(v6[6] as number) >> 8,
				(v6[6] as number) & 0xff,
				(v6[7] as number) >> 8,
				(v6[7] as number) & 0xff,
			];
			if (!isGlobalIPv4(octets)) throw new SecureRequestError("Hostname is not allowed");
		} else if (!isGlobalIPv6(v6)) {
			throw new SecureRequestError("Hostname is not allowed");
		}
	}
	return parsed;
}

// ---- Standard Webhooks ---------------------------------------------------

const SIGNING_HEADERS = new Set(["webhook-id", "webhook-timestamp", "webhook-signature"]);
const BASE64_SECRET = /^[A-Za-z0-9+/]+={0,2}$/;
const MIN_SECRET_KEY_BYTES = 24;

/** A secret input's value: the encrypted one first (`resolveHogFunctionInputValue`). */
export function inputValue(
	fn: {
		inputs: Record<string, FunctionInput | null | undefined>;
		encrypted_inputs: Record<string, FunctionInput | null | undefined>;
	},
	key: string,
): unknown {
	return fn.encrypted_inputs?.[key]?.value ?? fn.inputs?.[key]?.value;
}

export type SigningKey = { ok: true; key: Uint8Array } | { ok: false; error: string };

export function standardWebhooksKey(secret: unknown, inputKey: string): SigningKey {
	if (typeof secret !== "string" || secret.length === 0) {
		return {
			ok: false,
			error: `Standard Webhooks signing failed: input ${inputKey} not found on hog function or not a string. Refusing to send an unsigned request.`,
		};
	}
	const encoded = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
	if (!BASE64_SECRET.test(encoded)) {
		return {
			ok: false,
			error:
				"Standard Webhooks signing failed: the signing secret is not valid base64. Provide the secret exactly as issued, with or without the whsec_ prefix.",
		};
	}
	const key = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
	if (key.length < MIN_SECRET_KEY_BYTES) {
		return {
			ok: false,
			error: `Standard Webhooks signing failed: the signing secret decodes to ${key.length} bytes, but the spec requires at least ${MIN_SECRET_KEY_BYTES}. Check that the whole secret was pasted.`,
		};
	}
	return { ok: true, key };
}

/**
 * HMAC-SHA256 over `${id}.${timestamp}.${body}`, as `webhook-signature: v1,<base64>`,
 * with fresh `webhook-*` headers in place of any before them.
 */
export async function signStandardWebhooks(args: {
	webhookId: string;
	body?: string | null;
	headers?: Record<string, string>;
	key: Uint8Array;
	now: number;
}): Promise<Record<string, string>> {
	const timestamp = String(Math.floor(args.now / 1000));
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		args.key,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signed = await crypto.subtle.sign(
		"HMAC",
		cryptoKey,
		new TextEncoder().encode(`${args.webhookId}.${timestamp}.${args.body ?? ""}`),
	);
	const signature = btoa(String.fromCharCode(...new Uint8Array(signed)));
	const headers: Record<string, string> = {};
	for (const [key, value] of Object.entries(args.headers ?? {})) {
		if (!SIGNING_HEADERS.has(key.toLowerCase())) headers[key] = value;
	}
	return {
		...headers,
		"webhook-id": args.webhookId,
		"webhook-timestamp": timestamp,
		"webhook-signature": `v1,${signature}`,
	};
}

// ---- Outcomes ------------------------------------------------------------

/** A failure is worth another attempt: a retriable status, or an error that is not a refusal (`isFetchResponseRetriable`). */
export function isRetriable(status: number | null, error: Error | null): boolean {
	let retriable = status !== null && RETRIABLE_STATUS_CODES.includes(status);
	if (error) {
		retriable = !(
			error instanceof SecureRequestError ||
			error instanceof InvalidRequestError ||
			error.name === "SecureRequestError" ||
			error.name === "InvalidRequestError" ||
			error.name === "ResponseContentLengthMismatchError"
		);
	}
	return retriable;
}

/** An error's text for the log: an AggregateError's causes spelled out (`fetchErrorDetail`). */
export function fetchErrorDetail(error: Error): string {
	const causes =
		error instanceof AggregateError && error.errors.length > 0
			? error.errors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ")
			: "";
	if (error.message && causes) return `${error.message} (${causes})`;
	return error.message || causes;
}

const NON_FAILURE_WILDCARD = /^([4-5])xx$/i;

/** A status the function's `non_failure_status_codes` input says is not a failure. */
export function isNonFailureStatus(status: number | undefined | null, config: unknown): boolean {
	if (typeof status !== "number" || !Array.isArray(config) || config.length === 0) return false;
	for (const entry of config) {
		if (typeof entry === "number" && Number.isInteger(entry) && entry === status) return true;
		if (typeof entry === "string") {
			const match = NON_FAILURE_WILDCARD.exec(entry);
			if (match) {
				const start = Number.parseInt(match[1] as string, 10) * 100;
				if (status >= start && status < start + 100) return true;
			}
		}
	}
	return false;
}

/** The wait before another attempt: `min(base·attempt + rand(base), max)`. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
	return Math.min(
		FETCH_BACKOFF_BASE_MS * attempt + Math.floor(random() * FETCH_BACKOFF_BASE_MS),
		FETCH_BACKOFF_MAX_MS,
	);
}

/**
 * The most of a response's body a function is given: 1 MiB, the rest never
 * read. Plovent's own: PostHog's CDP reads a response whole, in Node, where
 * here one of any size, read whole and parsed, would take the consumer's
 * memory and its batch, every project's in it, with it.
 */
export const FETCH_MAX_RESPONSE_BYTES = 1024 * 1024;

export interface Fetched {
	status: number | null;
	text: string | null;
	error: Error | null;
	durationMs: number;
	/** Set where the body was longer than the limit, and cut there. */
	cut?: true;
}

/** The platform's fetch, as the executor calls it: tests give their own. */
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** A response's body as text, read as it streams and cut at `max` bytes: what is past them is never read. */
export async function limitedText(
	response: Response,
	max: number,
): Promise<{ text: string; cut: boolean }> {
	const reader = response.body?.getReader();
	if (!reader) return { text: "", cut: false };
	const chunks: Uint8Array[] = [];
	let total = 0;
	let cut = false;
	for (;;) {
		const read = await reader.read();
		if (read.done) break;
		const room = max - total;
		if (read.value.length > room) {
			chunks.push(read.value.subarray(0, room));
			total = max;
			cut = true;
			await reader.cancel().catch(() => undefined);
			break;
		}
		chunks.push(read.value);
		total += read.value.length;
	}
	const all = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		all.set(chunk, at);
		at += chunk.length;
	}
	return { text: new TextDecoder().decode(all), cut };
}

/** One attempt: refused, failed, or answered (`cdpTrackedFetch`). */
export async function attemptFetch(
	fetcher: Fetcher,
	request: { url: string; method: string; headers: Record<string, string>; body?: string },
	clock: () => number = () => performance.now(),
	timeoutMs = FETCH_TIMEOUT_MS,
	maxResponseBytes = FETCH_MAX_RESPONSE_BYTES,
): Promise<Fetched> {
	const start = clock();
	try {
		checkUrl(request.url);
		const response = await fetcher(request.url, {
			method: request.method,
			headers: request.headers,
			body: request.body,
			redirect: "manual",
			signal: AbortSignal.timeout(timeoutMs),
		});
		const { text, cut } = await limitedText(response, maxResponseBytes);
		return {
			status: response.status,
			text,
			error: null,
			durationMs: clock() - start,
			...(cut ? { cut } : {}),
		};
	} catch (error) {
		return {
			status: null,
			text: null,
			error: error instanceof Error ? error : new Error(String(error)),
			durationMs: clock() - start,
		};
	}
}
