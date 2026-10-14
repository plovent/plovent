/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/exception-autocapture/index.ts
 * (`ExceptionObserver`) and the exception half of posthog-core.ts
 * (`captureException`), as an extension of this client.
 *
 * Changed for plovent:
 * - `errors()` is an extension: what posthog-js keeps in its persistence
 *   (whether the project turned capture on, its suppression rules, whether
 *   browser extensions' exceptions are kept) is kept in the extension's own
 *   storage, so the next page starts as the last one left off.
 * - posthog-js's `capture_exceptions` is `capture`, in camel case.
 * - The chunk ids and the release id are the ones `@plovent/vite` injects
 *   (`_ploventChunkIds`, `_ploventReleaseId`), or posthog-cli's.
 * - The handlers go in at once, but what they catch is built, rate limited
 *   and sent by a part of the extension of its own (processing.ts), with the
 *   stack parsers, loaded when the page is next idle or on the first
 *   exception: what is caught before it has loaded waits for it, and is sent
 *   with the time it was caught.
 * - Each exception names the visitor's anonymous id (`$anonymous_id`): the
 *   random id `@plovent/worker` puts on the site's Worker spans as `user.id`,
 *   which plovent's issues join that Worker's errors in Cloudflare by.
 */

import type { BrowserClient } from "../browser-client.ts";
import type {
	Client,
	DeepReadonly,
	Disposable,
	Extension,
	ExtensionToken,
	RemoteConfigResult,
} from "../common/index.ts";
import type { SuppressionRule } from "./exceptions.ts";
import type { Processing } from "./processing.ts";
import { isArray, isObject } from "./type-utils.ts";
import type { EventHint } from "./types.ts";
import { wrapConsoleError, wrapOnError, wrapUnhandledRejection } from "./wrapping.ts";

export type {
	ErrorProperties,
	EventHint,
	Exception,
	ExceptionList,
	Mechanism,
	StackFrame,
} from "./types.ts";
export type { SuppressionRule, SuppressionRuleValue } from "./exceptions.ts";

/** Which uncaught problems are captured on their own: posthog-js's `capture_exceptions`. */
export interface CaptureConfig {
	/** Uncaught errors (`window.onerror`). */
	unhandledErrors?: boolean;
	/** Promise rejections nothing handled (`window.onunhandledrejection`). */
	unhandledRejections?: boolean;
	/** `console.error` calls. */
	consoleErrors?: boolean;
}

export interface ErrorsOptions {
	/**
	 * What is captured without being asked. Unset, the project decides in its
	 * remote config (`autocaptureExceptions`), and uncaught errors and
	 * rejections are captured where it says so. `true` captures both, whatever
	 * the project says; `false` captures neither; an object names each, the
	 * rest off.
	 */
	capture?: boolean | CaptureConfig;
	/**
	 * Keep exceptions thrown by browser extensions and scripts a browser
	 * injects. Unset, the project decides (`errorTracking.captureExtensionExceptions`),
	 * and they are dropped where it says nothing.
	 */
	captureExtensionExceptions?: boolean;
	/** How many exceptions of one type are captured in a burst before limiting. Default 10. */
	rateLimiterBucketSize?: number;
	/** How many more of one type are let through every 10 seconds once limited. Default 1. */
	rateLimiterRefillRate?: number;
}

export interface Errors extends Extension {
	/**
	 * Sends `error`, whatever was thrown, as an `$exception` with its stack, as
	 * posthog-js's `captureException`: a handled exception, with `properties`
	 * added to it. Never throws.
	 */
	captureException(error: unknown, properties?: Record<string, unknown>): void;
	/**
	 * Sends an `$exception` whose `$exception_list` was built elsewhere, as
	 * posthog-js's `exceptions.sendExceptionEvent`: through the same suppression
	 * rules and filters, with the build's release. Never throws.
	 */
	sendExceptionEvent(properties: Record<string, unknown>): void;
	/** Whether anything is captured without being asked, as the options and the project decide. */
	readonly isCapturing: boolean;
	/**
	 * Resolves once exception processing (the stack parsers) has loaded, which
	 * the page's next idle moment or the first exception asks for: from then
	 * on what is caught is sent at once. False where it could not load.
	 */
	ready(): Promise<boolean>;
}

/** The installed errors extension, resolved without importing its implementation. */
export const ErrorsExtension = "errors" as ExtensionToken<Errors>;

/** What the extension keeps across pages: posthog-js's persisted error tracking settings. */
const REMOTE_ENABLED = "$exception_capture_enabled_server_side";
const SUPPRESSION_RULES = "$error_tracking_suppression_rules";
const CAPTURE_EXTENSION_EXCEPTIONS = "$error_tracking_capture_extension_exceptions";

/** One token every ten seconds, refilling a bucket per exception type. */
const REFILL_INTERVAL_MS = 10_000;
// posthog-js's exception rate limiter defaults.
const DEFAULT_EXCEPTION_RATE_LIMITER_REFILL_RATE = 1;
const DEFAULT_EXCEPTION_RATE_LIMITER_BUCKET_SIZE = 10;

type Resolved = Required<CaptureConfig>;

const NOTHING: Resolved = {
	unhandledErrors: false,
	unhandledRejections: false,
	consoleErrors: false,
};

/** posthog-js's `_requiredConfig`: what is captured, from the options and the project's say. */
const resolveCapture = (configured: ErrorsOptions["capture"], remoteEnabled: boolean): Resolved => {
	if (isObject(configured)) {
		const given = configured as CaptureConfig;
		return {
			unhandledErrors: given.unhandledErrors === true,
			unhandledRejections: given.unhandledRejections === true,
			consoleErrors: given.consoleErrors === true,
		};
	}
	if (configured === undefined ? remoteEnabled : configured === true) {
		return { ...NOTHING, unhandledErrors: true, unhandledRejections: true };
	}
	return NOTHING;
};

/** Exception processing's chunk: the stack parsers, the rate limiter and the sender. */
const importProcessing = () => import("./processing.ts");

/** When processing is asked for once the extension starts: the page's next idle moment, or this long. */
const PROCESSING_PRELOAD_DELAY_MS = 1000;
const PROCESSING_PRELOAD_TIMEOUT_MS = 3000;
/** At most this many exceptions wait for processing to load; more are dropped. */
const MAX_WAITING = 100;

/** What was caught before processing loaded, and when. */
type Waiting =
	| { kind: "autocaptured"; input: unknown; hint: EventHint; at: Date }
	| {
			kind: "captured";
			input: unknown;
			hint: EventHint;
			properties: Record<string, unknown> | undefined;
			at: Date;
	  }
	| { kind: "send"; properties: Record<string, unknown>; at: Date };

const isSuppressionRule = (value: unknown): value is SuppressionRule =>
	isObject(value) &&
	(value.type === "AND" || value.type === "OR") &&
	isArray(value.values) &&
	value.values.every((one) => isObject(one) && typeof one.key === "string");

const readRules = (value: unknown): SuppressionRule[] =>
	isArray(value) ? value.filter(isSuppressionRule) : [];

/** Exception capture: uncaught errors and rejections where enabled, and `captureException` always. */
export const errors = (options: ErrorsOptions = {}): Errors => {
	let configured: ErrorsOptions;
	try {
		configured = JSON.parse(JSON.stringify(options ?? {})) as ErrorsOptions;
	} catch {
		configured = {};
	}
	let client: Client | undefined;
	let disposed = false;
	let remoteEnabled = false;
	let suppressionRules: SuppressionRule[] = [];
	let remoteCaptureExtensionExceptions: boolean | undefined;
	let resolved: Resolved = NOTHING;
	let unwrapOnError: (() => void) | undefined;
	let unwrapUnhandledRejection: (() => void) | undefined;
	let unwrapConsoleError: (() => void) | undefined;
	const subscriptions: Disposable[] = [];
	let processing: Processing | undefined;
	let loading: Promise<boolean> | undefined;
	let loadFailed = false;
	const waiting: Waiting[] = [];

	const isCapturing = (): boolean =>
		resolved.unhandledErrors || resolved.unhandledRejections || resolved.consoleErrors;

	/** Hands an item to processing: one that waited for it keeps the time it was caught. */
	const handle = (item: Waiting, waited: boolean): void => {
		if (!processing) {
			return;
		}
		const at = waited ? item.at : undefined;
		if (item.kind === "autocaptured") {
			processing.autocaptured(item.input, item.hint, at);
		} else if (item.kind === "captured") {
			processing.captured(item.input, item.hint, item.properties, at);
		} else {
			processing.send(item.properties, at);
		}
	};

	/** Loads exception processing, once, and sends what waited for it. */
	const load = (): Promise<boolean> => {
		if (processing) {
			return Promise.resolve(true);
		}
		if (loadFailed || disposed) {
			return Promise.resolve(false);
		}
		loading ??= importProcessing()
			.then((module) => {
				if (disposed) {
					return false;
				}
				processing = module.createProcessing({
					capture: (caught, timestamp) => {
						// The anonymous id as it stands when sent, unless the caller named one.
						const anonymousId = client?.anonymousId;
						const properties =
							caught.$anonymous_id === undefined && anonymousId
								? { ...caught, $anonymous_id: anonymousId }
								: caught;
						if (timestamp) {
							client?.capture("$exception", properties, { timestamp });
						} else {
							client?.capture("$exception", properties);
						}
						return client !== undefined;
					},
					suppressionRules: () => suppressionRules,
					captureExtensionExceptions: () =>
						configured.captureExtensionExceptions ?? remoteCaptureExtensionExceptions ?? false,
					logger: () => client?.logger,
					rateLimiterBucketSize:
						configured.rateLimiterBucketSize ?? DEFAULT_EXCEPTION_RATE_LIMITER_BUCKET_SIZE,
					rateLimiterRefillRate:
						configured.rateLimiterRefillRate ?? DEFAULT_EXCEPTION_RATE_LIMITER_REFILL_RATE,
					refillIntervalMs: REFILL_INTERVAL_MS,
				});
				for (const item of waiting.splice(0)) {
					handle(item, true);
				}
				return true;
			})
			.catch(() => {
				// most often a content blocker or a failed chunk request; never console.error
				loadFailed = true;
				waiting.length = 0;
				client?.logger.warn(
					"exception capture could not load its processing: exceptions are not sent",
				);
				return false;
			});
		return loading;
	};

	/** Sends what was caught at once where processing has loaded, else once it has. */
	const caught = (item: Waiting): void => {
		if (processing) {
			handle(item, false);
			return;
		}
		if (loadFailed || disposed) {
			return;
		}
		if (waiting.length < MAX_WAITING) {
			waiting.push(item);
		}
		void load();
	};

	/** posthog-js's `ExceptionObserver.captureException`, for what a handler caught. */
	const autocaptured = (input: unknown, hint: EventHint): void => {
		try {
			caught({ kind: "autocaptured", input, hint, at: new Date() });
		} catch {
			// Exception autocapture must never throw into customer code. Do not log here because
			// console.error may be instrumented and would re-enter this method.
		}
	};

	/** Processing, asked for when the page is next idle: off the path to its first paint. */
	const preload = (): void => {
		const idle = (
			globalThis as {
				requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
			}
		).requestIdleCallback;
		const go = (): void => void load();
		try {
			if (typeof idle === "function") {
				idle(go, { timeout: PROCESSING_PRELOAD_TIMEOUT_MS });
			} else {
				setTimeout(go, PROCESSING_PRELOAD_DELAY_MS);
			}
		} catch {
			go();
		}
	};

	const stopCapturing = (): void => {
		unwrapOnError?.();
		unwrapOnError = undefined;
		unwrapUnhandledRejection?.();
		unwrapUnhandledRejection = undefined;
		unwrapConsoleError?.();
		unwrapConsoleError = undefined;
	};

	const startIfEnabledOrStop = (): void => {
		resolved = resolveCapture(configured.capture, remoteEnabled);
		stopCapturing();
		if (disposed || !client || !isCapturing()) {
			return;
		}
		try {
			if (resolved.unhandledErrors) {
				unwrapOnError = wrapOnError(autocaptured);
			}
			if (resolved.unhandledRejections) {
				unwrapUnhandledRejection = wrapUnhandledRejection(autocaptured);
			}
			if (resolved.consoleErrors) {
				unwrapConsoleError = wrapConsoleError(autocaptured);
			}
		} catch (error) {
			client.logger.error("Exception autocapture failed to start", error);
			stopCapturing();
		}
	};

	const onRemoteConfig = (result: DeepReadonly<RemoteConfigResult>): void => {
		if (disposed || !result.ok) {
			// Failure behaves like a response without an autocaptureExceptions key.
			return;
		}
		const config = result.config as Readonly<Record<string, unknown>>;
		const updates: Record<string, unknown> = {};
		if ("autocaptureExceptions" in config) {
			remoteEnabled = !!config.autocaptureExceptions;
			updates[REMOTE_ENABLED] = remoteEnabled;
		}
		if ("errorTracking" in config) {
			const tracking = isObject(config.errorTracking) ? config.errorTracking : {};
			suppressionRules = readRules(tracking.suppressionRules);
			remoteCaptureExtensionExceptions =
				typeof tracking.captureExtensionExceptions === "boolean"
					? tracking.captureExtensionExceptions
					: undefined;
			updates[SUPPRESSION_RULES] = suppressionRules;
			updates[CAPTURE_EXTENSION_EXCEPTIONS] = remoteCaptureExtensionExceptions ?? null;
		}
		if (Object.keys(updates).length > 0) {
			try {
				client?.kv.set(updates);
			} catch (error) {
				client?.logger.error("Failed to keep the project's error tracking settings", error);
			}
		}
		startIfEnabledOrStop();
	};

	const extension: Errors = {
		name: ErrorsExtension,
		get isCapturing() {
			return isCapturing();
		},
		setup: async (value: BrowserClient | Client) => {
			client = value;
			await value.kv.initialize();
			if (disposed) {
				return;
			}
			remoteEnabled = value.kv.get<boolean>(REMOTE_ENABLED) === true;
			suppressionRules = readRules(value.kv.get(SUPPRESSION_RULES));
			const keptExtensions = value.kv.get(CAPTURE_EXTENSION_EXCEPTIONS);
			remoteCaptureExtensionExceptions =
				typeof keptExtensions === "boolean" ? keptExtensions : undefined;
			startIfEnabledOrStop();
			subscriptions.push(value.onRemoteConfig(onRemoteConfig));
			preload();
		},
		ready: () => load(),
		captureException: (error, properties) => {
			try {
				if (disposed || !client) {
					return;
				}
				// Made now, where it was called: its stack is the caller's.
				const syntheticException = new Error("plovent syntheticException");
				caught({
					kind: "captured",
					input: error,
					hint: { mechanism: { handled: true }, syntheticException },
					properties,
					at: new Date(),
				});
			} catch {
				// Exception capture must never throw into customer code. Do not log here because
				// console.error may be instrumented and would re-enter exception autocapture.
			}
		},
		sendExceptionEvent: (properties) => {
			try {
				if (!disposed && client) {
					caught({ kind: "send", properties: { ...properties }, at: new Date() });
				}
			} catch {
				// Never into customer code, and never through console.error.
			}
		},
		dispose: () => {
			disposed = true;
			stopCapturing();
			subscriptions.splice(0).forEach((subscription) => subscription.dispose());
			processing?.stop();
			processing = undefined;
			waiting.length = 0;
			client = undefined;
		},
	};
	return extension;
};
