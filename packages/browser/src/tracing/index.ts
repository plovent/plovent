/*
 * Tracing headers: the visitor's distinct id, anonymous id, session id and
 * window id added to the page's own requests, so that the site's server knows
 * who it is serving. `@plovent/worker` reads them in a Cloudflare Worker and
 * sets the random ones, the anonymous id as `user.id` and the session as
 * `session.id`, on the request's span, which Cloudflare's Issues and traces
 * show beside each error and trace. The distinct id, which may be an email,
 * is never put on a span.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/browser/src/entrypoints/tracing-headers.ts (`patchFetch`,
 * `patchXHR`, `createFetchInitWithHeaders`, `getRequestUrl`) and
 * packages/browser/src/extensions/tracing-headers.ts, and `formatTraceparent`
 * from packages/core/src/traces/traceparent.ts.
 *
 * Changed for Plovent:
 * - The headers are Plovent's own, `x-plovent-distinct-id`,
 *   `x-plovent-session-id` and `x-plovent-window-id`: they carry Plovent's ids
 *   to the site's own server, and on a page still running posthog-js beside
 *   this client, posthog-js's `x-posthog-*` stay its own.
 * - `x-plovent-anonymous-id` too, posthog-js's have no such header: the
 *   visitor's anonymous id, random, which is what a Worker may hand to
 *   Cloudflare, as Plovent alone can tell whose it is.
 * - The page's own hostname is the default, rather than none: the integrations
 *   are for a site whose server is its Worker.
 * - Reading the session does not count as activity, and a page that has not
 *   started a session yet sends no session or window id rather than starting
 *   one, as `checkAndGetSessionAndWindowId(true)` would.
 * - Nothing is added where the visitor may not be captured, or to the client's
 *   own requests. While the client captures cookieless no id goes, as
 *   posthog-js sends no sentinel and no session then: the site's server
 *   learns of no visitor (a `traceparent` still goes).
 * - A W3C `traceparent` goes too, sampled, a new trace for each request that
 *   carries none (`traceparent: false` sends none). Cloudflare's traces take
 *   W3C Trace Context from an incoming request where the zone's **Incoming
 *   trace context** setting accepts it; its default, *Reject*, ignores it and
 *   Cloudflare starts its own trace, so sending one costs a header and breaks
 *   nothing
 *   (https://developers.cloudflare.com/observability/traces/configuration/#incoming-trace-context,
 *   as of 2026-10-30). The trace id sent is noted for replay's network
 *   capture (`trace-ids.ts`), so a recording's request carries it; where the
 *   site's Worker names its own trace id in `Server-Timing`
 *   (`@plovent/worker`), the recording keeps that one, Cloudflare's.
 */

import type { Client, Extension, ExtensionToken } from "../common/index.ts";
import { COOKIELESS_SENTINEL } from "../sentinel.ts";
import { noteSentTraceId, traceIdOfTraceparent } from "../trace-ids.ts";
import { patch } from "../web/patch.ts";

export const DISTINCT_ID_HEADER = "x-plovent-distinct-id";
export const ANONYMOUS_ID_HEADER = "x-plovent-anonymous-id";
export const SESSION_ID_HEADER = "x-plovent-session-id";
export const WINDOW_ID_HEADER = "x-plovent-window-id";
const TRACEPARENT_HEADER = "traceparent";
const TRACING_HEADERS = [
	SESSION_ID_HEADER,
	WINDOW_ID_HEADER,
	DISTINCT_ID_HEADER,
	ANONYMOUS_ID_HEADER,
	TRACEPARENT_HEADER,
];

const REQUEST_INIT_KEYS = [
	"attributionReporting",
	"body",
	"browsingTopics",
	"cache",
	"credentials",
	"dispatcher",
	"duplex",
	"integrity",
	"keepalive",
	"method",
	"mode",
	"priority",
	"redirect",
	"referrer",
	"referrerPolicy",
	"signal",
	"window",
];

export interface TracingHeadersOptions {
	/**
	 * The hostnames whose requests carry the headers. Default: the page's own
	 * (`location.hostname`), the site's server. An empty list sends none.
	 */
	hosts?: readonly string[] | undefined;
	/**
	 * Also send a W3C `traceparent`, a new trace for each request that has
	 * none, sampled (`-01`). On by default; `false` sends none. Cloudflare's
	 * traces join it where the zone accepts incoming trace context, and
	 * ignore it where the zone rejects it, the default
	 * (https://developers.cloudflare.com/observability/traces/configuration/#incoming-trace-context).
	 */
	traceparent?: boolean | undefined;
}

export interface TracingHeaders extends Extension {
	/** The hostnames whose requests carry the headers now. */
	readonly hosts: readonly string[];
}

/** The installed tracing headers, resolved without importing their implementation. */
export const TracingHeadersExtension = "tracingHeaders" as ExtensionToken<TracingHeaders>;

/** What the patches read the ids from: the client, as it stands at each request. */
interface TracingSource {
	headers(url: string): Record<string, string> | undefined;
}

