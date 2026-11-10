// Portions of this file are derived from getsentry/sentry-javascript
// Copyright (c) 2012 Functional Software, Inc. dba Sentry
// Licensed under the MIT License: https://github.com/getsentry/sentry-javascript/blob/develop/LICENSE

/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/external/network-plugin.ts,
 * itself adopted from https://github.com/rrweb-io/rrweb/pull/1105 (MIT,
 * (c) rrweb contributors): `rrweb/network@1`, a recording's network requests.
 *
 * Changed for Plovent: fetch is wrapped only by posthog-js's newer wrapper,
 * which calls the page's fetch before it reads anything, so a rejection keeps
 * the page's own call stack; the older one, which posthog-js keeps behind
 * `__preview_replay_sync_fetch` for recorders loaded from its CDN by older
 * SDKs, is not ported.
 */

import {
	defaultNetworkOptions,
	effectivePayloadLimitBytes,
	isInitialMaskFallback,
} from "./network-config.ts";
import { isHostOnDenyList } from "./denylist.ts";
import type {
	CapturedNetworkRequest,
	Headers,
	InitiatorType,
	NetworkRecordOptions,
} from "./network-types.ts";
import { patch } from "./patch.ts";
import type { listenerHandler } from "./rrweb-types.ts";
import { TRACE_ID, takeSentTraceId } from "../trace-ids.ts";

/** What a plugin's observer is given: the recorded window, or an iframe's. */
type IWindow = Window & typeof globalThis;

export type NetworkData = {
	requests: CapturedNetworkRequest[];
	isInitial?: boolean;
};

type networkCallback = (data: NetworkData) => void;

/** The plugin's logger: the recorder's, through the options; quiet without one. */
export interface NetworkLogger {
	warn: (...args: unknown[]) => void;
	error: (...args: unknown[]) => void;
}

type NetworkPluginOptions = NetworkRecordOptions & { logger?: NetworkLogger };

const quiet: NetworkLogger = { warn: () => {}, error: () => {} };
let logger: NetworkLogger = quiet;

const isNavigationTiming = (entry: PerformanceEntry): entry is PerformanceNavigationTiming =>
	entry.entryType === "navigation";
const isResourceTiming = (entry: PerformanceEntry): entry is PerformanceResourceTiming =>
	entry.entryType === "resource";

type ObservedPerformanceEntry = (PerformanceNavigationTiming | PerformanceResourceTiming) & {
	responseStatus?: number;
};

const isObject = (value: unknown): value is Record<string, any> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const isFormData = (x: unknown): x is FormData =>
	typeof FormData !== "undefined" && x instanceof FormData;
const isFile = (x: unknown): x is File => typeof File !== "undefined" && x instanceof File;
const isDocument = (x: unknown): x is Document =>
	typeof Document !== "undefined" && x instanceof Document;

/** posthog-js's `formDataToQuery`: a form's fields as a query string, a file by its name. */
const formDataToQuery = (formdata: FormData): string => {
	const pairs: string[] = [];
	formdata.forEach((val, key) => {
		// the key might be literally the string undefined for e.g. if {undefined: 'something'}
		if (val === undefined || key === undefined || key === "undefined") {
			return;
		}
		pairs.push(
			`${encodeURIComponent(key)}=${encodeURIComponent(isFile(val) ? val.name : val.toString())}`,
		);
	});
	return pairs.join("&");
};

export function findLast<T>(array: Array<T>, predicate: (value: T) => boolean): T | undefined {
	const length = array.length;
	for (let i = length - 1; i >= 0; i -= 1) {
		if (predicate(array[i] as T)) {
			return array[i];
		}
	}
	return undefined;
}

const noopHandler: listenerHandler = () => {
	//
};

// a partial navigation entry is readable before load and the observer delivers it again once complete.
// readiness turns `complete` before the load event fires, so only a non-zero `loadEventEnd` is final
function isCompletedNavigationTiming(
	win: IWindow,
	entry: PerformanceEntry,
): entry is PerformanceNavigationTiming {
	return (
		isNavigationTiming(entry) && win.document?.readyState === "complete" && entry.loadEventEnd > 0
	);
}

// an `entryTypes` observation never delivers an entry that completed before it started
function completedNavigationEntries(win: IWindow): PerformanceNavigationTiming[] {
	if (win.document?.readyState !== "complete") {
		return [];
	}
	return win.performance
		.getEntriesByType("navigation")
		.filter((entry): entry is PerformanceNavigationTiming =>
			isCompletedNavigationTiming(win, entry),
		);
}

