/*
 * The client an app makes once, at its start: `createPlovent(options)`.
 *
 * It answers at once, as posthog-react-native's `new PostHog()` does: what
 * it keeps is read from the device first, so until then what the app asks
 * of it waits, in order, each event with the time it was captured, and runs
 * once it is read (`ready()` says when). It is `@plovent/browser`'s core,
 * built in, with what a page has and an app does not given another way: the
 * storage (storage.ts), a queue that outlives the app (queue.ts), the app and
 * device (app.ts), and its life (lifecycle.ts), and no page views, page
 * leaves or browser signals. Its feature flags are the browser client's,
 * kept on the device between launches, asked for at launch, on identify and
 * reset, and when the app comes back after `refreshIntervalMs`; they are
 * evaluated with the app's version, build, id, OS and device type as person
 * properties, as posthog-react-native's are, so a flag can target a release.
 * Each request names the client in
 * its User-Agent, `plovent-react-native/<version>`, as posthog-react-native
 * names itself, by which `/flags` knows an app's request for a client's
 * flags.
 */

import { type AppModules, appProperties, type PlatformLike } from "./app.ts";
import {
	createAnalyticsExtension,
	createPostHogCore,
	type Disposable,
	type FeatureFlags,
	flags,
	LIBRARY_NAME,
	type PostHog,
	version,
} from "./core.ts";
import {
	type DeviceErrors,
	deviceErrors,
	type ErrorUtilsLike,
	type HermesLike,
	type PloventErrorsOptions,
} from "./errors.ts";
import { type AppStateLike, trackLifecycle } from "./lifecycle.ts";
import { persistedDelivery } from "./queue.ts";
import {
	chooseBackend,
	DeviceStore,
	type StorageKind,
	type StoreModules,
	storeName,
} from "./storage.ts";

/** A flag's value: what its rule served, or its default; null where it failed or names no group. */
export type FlagValue = boolean | string | number | { [key: string]: JsonType } | null;

export type JsonType = string | number | boolean | null | { [key: string]: JsonType } | JsonType[];

export interface PloventFlagsOptions {
	/** Flags to start with, until `/flags` answers: for the first launch, say. */
	bootstrap?: {
		distinctId?: string;
		isIdentified?: boolean;
		featureFlags?: Record<string, FlagValue>;
	};
	/** Only these flags are asked for. */
	flagKeys?: readonly string[];
	/** Only flags tagged with one of these are asked for. */
	evaluationContexts?: readonly string[];
	/** How old flags may be when the app comes back before they are asked again: 5 minutes unless set; 0 never. */
	refreshIntervalMs?: number;
	/** How long `/flags` is waited for: 3 seconds unless set. */
	requestTimeoutMs?: number;
}

/** An event's own time and id, and person properties it sets. */
export interface CaptureOptions {
	timestamp?: Date;
	uuid?: string;
	set?: Record<string, unknown>;
	setOnce?: Record<string, unknown>;
}

export interface PloventOptions {
	/** The project's token, `phc_…`. */
	projectToken: string;
	/** The deployment's address, such as `https://plovent.example.com`. */
	apiHost: string;
	/** Where `/flags` is asked, where it is another address. */
	flagsHost?: string;
	/**
	 * Where the client keeps what it keeps: `"file"` (Expo's document
	 * directory), `"async-storage"`, or `"memory"`, where nothing outlives
	 * the app. By default the first of the two the app has, else memory.
	 */
	storage?: StorageKind;
	/** `Application Installed`, `Updated`, `Opened` and `Backgrounded`; on unless false. */
	captureAppLifecycleEvents?: boolean;
	/**
	 * What each event says of the app and device, or a function given what
	 * was found that returns what to send in its place.
	 */
	appProperties?:
		| Record<string, unknown>
		| ((found: Readonly<Record<string, unknown>>) => Record<string, unknown>);
	/** posthog-js's `person_profiles`: `"identified_only"` (the default) or `"always"`. */
	personProfiles?: "identified_only" | "always";
	/** Captures nothing until `optIn()`. */
	optOutByDefault?: boolean;
	/** Events a batch: 20 unless set, at most 100. */
	flushAt?: number;
	/** How long an event waits for its batch, in milliseconds: 3000 unless set. */
	flushInterval?: number;
	/** Errors as `$exception` events, nothing caught as the project says unless set: on unless false. */
	errors?: false | PloventErrorsOptions;
	/** Feature flags from `/flags`: on unless false. */
	flags?: false | PloventFlagsOptions;
	/** Says on the console what the client does. */
	debug?: boolean;
}

