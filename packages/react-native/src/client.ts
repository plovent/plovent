/*
 * The client an app makes once, at its start, on a device: `createPlovent(options)`.
 *
 * It answers at once (facade.ts): what it keeps is read from the device
 * first, and what the app asks of it until then waits. It is `@plovent/browser`'s core,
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
	flags,
	LIBRARY_NAME,
	version,
} from "./core.ts";
import { deviceErrors, type ErrorUtilsLike, type HermesLike } from "./errors.ts";
import { facade, type Running } from "./facade.ts";
import { type AppStateLike, trackLifecycle } from "./lifecycle.ts";
import { persistedDelivery } from "./queue.ts";
import { chooseBackend, DeviceStore, type StoreModules, storeName } from "./storage.ts";
import type { Plovent, PloventOptions } from "./types.ts";

export type {
	CaptureOptions,
	FlagValue,
	JsonType,
	Plovent,
	PloventFlagsOptions,
	PloventOptions,
} from "./types.ts";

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

export function createPloventWith(options: PloventOptions, host: Host): Plovent {
	let screenName: string | undefined;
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

	const start = async (): Promise<Running> => {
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
		return {
			core,
			featureFlags,
			captureException: (error, properties, caught) =>
				errors?.captureException(error, properties, caught),
			persist: keep,
			stop: () => lifecycle?.dispose(),
			storage: store.kind,
			setScreen: (name) => {
				screenName = name;
			},
		};
	};

	return facade(start, { library: LIBRARY, capturesPages: false, warn });
}