// if we are only observing timings then we could have a single observer for all types, with buffer true,
// but we are going to filter by initiatorType _if we are wrapping fetch and xhr as the wrapped functions
// will deal with those.
// so we have a block which captures requests from before fetch/xhr is wrapped
// these are marked `isInitial` so playback can display them differently if needed
// they will never have method/status/headers/body because they are pre-wrapping that provides that
// resource entries stay behind `recordInitialRequests`, the navigation entry is the document load
// timing the waterfall is built from, so it is read whenever navigation is observed at all
function initialEntries(
	win: IWindow,
	options: Required<NetworkRecordOptions>,
): ObservedPerformanceEntry[] {
	if (options.recordInitialRequests) {
		return win.performance
			.getEntries()
			.filter(
				(entry): entry is ObservedPerformanceEntry =>
					isCompletedNavigationTiming(win, entry) ||
					(isResourceTiming(entry) &&
						options.initiatorTypes.includes(entry.initiatorType as InitiatorType)),
			);
	}
	return options.performanceEntryTypeToObserve.includes("navigation")
		? completedNavigationEntries(win)
		: [];
}

// undefined means this frame cannot observe performance entries, so the caller can tell
// "nothing to tear down" apart from "nothing started here"
function initPerformanceObserver(
	cb: networkCallback,
	win: IWindow,
	options: Required<NetworkRecordOptions>,
): listenerHandler | undefined {
	// Masking errors are isolated per record. Guard initial entry collection/preparation too:
	// rrweb tears down all registered observers if plugin initialization throws.
	try {
		cb({
			requests: initialEntries(win, options).flatMap((entry) =>
				prepareRequest(win, {
					entry,
					method: undefined,
					status: undefined,
					networkRequest: {},
					isInitial: true,
				}),
			),
			isInitial: true,
		});
	} catch (e) {
		logger.error("Failed to capture initial performance entries for network capture", e);
	}
	// some frames have no PerformanceObserver, or one without the static list of entry types,
	// so live network capture is not available there
	const performanceObserverClass = win.PerformanceObserver as
		| typeof PerformanceObserver
		| undefined;
	const supportedEntryTypes = performanceObserverClass?.supportedEntryTypes;
	if (!performanceObserverClass || !Array.isArray(supportedEntryTypes)) {
		return undefined;
	}
	const entryTypes = supportedEntryTypes.filter((x) =>
		options.performanceEntryTypeToObserve.includes(x),
	);
	if (!entryTypes.length) {
		// observe() throws when it is given no valid entry type
		return undefined;
	}

	const observer = new performanceObserverClass((entries) => {
		// if recordBody or recordHeaders is true then we don't want to record fetch or xhr here
		// as the wrapped functions will do that. Otherwise, this filter becomes a noop
		// because we do want to record them here
		const wrappedInitiatorFilter = (entry: ObservedPerformanceEntry) =>
			options.recordBody || options.recordHeaders
				? entry.initiatorType !== "xmlhttprequest" && entry.initiatorType !== "fetch"
				: true;

		const performanceEntries = entries
			.getEntries()
			.filter(
				(entry): entry is ObservedPerformanceEntry =>
					isNavigationTiming(entry) ||
					(isResourceTiming(entry) &&
						options.initiatorTypes.includes(entry.initiatorType as InitiatorType) &&
						wrappedInitiatorFilter(entry)),
			);

		cb({
			requests: performanceEntries.flatMap((entry) =>
				prepareRequest(win, { entry, method: undefined, status: undefined, networkRequest: {} }),
			),
		});
	});
	// initial records are gathered above, so we don't need to observe and buffer each type separately
	observer.observe({ entryTypes });
	return () => {
		observer.disconnect();
	};
}

function shouldRecordHeaders(
	type: "request" | "response",
	recordHeaders: NetworkRecordOptions["recordHeaders"],
): boolean {
	return !!recordHeaders && (typeof recordHeaders === "boolean" || recordHeaders[type]);
}

function isRequest(value: unknown): value is Request {
	if (typeof Request === "undefined") {
		return false;
	}
	if (value instanceof Request) {
		return true;
	}
	try {
		return Object.prototype.toString.call(value) === "[object Request]";
	} catch {
		return false;
	}
}

// binary/asset bodies are large and useless for replay debugging (and capturing an image body
// duplicates what the recording already shows), so we never record them even when recordBody is on
export const NEVER_RECORD_BODY_CONTENT_TYPES = [
	"image/",
	"video/",
	"audio/",
	"font/",
	"application/octet-stream",
	"application/pdf",
	"application/zip",
	"application/wasm",
];