/** What the client needs of React Native, given by the app's entry (native.ts) or a test. */
export interface Host {
	platform: PlatformLike;
	appState: AppStateLike;
	/** The window's size, as `Dimensions.get` gives it. */
	dimensions: () => { width: number; height: number };
	initialUrl: () => Promise<string | null | undefined>;
	modules: StoreModules & AppModules;
	/** A fetch for the core's requests; the global one unless given. */
	fetch?: typeof fetch;
	/** React Native's global error handler, where there is one. */
	errorUtils?: ErrorUtilsLike;
	/** Hermes's own, where the app runs on it. */
	hermes?: HermesLike;
}

export interface Plovent {
	/** Resolves once what the client keeps is read and what waited has run. */
	ready(): Promise<void>;
	/** Captures an event. */
	capture(event: string, properties?: Record<string, unknown>, options?: CaptureOptions): void;
	/** Captures `$screen` and names the screen on the events after it. */
	screen(name: string, properties?: Record<string, unknown>): void;
	/** Names the person using the app, and sets their properties. */
	identify(
		distinctId: string,
		set?: Record<string, unknown>,
		setOnce?: Record<string, unknown>,
	): Promise<void>;
	/** Puts the person in a group, and sets its properties. */
	group(type: string, key: string, properties?: Record<string, unknown>): Promise<void>;
	/** Forgets the person: a new anonymous one from here, with a new session. */
	reset(): void;
	/** Captures again after an opt-out, and from the start where opted out by default. */
	optIn(): void;
	/** Captures nothing more, and keeps the answer. */
	optOut(): void;
	/** Whether the person opted out; false until `ready()`. */
	hasOptedOut(): boolean;
	/** Sends what is queued. */
	flush(): Promise<void>;
	/** Sends what is queued, within `timeoutMs`, and stops. */
	shutdown(timeoutMs?: number): Promise<void>;
	/** Sends an error the app caught as an `$exception`, with properties of its own. */
	captureException(error: unknown, properties?: Record<string, unknown>): void;
	/** A flag's value, and `$feature_flag_called` the first time; undefined until loaded. */
	getFeatureFlag(key: string): FlagValue | undefined;
	/** Whether a flag is on: any value but false and null; undefined until loaded. */
	isFeatureEnabled(key: string): boolean | undefined;
	/** A flag's payload, as its rule served it. */
	getFeatureFlagPayload(key: string): JsonType | undefined;
	/** Every flag's value. */
	getFeatureFlags(): Record<string, FlagValue>;
	/** Hears the flags each time they load or change, and at once where they have. */
	onFeatureFlags(callback: (flags: Record<string, FlagValue>) => void): () => void;
	/** Asks `/flags` again. */
	reloadFeatureFlags(): Promise<void>;
	/** The person's id; undefined until `ready()`. */
	readonly distinctId: string | undefined;
	/** The session's id; undefined until `ready()`. */
	readonly sessionId: string | undefined;
	/** Where the client keeps what it keeps; undefined until `ready()`. */
	readonly storage: StorageKind | undefined;
	/** The library and version events are sent as. */
	readonly library: { readonly name: string; readonly version: string };
}

interface Started {
	core: PostHog;
	featureFlags: FeatureFlags | undefined;
	errors: DeviceErrors | undefined;
	store: DeviceStore;
	queue: DeviceStore;
	lifecycle: Disposable | undefined;
}

const LIBRARY = Object.freeze({ name: LIBRARY_NAME, version });

/** The app's properties a flag may target (posthog-react-native's `_setDefaultPersonPropertiesForFlags`). */
const FLAG_APP_PROPERTIES = [
	"$app_version",
	"$app_build",
	"$app_namespace",
	"$os_name",
	"$os_version",
	"$device_type",
] as const;

/**
 * A URL with no `.` segment in its path. The core makes each request's URL
 * as `new URL("./path", host)`, which React Native's own `URL`, in an app
 * without Expo's standard one, joins as written: `https://host/./i/v1/b`.
 */
