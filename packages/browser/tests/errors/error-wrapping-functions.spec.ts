// @vitest-environment jsdom
/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/extensions/exception-autocapture/error-wrapping-functions.test.ts.
 *
 * Changed for plovent: the wrappers are imported (wrapping.ts), and mark
 * themselves `__PLOVENT_INSTRUMENTED__`.
 */

import { buildErrorPropertiesBuilder } from "../../src/errors/exceptions.ts";
import type { ErrorProperties } from "../../src/errors/types.ts";
import {
	type Capture,
	wrapConsoleError,
	wrapOnError,
	wrapUnhandledRejection,
} from "../../src/errors/wrapping.ts";

/**
 * A wrapper hands over what it caught; processing builds it (processing.ts).
 * Here it is built at once, as processing does, and handed to `sink`, so the
 * ported assertions read built properties as they did.
 */
const builder = buildErrorPropertiesBuilder();
const built =
	(sink: (props: ErrorProperties) => void): Capture =>
	(input, hint) =>
		sink(builder.buildFromUnknown(input, hint));

describe("error wrapping functions", () => {
	const captureFn = vi.fn<(props: ErrorProperties) => void>();
	const win = window as any;
	const errorWithThrowingMessage = () => {
		const error = new Error("boom");
		Object.defineProperty(error, "message", {
			get() {
				throw new TypeError("property building failed");
			},
		});
		return error;
	};
	// Firefox throws on every read and call that touches a handler from another compartment or
	// from a destroyed document, such as a removed iframe.
	const unreachableHandler = () =>
		new Proxy(function () {} as any, {
			get() {
				throw new TypeError("can't access dead object");
			},
			apply() {
				throw new TypeError("can't access dead object");
			},
		});

	afterEach(() => {
		captureFn.mockClear();
	});

	describe("wrapOnError", () => {
		let unwrap: () => void;

		afterEach(() => {
			unwrap?.();
		});

		it("does not throw when window.onerror is a non-callable value", () => {
			// simulate another script / extension clobbering window.onerror with a truthy non-function
			win.onerror = "not a function" as any;
			unwrap = wrapOnError(built(captureFn));

			expect(() => win.onerror("message", "source", 1, 1, new Error("boom"))).not.toThrow();
			expect(win.onerror("message", "source", 1, 1, new Error("boom"))).toBe(false);
			expect(captureFn).toHaveBeenCalled();
		});

		it("still chains to a callable original handler", () => {
			const original = vi.fn().mockReturnValue(true);
			win.onerror = original;
			unwrap = wrapOnError(built(captureFn));

			const result = win.onerror("message", "source", 1, 1, new Error("boom"));

			expect(original).toHaveBeenCalledWith("message", "source", 1, 1, expect.any(Error));
			expect(result).toBe(true);
			expect(captureFn).toHaveBeenCalled();
		});

		it("still chains to the original handler when building exception properties throws", () => {
			const original = vi.fn().mockReturnValue(true);
			const error = errorWithThrowingMessage();
			win.onerror = original;
			unwrap = wrapOnError(built(captureFn));

			expect(() => win.onerror("message", "source", 1, 1, error)).not.toThrow();
			expect(original).toHaveBeenCalledTimes(1);
			expect(original.mock.calls[0]![4]).toBe(error);
			expect(captureFn).not.toHaveBeenCalled();
		});

		it("still chains to the original handler when the capture callback throws", () => {
			const original = vi.fn().mockReturnValue(true);
			captureFn.mockImplementationOnce(() => {
				throw new TypeError("capture failed");
			});
			win.onerror = original;
			unwrap = wrapOnError(built(captureFn));

			expect(() => win.onerror("message", "source", 1, 1, new Error("boom"))).not.toThrow();
			expect(original).toHaveBeenCalledTimes(1);
		});

		it("does not swallow errors from the original handler", () => {
			const error = new TypeError("original handler failed");
			win.onerror = vi.fn(() => {
				throw error;
			});
			unwrap = wrapOnError(built(captureFn));

			expect(() => win.onerror("message", "source", 1, 1, new Error("boom"))).toThrow(error);
		});

		it("skips an unreachable original handler instead of throwing", () => {
			win.onerror = unreachableHandler();
			unwrap = wrapOnError(built(captureFn));

			expect(win.onerror("message", "source", 1, 1, new Error("boom"))).toBe(false);
			expect(captureFn).toHaveBeenCalled();
		});

		it("does not throw when reading the handler property throws", () => {
			Object.defineProperty(win, "onerror", {
				configurable: true,
				get() {
					throw new TypeError("can't access dead object");
				},
				set() {},
			});

			expect(() => {
				unwrap = wrapOnError(built(captureFn));
			}).not.toThrow();
			expect(() => unwrap()).not.toThrow();

			unwrap = () => {};
			delete win.onerror;
		});

		it("restores the original handler when the instrumentation marker cannot be deleted", () => {
			const original = vi.fn().mockReturnValue(true);
			win.onerror = original;
			unwrap = wrapOnError(built(captureFn));
			// a frozen wrapper makes deleting the marker throw, as an unreachable one does
			Object.freeze(win.onerror);

			expect(() => unwrap()).not.toThrow();
			expect(win.onerror).toBe(original);
		});

		it("collects source/lineno/colno from the positional args when there is no Error object", () => {
			win.onerror = null;
			unwrap = wrapOnError(built(captureFn));

			win.onerror(
				"Uncaught TypeError: x is not a function",
				"https://example.com/app.js",
				42,
				13,
				undefined,
			);

			expect(captureFn).toHaveBeenCalledTimes(1);
			const exception = captureFn.mock.calls[0]![0].$exception_list[0]!;
			expect(exception.type).toBe("TypeError");
			expect(exception.value).toBe("x is not a function");
			expect(exception.stacktrace?.frames?.[0]).toMatchObject({
				filename: "https://example.com/app.js",
				lineno: 42,
				colno: 13,
			});
		});
	});

	describe("wrapUnhandledRejection", () => {
		let unwrap: () => void;

		afterEach(() => {
			unwrap?.();
		});

		it("does not throw when window.onunhandledrejection is a non-callable value", () => {
			win.onunhandledrejection = "not a function" as any;
			unwrap = wrapUnhandledRejection(built(captureFn));

			const ev = { reason: new Error("boom") } as any;
			expect(() => win.onunhandledrejection(ev)).not.toThrow();
			expect(win.onunhandledrejection(ev)).toBe(false);
			expect(captureFn).toHaveBeenCalled();
		});

		it("still chains to a callable original handler", () => {
			const original = vi.fn().mockReturnValue(true);
			win.onunhandledrejection = original;
			unwrap = wrapUnhandledRejection(built(captureFn));

			const ev = { reason: new Error("boom") } as any;
			const result = win.onunhandledrejection(ev);

			expect(original).toHaveBeenCalledWith(ev);
			expect(result).toBe(true);
			expect(captureFn).toHaveBeenCalled();
		});

		it("still chains to the original handler when building exception properties throws", () => {
			const original = vi.fn().mockReturnValue(true);
			const ev = { reason: errorWithThrowingMessage() } as any;
			win.onunhandledrejection = original;
			unwrap = wrapUnhandledRejection(built(captureFn));

			expect(() => win.onunhandledrejection(ev)).not.toThrow();
			expect(original).toHaveBeenCalledTimes(1);
			expect(original.mock.calls[0]![0]).toBe(ev);
			expect(captureFn).not.toHaveBeenCalled();
		});

		it("still chains to the original handler when the capture callback throws", () => {
			const original = vi.fn().mockReturnValue(true);
			const ev = { reason: new Error("boom") } as any;
			captureFn.mockImplementationOnce(() => {
				throw new TypeError("capture failed");
			});
			win.onunhandledrejection = original;
			unwrap = wrapUnhandledRejection(built(captureFn));

			expect(() => win.onunhandledrejection(ev)).not.toThrow();
			expect(original).toHaveBeenCalledTimes(1);
		});

		it("skips an unreachable original handler instead of throwing", () => {
			const ev = { reason: new Error("boom") } as any;
			win.onunhandledrejection = unreachableHandler();
			unwrap = wrapUnhandledRejection(built(captureFn), true);

			expect(win.onunhandledrejection(ev)).toBe(true);
			expect(captureFn).toHaveBeenCalled();
		});

		it("does not swallow errors from the original handler", () => {
			const error = new TypeError("original handler failed");
			const ev = { reason: new Error("boom") } as any;
			win.onunhandledrejection = vi.fn(() => {
				throw error;
			});
			unwrap = wrapUnhandledRejection(built(captureFn));

			expect(() => win.onunhandledrejection(ev)).toThrow(error);
		});
	});

	describe("wrapConsoleError", () => {
		let unwrap: () => void;

		afterEach(() => {
			unwrap?.();
		});

		it("does not throw when console.error is a non-callable value", () => {
			const con = console as any;
			con.error = "not a function" as any;
			unwrap = wrapConsoleError(built(captureFn));

			expect(() => con.error("boom")).not.toThrow();
			expect(captureFn).toHaveBeenCalled();
		});

		it("still chains to a callable original handler", () => {
			const con = console as any;
			const original = vi.fn();
			con.error = original;
			unwrap = wrapConsoleError(built(captureFn));

			con.error("boom");

			expect(original).toHaveBeenCalledWith("boom");
			expect(captureFn).toHaveBeenCalled();
		});

		it.each([
			{ args: ["console message"], value: "console message", synthetic: true },
			{
				args: ["console message", 42, "details"],
				value: "console message 42 details",
				synthetic: true,
			},
			{ args: [new Error("logged error")], value: "logged error", synthetic: false },
			{ args: ["context", new Error("logged error"), 42], value: "logged error", synthetic: false },
		])("captures $value as handled with console provenance", ({ args, value, synthetic }) => {
			const original = vi.fn();
			console.error = original;
			unwrap = wrapConsoleError(built(captureFn));

			console.error(...args);

			expect(original).toHaveBeenCalledTimes(1);
			expect(original).toHaveBeenCalledWith(...args);
			expect(captureFn).toHaveBeenCalledTimes(1);
			expect(captureFn.mock.calls[0]![0].$exception_list).toEqual([
				expect.objectContaining({
					type: "Error",
					value,
					mechanism: { handled: true, type: "onconsole", synthetic, exception_id: 0 },
					stacktrace: { type: "raw", frames: expect.any(Array) },
				}),
			]);
		});

		it("still calls the original console when building exception properties throws", () => {
			const con = console as any;
			const original = vi.fn();
			const error = errorWithThrowingMessage();
			con.error = original;
			unwrap = wrapConsoleError(built(captureFn));

			expect(() => con.error(error)).not.toThrow();
			expect(original).toHaveBeenCalledTimes(1);
			expect(original.mock.calls[0]![0]).toBe(error);
			expect(captureFn).not.toHaveBeenCalled();
		});

		it("still calls the original console when the capture callback throws", () => {
			const con = console as any;
			const original = vi.fn();
			captureFn.mockImplementationOnce(() => {
				throw new TypeError("capture failed");
			});
			con.error = original;
			unwrap = wrapConsoleError(built(captureFn));

			expect(() => con.error("boom")).not.toThrow();
			expect(original).toHaveBeenCalledTimes(1);
		});

		it("skips an unreachable original console instead of throwing", () => {
			const con = console as any;
			con.error = unreachableHandler();
			unwrap = wrapConsoleError(built(captureFn));

			expect(() => con.error("boom")).not.toThrow();
			expect(captureFn).toHaveBeenCalled();
		});

		it("does not swallow errors from the original console", () => {
			const con = console as any;
			const error = new TypeError("original console failed");
			con.error = vi.fn(() => {
				throw error;
			});
			unwrap = wrapConsoleError(built(captureFn));

			expect(() => con.error("boom")).toThrow(error);
		});
	});
});
