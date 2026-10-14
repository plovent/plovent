/**
 * What PostHog's capture-logs does alike for each OpenTelemetry signal it
 * takes, logs (`logs.ts`) and metrics (`metrics.ts`).
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2: `export_logs_http`,
 * `export_metrics_http` and `decode_body_if_gzip_magic` in
 * rust/capture-logs/src/service.rs, the authorizer (`authorizer.rs`), the
 * `?compression=` middleware (`middleware.rs`) and the timestamp override
 * of `log_record.rs` and `metric_record.rs`.
 *
 * - **The token** is the text after the last `Bearer ` of `Authorization`,
 *   or the whole header; without the header, `?token=`, which posthog-js
 *   sends. It must have the shape of a project token (`invalidToken`).
 * - **The body** is decompressed by `Content-Encoding` (gzip, deflate, br or
 *   zstd; `?compression=gzip-js` or `gzip` without one means gzip, as
 *   posthog-js says), then gunzipped again where it starts with gzip's magic
 *   bytes, whatever the headers said: posthog-js sends gzip as `text/plain`
 *   with nothing saying so. `Content-Type` is ignored.
 * - Refusals are `{"error": …}`, as capture-logs answers.
 */

import { type InflateFormat, inflateCapped, readBody } from "../limits.ts";
import { corsHeaders } from "../responses.ts";
import { WireDecodeError } from "../types.ts";
import { invalidToken } from "./endpoint.ts";
import { storedValue } from "./jsontext.ts";
import type { LogKeyValue } from "./logs-model.ts";

/**
 * The largest body, once decompressed: what PostHog's intake runs with in
 * production, by posthog-js's account ("10 MiB, what the ingestion service
 * runs with"); its repository's default is 2 MiB.
 */
export const SIGNAL_BODY_LIMIT = 10 * 1024 * 1024;

/** capture-logs' `TIMESTAMP_OVERRIDE_HOURS`, in nanoseconds. */
export const OVERRIDE_NANOS = 24n * 3_600_000_000_000n;

export const I64_MAX = 2n ** 63n - 1n;

/** capture-logs' `resolve_token` and `authorize_token`. Refusals are 401s. */
export function signalToken(request: Request): string {
	const header = request.headers.get("authorization");
	let token: string;
	if (header !== null) {
		// Split before trimming, so a header of only `Bearer ` is no token: and a
		// header's trailing space is gone before it is read here, so `Bearer` too.
		token = header === "Bearer" ? "" : (header.split("Bearer ").at(-1) ?? "").trim();
		if (token === "") throw new WireDecodeError("No token provided", 401);
	} else {
		token = new URL(request.url).searchParams.get("token") ?? "";
		if (token === "") throw new WireDecodeError("No token provided", 401);
	}
	const problem = invalidToken(token);
	if (problem) {
		throw new WireDecodeError(
			`Invalid project API key (${problem}). Use your project API key, which you can find in your PostHog project settings.`,
			401,
		);
	}
	return token;
}

const ENCODINGS: Readonly<Record<string, InflateFormat>> = {
	gzip: "gzip",
	deflate: "deflate",
	br: "br",
	zstd: "zstd",
};

/**
 * The encoding a request says: its `Content-Encoding`, else posthog-js's
 * `?compression=gzip-js` (or `gzip`), matched as sent (`middleware.rs`).
 */
export function contentEncoding(request: Request): string {
	const header = request.headers.get("content-encoding");
	if (header !== null) return header.trim().toLowerCase();
	const query = new URL(request.url).search.slice(1);
	const gzip = query
		.split("&")
		.map((pair) => pair.split("="))
		.some(([key, value]) => key === "compression" && (value === "gzip-js" || value === "gzip"));
	return gzip ? "gzip" : "";
}