export const withoutDotSegments = (href: string): string => {
	const cut = href.search(/[?#]/u);
	const end = cut < 0 ? href.length : cut;
	return href.slice(0, end).replaceAll(/\/\.(?=\/|$)/gu, "") + href.slice(end);
};

/** Every flag's value, without reporting any as shown. */
const valuesOf = (featureFlags: FeatureFlags | undefined): Record<string, FlagValue> =>
	Object.fromEntries(
		(featureFlags?.getAllFeatureFlags() ?? []).map((flag) => [flag.key, flag.value]),
	);

export function createPloventWith(options: PloventOptions, host: Host): Plovent {
	let started: Started | undefined;
	let screenName: string | undefined;
	const waiting: Array<(started: Started) => void> = [];
	const warn = (message: string, error?: unknown) => {
		if (options.debug)
			console.warn(`[Plovent] ${message}`, ...(error === undefined ? [] : [error]));
	};

	const found = appProperties(host.modules, host.platform);
	const app = (() => {
		try {
			const given = options.appProperties;
			return typeof given === "function" ? given(found) : { ...found, ...given };
		} catch (error) {
			warn("appProperties failed; what was found is sent.", error);
			return found;
		}
	})();

	// The app's requests name it, as posthog-react-native's do.
	const userAgent = `${LIBRARY_NAME}/${version}`;
	const baseFetch = host.fetch ?? globalThis.fetch.bind(globalThis);
	const named: typeof fetch = (input, init) => {
		const headers = new Headers(init?.headers);
		headers.set("User-Agent", userAgent);
		const target =
			typeof input === "string"
				? withoutDotSegments(input)
				: input instanceof URL
					? withoutDotSegments(input.href)
					: input;
		return baseFetch(target, { ...init, headers });
	};

	const refreshAfter =
		options.flags === false ? 0 : (options.flags?.refreshIntervalMs ?? 5 * 60_000);

	const start = async (): Promise<Started> => {
		const backend = chooseBackend(options.storage, host.modules);
		const onError = (error: unknown) =>
			warn("What the client keeps could not be read or written.", error);
		const [store, queue] = await Promise.all([
			DeviceStore.open(backend, storeName(options.projectToken, "state"), { onError }),
			DeviceStore.open(backend, storeName(options.projectToken, "queue"), {
				interval: 1000,
				onError,
			}),
		]);
		const analytics = createAnalyticsExtension(
			{
				...(options.flushAt === undefined ? {} : { flushAt: options.flushAt }),
				...(options.flushInterval === undefined ? {} : { flushInterval: options.flushInterval }),
			},
			undefined,
			persistedDelivery(queue),
		);
		const featureFlags = options.flags === false ? undefined : flags({ ...options.flags });
		const errors =
			options.errors === false
				? undefined
				: deviceErrors(options.errors ?? {}, {
						errorUtils: host.errorUtils,
						hermes: host.hermes,
						persist: () => queue.persist(),
					});
		// What a flag may target of the app, as posthog-react-native sends it.
		const forFlags = Object.fromEntries(
			FLAG_APP_PROPERTIES.flatMap((key) =>
				app[key] === undefined || app[key] === null ? [] : [[key, app[key]]],
			),
		);
		const core = await createPostHogCore(
			{
				projectToken: options.projectToken,
				apiHost: options.apiHost,
				...(options.flagsHost === undefined ? {} : { flagsHost: options.flagsHost }),
				storage: store,
				navigator: false,
				capturePageview: false,
				fetch: named,
				initialPersonProperties: forFlags,
				...(options.personProfiles ? { personProfiles: options.personProfiles } : {}),
				...(options.optOutByDefault ? { optOutByDefault: true } : {}),
				...(options.debug ? { debug: true } : {}),
			},
			[analytics, ...(featureFlags ? [featureFlags] : []), ...(errors ? [errors] : [])],
		);
		core.registerDynamicEventProperties(() => {
			let size: { width: number; height: number } | undefined;
			try {
				size = host.dimensions();
			} catch {
				size = undefined;
			}
			return {
				...app,
				...(size ? { $screen_width: size.width, $screen_height: size.height } : {}),
				...(screenName === undefined ? {} : { $screen_name: screenName }),
			};
		});
		let flagsAt: number | undefined;
		featureFlags?.onFeatureFlags(() => {
			flagsAt = Date.now();
		});
		const keep = () => Promise.all([store.persist(), queue.persist()]);
		let lifecycle: Disposable | undefined;
		try {
			lifecycle = await trackLifecycle({
				capture: (event, properties) => core.capture(event, properties),
				store,
				appState: host.appState,
				version: typeof app.$app_version === "string" ? app.$app_version : undefined,
				build: typeof app.$app_build === "string" ? app.$app_build : undefined,
				events: options.captureAppLifecycleEvents !== false,
				initialUrl: host.initialUrl,
				onBackground: () => {
					void core.flush().finally(() => void keep());
					void keep();
				},
				onForeground: () => {
					void core.flush();
					if (
						featureFlags &&
						refreshAfter > 0 &&
						flagsAt !== undefined &&
						Date.now() - flagsAt >= refreshAfter
					) {
						void featureFlags.reloadFeatureFlags();
					}
				},
				warn,
			});
		} catch (error) {
			warn("The app's state could not be followed.", error);
		}
		return { core, featureFlags, errors, store, queue, lifecycle };
	};

	const starting = start().then((value) => {
		started = value;
		for (const run of waiting.splice(0)) {
			try {
				run(value);
			} catch (error) {
				warn("A call made before the client was ready failed.", error);
			}
		}
		return value;
	});
	starting.catch((error: unknown) => warn("The client could not start.", error));

	/** Runs at once once started, else in order once started. */
	const run = (call: (started: Started) => void): void => {
		if (started) call(started);
		else waiting.push(call);
	};
	const runAsync = <T>(call: (started: Started) => Promise<T>): Promise<T> =>
		started ? call(started) : starting.then(call);

	return {
		ready: () => starting.then(() => undefined),
		capture(event, properties, captureOptions) {
			// The time it was captured, not the time it runs.
			const when = { timestamp: new Date(), ...captureOptions };
			run(({ core }) => core.capture(event, properties ?? null, when));
		},
		screen(name, properties) {
			const when = { timestamp: new Date() };
			run(({ core }) => {
				screenName = name;
				core.capture("$screen", { ...properties, $screen_name: name }, when);
			});
		},
		identify: (distinctId, set, setOnce) =>
			runAsync(({ core }) => core.identify(distinctId, set, setOnce)),
		group: (type, key, properties) => runAsync(({ core }) => core.group(type, key, properties)),
		reset() {
			run(({ core }) => {
				screenName = undefined;
				core.reset();
			});
		},
		optIn() {
			run(({ core }) => core.optIn());
		},
		optOut() {
			run(({ core }) => core.optOut());
		},
		hasOptedOut: () => started?.core.hasOptedOut() ?? false,
		flush: () =>
			runAsync(async ({ core, store, queue }) => {
				await core.flush();
				await Promise.all([store.persist(), queue.persist()]);
			}),
		shutdown: (timeoutMs) =>
			runAsync(async ({ core, store, queue, lifecycle }) => {
				lifecycle?.dispose();
				await core.shutdown(timeoutMs);
				await Promise.all([store.persist(), queue.persist()]);
			}),
		captureException(error, properties) {
			// Its time and the stack it was caught on, not those of when it runs.
			const caught = {
				at: new Date(),
				syntheticException: new Error("Plovent syntheticException"),
			};
			run(({ errors }) => errors?.captureException(error, properties, caught));
		},
		getFeatureFlag: (key) => started?.featureFlags?.getFeatureFlagValue(key),
		isFeatureEnabled: (key) => started?.featureFlags?.isFeatureEnabled(key),
		getFeatureFlagPayload: (key) => started?.featureFlags?.getFeatureFlagPayload(key),
		getFeatureFlags: () => valuesOf(started?.featureFlags),
		onFeatureFlags(callback) {
			let subscription: Disposable | undefined;
			let removed = false;
			run(({ featureFlags }) => {
				if (removed || !featureFlags) return;
				subscription = featureFlags.onFeatureFlags((all) =>
					callback(Object.fromEntries(all.map((flag) => [flag.key, flag.value]))),
				);
			});
			return () => {
				removed = true;
				subscription?.dispose();
			};
		},
		reloadFeatureFlags: () =>
			runAsync(async ({ featureFlags }) => {
				await featureFlags?.reloadFeatureFlags();
			}),
		get distinctId() {
			return started?.core.distinctId;
		},
		get sessionId() {
			return started?.core.session.sessionId;
		},
		get storage() {
			return started?.store.kind;
		},
		library: LIBRARY,
	};
}