export function shouldRecordBody({
	type,
	recordBody,
	headers,
	url,
}: {
	type: "request" | "response";
	headers: Headers;
	url: string | URL | RequestInfo;
	recordBody: NetworkRecordOptions["recordBody"] | null;
}): boolean {
	function matchesContentType(contentTypes: string[]) {
		const contentTypeHeader = Object.keys(headers).find(
			(key) => key.toLowerCase() === "content-type",
		);
		const contentType = contentTypeHeader && headers[contentTypeHeader];
		return contentTypes.some((ct) => contentType?.toLowerCase().includes(ct));
	}

	/**
	 * particularly in canvas applications we see many requests to blob URLs
	 * e.g. blob:https://video_url
	 * these blob/object URLs are local to the browser, we can never capture that body
	 * so we can just return false here
	 */
	function isBlobURL(url: string | URL | RequestInfo): boolean {
		try {
			if (typeof url === "string") {
				return url.startsWith("blob:");
			}
			if (url instanceof URL) {
				return url.protocol === "blob:";
			}
			if (isRequest(url)) {
				return isBlobURL(url.url);
			}
			return false;
		} catch {
			return false;
		}
	}
	if (!recordBody) return false;
	if (isBlobURL(url)) return false;
	// never record binary/asset bodies, regardless of the recordBody setting
	if (matchesContentType(NEVER_RECORD_BODY_CONTENT_TYPES)) return false;
	if (typeof recordBody === "boolean") return true;
	if (Array.isArray(recordBody)) return matchesContentType(recordBody);
	const recordBodyType = recordBody[type];
	if (typeof recordBodyType === "boolean") return recordBodyType;
	return matchesContentType(recordBodyType);
}

async function getRequestPerformanceEntry(
	win: IWindow,
	initiatorType: string,
	url: string,
	start?: number,
	end?: number,
	attempt = 0,
): Promise<PerformanceResourceTiming | null> {
	if (attempt > 10) {
		logger.warn("Failed to get performance entry for request", { url, initiatorType });
		return null;
	}
	const urlPerformanceEntries = win.performance.getEntriesByName(
		url,
	) as PerformanceResourceTiming[];
	const performanceEntry = findLast(
		urlPerformanceEntries,
		(entry) =>
			isResourceTiming(entry) &&
			entry.initiatorType === initiatorType &&
			(start === undefined || entry.startTime >= start) &&
			(end === undefined || entry.startTime <= end),
	);
	if (!performanceEntry) {
		await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
		return getRequestPerformanceEntry(win, initiatorType, url, start, end, attempt + 1);
	}
	return performanceEntry;
}

/**
 * According to MDN https://developer.mozilla.org/en-US/docs/Web/API/XMLHttpRequest/response
 * xhr response is typed as any but can be an ArrayBuffer, a Blob, a Document, a JavaScript object,
 * or a string, depending on the value of XMLHttpRequest.responseType, that contains the response entity body.
 *
 * XHR request body is Document | XMLHttpRequestBodyInit | null | undefined
 */
function _tryReadXHRBody({
	body,
	options,
	url,
}: {
	body: unknown;
	options: NetworkRecordOptions;
	url: string | URL | RequestInfo;
}): string | null {
	if (body === null || body === undefined) {
		return null;
	}

	const { hostname, isHostDenied } = isHostOnDenyList(url as string | URL | Request, options);
	if (isHostDenied) {
		return `${hostname} is in deny list`;
	}

	if (typeof body === "string") {
		return body;
	}

	if (isDocument(body)) {
		return body.textContent;
	}

	if (isFormData(body)) {
		return formDataToQuery(body);
	}

	if (isObject(body)) {
		try {
			return JSON.stringify(body);
		} catch {
			return "[SessionReplay] Failed to stringify response object";
		}
	}

	return `[SessionReplay] Cannot read body of type ${Object.prototype.toString.call(body)}`;
}

