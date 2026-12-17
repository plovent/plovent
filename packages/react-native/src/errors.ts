/*
 * An app's errors, as `$exception` events: those nothing caught, through
 * React Native's `ErrorUtils` global handler; promises rejected with no
 * handler, through Hermes's rejection tracker; `console.error` where asked;
 * and `captureException(error)`. Each is made as `@plovent/browser` makes
 * one, by its coercers and stack parsers, under the project's suppression
 * rules and the same rate limit (ten of a type, then one every ten
 * seconds); on Hermes its frames say `platform: "hermes"` and carry the
 * chunk id the bundle recorded (`_ploventChunkIds`, else posthog-react-native's
 * `_posthogChunkIds`), by which the deployment resolves them through the
 * source map uploaded under it, as posthog-react-native's do.
 *
 * As in posthog-react-native, an error the handler is told is fatal (React
 * Native ends the app after it) is marked `$exception_level: "fatal"`, and
 * the handler before this one is called only once the event is written to
 * the device (two seconds at most), so it is sent at the next launch; every
 * error is passed on to that handler, whether it was captured or not.
 */

import {
	BucketedRateLimiter,
	type Client,
	chromeStackLineParser,
	createStackParser,
	type DeepReadonly,
	ErrorCoercer,
	ErrorEventCoercer,
	ErrorPropertiesBuilder,
	type EventHint,
	ExceptionSender,
	type Extension,
	geckoStackLineParser,
	ObjectCoercer,
	PrimitiveCoercer,
	PromiseRejectionEventCoercer,
	type RemoteConfigResult,
	StringCoercer,
	type SuppressionRule,
	wrapConsoleError,
} from "./core.ts";

/** Which errors are captured without being asked. */
export interface ErrorCaptureConfig {
	/** Errors nothing caught, React Native's global handler's: on unless false. */
	uncaughtExceptions?: boolean;
	/** Promises rejected with no handler, on Hermes: on unless false. */
	unhandledRejections?: boolean;
	/** `console.error`'s errors: off unless true. */
	console?: boolean;
}

export interface PloventErrorsOptions {
	/**
	 * Which errors are captured without being asked: as the project's error
	 * tracking settings say (its "autocapture exceptions") unless set; true
	 * for errors nothing caught and rejected promises; false for none.
	 */
	capture?: boolean | ErrorCaptureConfig;
	/** How many of one type are sent before the rate limit: 10 unless set. */
	rateLimiterBucketSize?: number;
	/** How many of one type more every ten seconds past it: 1 unless set. */
	rateLimiterRefillRate?: number;
}

type GlobalHandler = (error: unknown, isFatal?: boolean) => void;

/** React Native's `ErrorUtils`, its global error handler. */
export interface ErrorUtilsLike {
	getGlobalHandler: () => GlobalHandler | undefined;
	setGlobalHandler: (handler: GlobalHandler) => void;
}

/** What `HermesInternal` gives of its promise rejection tracker. */
export interface HermesLike {
	hasPromise?: () => boolean;
	enablePromiseRejectionTracker?: (options: {
		allRejections: boolean;
		onUnhandled: (id: number, error: unknown) => void;
		onHandled: (id: number) => void;
	}) => void;
}

export interface ErrorsHost {
	errorUtils: ErrorUtilsLike | undefined;
	hermes: HermesLike | undefined;
	/** Writes what is queued to the device. */
	persist: () => Promise<unknown>;
}

/** When and on what stack an error was caught, where it waited to be sent. */
export interface Caught {
	at: Date;
	syntheticException: Error;
}

export interface DeviceErrors extends Extension {
	captureException(error: unknown, properties?: Record<string, unknown>, caught?: Caught): void;
	/** Which errors are captured without being asked, now. */
	readonly capturing: Readonly<Required<ErrorCaptureConfig>>;
}

const REMOTE_ENABLED = "$exception_capture_enabled_server_side";
const SUPPRESSION_RULES = "$error_tracking_suppression_rules";
/** How long a fatal error waits for its event to be written before the app ends: posthog-react-native's. */
export const FATAL_WRITE_MS = 2000;
const REFILL_INTERVAL_MS = 10_000;

const NOTHING: Required<ErrorCaptureConfig> = {
	uncaughtExceptions: false,
	unhandledRejections: false,
	console: false,
};

