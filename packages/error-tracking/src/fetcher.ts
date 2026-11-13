/**
 * A script's source map found from its URL, as cymbal's `SourcemapProvider`
 * finds it (`symbol_store/sourcemap.rs` at PostHog `6e7cc9f`): the script
 * fetched, its map named by a `SourceMap` or `X-SourceMap` header, else by
 * its last `//# sourceMappingURL=` line (a `data:` URL read in place), else
 * at `<url>.map` if a `HEAD` there succeeds; then the map fetched and
 * decoded. A script naming an uploaded chunk id in its last 32 lines is read
 * from that upload instead. Every response is cut at 25 MB, decompressed,
 * and given 30 seconds; every URL and redirect is refused whose host is an
 * IP literal not globally routable. A hostname is Cloudflare's network's to
 * resolve, which reaches no private address.
 *
 * Unlike cymbal, which fetches any URL an event names, a fetch here is held
 * to its project (API.md §5.22) where a `FetchGuard` is given: a URL, and
 * every redirect, only on the project's own hosts (`hosts.ts`), and every
 * request, the probe for a map beside the script among them, taken from
 * the project's hourly budget of fetches and bytes before it is made. A
 * public project token is otherwise a way to have the Worker fetch anything,
 * 25 MB at a time. What the guard holds back is said on the frame, and tried
 * again later, never kept as the set's failure.
 */

import { HELD_FAILURE, type JsResolveError } from "./frames.ts";
import { rustLines } from "./smcache.ts";

/** cymbal's `sourcemap_max_response_bytes`. */
export const MAX_RESPONSE_BYTES = 25_000_000;
/** cymbal's `sourcemap_timeout_seconds`. */
export const TIMEOUT_MS = 30_000;
/** cymbal's `MAX_REDIRECTS`. */
export const MAX_REDIRECTS = 10;

/** What a project's fetches are held to: its hosts, and its hourly budget (API.md §5.22). */
export interface FetchGuard {
	/** Why a URL may not be fetched for the project; undefined where it may. */
	refuses(url: URL): string | undefined;
	/** One request taken from the project's hour: the bytes it has left, or null where it is spent. */
	take(): Promise<number | null>;
	/** What a request read, told after. */
	spent(bytes: number): Promise<void>;
}

export interface FetchContext {
	fetch?: (request: Request) => Promise<Response>;
	maxResponseBytes?: number;
	timeoutMs?: number;
	/** Hosts that are IP literals of private networks too: tests' own servers. */
	allowInternalIps?: boolean;
	/** An uploaded symbol set's bytes, for a chunk id a script names at its end. */
	rescue?: (chunkId: string) => Promise<Uint8Array | undefined>;
	/** The project's hosts and budget; without one, as cymbal, any public URL. */
	guard?: FetchGuard;
}

/**
 * What a script's URL led to: its source and map, or an upload it named; or
 * nothing yet, held back by the project's own limits, to be tried again.
 */
export type Fetched =
	| { kind: "fetched"; source: string; map: string }
	| { kind: "rescued"; data: Uint8Array }
	| { kind: "held"; error: JsResolveError };

const other = (message: string): JsResolveError => ({ kind: "other", message });

/** Thrown to end a fetch with the frame's error. */
class Refused extends Error {
	readonly error: JsResolveError;
	constructor(error: JsResolveError) {
		super(error.kind === "other" ? error.message : error.kind);
		this.error = error;
	}
}

/** Thrown to end a fetch held back by the guard: said on the frame, not kept as a failure. */
class Held extends Refused {}

const hold = (message: string): never => {
	throw new Held(other(message));
};

/**
 * A request about to be made, held to the guard: its URL on the project's
 * hosts, and one taken from the hour. The bytes it may read: the response
 * limit, or what is left of the hour, whichever is less.
 */
async function guarded(url: URL, ctx: FetchContext): Promise<number> {
	const limit = ctx.maxResponseBytes ?? MAX_RESPONSE_BYTES;
	const guard = ctx.guard;
	if (!guard) return limit;
	const why = guard.refuses(url);
	if (why !== undefined) return hold(`${HELD_FAILURE}${why}`);
	const left = await guard.take();
	if (left === null) {
		return hold(
			`${HELD_FAILURE}this project's source map fetches are spent for this hour; tried again after it`,
		);
	}
	return Math.min(limit, left);
}

const refuse = (error: JsResolveError): never => {
	throw new Refused(error);
};

