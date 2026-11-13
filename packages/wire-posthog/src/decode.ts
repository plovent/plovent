/**
 * Decodes a PostHog SDK request into a `WirePayload`.
 *
 * This is the compatibility surface, and it is where "change one host setting"
 * either works or does not. Three things make it harder than it looks.
 *
 * **1. Gzip is unlabelled.** Modern posthog-js sends gzip with
 * `Content-Type: text/plain`, no `Content-Encoding` header, and — deliberately —
 * *no* `compression` query parameter. PostHog's own capture service gave up on
 * the parameter and sniffs the payload instead, noting that "a sizable portion
 * of requests fail due to it being missing when the body is compressed". So the
 * magic bytes `1f 8b` are authoritative and every hint is advisory.
 *
 * **2. The SDK gzips before it has ever spoken to us.** Compression is enabled
 * optimistically at init, so the very first request from a page can be gzipped.
 * There is no handshake to wait for — but there is a veto: posthog-js turns
 * compression off for the rest of the page if remote config does not list
 * `gzip-js`. So the remote config this server returns decides the encoding of
 * everything after it (see `REMOTE_CONFIG`, and conformance/ for the proof).
 *
 * **3. There are three envelope shapes**: a batch object (every server SDK,
 * and posthog-js when it compresses), a bare array (posthog-js when it does
 * not), and a single event (PostHog's documented capture API).
 *
 * ## What is not accepted
 *
 * Only what a current SDK or PostHog's documented API sends. PostHog's own
 * capture service also takes lz64 compression, GET requests carrying `?data=`,
 * Mixpanel-style `/engage/` payloads and `/track/` and `/capture/` paths; no SDK
 * released in years sends any of them, so neither does this accept them. An
 * lz64 body is refused outright, rather than half-decoded into a misleading
 * error.
 */

import { parseSentAtQueryParam } from "./clock.ts";
import { gunzipCapped, readBody } from "./limits.ts";
import { WireDecodeError, type WireEvent, type WirePayload } from "./types.ts";

/**
 * How much a request may carry, as sent and once decoded. Beyond either, 413.
 *
 * Below PostHog's 20 MiB, because a Worker has 128 MB and a parsed body takes
 * several times its size. But not below what an SDK sends: posthog-node halves
 * its batch on a 413, while posthog-python drops the batch.
 */
export interface DecodeLimits {
	/** The body as sent. */
	body: number;
	/** The payload it decodes to, whatever its encoding. */
	decoded: number;
}

/**
 * The analytics endpoints'. posthog-python's batches reach about 5.9 MiB: it
 * sends once they pass 5 MiB, and the event that passes may be 900 KiB. A
 * base64 form body is a third larger than what it carries.
 */
export const ANALYTICS_LIMITS: DecodeLimits = {
	body: 11 * 1024 * 1024,
	decoded: 8 * 1024 * 1024,
};

/**
 * The AI endpoint's. posthog-python's AI batches reach about 13 MiB, since an
 * AI event may be 8 MiB; refused, it would lose the events that could have
 * been stored with one too big to store. Measured, such a batch peaks near
 * 60 MB of heap.
 */
export const AI_LIMITS: DecodeLimits = {
	body: 14 * 1024 * 1024,
	decoded: 14 * 1024 * 1024,
};

/** `/flags`, as PostHog's service takes it: 2 MiB sent, 4 MiB once decoded. */
export const FLAGS_LIMITS: DecodeLimits = {
	body: 2 * 1024 * 1024,
	decoded: 4 * 1024 * 1024,
};

/**
 * The most events one request may carry, over either protocol, beyond which
 * it is refused 413 (API.md §3.10). PostHog's capture counts only bytes; its
 * one count is OpenTelemetry's, 1,000 spans a request before filtering
 * (`MAX_RAW_SPANS_PER_REQUEST`, rust/capture/src/otel/mod.rs at
 * 7010e51660), and this is that. posthog-js, posthog-node and this
 * repository's browser library send at most 100 events a batch unless told
 * otherwise, and posthog-node answers a 413 by halving its batch. Counted,
 * it bounds the people one request looks up, so that the rate limits, which
 * count requests, bound events too.
 */
export const MAX_BATCH_EVENTS = 1_000;