function hasGzipMagic(bytes: Uint8Array): boolean {
	return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** The body, decompressed as the request says and then by gzip's magic bytes. */
export async function signalBody(request: Request, limit = SIGNAL_BODY_LIMIT): Promise<Uint8Array> {
	let body = await readBody(request, limit).catch((error: unknown) => {
		if (error instanceof WireDecodeError && error.status === 413) {
			throw new WireDecodeError(`Request body exceeds limit of ${limit} bytes`, 413);
		}
		throw error;
	});
	const encoding = contentEncoding(request);
	if (encoding !== "" && encoding !== "identity") {
		const format = ENCODINGS[encoding];
		if (!format) throw new WireDecodeError(`Unsupported Content-Encoding: ${encoding}`, 415);
		body = await inflateCapped(body, format, limit).catch((error: unknown) => {
			if (error instanceof WireDecodeError && error.status === 413) {
				throw new WireDecodeError(`Decompressed request body exceeds limit of ${limit} bytes`, 413);
			}
			throw new WireDecodeError(`Failed to decompress ${encoding} request body`, 400);
		});
	}
	if (hasGzipMagic(body)) {
		body = await inflateCapped(body, "gzip", limit).catch((error: unknown) => {
			if (error instanceof WireDecodeError && error.status === 413) {
				throw new WireDecodeError(`Decompressed request body exceeds limit of ${limit} bytes`, 413);
			}
			throw new WireDecodeError("Failed to decompress gzip request body: invalid gzip data", 400);
		});
	}
	return body;
}

/** Bytes as upper-case hex, as PostHog answers ids. */
export function upperHex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out.toUpperCase();
}

/** A map of attributes as PostHog keeps them: each value's text, a repeated key's last. */
export function storedAttributes(values: readonly LogKeyValue[]): Record<string, string> {
	const out: Record<string, string> = Object.create(null);
	for (const kv of values) out[kv.key] = storedValue(kv.value);
	return out;
}

/** chrono's `to_rfc3339` of epoch nanoseconds: a fraction of 3, 6 or 9 digits as needed, `+00:00`. */
export function rfc3339Nanos(nanos: bigint): string {
	const seconds = nanos / 1_000_000_000n;
	const fraction = nanos % 1_000_000_000n;
	const base = new Date(Number(seconds) * 1000).toISOString().slice(0, 19);
	if (fraction === 0n) return `${base}+00:00`;
	const digits = fraction.toString().padStart(9, "0");
	const cut = fraction % 1_000_000n === 0n ? 3 : fraction % 1000n === 0n ? 6 : 9;
	return `${base}.${digits.slice(0, cut)}+00:00`;
}

/**
 * A time as capture-logs keeps it: the one sent, or arrival where none was
 * (0); one more than a day from arrival is arrival, and is `overridden`.
 * Past i64 nanoseconds is no time at all (`BadSignalInput`).
 */
export function overrideTime(
	nanos: bigint,
	now: number,
): { nanos: bigint; sent: bigint; overridden: boolean } {
	if (nanos > I64_MAX) throw new BadSignalInput();
	const nowNanos = BigInt(now) * 1_000_000n;
	const sent = nanos === 0n ? nowNanos : nanos;
	const overridden = sent < nowNanos - OVERRIDE_NANOS || sent > nowNanos + OVERRIDE_NANOS;
	return { nanos: overridden ? nowNanos : sent, sent, overridden };
}

/** A UUIDv7: the time in milliseconds, then random bits. */
export function uuidV7(now: number): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	let ms = now;
	for (let i = 5; i >= 0; i--) {
		bytes[i] = ms % 256;
		ms = Math.floor(ms / 256);
	}
	bytes[6] = ((bytes[6] as number) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A record or point that cannot be a row: PostHog's `Bad input format provided`. */
export class BadSignalInput extends Error {
	constructor() {
		super("Bad input format provided");
		this.name = "BadSignalInput";
	}
}

const JSON_HEADERS = { "content-type": "application/json" };

/** An export taken, or a refusal: capture-logs' `{}` and `{"error": …}`. */
export function signalAnswer(request: Request, status: number, error?: string): Response {
	return new Response(error === undefined ? "{}" : JSON.stringify({ error }), {
		status,
		headers: { ...JSON_HEADERS, ...corsHeaders(request) },
	});
}