const hasOwnProperty = (value: object, property: PropertyKey): boolean =>
	Object.prototype.hasOwnProperty.call(value, property);

const isFunction = (value: unknown): value is (...args: any[]) => any =>
	typeof value === "function";

const isObjectLike = (value: unknown): value is object =>
	(typeof value === "object" && value !== null) || isFunction(value);

const isRequest = (value: unknown): value is Request =>
	typeof Request !== "undefined" &&
	(value instanceof Request || Object.prototype.toString.call(value) === "[object Request]");

const pageHref = (): string | undefined =>
	(globalThis as { location?: { href?: string } }).location?.href;

const getRequestUrl = (url: URL | RequestInfo): string | undefined => {
	try {
		if (isRequest(url)) {
			return url.url;
		}
		return new URL(url instanceof URL ? url.toString() : String(url), pageHref()).toString();
	} catch {
		return undefined;
	}
};

// RequestInit is a WebIDL dictionary: native fetch reads known keys via property access, including inherited
// and non-enumerable properties. Avoid `{ ...init, headers }`, which can drop body/signal/duplex/etc. Instead,
// overlay only `headers` while forwarding every other lookup to the caller's original init object.
const createFetchInitWithHeaders = (
	init: RequestInit | undefined,
	headers: Headers,
): RequestInit | undefined => {
	if (init === undefined || init === null) {
		return { headers };
	}
	if (!isObjectLike(init)) {
		return undefined;
	}

	const originalInit = init as RequestInit & Record<PropertyKey, unknown>;

	if (typeof Proxy === "undefined" || typeof Reflect === "undefined") {
		// Older browsers without Proxy still get an inherited overlay, which preserves native fetch property lookup.
		const initWithHeaders = Object.create(originalInit) as RequestInit;
		Object.defineProperty(initWithHeaders, "headers", {
			configurable: true,
			enumerable: true,
			value: headers,
			writable: true,
		});
		return initWithHeaders;
	}

	const target: RequestInit & Record<PropertyKey, unknown> = { headers };

	return new Proxy(target, {
		get(target, property) {
			if (hasOwnProperty(target, property)) {
				return Reflect.get(target, property);
			}
			return Reflect.get(originalInit, property, originalInit);
		},
		has(target, property) {
			return hasOwnProperty(target, property) || property in originalInit;
		},
		ownKeys(target) {
			const keys = new Set<string | symbol>(Reflect.ownKeys(target));
			Reflect.ownKeys(originalInit).forEach((key) => keys.add(key));
			REQUEST_INIT_KEYS.forEach((key) => {
				if (key in originalInit) {
					keys.add(key);
				}
			});
			return Array.from(keys);
		},
		getOwnPropertyDescriptor(target, property) {
			const targetDescriptor = Reflect.getOwnPropertyDescriptor(target, property);
			if (targetDescriptor) {
				return targetDescriptor;
			}
			if (
				typeof property === "string" &&
				REQUEST_INIT_KEYS.includes(property) &&
				property in originalInit
			) {
				return {
					configurable: true,
					enumerable: true,
					get: () => Reflect.get(originalInit, property, originalInit),
				};
			}

			const descriptor = Reflect.getOwnPropertyDescriptor(originalInit, property);
			return descriptor ? { ...descriptor, configurable: true } : undefined;
		},
		getPrototypeOf() {
			return Object.getPrototypeOf(originalInit);
		},
	}) as RequestInit;
};

/** Sets the source's headers for `url` on `headers`: whether any were. A caller's own `traceparent` is kept. */
const addTracingHeaders = (source: TracingSource, url: string, headers: Headers): boolean => {
	const values = source.headers(url);
	if (!values) {
		return false;
	}
	let added = false;
	for (const [header, value] of Object.entries(values)) {
		if (header === TRACEPARENT_HEADER && headers.has(TRACEPARENT_HEADER)) {
			continue;
		}
		headers.set(header, value);
		added = true;
	}
	// The trace the request goes with, ours or the caller's, for a recording to keep beside it.
	if (values[TRACEPARENT_HEADER] !== undefined) {
		const traceId = traceIdOfTraceparent(headers.get(TRACEPARENT_HEADER));
		if (traceId) noteSentTraceId(url, traceId);
	}
	return added;
};

type FetchArgs = [URL | RequestInfo] | [URL | RequestInfo, RequestInit | undefined];

/** Patches the window's `fetch`; returns what restores it. */
export const patchFetch = (win: { fetch?: typeof fetch }, source: TracingSource): (() => void) =>
	patch(win as Record<string, any>, "fetch", (originalFetch: unknown) => {
		const next = originalFetch as typeof fetch;
		return function (this: unknown, url: URL | RequestInfo, init?: RequestInit | undefined) {
			const originalArgs = (arguments.length > 1 ? [url, init] : [url]) as FetchArgs;
			let fetchArgs = originalArgs;

			try {
				const requestUrl = getRequestUrl(url);
				if (requestUrl) {
					if (isRequest(url)) {
						// For fetch(Request, init), construct a new Request so init overrides are applied and the
						// caller's Request is not mutated. For fetch(url, init), avoid this because it exposes string
						// bodies as ReadableStreams to downstream wrappers in Safari.
						const req = new Request(url, init);
						addTracingHeaders(source, req.url, req.headers);
						fetchArgs = [req];
					} else {
						const headers = new Headers(isObjectLike(init) ? init.headers : undefined);
						if (addTracingHeaders(source, requestUrl, headers)) {
							const initWithHeaders = createFetchInitWithHeaders(init, headers);
							if (initWithHeaders) {
								fetchArgs = [url, initWithHeaders];
							}
						}
					}
				}
			} catch {
				fetchArgs = originalArgs;
			}

			return next.apply(this, fetchArgs);
		};
	});

