// @vitest-environment jsdom

/*
 * Tracing headers: the visitor's distinct id, session id and window id on the
 * page's own requests, through `fetch` and `XMLHttpRequest`.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/browser/src/__tests__/tracing-headers.test.ts, its fetch and XHR
 * cases kept with Plovent's header names.
 *
 * Changed for Plovent: the ids come from the client as it stands; the config
 * aliases posthog-js keeps for its deprecated options are not ported. Added:
 * the page's own hostname as the default, the client's own requests and a
 * visitor who may not be captured left alone, no id of a cookieless visitor,
 * no session or window id before a session starts, and the optional
 * `traceparent`.
 */

import {
	ANONYMOUS_ID_HEADER,
	DISTINCT_ID_HEADER,
	newTraceparent,
	patchFetch,
	patchXHR,
	SESSION_ID_HEADER,
	tracingHeaders,
	TracingHeadersExtension,
	tracingSource,
	WINDOW_ID_HEADER,
} from "../../src/tracing/index.ts";
import { takeSentTraceId } from "../../src/trace-ids.ts";
import { createTestClient, type TestClient } from "../support/test-client.ts";

type FetchMock = ReturnType<
	typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>
>;

describe("tracing headers", () => {
	const originalWindowFetch = window.fetch;
	let restore: Array<() => void> = [];
	let client: TestClient;

	const setWindowFetch = (fetchImpl: typeof fetch | undefined): void => {
		Object.defineProperty(window, "fetch", {
			configurable: true,
			value: fetchImpl,
			writable: true,
		});
	};

	const patched = (
		hosts: string[] = ["example.com"],
		traceparent = false,
	): ReturnType<typeof tracingSource> => {
		const source = tracingSource(client, () => hosts, traceparent);
		restore.push(patchFetch(window, source), patchXHR(window, source));
		return source;
	};

	const downstream = (): FetchMock => {
		const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
			Promise.resolve(new Response()),
		);
		setWindowFetch(fetchMock as unknown as typeof fetch);
		return fetchMock;
	};

	beforeEach(() => {
		client = createTestClient({
			distinctId: "distinct-id",
			session: { sessionId: "session-id", windowId: "window-id", sessionStartTimestamp: 1 },
		});
	});

	afterEach(() => {
		restore.reverse().forEach((done) => done());
		restore = [];
		setWindowFetch(originalWindowFetch);
		vi.restoreAllMocks();
	});

	describe("fetch", () => {
		it("adds tracing headers without spreading init or mutating caller headers", async () => {
			const originalFetch = downstream();
			patched();

			const callerHeaders = new Headers({ "x-original": "original-header-value" });
			const controller = new AbortController();
			const initPrototype = {};
			Object.defineProperty(initPrototype, "method", { get: () => "POST" });
			Object.defineProperty(initPrototype, "body", { get: () => "request-body" });
			Object.defineProperty(initPrototype, "duplex", { get: () => "half" });

			const init = Object.create(initPrototype);
			Object.defineProperty(init, "headers", { configurable: true, value: callerHeaders });
			Object.defineProperty(init, "credentials", { configurable: true, value: "include" });
			Object.defineProperty(init, "signal", { configurable: true, value: controller.signal });

			await window.fetch("https://example.com/path", init);

			expect(originalFetch).toHaveBeenCalledTimes(1);
			const [input, downstreamInit] = originalFetch.mock.calls[0]!;
			expect(input).toBe("https://example.com/path");
			expect(downstreamInit).not.toBe(init);
			expect((downstreamInit as RequestInit).method).toBe("POST");
			expect((downstreamInit as RequestInit).body).toBe("request-body");
			expect((downstreamInit as RequestInit).credentials).toBe("include");
			expect((downstreamInit as RequestInit).signal).toBe(controller.signal);
			expect((downstreamInit as RequestInit & { duplex?: string }).duplex).toBe("half");

			// Downstream wrappers that still spread init should retain the effective RequestInit fields.
			const spreadInit = { ...(downstreamInit as RequestInit & { duplex?: string }) };
			expect(spreadInit.method).toBe("POST");
			expect(spreadInit.body).toBe("request-body");
			expect(spreadInit.credentials).toBe("include");
			expect(spreadInit.signal).toBe(controller.signal);
			expect(spreadInit.duplex).toBe("half");

			const headers = new Headers(downstreamInit?.headers);
			expect(headers.get("x-original")).toBe("original-header-value");
			expect(headers.get(SESSION_ID_HEADER)).toBe("session-id");
			expect(headers.get(WINDOW_ID_HEADER)).toBe("window-id");
			expect(headers.get(DISTINCT_ID_HEADER)).toBe("distinct-id");
			// The visitor's anonymous id too: the random one a Worker may put on its spans.
			expect(headers.get(ANONYMOUS_ID_HEADER)).toBe("test-anonymous-id");
			expect(callerHeaders.get(SESSION_ID_HEADER)).toBeNull();
			expect(callerHeaders.get(WINDOW_ID_HEADER)).toBeNull();
			expect(callerHeaders.get(DISTINCT_ID_HEADER)).toBeNull();
			expect(callerHeaders.get(ANONYMOUS_ID_HEADER)).toBeNull();
		});

		it("delegates unchanged when the hostname does not match", async () => {
			const originalFetch = downstream();
			patched();
			const init = { method: "POST", headers: { "x-original": "value" }, body: "request-body" };
			await window.fetch("https://other.example/path", init);
			expect(originalFetch).toHaveBeenCalledWith("https://other.example/path", init);
		});

		it("uses the latest configured hostnames without re-patching", async () => {
			const originalFetch = downstream();
			const hosts = ["example.com"];
			patched(hosts);

			await window.fetch("https://example.com/path");
			expect(new Headers(originalFetch.mock.calls[0]![1]?.headers).get(DISTINCT_ID_HEADER)).toBe(
				"distinct-id",
			);

			originalFetch.mockClear();
			hosts.splice(0);
			await window.fetch("https://example.com/path");
			expect(originalFetch).toHaveBeenCalledWith("https://example.com/path");
		});

		it("uses the latest distinct id without re-patching", async () => {
			const originalFetch = downstream();
			patched();

			await window.fetch("https://example.com/path");
			expect(new Headers(originalFetch.mock.calls[0]![1]?.headers).get(DISTINCT_ID_HEADER)).toBe(
				"distinct-id",
			);

			originalFetch.mockClear();
			client.distinctId = "second-distinct-id";
			await window.fetch("https://example.com/path");
			expect(new Headers(originalFetch.mock.calls[0]![1]?.headers).get(DISTINCT_ID_HEADER)).toBe(
				"second-distinct-id",
			);
		});

		it("uses the latest anonymous id, which a reset makes anew", async () => {
			const originalFetch = downstream();
			patched();
			client.anonymousId = "8f14e45f-ceea-467a-9575-6f4a3f4b9c1d";
			await window.fetch("https://example.com/path");
			expect(new Headers(originalFetch.mock.calls[0]![1]?.headers).get(ANONYMOUS_ID_HEADER)).toBe(
				"8f14e45f-ceea-467a-9575-6f4a3f4b9c1d",
			);
		});

		it("passes the cloned Request downstream when a Request input hostname does not match", async () => {
			let downstreamRequest: Request | undefined;
			const originalFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				downstreamRequest = new Request(input, init);
				return {} as Response;
			});
			setWindowFetch(originalFetch as unknown as typeof fetch);
			patched();

			const request = new Request("https://other.example/path", {
				body: "request-body",
				headers: { "x-request": "request-header" },
				method: "POST",
			});

			await expect(window.fetch(request)).resolves.toBeDefined();

			expect(originalFetch).toHaveBeenCalledTimes(1);
			const [input, init] = originalFetch.mock.calls[0]!;
			expect(input).toBeInstanceOf(Request);
			expect(input).not.toBe(request);
			expect(init).toBeUndefined();
			expect(downstreamRequest?.url).toBe("https://other.example/path");
			expect(downstreamRequest?.method).toBe("POST");
			expect(downstreamRequest?.headers.get("x-request")).toBe("request-header");
			expect(downstreamRequest?.headers.get(SESSION_ID_HEADER)).toBeNull();
			expect(downstreamRequest?.headers.get(DISTINCT_ID_HEADER)).toBeNull();
			await expect(downstreamRequest?.clone().text()).resolves.toBe("request-body");
		});

		it("preserves Request input semantics and init overrides", async () => {
			const originalFetch = downstream();
			patched();

			const request = new Request("https://example.com/path", {
				body: "request-body",
				headers: { "x-request": "request-header" },
				method: "POST",
			});
			await window.fetch(request, {
				body: "override-body",
				headers: { "x-init": "init-header" },
				method: "PUT",
			});

			expect(originalFetch).toHaveBeenCalledTimes(1);
			const [input, init] = originalFetch.mock.calls[0]!;
			expect(input).toBeInstanceOf(Request);
			expect(init).toBeUndefined();

			const downstreamRequest = input as Request;
			expect(downstreamRequest).not.toBe(request);
			expect(downstreamRequest.method).toBe("PUT");
			expect(downstreamRequest.headers.get("x-request")).toBeNull();
			expect(downstreamRequest.headers.get("x-init")).toBe("init-header");
			expect(downstreamRequest.headers.get(SESSION_ID_HEADER)).toBe("session-id");
			expect(downstreamRequest.headers.get(WINDOW_ID_HEADER)).toBe("window-id");
			expect(downstreamRequest.headers.get(DISTINCT_ID_HEADER)).toBe("distinct-id");
			await expect(downstreamRequest.clone().text()).resolves.toBe("override-body");
		});

		it("propagates synchronous downstream fetch errors without retrying", () => {
			const error = new Error("sync fetch failure");
			const originalFetch = vi.fn(() => {
				throw error;
			});
			setWindowFetch(originalFetch as unknown as typeof fetch);
			patched();
			expect(() => window.fetch("https://example.com/path")).toThrow(error);
			expect(originalFetch).toHaveBeenCalledTimes(1);
		});
	});

	describe("xhr", () => {
		it.each([
			{
				name: "adds tracing headers to matching XHR requests",
				url: "https://example.com/path",
				expected: [
					[SESSION_ID_HEADER, "session-id"],
					[WINDOW_ID_HEADER, "window-id"],
					[DISTINCT_ID_HEADER, "distinct-id"],
					[ANONYMOUS_ID_HEADER, "test-anonymous-id"],
				],
			},
			{
				name: "does not add tracing headers to non-matching XHR requests",
				url: "https://other.example/path",
				expected: [],
			},
		])("$name", ({ url, expected }) => {
			const setRequestHeaderSpy = vi
				.spyOn(XMLHttpRequest.prototype, "setRequestHeader")
				.mockImplementation(() => {});
			patched();

			const xhr = new XMLHttpRequest();
			xhr.open("GET", url);

			expect(setRequestHeaderSpy.mock.calls).toEqual(expected);
		});
	});

	describe("what Plovent adds", () => {
		it("leaves the client's own requests alone", async () => {
			const originalFetch = downstream();
			client.isIngestionEndpoint = (url) => url.startsWith("https://example.com/posthog");
			patched();
			await window.fetch("https://example.com/posthog/i/v1/analytics/events");
			expect(originalFetch.mock.calls[0]![1]).toBeUndefined();
		});

		it("sends nothing of a visitor who may not be captured", async () => {
			const originalFetch = downstream();
			client.canCapture = false;
			patched();
			await window.fetch("https://example.com/path");
			expect(originalFetch.mock.calls[0]![1]).toBeUndefined();
		});

		it("sends no id of a visitor captured cookieless, and the sentinel never", async () => {
			const originalFetch = downstream();
			client.cookieless = true;
			client.distinctId = "$posthog_cookieless";
			client.anonymousId = "$posthog_cookieless";
			client.session = { sessionId: "", windowId: "", sessionStartTimestamp: 0 };
			patched(["example.com"], true);
			await window.fetch("https://example.com/path");
			const headers = new Headers(originalFetch.mock.calls[0]![1]?.headers);
			for (const header of [
				DISTINCT_ID_HEADER,
				ANONYMOUS_ID_HEADER,
				SESSION_ID_HEADER,
				WINDOW_ID_HEADER,
			]) {
				expect(headers.has(header)).toBe(false);
			}
			// A trace is no one's: it still goes.
			expect(headers.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

			// Identified while cookieless, posthog-js's way: still none, the server learns of no one.
			client.distinctId = "user-1";
			await window.fetch("https://example.com/path");
			expect(new Headers(originalFetch.mock.calls[1]![1]?.headers).has(DISTINCT_ID_HEADER)).toBe(
				false,
			);
		});

		it("sends no session or window id before a session starts, and starts none", async () => {
			const originalFetch = downstream();
			client.session = { sessionId: "", windowId: "", sessionStartTimestamp: 0 };
			const touch = vi.fn();
			(client as unknown as { touchSession: unknown }).touchSession = touch;
			patched();
			await window.fetch("https://example.com/path");
			const headers = new Headers(originalFetch.mock.calls[0]![1]?.headers);
			expect(headers.get(DISTINCT_ID_HEADER)).toBe("distinct-id");
			expect(headers.has(SESSION_ID_HEADER)).toBe(false);
			expect(headers.has(WINDOW_ID_HEADER)).toBe(false);
			expect(touch).not.toHaveBeenCalled();
		});

		it("sends a new sampled traceparent only when asked, and keeps one the caller set", async () => {
			const originalFetch = downstream();
			patched(["example.com"], false);
			await window.fetch("https://example.com/path");
			expect(new Headers(originalFetch.mock.calls[0]![1]?.headers).has("traceparent")).toBe(false);
			restore.reverse().forEach((done) => done());
			restore = [];

			const withTraces = downstream();
			patched(["example.com"], true);
			await window.fetch("https://example.com/path");
			await window.fetch("https://example.com/path");
			const first = new Headers(withTraces.mock.calls[0]![1]?.headers).get("traceparent");
			const second = new Headers(withTraces.mock.calls[1]![1]?.headers).get("traceparent");
			expect(first).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
			expect(second).not.toBe(first);

			await window.fetch("https://example.com/path", {
				headers: { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" },
			});
			expect(new Headers(withTraces.mock.calls[2]![1]?.headers).get("traceparent")).toBe(
				"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
			);
		});

		it("makes W3C traceparents of nonzero ids", () => {
			for (let index = 0; index < 20; index++) {
				const value = newTraceparent();
				expect(value).toMatch(/^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-01$/);
			}
		});
	});

	describe("tracingHeaders()", () => {
		it("is named for getExtension, and sends on the page's own hostname by default", async () => {
			const originalFetch = downstream();
			const extension = tracingHeaders();
			expect(extension.name).toBe(TracingHeadersExtension);
			void extension.setup(client);
			expect(extension.hosts).toEqual([window.location.hostname]);
			await window.fetch(`${window.location.origin}/api/cart`);
			expect(new Headers(originalFetch.mock.calls[0]![1]?.headers).get(DISTINCT_ID_HEADER)).toBe(
				"distinct-id",
			);
			extension.dispose?.();
			expect(window.fetch).toBe(originalFetch);
		});

		it("sends on the hosts it is given, and on none for an empty list", async () => {
			const originalFetch = downstream();
			const extension = tracingHeaders({ hosts: ["api.example.com"] });
			void extension.setup(client);
			await window.fetch("https://api.example.com/v1/cart");
			await window.fetch(`${window.location.origin}/api/cart`);
			expect(new Headers(originalFetch.mock.calls[0]![1]?.headers).has(DISTINCT_ID_HEADER)).toBe(
				true,
			);
			expect(originalFetch.mock.calls[1]![1]).toBeUndefined();
			extension.dispose?.();

			const none = tracingHeaders({ hosts: [] });
			void none.setup(client);
			expect(window.fetch).toBe(originalFetch);
		});

		it("sends a sampled traceparent by default, and none with `traceparent: false`", async () => {
			const originalFetch = downstream();
			const extension = tracingHeaders();
			void extension.setup(client);
			await window.fetch(`${window.location.origin}/api/cart`);
			expect(new Headers(originalFetch.mock.calls[0]![1]?.headers).get("traceparent")).toMatch(
				/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
			);
			extension.dispose?.();

			const off = tracingHeaders({ traceparent: false });
			void off.setup(client);
			await window.fetch(`${window.location.origin}/api/cart`);
			expect(new Headers(originalFetch.mock.calls[1]![1]?.headers).has("traceparent")).toBe(false);
			off.dispose?.();
		});

		it("notes each request's trace id for the recording, the caller's own where it set one", async () => {
			downstream();
			const extension = tracingHeaders();
			void extension.setup(client);
			const url = `${window.location.origin}/api/traced`;
			await window.fetch(url);
			const sent = takeSentTraceId(url, Date.now());
			expect(sent).toMatch(/^[0-9a-f]{32}$/);
			// Taken once: no later request of the same URL has it.
			expect(takeSentTraceId(url, Date.now())).toBeUndefined();

			await window.fetch(url, {
				headers: { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" },
			});
			expect(takeSentTraceId(url, Date.now())).toBe("0af7651916cd43dd8448eb211c80319c");
			extension.dispose?.();
		});
	});
});