// ---------------------------------------------------------------------------
// Hosts: `ensure_fetchable_host` and `common_dns::is_global_ip`.

function ipv4(host: string): number[] | undefined {
	const parts = host.split(".");
	if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return undefined;
	const octets = parts.map(Number);
	return octets.every((o) => o <= 255) ? octets : undefined;
}

/** Whether an IPv4 address is globally routable; no IPv6 address is, as PostHog routes none. */
export function isGlobalIpv4([a, b, c, d]: number[]): boolean {
	const A = a as number;
	const B = b as number;
	const C = c as number;
	const D = d as number;
	return !(
		A === 0 ||
		A === 10 ||
		(A === 172 && (B & 0xf0) === 16) ||
		(A === 192 && B === 168) ||
		(A === 100 && (B & 0b1100_0000) === 0b0100_0000) ||
		A === 127 ||
		(A === 169 && B === 254) ||
		(A === 192 && B === 0 && C === 0 && D !== 9 && D !== 10) ||
		(A === 192 && B === 0 && C === 2) ||
		(A === 198 && B === 51 && C === 100) ||
		(A === 203 && B === 0 && C === 113) ||
		(A === 198 && (B & 0xfe) === 18) ||
		(A & 0xf0) === 0xe0 ||
		(A & 0xf0) === 0xf0
	);
}

/** A URL's host refused where it is an IP literal not globally routable. */
export function fetchableHost(url: URL, allowInternalIps = false): JsResolveError | undefined {
	if (allowInternalIps) return undefined;
	const host = url.hostname;
	if (host === "") return other(`Refusing to fetch from non-public address: ${url.href}`);
	if (host.startsWith("[")) return other(`Refusing to fetch from non-public address: ${url.href}`);
	const octets = ipv4(host);
	if (!octets || isGlobalIpv4(octets)) return undefined;
	return other(`Refusing to fetch from non-public address: ${url.href}`);
}

// ---------------------------------------------------------------------------
// Requests, as reqwest makes and reports them.

const REASONS: Record<number, string> = {
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	405: "Method Not Allowed",
	408: "Request Timeout",
	410: "Gone",
	429: "Too Many Requests",
	500: "Internal Server Error",
	502: "Bad Gateway",
	503: "Service Unavailable",
	504: "Gateway Timeout",
};

const sending = (url: URL) => `error sending request for url (${url.href})`;

/**
 * A request followed through its redirects, each hop's host vetted, and
 * held to the guard: the final response, the URL it came from, and the
 * bytes it may read.
 */
async function request(
	method: "GET" | "HEAD",
	start: URL,
	ctx: FetchContext,
	signal: AbortSignal,
): Promise<{ response: Response; url: URL; limit: number }> {
	const fetcher = ctx.fetch ?? ((r: Request) => fetch(r));
	let url = start;
	for (let hops = 0; ; hops++) {
		const limit = await guarded(url, ctx);
		let response: Response;
		try {
			response = await fetcher(new Request(url, { method, redirect: "manual", signal }));
		} catch (error) {
			const timedOut = signal.aborted || (error as Error).name === "TimeoutError";
			return refuse(
				other(
					timedOut
						? `Request timed out while fetching: ${sending(url)}`
						: `Network error while fetching: ${sending(url)}`,
				),
			);
		}
		const location = response.headers.get("location");
		if (response.status < 300 || response.status >= 400 || location === null) {
			return { response, url, limit };
		}
		await response.body?.cancel();
		if (hops + 1 > MAX_REDIRECTS) {
			return refuse(other(`Redirect error while fetching: exceeded ${MAX_REDIRECTS} redirects`));
		}
		let next: URL;
		try {
			next = new URL(location, url);
		} catch {
			return refuse(
				other(`Redirect error while fetching: error following redirect for url (${url.href})`),
			);
		}
		const blocked = fetchableHost(next, ctx.allowInternalIps);
		if (blocked) return refuse(blocked);
		url = next;
	}
}

function failedStatus(response: Response, url: URL): JsResolveError | undefined {
	const status = response.status;
	if (status < 400) return undefined;
	const reason = REASONS[status];
	const kind = status < 500 ? "client" : "server";
	return other(
		`HTTP error ${status} while fetching: HTTP status ${kind} error (${status}${reason ? ` ${reason}` : ""}) for url (${url.href})`,
	);
}

/**
 * A body read whole, refused past the limit, invalid UTF-8 replaced:
 * `read_response_text_limited`. What it read is told to the guard, whatever
 * became of it.
 */