function initXhrObserver(
	cb: networkCallback,
	win: IWindow,
	options: Required<NetworkRecordOptions>,
): listenerHandler {
	if (!options.initiatorTypes.includes("xmlhttprequest")) {
		return () => {
			//
		};
	}
	const recordRequestHeaders = shouldRecordHeaders("request", options.recordHeaders);
	const recordResponseHeaders = shouldRecordHeaders("response", options.recordHeaders);

	const restorePatch = patch(
		win.XMLHttpRequest.prototype,
		"open",
		(originalOpen: unknown) =>
			function (
				this: XMLHttpRequest,
				method: string,
				url: string | URL,
				async = true,
				username?: string | null,
				password?: string | null,
			) {
				// because this function is returned in its actual context `this` _is_ an XMLHttpRequest
				const xhr = this;

				// All of the capture instrumentation below runs _before_ we delegate to the original
				// `open`. If any of it throws (e.g. `new Request(url)` rejecting a URL/method the host
				// application would have handled), we must not let that exception escape into the host's
				// `xhr.open()` call and misattribute a failure to session replay. Wrap it so that if
				// instrumentation fails we degrade gracefully and the original request still proceeds.
				try {
					const req = new Request(url);
					const networkRequest: Partial<CapturedNetworkRequest> = {};
					let start: number | undefined;
					let end: number | undefined;

					const requestHeaders: Headers = {};
					const originalSetRequestHeader = xhr.setRequestHeader.bind(xhr);
					xhr.setRequestHeader = (header: string, value: string) => {
						requestHeaders[header] = value;
						return originalSetRequestHeader(header, value);
					};
					if (recordRequestHeaders) {
						networkRequest.requestHeaders = requestHeaders;
					}

					const originalSend = xhr.send.bind(xhr);
					xhr.send = (body) => {
						if (
							shouldRecordBody({
								type: "request",
								headers: requestHeaders,
								url,
								recordBody: options.recordBody,
							})
						) {
							networkRequest.requestBody = _tryReadXHRBody({ body, options, url });
						}
						start = win.performance.now();
						return originalSend(body);
					};

					// Cleanup function to remove all event listeners and prevent memory leaks
					const cleanup = (): void => {
						xhr.removeEventListener("readystatechange", readyStateListener);
						xhr.removeEventListener("error", cleanup);
						xhr.removeEventListener("abort", cleanup);
						xhr.removeEventListener("timeout", cleanup);
					};

					const readyStateListener = (): void => {
						if (xhr.readyState !== xhr.DONE) {
							return;
						}

						// Clean up all listeners immediately when done to prevent memory leaks
						cleanup();

						end = win.performance.now();
						const responseHeaders: Headers = {};
						const rawHeaders = xhr.getAllResponseHeaders();
						const headers = rawHeaders.trim().split(/[\r\n]+/);
						for (const line of headers) {
							const parts = line.split(": ");
							const header = parts.shift();
							const value = parts.join(": ");
							if (header) {
								responseHeaders[header] = value;
							}
						}
						if (recordResponseHeaders) {
							networkRequest.responseHeaders = responseHeaders;
						} else {
							keepRayId(networkRequest, responseHeaders);
						}
						if (
							shouldRecordBody({
								type: "response",
								headers: responseHeaders,
								url,
								recordBody: options.recordBody,
							})
						) {
							networkRequest.responseBody = _tryReadXHRBody({ body: xhr.response, options, url });
						}
						getRequestPerformanceEntry(win, "xmlhttprequest", req.url, start, end)
							.then((entry) => {
								const requests = prepareRequest(win, {
									entry,
									method,
									status: xhr?.status,
									networkRequest,
									start,
									end,
									url: url.toString(),
									initiatorType: "xmlhttprequest",
								});
								cb({ requests });
							})
							.catch(() => {
								//
							});
					};

					xhr.addEventListener("readystatechange", readyStateListener);
					// Also clean up on error, abort, and timeout to prevent memory leaks
					xhr.addEventListener("error", cleanup);
					xhr.addEventListener("abort", cleanup);
					xhr.addEventListener("timeout", cleanup);
				} catch (e) {
					logger.error("Failed to instrument XHR for network capture", e);
				}

				(originalOpen as XMLHttpRequest["open"]).call(
					xhr,
					method,
					url.toString(),
					async,
					username,
					password,
				);
			},
	);
	return () => {
		restorePatch();
	};
}

/**
 *  Check if this PerformanceEntry is either a PerformanceResourceTiming or a PerformanceNavigationTiming
 *  NB PerformanceNavigationTiming extends PerformanceResourceTiming
 *  Here we don't care which interface it implements as both expose `serverTimings`
 */
const exposesServerTiming = (event: PerformanceEntry | null): event is PerformanceResourceTiming =>
	event !== null && (event.entryType === "navigation" || event.entryType === "resource");

/**
 * Cloudflare's Ray ID for the request, `cf-ray`, which names it in
 * Cloudflare's logs and traces. Plovent's addition: it is kept for every
 * request recorded, whether or not headers are, so that a failed request in a
 * recording leads to what Cloudflare kept of it. It names a request, not a
 * person.
 */
const RAY_HEADER = "cf-ray";

/** Keeps the response's `cf-ray` where its other headers are not recorded. */
function keepRayId(networkRequest: Partial<CapturedNetworkRequest>, headers: Headers): void {
	const ray = Object.entries(headers).find(([header]) => header.toLowerCase() === RAY_HEADER)?.[1];
	if (ray) {
		networkRequest.responseHeaders = { [RAY_HEADER]: ray };
	}
}

/** The Ray ID a `Server-Timing: cf-ray;desc="…"` entry names, as `@plovent/worker` adds it. */
function rayIdOfServerTiming(entry: PerformanceResourceTiming): string | undefined {
	for (const timing of entry.serverTiming || []) {
		if (timing.name === RAY_HEADER && /^[0-9a-f]{16}(-[A-Z]{3})?$/i.test(timing.description)) {
			return timing.description;
		}
	}
	return undefined;
}

/**
 * The Worker's own trace id, which `@plovent/worker` names in
 * `Server-Timing: cf-trace;desc="…"`: the id Cloudflare keeps the request's
 * trace and logs under (`tracing.getActiveSpan().spanContext().traceId`).
 * Plovent's addition, as the Ray ID is.
 */
const TRACE_TIMING = "cf-trace";

function traceIdOfServerTiming(entry: PerformanceResourceTiming): string | undefined {
	for (const timing of entry.serverTiming || []) {
		if (timing.name === TRACE_TIMING && TRACE_ID.test(timing.description)) {
			return timing.description;
		}
	}
	return undefined;
}

