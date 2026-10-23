// @vitest-environment jsdom
/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/extensions/exception-autocapture/exception-observer.test.ts.
 *
 * Changed for Plovent: the `errors()` extension, on a test client, in place
 * of `ExceptionObserver` on a posthog-js instance: remote config comes from
 * the client, `capture` names posthog-js's `capture_exceptions`, and the
 * events are the client's captures rather than requests to `/e/`. Added: the
 * project's choice is kept for the next page, the per-type rate limit, and
 * disposal.
 */

import type { RemoteConfig } from "../../src/common/index.ts";
import { type Errors, errors, type ErrorsOptions } from "../../src/errors/index.ts";
import {
	createTestClient,
	InMemoryKeyValueStore,
	type TestClient,
} from "../support/test-client.ts";

/** help out jsdom */
type PromiseRejectionEventTypes = "rejectionhandled" | "unhandledrejection";

type PromiseRejectionEventInit = {
	promise: Promise<unknown>;
	reason: unknown;
};

class PromiseRejectionEvent extends Event {
	public readonly promise: Promise<unknown>;
	public readonly reason: unknown;

	public constructor(type: PromiseRejectionEventTypes, options: PromiseRejectionEventInit) {
		super(type);

		this.promise = options.promise;
		this.reason = options.reason;
	}
}
/* finished helping js-dom */

const win = window as unknown as {
	onerror: ((...args: unknown[]) => unknown) | null;
	onunhandledrejection: ((event: unknown) => unknown) | null;
	console: Console;
};

const instrumented = (handler: unknown): unknown =>
	(handler as { __PLOVENT_INSTRUMENTED__?: unknown } | null)?.__PLOVENT_INSTRUMENTED__;

const expectNoHandlers = () => {
	expect(instrumented(win.console.error)).toBeUndefined();
	expect(instrumented(win.onerror)).toBeUndefined();
	expect(instrumented(win.onunhandledrejection)).toBeUndefined();
};

const exceptionsCaptured = (client: TestClient) =>
	client.capturedEvents.filter((captured) => captured.event === "$exception");