const resolveCapture = (
	configured: PloventErrorsOptions["capture"],
	remoteEnabled: boolean,
): Required<ErrorCaptureConfig> => {
	if (typeof configured === "object" && configured !== null) {
		return {
			uncaughtExceptions: configured.uncaughtExceptions !== false,
			unhandledRejections: configured.unhandledRejections !== false,
			console: configured.console === true,
		};
	}
	if (configured === undefined ? remoteEnabled : configured) {
		return { ...NOTHING, uncaughtExceptions: true, unhandledRejections: true };
	}
	return NOTHING;
};

const isRule = (value: unknown): value is SuppressionRule =>
	typeof value === "object" &&
	value !== null &&
	((value as { type?: unknown }).type === "AND" || (value as { type?: unknown }).type === "OR") &&
	Array.isArray((value as { values?: unknown }).values);

const readRules = (value: unknown): SuppressionRule[] =>
	Array.isArray(value) ? value.filter(isRule) : [];

/** Whether this JavaScript is Hermes's, whose frames are resolved by a Hermes map. */
const onHermes = (): boolean =>
	typeof (globalThis as { HermesInternal?: unknown }).HermesInternal === "object";

const withTimeout = (promise: Promise<unknown>, ms: number): Promise<void> =>
	new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		void promise.then(
			() => {
				clearTimeout(timer);
				resolve();
			},
			() => {
				clearTimeout(timer);
				resolve();
			},
		);
	});