async function textLimited(
	response: Response,
	url: URL,
	limit: number,
	ctx: FetchContext,
): Promise<string> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = response.body?.getReader();
	try {
		if (reader) {
			for (;;) {
				let read: ReadableStreamReadResult<Uint8Array>;
				try {
					read = await reader.read();
				} catch {
					return refuse(other(`Request timed out while fetching: ${sending(url)}`));
				}
				if (read.done) break;
				total += read.value.length;
				if (total > limit) {
					await reader.cancel();
					return refuse(
						other(
							`Network error while fetching: Response from ${url.href} exceeded the ${limit} byte limit`,
						),
					);
				}
				chunks.push(read.value);
			}
		}
	} finally {
		// Told, not waited on to fail: an hour that could not be told is read again next fetch.
		if (ctx.guard && total > 0) await ctx.guard.spent(total).catch(() => undefined);
	}
	const all = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		all.set(chunk, at);
		at += chunk.length;
	}
	return new TextDecoder().decode(all);
}

// ---------------------------------------------------------------------------
// What a script says of its map.

const CHUNK_ID_PREFIXES = ["//# chunkId=", "//@ chunkId="];

/** A chunk id among a script's last 32 lines: `extract_chunk_id_from_body`. */
export function chunkIdFromBody(body: string): string | undefined {
	const lines = rustLines(body);
	for (let i = lines.length - 1; i >= Math.max(0, lines.length - 32); i--) {
		const trimmed = (lines[i] as string).trim();
		for (const prefix of CHUNK_ID_PREFIXES) {
			if (trimmed.startsWith(prefix)) {
				const id = trimmed.slice(prefix.length).trim();
				if (id !== "") return id;
			}
		}
	}
	return undefined;
}

/** Visible ASCII and tab: what `HeaderValue::to_str` accepts. */
const VISIBLE = /^[\t\x20-\x7e]*$/u;

const invalidDataUrl = (at: string, why: string) =>
	other(`Invalid data url found at ${at}. ${why}`);

/** Standard base64, padded, as the `base64` crate's `STANDARD` decodes it. */
function strictBase64(data: string): Uint8Array | string {
	if (data.length % 4 !== 0) return `InvalidLength(${data.length})`;
	const bad = data.search(/[^A-Za-z0-9+/=]/u);
	if (bad !== -1) return `InvalidByte(${bad}, ${data.charCodeAt(bad)})`;
	const padding = /=+$/u.exec(data)?.[0].length ?? 0;
	if (padding > 2 || data.slice(0, data.length - padding).includes("=")) return "InvalidPadding";
	return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}

/**
 * A `data:` URL's map: `maybe_as_data_url` with `data_url_to_json_str`.
 * Undefined where `found` is no data URL.
 */
export function dataUrlMap(sourceUrl: string, found: string, limit: number): string | undefined {
	if (!found.startsWith("data:")) return undefined;
	let rest = found;
	while (rest.startsWith("data:")) rest = rest.slice(5);
	const comma = rest.indexOf(",");
	if (comma === -1) {
		return refuse(invalidDataUrl(sourceUrl, "Could split into header and data segment, no comma"));
	}
	const header = rest.slice(0, comma);
	const payload = rest.slice(comma + 1);
	const [mimeType = "", ...params] = header.split(";");
	let b64 = "";
	if (params.length === 1) b64 = params[0] as string;
	else if (params.length === 2) {
		if (params[0] !== "charset=utf-8") {
			return refuse(invalidDataUrl(sourceUrl, "Only utf-8 charset is supported"));
		}
		if (params[1] !== "base64") {
			return refuse(invalidDataUrl(sourceUrl, "Only base64 encoding is supported"));
		}
		b64 = params[1];
	} else if (params.length > 2) {
		return refuse(invalidDataUrl(sourceUrl, "Too many parts in data URL header"));
	}
	if (b64 !== "" && b64 !== "base64") {
		return refuse(invalidDataUrl(sourceUrl, "Only base64 data URLs are supported"));
	}
	let bytes: Uint8Array;
	if (b64 === "") bytes = new TextEncoder().encode(payload);
	else {
		const decoded = strictBase64(payload);
		if (typeof decoded === "string") {
			return refuse(invalidDataUrl(sourceUrl, `Failed to decode base64 data: ${decoded}`));
		}
		bytes = decoded;
	}
	if (bytes.length > limit) {
		return refuse(
			other(
				`Network error while fetching: Response from ${sourceUrl} exceeded the ${limit} byte limit`,
			),
		);
	}
	if (!mimeType.startsWith("application/json")) {
		return refuse(invalidDataUrl("data", "Data URL was not a JSON mime type"));
	}
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
	} catch (error) {
		return refuse(
			invalidDataUrl("data", `Data URL was not valid UTF-8: ${(error as Error).message}`),
		);
	}
}