// entry times count from the recorded frame's time origin, so the epoch base must come from that frame's clock
function prepareRequest(
	win: IWindow,
	{
		entry,
		method,
		status,
		networkRequest,
		isInitial,
		start,
		end,
		url,
		initiatorType,
	}: {
		entry: PerformanceResourceTiming | null;
		method: string | undefined;
		status: number | undefined;
		networkRequest: Partial<CapturedNetworkRequest>;
		isInitial?: boolean | undefined;
		start?: number | undefined;
		end?: number | undefined;
		// if there is no performance observer entry, we still need to know the url
		url?: string | undefined;
		// if there is no performance observer entry, we can provide the initiatorType
		initiatorType?: string | undefined;
	},
): CapturedNetworkRequest[] {
	start = entry ? entry.startTime : start;
	end = entry ? entry.responseEnd : end;

	// kudos to sentry javascript sdk for excellent background on why to use Date.now() here
	// https://github.com/getsentry/sentry-javascript/blob/e856e40b6e71a73252e788cd42b5260f81c9c88e/packages/utils/src/time.ts#L70
	// can't start observer if performance.now() is not available
	const timeOrigin = Math.floor(Date.now() - win.performance.now());
	// clickhouse can't ingest timestamps that are floats
	// (in this case representing fractions of a millisecond we don't care about anyway)
	// use timeOrigin if we really can't gather a start time
	const timestamp = Math.floor(timeOrigin + (start || 0));

	// toJSON() keeps browser objects such as PerformanceServerTiming,
	// and postMessage from a cross-origin iframe cannot clone them
	const entryJSON = entry ? JSON.parse(JSON.stringify(entry.toJSON())) : { name: url };
	// A Worker using `@plovent/worker` names its Ray ID in `Server-Timing`, which the timing
	// entry carries where the response's own headers are not read.
	const rayFromTiming = exposesServerTiming(entry) ? rayIdOfServerTiming(entry) : undefined;
	const responseHeaders =
		networkRequest.responseHeaders ?? (rayFromTiming ? { [RAY_HEADER]: rayFromTiming } : undefined);
	// The request's trace: the one the tracing headers sent with it, taken whatever else is
	// known so no later request has it, unless its Worker named Cloudflare's own.
	const requestUrl = typeof entryJSON.name === "string" ? entryJSON.name : url;
	const sentTraceId = requestUrl ? takeSentTraceId(requestUrl, timestamp) : undefined;
	const traceId =
		(exposesServerTiming(entry) ? traceIdOfServerTiming(entry) : undefined) ?? sentTraceId;

	const requests: CapturedNetworkRequest[] = [
		{
			...entryJSON,
			startTime: start === undefined ? undefined : Math.round(start),
			endTime: end === undefined ? undefined : Math.round(end),
			timeOrigin,
			timestamp,
			method,
			initiatorType: initiatorType
				? (initiatorType as InitiatorType)
				: entry
					? (entry.initiatorType as InitiatorType)
					: undefined,
			status,
			requestHeaders: networkRequest.requestHeaders,
			requestBody: networkRequest.requestBody,
			responseHeaders,
			responseBody: networkRequest.responseBody,
			...(traceId ? { traceId } : {}),
			isInitial,
		},
	];

	if (exposesServerTiming(entry)) {
		for (const timing of entry.serverTiming || []) {
			requests.push({
				timeOrigin,
				timestamp,
				startTime: Math.round(entry.startTime),
				name: timing.name,
				duration: timing.duration,
				// the spec has a closed list of possible types
				// https://developer.mozilla.org/en-US/docs/Web/API/PerformanceEntry/entryType
				// but, we need to know this was a server timing so that we know to
				// match it to the appropriate navigation or resource timing
				// that matching will have to be on timestamp and $current_url
				entryType: "serverTiming",
			});
		}
	}

	return requests;
}

const contentTypePrefixDenyList = ["video/", "audio/"];

function _checkForCannotReadResponseBody({
	r,
	options,
	url,
}: {
	r: Response;
	options: NetworkRecordOptions;
	url: string | URL | RequestInfo;
}): string | null {
	if (r.headers.get("Transfer-Encoding") === "chunked") {
		return "Chunked Transfer-Encoding is not supported";
	}

	// `get` and `has` are case-insensitive
	// but return the header value with the casing that was supplied
	const contentType = r.headers.get("Content-Type")?.toLowerCase();
	const contentTypeIsDenied = contentTypePrefixDenyList.some((prefix) =>
		contentType?.startsWith(prefix),
	);
	if (contentType && contentTypeIsDenied) {
		return `Content-Type ${contentType} is not supported`;
	}

	const { hostname, isHostDenied } = isHostOnDenyList(url as string | URL | Request, options);
	if (isHostDenied) {
		return `${hostname} is in deny list`;
	}

	return null;
}

function isReadableStreamBody(body: unknown): body is ReadableStream<Uint8Array> {
	return isObject(body) && typeof body.getReader === "function" && typeof body.tee === "function";
}

