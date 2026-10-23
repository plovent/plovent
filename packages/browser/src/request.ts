/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/request.ts.
 *
 * Updated to commit 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: a path keeps
 * the host's own path, so `/flags/` against `https://example.com/posthog` is
 * `https://example.com/posthog/flags/`, as Plovent serves it; a caller's
 * signal aborts the request.
 *
 * Changed for Plovent: `compression` gzips a POST body, which upstream
 * declares and does not do (`gzipBody`); and `gzippedBody`, a body the caller
 * gzipped, goes as it is, by beacon too.
 */

import type { ApiResponse, RequestTarget, SendRequestInit } from "./common/index.ts";

import type { BrowserFetch, BrowserNavigator } from "./types.ts";

export const createFailedResponse = (error?: unknown): ApiResponse => ({
	statusCode: 0,
	error,
});

const toApiResponse = async (response: Response): Promise<ApiResponse> => {
	const text = await response.text();
	let json: unknown;

	if (text) {
		try {
			json = JSON.parse(text);
		} catch {
			// The response was not JSON.
		}
	}

	return {
		statusCode: response.status,
		...(text ? { text } : {}),
		...(json !== undefined ? { json } : {}),
	};
};

/**
 * Plovent's addition: a POST asking for `compression: "gzip-js"` (or
 * `"best-available"`) is gzipped where the browser can, as posthog-js sends
 * `gzip-js`, and goes as JSON where it cannot. A beacon is never compressed:
 * the browser's gzip is asynchronous, and a page sending one is going away.
 */
const gzipBody = async (body: string): Promise<Blob | undefined> => {
	try {
		if (typeof globalThis.CompressionStream !== "function" || typeof Response !== "function") {
			return undefined;
		}
		// Written through the stream's writer, as posthog-js's `gzipCompress` writes it:
		// `Blob.stream` is missing where some runtimes implement Blob themselves.
		const compression = new globalThis.CompressionStream("gzip");
		const writer = compression.writable.getWriter();
		const written = writer.write(new TextEncoder().encode(body)).then(() => writer.close());
		const [gzipped] = await Promise.all([new Response(compression.readable).blob(), written]);
		return gzipped;
	} catch {
		return undefined;
	}
};

export type RequestRuntime = [
	hosts: Record<RequestTarget, string>,
	projectToken: string,
	fetch: BrowserFetch | undefined,
	navigator: BrowserNavigator | undefined,
];

export const sendRequest = async (
	runtime: RequestRuntime,
	path: string,
	init: SendRequestInit = {},
	canSend: () => boolean = () => true,
	signal?: AbortSignal,
): Promise<ApiResponse> => {
	let url: URL;
	let body: string | undefined;
	let method: string;
	let headers: Record<string, string>;

	try {
		if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\")) {
			return createFailedResponse(
				new Error("Request paths must be relative to a configured PostHog host"),
			);
		}

		const baseUrl = new URL(`${runtime[0][init.target ?? "api"]}/`);
		url = new URL(`.${path}`, baseUrl);
		if (url.origin !== baseUrl.origin) {
			return createFailedResponse(
				new Error("Request path resolved outside the configured PostHog host"),
			);
		}
		for (const [key, value] of Object.entries(init.query ?? {})) {
			url.searchParams.set(key, value);
		}
		// Extensions cannot replace the host client's authentication token.
		url.searchParams.set("token", runtime[1]);
		body = init.body === undefined ? undefined : JSON.stringify(init.body);
		method = init.method ?? (body === undefined && init.gzippedBody === undefined ? "GET" : "POST");
		if (init.gzippedBody !== undefined) {
			url.searchParams.set("compression", "gzip-js");
		}
		headers = { ...init.headers };
	} catch (error) {
		return createFailedResponse(error);
	}

	if (!canSend()) {
		return createFailedResponse(new Error("PostHog requests are disabled"));
	}

	const navigator = runtime[3];
	let beacon: BrowserNavigator["sendBeacon"];
	try {
		beacon = navigator?.sendBeacon;
	} catch {
		// Fall back to Fetch.
	}
	if (init.transport === "sendBeacon" && method === "POST" && beacon) {
		try {
			const data =
				init.gzippedBody !== undefined
					? new Blob([init.gzippedBody as Uint8Array<ArrayBuffer>], { type: "text/plain" })
					: body === undefined || typeof Blob !== "function"
						? body
						: new Blob([body], { type: "application/json" });
			if (!canSend()) {
				return createFailedResponse(new Error("PostHog requests are disabled"));
			}
			if (beacon.call(navigator, url.toString(), data)) {
				return { statusCode: 202 };
			}
		} catch {
			// Fall back to Fetch with keepalive.
		}
	}

	const fetch = runtime[2];
	if (!fetch) {
		return createFailedResponse(new Error("Fetch is not available"));
	}

	const controller =
		typeof globalThis.AbortController === "function" ? new globalThis.AbortController() : undefined;
	const abort = () => controller?.abort(signal?.reason);
	if (controller && signal) {
		if (signal.aborted) {
			abort();
		} else {
			// oxlint-disable-next-line posthog-js/no-add-event-listener
			signal.addEventListener("abort", abort, { once: true });
		}
	}
	const timeout =
		controller && init.timeoutMs
			? globalThis.setTimeout(() => controller.abort(), init.timeoutMs)
			: undefined;

	try {
		const requestInit: RequestInit = { method, credentials: "omit", headers };
		if (init.gzippedBody !== undefined) {
			// Gzipped already, as `gzip-js`: a CORS-safelisted type, so no preflight.
			requestInit.body = init.gzippedBody as Uint8Array<ArrayBuffer>;
			headers["Content-Type"] ??= "text/plain";
		} else if (body !== undefined) {
			const gzipped =
				method === "POST" &&
				(init.compression === "gzip-js" || init.compression === "best-available")
					? await gzipBody(body)
					: undefined;
			if (gzipped) {
				// posthog-js's `gzip-js`: a CORS-safelisted type, so no preflight; the server reads the gzip magic.
				requestInit.body = gzipped;
				headers["Content-Type"] ??= "text/plain";
				url.searchParams.set("compression", "gzip-js");
			} else {
				requestInit.body = body;
				headers["Content-Type"] ??= "application/json";
			}
		}
		if (init.transport === "sendBeacon") {
			requestInit.keepalive = true;
		}
		const requestSignal = controller?.signal ?? signal;
		if (requestSignal) {
			requestInit.signal = requestSignal;
		}
		if (!canSend()) {
			return createFailedResponse(new Error("PostHog requests are disabled"));
		}

		return await toApiResponse(await fetch(url, requestInit));
	} catch (error) {
		return createFailedResponse(error);
	} finally {
		if (controller && signal) {
			signal.removeEventListener("abort", abort);
		}
		if (timeout !== undefined) {
			globalThis.clearTimeout(timeout);
		}
	}
};
