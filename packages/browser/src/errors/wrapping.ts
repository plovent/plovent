/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/entrypoints/exception-autocapture.ts.
 *
 * Changed for Plovent: the wrappers are imported, never loaded as a script
 * of their own and set on `window`, so posthog-js's lazy loading and its
 * legacy aliases are left out. A console line this library logs itself
 * (`[plovent]`) is not captured, as posthog-js leaves its own. And a wrapper
 * hands over what it caught, with how to build it (the hint), rather than the
 * built properties: building is processing.ts's, a part loaded when the page
 * is idle, so that the stack parsers stay off the path to its first paint.
 * What must be read at the moment, a console call's synthetic exception, is
 * made at the moment.
 */

import { isFunction, isString } from "./type-utils.ts";
import type { EventHint } from "./types.ts";

/** The arguments `window.onerror` is called with. */
export type ErrorEventArgs = [
	event: string | Event,
	source?: string | undefined,
	lineno?: number | undefined,
	colno?: number | undefined,
	error?: Error | undefined,
];

/** Told what was caught, and how its properties are to be built. */
export type Capture = (input: unknown, hint: EventHint) => void;
type Unwrap = () => void;

// Exception autocapture must never throw into customer code. Do not log in the catch because
// console.error may be instrumented and would re-enter exception autocapture.
const safely = <T>(fn: () => T, fallback: T): T => {
	try {
		return fn();
	} catch {
		return fallback;
	}
};

// Firefox throws on every read, write and call that touches an object from another compartment or
// from a destroyed document, such as a handler left behind by a removed or cross-origin iframe.
// The handler is probed inside the guard and called outside it, so an unreachable handler is
// skipped while errors from a reachable one still reach the page.
const isReachableFunction = (handler: unknown): handler is (...args: any[]) => any =>
	safely(() => isFunction(handler) && isFunction((handler as { call?: unknown }).call), false);

const markInstrumented = (owner: any, key: string): void =>
	safely(() => {
		owner[key].__PLOVENT_INSTRUMENTED__ = true;
	}, undefined);

// The marker lives on the wrapper, so deleting it can throw on a frozen or unreachable handler.
// It is guarded on its own so that failure cannot skip the restore, which is the functional half.
const restore = (owner: any, key: string, original: unknown): void => {
	safely(() => {
		delete owner[key]?.__PLOVENT_INSTRUMENTED__;
	}, undefined);
	safely(() => {
		owner[key] = original;
	}, undefined);
};

// `window.onerror` exposes the location positionally, so preserve it when there is no Error object.
const resolveOnErrorInput = ([event, source, lineno, colno, error]: ErrorEventArgs): unknown => {
	if (error != null) {
		return error;
	}
	if (
		isString(event) &&
		isString(source) &&
		source.length > 0 &&
		typeof ErrorEvent !== "undefined"
	) {
		try {
			return new ErrorEvent("error", {
				message: event,
				filename: source,
				...(lineno === undefined ? {} : { lineno }),
				...(colno === undefined ? {} : { colno }),
			});
		} catch {
			return event;
		}
	}
	return event;
};

const browserWindow = (): any =>
	safely(() => (globalThis as { window?: unknown }).window, undefined);

export const wrapOnError = (captureFn: Capture): Unwrap => {
	const win = browserWindow();
	if (!win) {
		return () => {};
	}
	const originalOnError = safely(() => win.onerror, undefined);

	win.onerror = function (...args: ErrorEventArgs): boolean {
		safely(
			() => captureFn(resolveOnErrorInput(args), { mechanism: { handled: false } }),
			undefined,
		);
		if (!isReachableFunction(originalOnError)) {
			return false;
		}
		return originalOnError(...args) ?? false;
	};
	markInstrumented(win, "onerror");

	return () => restore(win, "onerror", originalOnError);
};

export const wrapUnhandledRejection = (captureFn: Capture, defaultReturnValue = false): Unwrap => {
	const win = browserWindow();
	if (!win) {
		return () => {};
	}

	const originalOnUnhandledRejection = safely(() => win.onunhandledrejection, undefined);

	win.onunhandledrejection = function (ev: PromiseRejectionEvent): boolean {
		safely(() => captureFn(ev, { mechanism: { handled: false } }), undefined);
		if (!isReachableFunction(originalOnUnhandledRejection)) {
			return defaultReturnValue;
		}
		return originalOnUnhandledRejection(ev) ?? false;
	};
	markInstrumented(win, "onunhandledrejection");

	return () => restore(win, "onunhandledrejection", originalOnUnhandledRejection);
};

export const wrapConsoleError = (captureFn: Capture): Unwrap => {
	const con = safely(() => (globalThis as { console?: unknown }).console as any, undefined);
	if (!con) {
		return () => {};
	}

	const originalConsoleError = safely(() => con.error, undefined);

	con.error = function (...args: any[]): void {
		// Check before selecting an Error argument, which loses the diagnostic prefix.
		// This library's logger passes its prefix and the diagnostic separately.
		const isInternalDiagnostic = safely(
			() =>
				args.length > 1 &&
				isString(args[0]) &&
				(/^\[plovent\](?: |$)/.test(args[0]) || args[0] === "rrweb logger error:"),
			false,
		);
		if (!isInternalDiagnostic) {
			// Made here, in the console's own frame, which the hint's two lines skip with the header.
			const syntheticException = new Error("Plovent syntheticException");
			safely(() => {
				let event: unknown;
				if (args.length === 1) {
					event = args[0];
				} else {
					event = args.join(" ");
				}
				const error = args.find((arg) => arg instanceof Error);
				captureFn(error || event, {
					mechanism: { handled: true, type: "onconsole" },
					syntheticException,
					skipFirstLines: 2,
				});
			}, undefined);
		}
		if (isReachableFunction(originalConsoleError)) {
			originalConsoleError(...args);
		}
	};
	markInstrumented(con, "error");

	return () => restore(con, "error", originalConsoleError);
};