/** A batch of more than `MAX_BATCH_EVENTS`, refused as too large: what the SDKs split on. */
export function tooManyEvents(count: number): WireDecodeError {
	return new WireDecodeError(
		`Batch has ${count} events, more than the ${MAX_BATCH_EVENTS} one request may carry`,
		413,
	);
}

export async function decodeRequest(
	request: Request,
	limits: DecodeLimits = ANALYTICS_LIMITS,
): Promise<WirePayload> {
	const url = new URL(request.url);
	const raw = await readBody(request, limits.body);
	if (raw.length === 0) throw new WireDecodeError("Empty payload", 400);

	const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
	const hint =
		url.searchParams.get("compression") ?? request.headers.get("content-encoding") ?? null;

	const json = await decodeBody(raw, contentType, hint, limits.decoded);
	const payload = parseEnvelope(json);
	if (payload.events.length > MAX_BATCH_EVENTS) throw tooManyEvents(payload.events.length);

	// A `?sent_at=` query parameter is epoch milliseconds and only used when the
	// envelope did not carry one.
	if (payload.sent_at === null) {
		const fromQuery =
			parseSentAtQueryParam(url.searchParams.get("sent_at")) ??
			parseSentAtQueryParam(url.searchParams.get("_"));
		if (fromQuery !== null) payload.sent_at = fromQuery;
	}

	payload.bytes = raw.length;
	return payload;
}

/**
 * A request's body as JSON, however an SDK encoded it: what `/flags` reads.
 * posthog-js sends it as JSON, gzipped or not, or form-encoded base64 as its
 * fallback.
 */
export async function decodeJson(request: Request, limits: DecodeLimits): Promise<unknown> {
	const url = new URL(request.url);
	const raw = await readBody(request, limits.body);
	if (raw.length === 0) throw new WireDecodeError("Empty payload", 400);
	const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
	const hint =
		url.searchParams.get("compression") ?? request.headers.get("content-encoding") ?? null;
	return decodeBody(raw, contentType, hint, limits.decoded);
}

async function decodeBody(
	raw: Uint8Array,
	contentType: string,
	hint: string | null,
	ceiling: number,
): Promise<unknown> {
	let bytes = raw;

	// Form-encoded bodies carry the payload in a `data` field: posthog-js's
	// base64 fallback for page-unload beacons and flags. Do this before anything
	// else, because what comes out may itself be base64 or gzip.
	if (contentType.includes("application/x-www-form-urlencoded")) {
		bytes = new TextEncoder().encode(extractFormData(decodeUtf8(bytes)));
	}

	// Magic bytes beat every hint, because the hint is routinely absent.
	if (isGzip(bytes)) {
		bytes = await gunzipCapped(bytes, ceiling);
	} else {
		const text = decodeUtf8(bytes).trim();
		const normalized = normalizeCompression(hint);

		if (normalized === "lz64") {
			// posthog-js replaced lz64 with gzip in 2020; nothing current sends it.
			throw new WireDecodeError("lz64 compression is not supported; upgrade the SDK", 400);
		}

		// Base64 either because we were told, or because the payload plainly is
		// base64 and nothing said so — which is the form-encoded `/flags/` case.
		if (
			normalized === "base64" ||
			(!text.startsWith("{") && !text.startsWith("[") && looksBase64(text))
		) {
			const decoded = fromBase64(text);
			if (decoded === null) throw new WireDecodeError("Invalid base64 payload", 400);
			// Base64 can itself wrap gzip.
			return isGzip(decoded)
				? parseJson(decodeUtf8(await gunzipCapped(decoded, ceiling)))
				: parseJson(decodeUtf8(withinCeiling(decoded, ceiling)));
		}

		return parseJson(decodeUtf8(withinCeiling(bytes, ceiling)).trim());
	}

	return parseJson(decodeUtf8(bytes));
}

function normalizeCompression(hint: string | null): "gzip" | "base64" | "lz64" | null {
	switch (hint?.toLowerCase()) {
		case "gzip":
		case "gzip-js":
			return "gzip";
		case "base64":
		case "b64":
			return "base64";
		case "lz64":
		case "lz-string":
			return "lz64";
		default:
			return null;
	}
}