type MapRef = { kind: "url"; url: URL } | { kind: "data"; map: string };

/** `find_sourcemap_url`: the script, and where its map is. */
async function findMap(
	start: URL,
	ctx: FetchContext,
	signal: () => AbortSignal,
): Promise<{ body: string; map: MapRef; chunkId?: string }> {
	const limit = ctx.maxResponseBytes ?? MAX_RESPONSE_BYTES;
	const blocked = fetchableHost(start, ctx.allowInternalIps);
	if (blocked) return refuse(blocked);
	const { response, url: finalUrl, limit: read } = await request("GET", start, ctx, signal());
	const failed = failedStatus(response, finalUrl);
	if (failed) {
		await response.body?.cancel();
		return refuse(failed);
	}
	const header = response.headers.get("SourceMap") ?? response.headers.get("X-SourceMap");
	const body = await textLimited(response, finalUrl, read, ctx);
	const chunkId = chunkIdFromBody(body);
	const withChunk = chunkId === undefined ? {} : { chunkId };
	const join = (found: string): URL => {
		try {
			return new URL(found, finalUrl);
		} catch {
			return refuse(other(`Invalid source url: ${found}`));
		}
	};

	if (header !== null) {
		if (!VISIBLE.test(header)) {
			return refuse(other(`Could not parse source-map header from url ${finalUrl.href}`));
		}
		return { body, map: { kind: "url", url: join(header) }, ...withChunk };
	}

	const lines = rustLines(body);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i] as string;
		if (!line.startsWith("//# sourceMappingURL=")) continue;
		let found = line;
		while (found.startsWith("//# sourceMappingURL=")) found = found.slice(21);
		const data = dataUrlMap(finalUrl.href, found, limit);
		if (data !== undefined) return { body, map: { kind: "data", map: data }, ...withChunk };
		return { body, map: { kind: "url", url: join(found) }, ...withChunk };
	}

	// Nothing named: a map beside the script, if a HEAD finds one.
	const beside = new URL(start.href);
	beside.pathname = `${beside.pathname}.map`;
	try {
		const { response: head, url: headUrl } = await request("HEAD", beside, ctx, signal());
		await head.body?.cancel();
		if (head.status >= 200 && head.status < 300) {
			return { body, map: { kind: "url", url: headUrl }, ...withChunk };
		}
	} catch (error) {
		// As cymbal: a failed probe is no map. One the guard held is not a failure.
		if (error instanceof Held) throw error;
	}
	return refuse({ kind: "no_sourcemap", url: finalUrl.href });
}

/** `fetch_source_map`. */
async function fetchMap(url: URL, ctx: FetchContext, signal: AbortSignal): Promise<string> {
	const blocked = fetchableHost(url, ctx.allowInternalIps);
	if (blocked) return refuse(blocked);
	const { response, url: finalUrl, limit } = await request("GET", url, ctx, signal);
	const failed = failedStatus(response, finalUrl);
	if (failed) {
		await response.body?.cancel();
		return refuse(failed);
	}
	return textLimited(response, finalUrl, limit, ctx);
}

/**
 * A script's map, from its URL: `SourcemapProvider::fetch`. cymbal decodes
 * the map here to fail early, in rust-sourcemap's words; here the index is
 * made from it at once, and fails the same way (`symbolSetFailure`).
 */
export async function fetchSourceMap(
	url: URL,
	ctx: FetchContext = {},
): Promise<Fetched | JsResolveError> {
	const timeout = ctx.timeoutMs ?? TIMEOUT_MS;
	const signal = () => AbortSignal.timeout(timeout);
	try {
		const peek = await findMap(url, ctx, signal);
		if (ctx.rescue && peek.chunkId !== undefined) {
			const rescued = await ctx.rescue(peek.chunkId);
			if (rescued) return { kind: "rescued", data: rescued };
		}
		const map =
			peek.map.kind === "url" ? await fetchMap(peek.map.url, ctx, signal()) : peek.map.map;
		return { kind: "fetched", source: peek.body, map };
	} catch (error) {
		if (error instanceof Held) return { kind: "held", error: error.error };
		if (error instanceof Refused) return error.error;
		throw error;
	}
}
