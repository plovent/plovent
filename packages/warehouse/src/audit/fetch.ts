/**
 * Fetching a project's own pages from the deployment (API.md §5.39, §5.49,
 * §5.72): only `https://` on the default port, a host the project names as
 * its own, never an address, `localhost` or a private network's name, and
 * each redirect's target held to the same before it is followed. Five
 * redirects at most, 5 seconds and 1 MiB a page unless said, within a
 * budget of requests the caller sets. What the experiments' check for
 * search engines, the agent readiness check and the daily site audit share
 * (`@plovent/api`'s `seocheck.ts` re-exports it). A body sent gzipped and
 * not decoded on the way (a `.xml.gz` sitemap, or `Content-Encoding: gzip`
 * the runtime left as it was) is decompressed where the caller asks, within
 * the same size, before and after.
 */

import { privateNameRefusal } from "@plovent/flags";

/** How the site is fetched: the global `fetch` unless a test says. */
export type SiteFetcher = (url: string, init: RequestInit) => Promise<Response>;

/** How long one page may take, its redirects and body included. */
export const PAGE_TIMEOUT_MS = 5_000;
/** What of a page is read: the rest is not. */
export const PAGE_MAX_BYTES = 1_048_576;
/** Redirects followed for one page. */
export const MAX_REDIRECTS = 5;

/** Why a URL is not fetched; null where it may be. */
export function refusalOf(url: URL, hosts: ReadonlySet<string>): string | null {
	if (url.protocol !== "https:") return "only `https://` pages are fetched";
	if (url.username !== "" || url.password !== "") return "a page's URL carries no credentials";
	if (url.port !== "") return "only the default port is fetched";
	const name = url.hostname.toLowerCase().replace(/\.$/u, "");
	// An address, a name with no domain or a private network's: never, whoever names it
	// (`@plovent/flags`' `sitehosts.ts`, which holds a host learned to the same).
	const unreachable = privateNameRefusal(name);
	if (unreachable) return unreachable;
	if (!hosts.has(name)) {
		return `${name} is not one of the project's hosts (${[...hosts].join(", ") || "it names none, and its site's server has served no page through its Worker or proxy: set `site_hosts` in the project's settings"})`;
	}
	return null;
}

/** A redirect followed, or refused. */
export interface Hop {
	url: string;
	status: number;
	location: string;
}

/** A page as fetched: where it ended, how it got there, and what it held. */
export interface Fetched {
	asked: string;
	/** Where it ended: the last URL asked. */
	final: string;
	hops: Hop[];
	status: number | null;
	headers: Headers | null;
	html: string | null;
	/** Whether only part of it was read: the size reached, compressed or decompressed. */
	truncated: boolean;
	/** Whether the body was gzip's, decompressed here (`gunzip`). */
	gunzipped?: boolean;
	/** Why a gzipped body did not decompress, where it did not. */
	gunzipError?: string | null;
	/** What stopped it, where something did. */
	failed: {
		code: "refused" | "budget" | "timeout" | "network" | "redirects" | "not_html";
		detail: string;
	} | null;
}

export interface FetchBudget {
	used: number;
	readonly max: number;
}

class TimedOut extends Error {}

/** `promise`, or `TimedOut` once `signal` aborts. */
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		if (signal.aborted) {
			reject(new TimedOut());
			return;
		}
		const stop = () => reject(new TimedOut());
		signal.addEventListener("abort", stop, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", stop);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", stop);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}

/** A body's first `max` bytes, and whether there was more. */
async function readCapped(
	response: Response,
	max: number,
	signal: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
	if (!response.body) return { bytes: new Uint8Array(0), truncated: false };
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	let truncated = false;
	try {
		for (;;) {
			const { done, value } = await bounded(reader.read(), signal);
			if (done) break;
			const room = max - size;
			if (value.byteLength > room) {
				chunks.push(value.subarray(0, room));
				size = max;
				truncated = true;
				break;
			}
			chunks.push(value);
			size += value.byteLength;
		}
	} finally {
		if (truncated || signal.aborted) reader.cancel().catch(() => undefined);
	}
	const all = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		all.set(chunk, at);
		at += chunk.byteLength;
	}
	return { bytes: all, truncated };
}

/** Whether bytes open as gzip's do: `1f 8b`. */
export const isGzip = (bytes: Uint8Array) =>
	bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

/**
 * Gzip's bytes decompressed, the first `max` of what they hold: `truncated`
 * where there was more, or where the bytes themselves were cut (`cut`), and
 * `error` where they are no gzip a stream decodes. What decoded before an
 * error is kept.
 */