/**
 * The three envelope shapes, in the order they are distinguishable.
 * PostHog's server models this as an untagged union; so do we.
 */
function parseEnvelope(json: unknown): WirePayload {
	// 1. Bare array of events — posthog-js, when it does not compress. It sends
	//    sent_at as the `_` query parameter.
	if (Array.isArray(json)) {
		const events = eventsOf(json);
		return { token: tokenFromEvents(events), events, sent_at: null, bytes: 0 };
	}

	if (!isRecord(json)) throw new WireDecodeError("Payload is not an object or array", 400);

	// 2. Batch envelope — current posthog-js `/e/` and every server SDK.
	const batch = json.batch;
	if (Array.isArray(batch)) {
		const envelopeToken = str(json.api_key) ?? str(json.token);
		const events = eventsOf(batch);
		return {
			token: envelopeToken ?? tokenFromEvents(events),
			events,
			sent_at: (json.sent_at as string | number | undefined) ?? null,
			bytes: 0,
		};
	}

	// 3. A single bare event — PostHog's documented capture API.
	const [event] = eventsOf([json]) as [WireEvent];
	return {
		token: tokenFromEvents([event]),
		events: [event],
		sent_at: (json.sent_at as string | number | undefined) ?? null,
		bytes: 0,
	};
}

/**
 * A batch's events, each of the one shape everything after reads: an object,
 * its `timestamp`, where it has one, text or a number, as an SDK sends it.
 * Anything else is refused here, 400, where the request is told. Taken, it
 * would fail whatever read it first, capture's own screening or ingest
 * behind the queue, where nothing is told and the batch is sent again and
 * again until it dies.
 */
function eventsOf(batch: unknown[]): WireEvent[] {
	for (const event of batch) {
		if (!isRecord(event))
			throw new WireDecodeError("Batch has an event that is not an object", 400);
		const timestamp = event.timestamp;
		if (
			timestamp !== undefined &&
			timestamp !== null &&
			typeof timestamp !== "string" &&
			typeof timestamp !== "number"
		) {
			throw new WireDecodeError("An event's timestamp is neither a string nor a number", 400);
		}
	}
	return batch as WireEvent[];
}

/**
 * Token resolution, and the one case that must fail loudly: a batch carrying
 * two different tokens. Picking either would write one project's events into
 * another's table, so it is rejected instead.
 */
function tokenFromEvents(events: WireEvent[]): string | null {
	let found: string | null = null;
	for (const event of events) {
		const props = isRecord(event.properties) ? event.properties : {};
		const token = str(event.token) ?? str(event.$token) ?? str(event.api_key) ?? str(props.token);
		if (!token) continue;
		if (found && found !== token) {
			throw new WireDecodeError("Batch contains multiple project tokens", 400);
		}
		found = token;
	}
	return found;
}

function isGzip(bytes: Uint8Array): boolean {
	return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** An uncompressed payload, held to the same ceiling as an inflated one. */
function withinCeiling(bytes: Uint8Array, ceiling: number): Uint8Array {
	if (bytes.length > ceiling) {
		throw new WireDecodeError(`Payload is larger than ${ceiling} bytes`, 413);
	}
	return bytes;
}

function extractFormData(body: string): string {
	const params = new URLSearchParams(body);
	const data = params.get("data");
	if (data === null) throw new WireDecodeError("Form payload has no data field", 400);
	// URL decoding turns '+' into ' ', which corrupts base64. Put it back.
	return data.replaceAll(" ", "+");
}

function looksBase64(text: string): boolean {
	return text.length > 0 && text.length % 4 <= 3 && /^[A-Za-z0-9+/=\s]+$/.test(text);
}

function fromBase64(text: string): Uint8Array | null {
	try {
		// Re-pad: form decoding and URL trimming both strip '=' characters.
		const clean = text.replaceAll(/\s/g, "");
		const padded = clean.padEnd(Math.ceil(clean.length / 4) * 4, "=");
		const binary = atob(padded);
		const out = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
		return out;
	} catch {
		return null;
	}
}

function decodeUtf8(bytes: Uint8Array): string {
	return new TextDecoder().decode(bytes);
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new WireDecodeError("Payload is not valid JSON", 400);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}