// reading a body must never hold up the page's request for long, so we cap every read attempt
const BODY_READ_TIMEOUT_MS = 500;
const BODY_READ_TIMEOUT_MESSAGE = "[SessionReplay] Timeout while trying to read body";
const BODY_READ_FAILED_MESSAGE = "[SessionReplay] Failed to read body";

function bodyReadFailedMessage(reason: unknown): string {
	return `${BODY_READ_FAILED_MESSAGE}: ${String(reason)}`;
}

function bodyTooLargeMessage(limitBytes: number): string {
	return `[SessionReplay] Body too large to record (> ${limitBytes} bytes)`;
}

// when the body declares a content-length over the limit we can skip reading it entirely.
// this trusts content-length the same way network-config.ts enforcePayloadSizeLimit does.
// known accepted risk: for a compressed response content-length is the compressed size while the
// streaming reader counts decoded bytes, so a body that is over the limit compressed but under it
// decoded is dropped to the placeholder rather than recorded. it never breaks the page, so we accept it.
export function _contentLengthExceedsLimit(r: Request | Response, limitBytes: number): boolean {
	try {
		const headerValue = r.headers?.get?.("content-length");
		if (!headerValue) {
			return false;
		}
		const contentLength = parseInt(headerValue, 10);
		return Number.isFinite(contentLength) && contentLength > limitBytes;
	} catch {
		return false;
	}
}

export function _readBody(r: Request | Response, options: NetworkRecordOptions): Promise<string> {
	if (!options.streamNetworkBody) {
		return _tryReadBody(r);
	}
	const limitBytes = effectivePayloadLimitBytes(options);
	// skip the read for bodies the headers already tell us are over the limit
	if (_contentLengthExceedsLimit(r, limitBytes)) {
		return Promise.resolve(bodyTooLargeMessage(limitBytes));
	}
	return _tryReadBodyStreaming(r, limitBytes);
}

function _tryReadBody(r: Request | Response): Promise<string> {
	return new Promise((resolve) => {
		const timeout = setTimeout(() => resolve(BODY_READ_TIMEOUT_MESSAGE), BODY_READ_TIMEOUT_MS);
		try {
			r.clone()
				.text()
				.then(
					(txt) => resolve(txt),
					(reason: unknown) => resolve(bodyReadFailedMessage(reason)),
				)
				.finally(() => clearTimeout(timeout));
		} catch {
			clearTimeout(timeout);
			resolve(BODY_READ_FAILED_MESSAGE);
		}
	});
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
	const merged = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return merged;
}

// Reads a clone of the body chunk by chunk, stopping as soon as the running total exceeds the
// limit, so a very large body is never fully buffered. Like _tryReadBody it only ever reads a
// clone (never the stream the page consumes) and is guaranteed to resolve, never reject.
export function _tryReadBodyStreaming(r: Request | Response, limitBytes: number): Promise<string> {
	return new Promise((resolve) => {
		let settled = false;
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

		function cancel(): void {
			try {
				void reader?.cancel().catch(() => {});
			} catch {
				// the reader may already be released; nothing to clean up
			}
		}

		// resolving always releases the reader, so a slow/hung stream stops being pulled (and stops
		// buffering the clone) the moment we settle — whether via success, the cap, an error, or the timeout
		function done(value: string): void {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timeout);
			cancel();
			resolve(value);
		}

		const timeout = setTimeout(() => done(BODY_READ_TIMEOUT_MESSAGE), BODY_READ_TIMEOUT_MS);

		let clone: Request | Response;
		try {
			clone = r.clone();
		} catch {
			done(BODY_READ_FAILED_MESSAGE);
			return;
		}

		const body = clone.body;
		// no readable stream (or no TextDecoder) available — fall back to the buffered read of the clone
		if (!isReadableStreamBody(body) || typeof TextDecoder === "undefined") {
			try {
				clone.text().then(
					(txt) => done(txt),
					(reason: unknown) => done(bodyReadFailedMessage(reason)),
				);
			} catch {
				done(BODY_READ_FAILED_MESSAGE);
			}
			return;
		}

		try {
			reader = body.getReader();
		} catch {
			done(BODY_READ_FAILED_MESSAGE);
			return;
		}
		const reading = reader;

		const chunks: Uint8Array[] = [];
		let received = 0;

		function pump(): void {
			reading.read().then(
				({ done: streamDone, value }) => {
					// already resolved (e.g. the timeout fired) — stop reading and release the stream
					if (settled) {
						cancel();
						return;
					}

					if (streamDone) {
						done(new TextDecoder().decode(concatChunks(chunks, received)));
						return;
					}

					if (value) {
						if (received + value.byteLength > limitBytes) {
							done(bodyTooLargeMessage(limitBytes));
							return;
						}
						received += value.byteLength;
						chunks.push(value);
					}

					pump();
				},
				(reason: unknown) => done(bodyReadFailedMessage(reason)),
			);
		}

		pump();
	});
}