describe("Exception autocapture", () => {
	let client: TestClient;
	let extension: Errors;

	const install = async (options: ErrorsOptions = {}) => {
		extension = errors(options);
		await extension.setup(client);
		// processing loaded, as the page's next idle moment loads it: what is caught is sent at once
		await extension.ready();
		return extension;
	};

	beforeEach(() => {
		client = createTestClient();
		win.onerror = null;
		win.onunhandledrejection = null;
	});

	afterEach(() => {
		extension?.dispose?.();
	});

	describe("when enabled remotely", () => {
		beforeEach(async () => {
			await install();
			client.setRemoteConfig({ autocaptureExceptions: true } as unknown as RemoteConfig);
		});

		it("should instrument enabled handlers only when started", () => {
			expect(extension.isCapturing).toBe(true);

			expect(instrumented(win.console.error)).toBeUndefined();
			expect(instrumented(win.onerror)).toBe(true);
			expect(instrumented(win.onunhandledrejection)).toBe(true);
		});

		it("should remove instrument handlers when disposed", () => {
			extension.dispose?.();
			expectNoHandlers();
		});

		it("captures an event when an error is thrown", () => {
			const error = new Error("test error");
			win.onerror?.call(window, "message", "source", 0, 0, error);

			const captured = exceptionsCaptured(client);
			expect(captured.length).toBe(1);
			expect(captured[0]).toMatchObject({
				event: "$exception",
				properties: {
					$exception_list: [
						{
							type: "Error",
							value: "test error",
							stacktrace: { frames: expect.any(Array) },
							mechanism: { synthetic: false, handled: false },
						},
					],
				},
			});
		});

		it("captures an event when an unhandled rejection occurs", () => {
			const error = new Error("test error");
			// PromiseRejectionEvent does not exist in jsdom, so it is treated as an event here.
			const promiseRejectionEvent = new PromiseRejectionEvent("unhandledrejection", {
				promise: Promise.resolve(),
				reason: error,
			});
			win.onunhandledrejection?.call(window, promiseRejectionEvent);

			const captured = exceptionsCaptured(client);
			expect(captured.length).toBe(1);
			expect(captured[0]).toMatchObject({
				event: "$exception",
				properties: {
					$exception_list: [
						{
							type: "PromiseRejectionEvent",
							value:
								"PromiseRejectionEvent captured as exception with keys: isTrusted, promise, reason",
							mechanism: { synthetic: true, handled: false },
						},
					],
				},
			});
		});

		it("does not start if disabled locally", async () => {
			extension.dispose?.();
			expectNoHandlers();
			client = createTestClient();
			await install({ capture: false });
			client.setRemoteConfig({ autocaptureExceptions: true } as unknown as RemoteConfig);
			expect(extension.isCapturing).toBe(false);
			expectNoHandlers();
		});

		it("is kept for the next page, which captures before its remote config arrives", async () => {
			const kv = client.kv;
			extension.dispose?.();
			client = createTestClient();
			client.kv = kv;
			await install();
			expect(extension.isCapturing).toBe(true);
			expect(instrumented(win.onerror)).toBe(true);
		});
	});

	describe("when console error capturing is enabled", () => {
		it("captures an event when console.error is called", async () => {
			const originalConsoleError = win.console.error;
			win.console.error = vi.fn();

			await install({
				capture: { consoleErrors: true, unhandledErrors: false, unhandledRejections: false },
			});

			win.console.error("console error test");
			extension.dispose?.();
			win.console.error = originalConsoleError;

			const captured = exceptionsCaptured(client).find(
				(call) =>
					(call.properties.$exception_list as Array<{ value?: string }>)?.[0]?.value ===
					"console error test",
			);
			expect(captured).toBeDefined();
			expect(captured).toMatchObject({
				event: "$exception",
				properties: {
					$exception_list: [
						{
							type: "Error",
							value: "console error test",
							stacktrace: { frames: expect.any(Array) },
							mechanism: { handled: true, type: "onconsole", synthetic: true },
						},
					],
				},
			});
		});

		it("does not capture the library's own diagnostics", async () => {
			const originalConsoleError = win.console.error;
			const native = vi.fn();
			win.console.error = native;
			await install({ capture: { consoleErrors: true } });

			win.console.error("[plovent] [FeatureFlags]", "Feature flag request failed");
			extension.dispose?.();
			win.console.error = originalConsoleError;

			expect(native).toHaveBeenCalledTimes(1);
			expect(exceptionsCaptured(client)).toHaveLength(0);
		});
	});

	it("preserves console provenance and stops capturing when disposed", async () => {
		const originalConsoleError = win.console.error;
		const nativeConsoleError = vi.fn();
		win.console.error = nativeConsoleError;
		await install({ capture: { consoleErrors: true } });

		try {
			for (let i = 0; i < 3; i++) {
				try {
					throw new Error(`caught error ${i}`);
				} catch (error) {
					win.console.error("caught", error);
				}
			}

			expect(nativeConsoleError).toHaveBeenCalledTimes(3);
			const captured = exceptionsCaptured(client);
			expect(captured).toHaveLength(3);
			for (const event of captured) {
				expect(
					(event.properties.$exception_list as Array<{ mechanism: unknown }>)[0]!.mechanism,
				).toEqual({
					exception_id: 0,
					handled: true,
					type: "onconsole",
					synthetic: false,
				});
			}

			extension.dispose?.();
			expect(win.console.error).toBe(nativeConsoleError);
			win.console.error("disabled console capture");
			expect(nativeConsoleError).toHaveBeenCalledTimes(4);
			expect(exceptionsCaptured(client)).toHaveLength(3);
		} finally {
			extension.dispose?.();
			win.console.error = originalConsoleError;
		}
	});

	it("reports manual exceptions as handled, generic ones", async () => {
		await install({ capture: false });
		extension.captureException(new Error("manually reported"));
		const captured = exceptionsCaptured(client);
		expect(captured).toHaveLength(1);
		expect(
			(captured[0]!.properties.$exception_list as Array<{ mechanism: unknown }>)[0]!.mechanism,
		).toEqual({
			exception_id: 0,
			handled: true,
			type: "generic",
			synthetic: false,
		});
	});

	describe("when there are handlers already present", () => {
		const originalOnError = vi.fn();
		const originalOnUnhandledRejection = vi.fn();

		beforeEach(async () => {
			vi.clearAllMocks();
			win.onerror = originalOnError;
			win.onunhandledrejection = originalOnUnhandledRejection;

			await install();
			client.setRemoteConfig({ autocaptureExceptions: true } as unknown as RemoteConfig);
		});

		it("should wrap original onerror handler if one was present when wrapped", () => {
			expect(win.onerror).toBeDefined();
			expect(win.onerror).not.toBe(originalOnError);
		});

		it("should wrap original onunhandledrejection handler if one was present when wrapped", () => {
			expect(win.onunhandledrejection).toBeDefined();
			expect(win.onunhandledrejection).not.toBe(originalOnUnhandledRejection);
		});

		it("should call original onerror handler if one was present when wrapped", () => {
			// throw an error so that it will be caught by window.onerror
			const error = new Error("test error");
			win.onerror?.call(window, "message", "source", 0, 0, error);

			expect(originalOnError).toHaveBeenCalledWith("message", "source", 0, 0, error);
		});

		it("should call original onunhandledrejection handler if one was present when wrapped", () => {
			const error = new Error("test error");
			const promiseRejectionEvent = new PromiseRejectionEvent("unhandledrejection", {
				promise: Promise.resolve(),
				reason: error,
			});
			win.onunhandledrejection?.call(window, promiseRejectionEvent);

			expect(originalOnUnhandledRejection).toHaveBeenCalledWith(promiseRejectionEvent);
		});

		it("should reinstate original onerror handler if one was present when wrapped", () => {
			extension.dispose?.();

			expect(win.onerror).toBe(originalOnError);
		});

		it("should reinstate original onunhandledrejection handler if one was present when wrapped", () => {
			extension.dispose?.();

			expect(win.onunhandledrejection).toBe(originalOnUnhandledRejection);
		});
	});

	describe("when no flags response", () => {
		it("cannot be started", async () => {
			await install();
			expect(extension.isCapturing).toBe(false);
			expectNoHandlers();
		});
	});

	describe("when disabled", () => {
		it("cannot be started", async () => {
			await install();
			client.setRemoteConfig({ autocaptureExceptions: false } as unknown as RemoteConfig);
			expect(extension.isCapturing).toBe(false);
			expectNoHandlers();
		});

		it("stops capturing when the project turns it off", async () => {
			await install();
			client.setRemoteConfig({ autocaptureExceptions: true } as unknown as RemoteConfig);
			expect(instrumented(win.onerror)).toBe(true);
			client.setRemoteConfig({ autocaptureExceptions: false } as unknown as RemoteConfig);
			expect(extension.isCapturing).toBe(false);
			expectNoHandlers();
		});
	});

	describe("rate limiting", () => {
		// posthog-js's limiter: a bucket of ten tokens, and the consumption that
		// empties it is already limited, so nine of a burst get through; one token
		// a ten seconds refills it, and two make the next one pass.
		it("limits a burst of one exception type, and lets more through as it refills", async () => {
			vi.useFakeTimers();
			try {
				await install({ capture: true });
				for (let i = 0; i < 15; i++) {
					win.onerror?.call(window, "message", "source", 0, 0, new TypeError(`boom ${i}`));
				}
				// Another type has its own bucket.
				win.onerror?.call(window, "message", "source", 0, 0, new RangeError("other"));
				expect(exceptionsCaptured(client)).toHaveLength(10);
				vi.advanceTimersByTime(20_000);
				win.onerror?.call(window, "message", "source", 0, 0, new TypeError("after a refill"));
				expect(exceptionsCaptured(client)).toHaveLength(11);
			} finally {
				vi.useRealTimers();
			}
		});

		it("takes its bucket size and refill rate from the options", async () => {
			await install({ capture: true, rateLimiterBucketSize: 2, rateLimiterRefillRate: 1 });
			for (let i = 0; i < 5; i++) {
				win.onerror?.call(window, "message", "source", 0, 0, new TypeError(`boom ${i}`));
			}
			expect(exceptionsCaptured(client)).toHaveLength(1);
		});
	});

	it("kept storage is the extension's own, cleared with it", async () => {
		const kv = new InMemoryKeyValueStore();
		client.kv = kv;
		await install();
		client.setRemoteConfig({
			autocaptureExceptions: true,
			errorTracking: { suppressionRules: [], captureExtensionExceptions: true },
		} as unknown as RemoteConfig);
		expect([...kv.values.keys()].sort()).toEqual([
			"$error_tracking_capture_extension_exceptions",
			"$error_tracking_suppression_rules",
			"$exception_capture_enabled_server_side",
		]);
	});
});
