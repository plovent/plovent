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
 * leaves or browser signals.
 */

import { type AppModules, appProperties, type PlatformLike } from "./app.ts";
import {
	createAnalyticsExtension,
	createPostHogCore,
	type Disposable,
	LIBRARY_NAME,
	type PostHog,
	version,
} from "./core.ts";
import { type AppStateLike, trackLifecycle } from "./lifecycle.ts";
import { persistedDelivery } from "./queue.ts";
import {
	chooseBackend,
	DeviceStore,
	type StorageKind,
	type StoreModules,
	storeName,
} from "./storage.ts";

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
	store: DeviceStore;
	queue: DeviceStore;
	lifecycle: Disposable | undefined;
}

const LIBRARY = Object.freeze({ name: LIBRARY_NAME, version });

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
		const core = await createPostHogCore(
			{
				projectToken: options.projectToken,
				apiHost: options.apiHost,
				...(options.flagsHost === undefined ? {} : { flagsHost: options.flagsHost }),
				storage: store,
				navigator: false,
				capturePageview: false,
				...(host.fetch ? { fetch: host.fetch } : {}),
				...(options.personProfiles ? { personProfiles: options.personProfiles } : {}),
				...(options.optOutByDefault ? { optOutByDefault: true } : {}),
				...(options.debug ? { debug: true } : {}),
			},
			[analytics],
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
				onForeground: () => void core.flush(),
				warn,
			});
		} catch (error) {
			warn("The app's state could not be followed.", error);
		}
		return { core, store, queue, lifecycle };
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