function _tryReadRequestBody({
	r,
	options,
	url,
}: {
	r: Request;
	options: NetworkRecordOptions;
	url: string | URL | RequestInfo;
}): Promise<string> {
	const { hostname, isHostDenied } = isHostOnDenyList(url as string | URL | Request, options);
	if (isHostDenied) {
		return Promise.resolve(`${hostname} is in deny list`);
	}

	return _readBody(r, options);
}

function _tryReadResponseBody({
	r,
	options,
	url,
}: {
	r: Response;
	options: NetworkRecordOptions;
	url: string | URL | RequestInfo;
}): Promise<string> {
	const cannotReadBodyReason: string | null = _checkForCannotReadResponseBody({ r, options, url });
	if (cannotReadBodyReason !== null) {
		return Promise.resolve(cannotReadBodyReason);
	}

	return _readBody(r, options);
}

function initFetchObserver(
	cb: networkCallback,
	win: IWindow,
	options: Required<NetworkRecordOptions>,
): listenerHandler {
	if (!options.initiatorTypes.includes("fetch")) {
		return () => {
			//
		};
	}
	const recordRequestHeaders = shouldRecordHeaders("request", options.recordHeaders);
	const recordResponseHeaders = shouldRecordHeaders("response", options.recordHeaders);

	const restorePatch = patch(win, "fetch", (fetchNext: unknown) => {
		const originalFetch = fetchNext as typeof fetch;
		return function (url: URL | RequestInfo, init?: RequestInit) {
			// Constructing the capture Request happens _before_ we delegate to the original fetch, so
			// if it throws (e.g. a URL/method the host application would have handled) we must not let
			// that exception escape and misattribute a failure to session replay. Degrade gracefully and
			// let the original request still proceed.
			let req: Request;
			try {
				req = new Request(url, init);
			} catch (e) {
				logger.error("Failed to instrument fetch for network capture", e);
				try {
					return Promise.resolve(originalFetch(url, init));
				} catch (fetchError) {
					return Promise.reject(fetchError as Error);
				}
			}
			const networkRequest: Partial<CapturedNetworkRequest> = {};
			let start: number | undefined;
			let end: number | undefined;

			// Start body capture without awaiting it. The host fetch must be invoked in the application's
			// synchronous call stack so a native rejection retains the application call site.
			// Body capture must reach req.clone() before its first yield: downstream fetch can consume req
			// immediately for Request inputs, making any later clone fail.
			const requestCapture = (async () => {
				try {
					const requestHeaders: Headers = {};
					req.headers.forEach((value: string, header: string) => {
						requestHeaders[header] = value;
					});
					if (recordRequestHeaders) {
						networkRequest.requestHeaders = requestHeaders;
					}
					// Check the caller-supplied body, not req.body: Request normalizes all non-null bodies
					// to a ReadableStream, but only an original ReadableStream would be locked by req.clone().text().
					const requestBodyIsReadableStream = isReadableStreamBody(init?.body);
					if (
						!requestBodyIsReadableStream &&
						shouldRecordBody({
							type: "request",
							headers: requestHeaders,
							url,
							recordBody: options.recordBody,
						})
					) {
						networkRequest.requestBody = await _tryReadRequestBody({ r: req, options, url });
					}
				} catch (e) {
					logger.error("Failed to record fetch request for network capture", e);
				}
			})();

			const captureResponse = async (res: Response): Promise<void> => {
				try {
					const responseHeaders: Headers = {};
					res.headers.forEach((value: string, header: string) => {
						responseHeaders[header] = value;
					});
					if (recordResponseHeaders) {
						networkRequest.responseHeaders = responseHeaders;
					} else {
						keepRayId(networkRequest, responseHeaders);
					}
					if (
						shouldRecordBody({
							type: "response",
							headers: responseHeaders,
							url,
							recordBody: options.recordBody,
						})
					) {
						networkRequest.responseBody = await _tryReadResponseBody({ r: res, options, url });
					}
				} catch (e) {
					logger.error("Failed to record fetch response for network capture", e);
				}
			};

			const captureTiming = (res?: Response): Promise<void> =>
				getRequestPerformanceEntry(win, "fetch", req.url, start, end).then((entry) => {
					const requests = prepareRequest(win, {
						entry,
						method: req.method,
						status: res?.status,
						networkRequest,
						start,
						end,
						url: req.url,
						initiatorType: "fetch",
					});
					cb({ requests });
				});

			try {
				start = win.performance.now();
			} catch {
				// Missing timing data must not prevent the host fetch.
			}
			let fetchPromise: Promise<Response>;
			try {
				// Use `req` for recording metadata/body only. For fetch(url, init), do not pass this internally-created
				// Request downstream: it exposes request.body as a ReadableStream, and wrappers that forward that body
				// can trigger Safari's "ReadableStream uploading is not supported" error. For fetch(Request), we must
				// pass the cloned Request because constructing `req` may consume the original Request body.
				fetchPromise = isRequest(url) ? originalFetch(req) : originalFetch(url, init);
			} catch (e) {
				// The previous async wrapper converted synchronous downstream throws into rejected promises.
				fetchPromise = Promise.reject(e as Error);
			}

			// Attach both handlers immediately so a fast rejection is always observed while request body capture
			// finishes. Calling the host fetch above without first yielding preserves the application's call site.
			const fetchResult = Promise.resolve(fetchPromise).then(
				(response) => {
					try {
						end = win.performance.now();
					} catch {
						// Missing timing data must not affect the response.
					}
					return { status: "fulfilled" as const, response };
				},
				(error: unknown) => ({ status: "rejected" as const, error }),
			);

			return (async () => {
				let response: Response | undefined;
				try {
					await requestCapture;
					const result = await fetchResult;
					if (result.status === "rejected") {
						throw result.error;
					}
					response = result.response;
					await captureResponse(response);
					return response;
				} finally {
					void captureTiming(response).catch(() => {
						// Recording failures must never affect the host fetch or create unhandled rejections.
					});
				}
			})();
		};
	});
	return () => {
		restorePatch();
	};
}