export async function gunzipCapped(
	bytes: Uint8Array,
	max: number,
	signal: AbortSignal,
	cut = false,
): Promise<{ bytes: Uint8Array; truncated: boolean; error: string | null }> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	let truncated = false;
	let error: string | null = null;
	const reader = new Blob([bytes])
		.stream()
		.pipeThrough(new DecompressionStream("gzip"))
		.getReader();
	try {
		for (;;) {
			const { done, value } = await bounded(reader.read(), signal);
			if (done) break;
			const room = max - size;
			if (value.byteLength > room) {
				chunks.push(value.subarray(0, room));
				size = max;
				truncated = true;
				break;
			}
			chunks.push(value);
			size += value.byteLength;
		}
	} catch (failure) {
		if (failure instanceof TimedOut) throw failure;
		// Bytes cut at the size read end mid-stream: read in part, not broken.
		if (cut) truncated = true;
		else
			error =
				(failure instanceof Error ? failure.message : String(failure)) ||
				"its bytes are no gzip stream";
	} finally {
		if (truncated) reader.cancel().catch(() => undefined);
	}
	const all = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		all.set(chunk, at);
		at += chunk.byteLength;
	}
	return { bytes: all, truncated: truncated || cut, error };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * A page fetched as `agent`, `cookie` sent only to its own origin, each
 * redirect followed by hand once its target passes `refusalOf`, within the
 * page's time and size and the caller's budget of requests.
 */
export async function fetchPage(
	fetcher: SiteFetcher,
	page: string,
	given: {
		agent: string;
		cookie?: string | undefined;
		hosts: ReadonlySet<string>;
		budget: FetchBudget;
		timeoutMs?: number;
		maxBytes?: number;
		/** What it is asked for: a page's HTML unless said, as `Accept: text/markdown` asks its Markdown. */
		accept?: string;
		/** Any type read, a `robots.txt` or a page's Markdown, where a page's HTML alone is unless said. */
		anyType?: boolean;
		/** A gzipped body decompressed, to `maxBytes` again: a sitemap's `.xml.gz`. */
		gunzip?: boolean;
	},
): Promise<Fetched> {
	const fetched: Fetched = {
		asked: page,
		final: page,
		hops: [],
		status: null,
		headers: null,
		html: null,
		truncated: false,
		failed: null,
	};
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), given.timeoutMs ?? PAGE_TIMEOUT_MS);
	const origin = new URL(page).origin;
	try {
		let current = new URL(page);
		for (;;) {
			const refused = refusalOf(current, given.hosts);
			if (refused) {
				fetched.failed = { code: "refused", detail: `${current.href}: ${refused}` };
				return fetched;
			}
			if (given.budget.used >= given.budget.max) {
				fetched.failed = {
					code: "budget",
					detail: `the check's ${given.budget.max} requests to the site are spent`,
				};
				return fetched;
			}
			given.budget.used += 1;
			const headers: Record<string, string> = {
				"user-agent": given.agent,
				accept: given.accept ?? "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
			};
			if (given.cookie && current.origin === origin) headers.cookie = given.cookie;
			const response = await bounded(
				fetcher(current.href, {
					method: "GET",
					headers,
					redirect: "manual",
					signal: controller.signal,
				}),
				controller.signal,
			);
			fetched.final = current.href;
			fetched.status = response.status;
			fetched.headers = response.headers;
			const location = response.headers.get("location");
			if (REDIRECTS.has(response.status) && location) {
				response.body?.cancel().catch(() => undefined);
				let next: URL;
				try {
					next = new URL(location, current);
				} catch {
					fetched.failed = { code: "network", detail: `a redirect to ${location}, not a URL` };
					return fetched;
				}
				fetched.hops.push({ url: current.href, status: response.status, location: next.href });
				if (fetched.hops.length > MAX_REDIRECTS) {
					fetched.failed = {
						code: "redirects",
						detail: `more than ${MAX_REDIRECTS} redirects`,
					};
					return fetched;
				}
				current = next;
				continue;
			}
			const type = (response.headers.get("content-type") ?? "").toLowerCase();
			if (
				!given.anyType &&
				!type.includes("text/html") &&
				!type.includes("application/xhtml+xml")
			) {
				response.body?.cancel().catch(() => undefined);
				fetched.failed = { code: "not_html", detail: `answered ${type || "no content type"}` };
				return fetched;
			}
			const max = given.maxBytes ?? PAGE_MAX_BYTES;
			const read = await readCapped(response, max, controller.signal);
			if (given.gunzip && isGzip(read.bytes)) {
				const plain = await gunzipCapped(read.bytes, max, controller.signal, read.truncated);
				fetched.html = new TextDecoder().decode(plain.bytes);
				fetched.truncated = plain.truncated;
				fetched.gunzipped = true;
				fetched.gunzipError = plain.error;
				return fetched;
			}
			fetched.html = new TextDecoder().decode(read.bytes);
			fetched.truncated = read.truncated;
			return fetched;
		}
	} catch (error) {
		fetched.failed =
			error instanceof TimedOut || controller.signal.aborted
				? {
						code: "timeout",
						detail: `no answer within ${given.timeoutMs ?? PAGE_TIMEOUT_MS} ms`,
					}
				: { code: "network", detail: error instanceof Error ? error.message : String(error) };
		return fetched;
	} finally {
		clearTimeout(timer);
	}
}