export function deviceErrors(options: PloventErrorsOptions, host: ErrorsHost): DeviceErrors {
	const builder = new ErrorPropertiesBuilder(
		[
			new PromiseRejectionEventCoercer(),
			new ErrorCoercer(),
			new ErrorEventCoercer(),
			new ObjectCoercer(),
			new StringCoercer(),
			new PrimitiveCoercer(),
		],
		createStackParser(
			onHermes() ? "hermes" : "web:javascript",
			chromeStackLineParser,
			geckoStackLineParser,
		),
	);
	let client: Client | undefined;
	let disposed = false;
	let remoteEnabled = false;
	let suppressionRules: SuppressionRule[] = [];
	let capturing = NOTHING;
	let rateLimiter: BucketedRateLimiter<string> | undefined;
	let ownHandler: GlobalHandler | undefined;
	let previousHandler: GlobalHandler | undefined;
	let trackingRejections = false;
	let unwrapConsole: (() => void) | undefined;
	const unsubscribe: Array<() => void> = [];
	// When the exception being sent was caught, where it waited: the sender's capture reads it.
	let caughtAt: Date | undefined;

	const sender = new ExceptionSender({
		capture: (properties) => {
			if (!client) return false;
			const anonymousId = client.anonymousId;
			client.capture(
				"$exception",
				properties.$anonymous_id === undefined && anonymousId
					? { ...properties, $anonymous_id: anonymousId }
					: properties,
				caughtAt ? { timestamp: caughtAt } : undefined,
			);
			return true;
		},
		suppressionRules: () => suppressionRules,
		// No browser extension runs in an app, so none of its errors is a browser extension's.
		captureExtensionExceptions: () => true,
		dropped: (reason) => client?.logger.info(`Skipping exception capture: ${reason}`),
		failed: (message, error) => client?.logger.warn(message, error),
	});

	/** Sends what a handler caught, within the rate limit; never throws into the app. */
	const autocaptured = (input: unknown, hint: EventHint, extra?: Record<string, unknown>): void => {
		try {
			if (disposed || !client) return;
			const properties = builder.buildFromUnknown(input, hint);
			const type = properties.$exception_list[0]?.type ?? "Exception";
			if (rateLimiter?.consumeRateLimit(type)) {
				client.logger.info("Skipping exception capture because of client rate limiting.", {
					exception: type,
				});
				return;
			}
			sender.send({ ...properties, ...extra });
		} catch {
			// Never into the app's code, nor through console.error, which may be instrumented.
		}
	};

	const onUncaught: GlobalHandler = (thrown, isFatal) => {
		const forward = () => previousHandler?.(thrown, isFatal);
		if (!capturing.uncaughtExceptions) {
			forward();
			return;
		}
		autocaptured(
			thrown,
			{ mechanism: { type: "onuncaughtexception", handled: false } },
			isFatal ? { $exception_level: "fatal" } : undefined,
		);
		if (!isFatal) {
			forward();
			return;
		}
		// The app ends once the handler before this one has it: written first, it goes at the next launch.
		void withTimeout(host.persist(), FATAL_WRITE_MS).then(forward);
	};

	const startOrStop = (): void => {
		capturing = disposed || !client ? NOTHING : resolveCapture(options.capture, remoteEnabled);
		const errorUtils = host.errorUtils;
		if (capturing.uncaughtExceptions && errorUtils && !ownHandler) {
			try {
				previousHandler = errorUtils.getGlobalHandler();
				ownHandler = (error, isFatal) => onUncaught(error, isFatal);
				errorUtils.setGlobalHandler(ownHandler);
			} catch (error) {
				client?.logger.warn("Errors nothing caught cannot be captured here.", error);
				ownHandler = undefined;
			}
		} else if (!capturing.uncaughtExceptions && errorUtils && ownHandler) {
			try {
				if (errorUtils.getGlobalHandler() === ownHandler && previousHandler) {
					errorUtils.setGlobalHandler(previousHandler);
					ownHandler = undefined;
				}
			} catch {
				// Left in place, it passes every error on and captures none.
			}
		}
		// Hermes's tracker is set once, and asks whether to capture each time.
		const hermes = host.hermes;
		if (capturing.unhandledRejections && !trackingRejections && hermes?.hasPromise?.()) {
			try {
				hermes.enablePromiseRejectionTracker?.({
					allRejections: true,
					onUnhandled: (_id, error) => {
						if (capturing.unhandledRejections) {
							autocaptured(error, { mechanism: { type: "onunhandledrejection", handled: false } });
						}
					},
					onHandled: () => {},
				});
				trackingRejections = true;
			} catch (error) {
				client?.logger.warn("Rejected promises cannot be captured here.", error);
			}
		}
		if (capturing.console && !unwrapConsole) {
			unwrapConsole = wrapConsoleError((input, hint) => autocaptured(input, hint));
		} else if (!capturing.console && unwrapConsole) {
			unwrapConsole();
			unwrapConsole = undefined;
		}
	};

	const onRemoteConfig = (result: DeepReadonly<RemoteConfigResult>): void => {
		if (disposed || !result.ok) return;
		const config = result.config as Readonly<Record<string, unknown>>;
		const updates: Record<string, unknown> = {};
		if ("autocaptureExceptions" in config) {
			remoteEnabled = !!config.autocaptureExceptions;
			updates[REMOTE_ENABLED] = remoteEnabled;
		}
		if ("errorTracking" in config) {
			const tracking = config.errorTracking as { suppressionRules?: unknown } | null | undefined;
			suppressionRules = readRules(tracking?.suppressionRules);
			updates[SUPPRESSION_RULES] = suppressionRules;
		}
		if (Object.keys(updates).length > 0) {
			try {
				client?.kv.set(updates);
			} catch (error) {
				client?.logger.warn("The project's error tracking settings could not be kept.", error);
			}
		}
		startOrStop();
	};

	return {
		name: "errors",
		get capturing() {
			return capturing;
		},
		setup: async (value: Client) => {
			client = value;
			await value.kv.initialize();
			if (disposed) return;
			remoteEnabled = value.kv.get<boolean>(REMOTE_ENABLED) === true;
			suppressionRules = readRules(value.kv.get(SUPPRESSION_RULES));
			rateLimiter = new BucketedRateLimiter<string>({
				bucketSize: options.rateLimiterBucketSize ?? 10,
				refillRate: options.rateLimiterRefillRate ?? 1,
				refillInterval: REFILL_INTERVAL_MS,
				_logger: value.logger,
			});
			startOrStop();
			const subscription = value.onRemoteConfig(onRemoteConfig);
			unsubscribe.push(() => subscription.dispose());
		},
		captureException(error, properties, caught) {
			try {
				if (disposed || !client) return;
				const built = builder.buildFromUnknown(error, {
					mechanism: { handled: true },
					syntheticException: caught?.syntheticException ?? new Error("Plovent syntheticException"),
				});
				caughtAt = caught?.at;
				sender.send({ ...built, ...properties });
			} catch {
				// Never into the app's code.
			} finally {
				caughtAt = undefined;
			}
		},
		dispose: () => {
			disposed = true;
			startOrStop();
			for (const stop of unsubscribe.splice(0)) stop();
			rateLimiter?.stop();
			client = undefined;
		},
	};
}