let initialisedHandler: listenerHandler | null = null;

function initNetworkObserver(
	callback: networkCallback,
	win: IWindow, // top window or in an iframe
	options: NetworkPluginOptions,
): listenerHandler {
	if (!("performance" in win)) {
		return () => {
			//
		};
	}

	logger = options?.logger ?? quiet;

	if (initialisedHandler) {
		logger.warn("Network observer already initialised, doing nothing");
		return () => {
			// the first caller should already have this handler and will be responsible for teardown
		};
	}

	const networkOptions = (
		options ? Object.assign({}, defaultNetworkOptions, options) : defaultNetworkOptions
	) as Required<NetworkRecordOptions>;

	let active = true;
	let maskingFailureLogged = false;
	const cb: networkCallback = (data) => {
		// Body reads and timing lookups can finish after this observer is replaced.
		if (!active) {
			return;
		}
		const requests: CapturedNetworkRequest[] = [];
		let parentRequestDropped = false;
		for (const request of data.requests) {
			const isServerTiming = request.entryType === "serverTiming";

			// Server timings are emitted immediately after their resource or navigation entry.
			// If a parent is dropped (i.e. an ingestion request), derived timings must too or an endless capture loop ensues.
			if (isServerTiming && parentRequestDropped) {
				continue;
			}

			let maskedRequest: CapturedNetworkRequest | null | undefined;
			try {
				maskedRequest = networkOptions.maskRequestFn(request);
			} catch {
				if (!maskingFailureLogged) {
					maskingFailureLogged = true;
					logger.warn(
						"Network capture masking callback failed; dropping the record. Further masking failures will not be logged for this observer.",
					);
				}
				if (!isServerTiming) {
					parentRequestDropped = true;
				}
				continue;
			}
			if (!isServerTiming) {
				// A null-filtered initial parent is replaced by a strict URL-less fallback so replay keeps its
				// required timing metadata. Treat that fallback as dropped for derived server timings, which
				// can still contain customer-controlled names and durations.
				parentRequestDropped = !maskedRequest || isInitialMaskFallback(maskedRequest);
			}
			if (maskedRequest) {
				requests.push(maskedRequest);
			}
		}

		if (requests.length > 0) {
			callback({ ...data, requests });
		}
	};
	const performanceObserver = initPerformanceObserver(cb, win, networkOptions);

	// only wrap fetch and xhr if headers or body are being recorded
	const wrapsNetworkPrimitives = networkOptions.recordHeaders || networkOptions.recordBody;

	// initialisedHandler is shared by every frame being recorded, so a frame that captures
	// nothing must leave it for a frame that can, or one degraded frame silences the page
	if (!performanceObserver && !wrapsNetworkPrimitives) {
		active = false;
		return noopHandler;
	}

	let xhrObserver: listenerHandler = () => {};
	let fetchObserver: listenerHandler = () => {};
	if (wrapsNetworkPrimitives) {
		xhrObserver = initXhrObserver(cb, win, networkOptions);
		fetchObserver = initFetchObserver(cb, win, networkOptions);
	}

	initialisedHandler = () => {
		active = false;
		performanceObserver?.();
		xhrObserver();
		fetchObserver();
		initialisedHandler = null;
	};
	return initialisedHandler;
}

// use the plugin name so that when this functionality is adopted into rrweb
// we can remove this plugin and use the core functionality with the same data
export const NETWORK_PLUGIN_NAME = "rrweb/network@1";

/**
 * `rrweb/network@1`, which the recorder hands rrweb's `record` among its
 * plugins: its observer takes any frame's window, and options as loose as
 * upstream's, its defaults filling in the rest.
 */
export interface NetworkRecordPlugin {
	name: string;
	observer: (cb: networkCallback, win: any, options: any) => listenerHandler;
	options: NetworkPluginOptions | undefined;
}

export const getRecordNetworkPlugin = (options?: NetworkPluginOptions): NetworkRecordPlugin => ({
	name: NETWORK_PLUGIN_NAME,
	observer: initNetworkObserver,
	options,
});