/** Patches `XMLHttpRequest.prototype.open`; returns what restores it. */
export const patchXHR = (
	win: { XMLHttpRequest?: typeof XMLHttpRequest },
	source: TracingSource,
): (() => void) => {
	const prototype = win.XMLHttpRequest?.prototype;
	if (!prototype) {
		return () => {};
	}
	return patch(prototype as unknown as Record<string, any>, "open", (originalOpen: unknown) => {
		const next = originalOpen as XMLHttpRequest["open"];
		return function (
			this: XMLHttpRequest,
			method: string,
			url: string | URL,
			async = true,
			username?: string | null,
			password?: string | null,
		) {
			const headers = new Headers();
			const requestUrl = getRequestUrl(url);
			if (requestUrl) {
				addTracingHeaders(source, requestUrl, headers);
			}

			const result = next.call(this, method, url, async, username, password);

			TRACING_HEADERS.forEach((header) => {
				const value = headers.get(header);
				if (value) {
					try {
						this.setRequestHeader(header, value);
					} catch {
						// Do not let tracing header injection break the host app's XHR.
					}
				}
			});

			return result;
		};
	});
};

const hex = (bytes: number): string => {
	const values = new Uint8Array(bytes);
	globalThis.crypto.getRandomValues(values);
	return Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("");
};

/** A W3C `traceparent` for a new, sampled trace: `00-<trace id>-<span id>-01`. */
export const newTraceparent = (): string | undefined => {
	try {
		const traceId = hex(16);
		const spanId = hex(8);
		// all-zero ids are invalid, and vanishingly unlikely
		if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) {
			return undefined;
		}
		return `00-${traceId}-${spanId}-01`;
	} catch {
		return undefined;
	}
};

/** The headers for the client's current visitor, session and window, for a request to `hosts`. */
export const tracingSource = (
	client: Client,
	hosts: () => readonly string[],
	traceparent: boolean,
): TracingSource => ({
	headers(url) {
		let hostname: string;
		try {
			hostname = new URL(url).hostname;
		} catch {
			// If the URL is invalid, we skip adding tracing headers
			return undefined;
		}
		if (!hosts().includes(hostname) || client.isIngestionEndpoint?.(url) || !client.canCapture) {
			return undefined;
		}
		const values: Record<string, string> = {};
		if (!client.cookieless) {
			// Read as it stands: a request is not activity, and starts no session.
			const { sessionId, windowId } = client.session;
			if (sessionId) values[SESSION_ID_HEADER] = sessionId;
			if (windowId) values[WINDOW_ID_HEADER] = windowId;
			const distinctId = client.distinctId;
			if (distinctId && distinctId !== COOKIELESS_SENTINEL) values[DISTINCT_ID_HEADER] = distinctId;
			const anonymousId = client.anonymousId;
			if (anonymousId && anonymousId !== COOKIELESS_SENTINEL) {
				values[ANONYMOUS_ID_HEADER] = anonymousId;
			}
		}
		if (traceparent) {
			const value = newTraceparent();
			if (value) values[TRACEPARENT_HEADER] = value;
		}
		return Object.keys(values).length > 0 ? values : undefined;
	},
});

/** The page's own hostname, where there is a page. */
const pageHostname = (): string | undefined =>
	(globalThis as { location?: { hostname?: string } }).location?.hostname || undefined;

/** Tracing headers on the page's own requests, or on `hosts`'. */
export const tracingHeaders = (options: TracingHeadersOptions = {}): TracingHeaders => {
	let restoreFetch: (() => void) | undefined;
	let restoreXHR: (() => void) | undefined;
	let configured: readonly string[] = [];

	const stop = (): void => {
		restoreFetch?.();
		restoreXHR?.();
		restoreFetch = undefined;
		restoreXHR = undefined;
	};

	return {
		name: TracingHeadersExtension,
		get hosts() {
			return configured;
		},
		setup: (client: Client) => {
			const own = pageHostname();
			configured = options.hosts ? [...options.hosts] : own ? [own] : [];
			const win = globalThis as { fetch?: typeof fetch; XMLHttpRequest?: typeof XMLHttpRequest };
			if (configured.length === 0) {
				return;
			}
			const source = tracingSource(client, () => configured, options.traceparent !== false);
			if (typeof win.fetch === "function") {
				restoreFetch = patchFetch(win, source);
			}
			restoreXHR = patchXHR(win, source);
		},
		dispose: stop,
	};
};
