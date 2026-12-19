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
 * flags. Where the app asks first (`consent`), a launch before the person's
 * yes is counted under an id of its own, and nothing is kept (device-consent.ts).
 */

import { type AppModules, appProperties, type PlatformLike } from "./app.ts";
import { consentSettingOf, type PloventConsent } from "./consent.ts";
import {
	createAnalyticsExtension,
	createPostHogCore,
	type Disposable,
	flags,
	LIBRARY_NAME,
	type RemoteConfig,
	version,
} from "./core.ts";
import {
	answerKeys,
	answerOf,
	deploymentConsent,
	loadRemoteConfig,
	VERDICT,
	withoutDevice,
} from "./device-consent.ts";
import { deviceErrors, type ErrorUtilsLike, type HermesLike } from "./errors.ts";
import { facade, type Running } from "./facade.ts";
import { type AppStateLike, recordBuild, trackLifecycle } from "./lifecycle.ts";
import { persistedDelivery } from "./queue.ts";
import { DeviceReplay, type ReplayModuleLike } from "./replay.ts";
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
	/** `@plovent/react-native-replay`'s native module, where the app has it. */
	replay?: ReplayModuleLike;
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

	const setting = consentSettingOf(options);
	const events = options.captureAppLifecycleEvents !== false;
	const appVersion = typeof app.$app_version === "string" ? app.$app_version : undefined;
	const appBuild = typeof app.$app_build === "string" ? app.$app_build : undefined;
	/** What a flag may target of the app, as posthog-react-native sends it; the device's only once kept. */
	const flagProperties = (full: boolean) => {
		const from = full ? app : withoutDevice(app);
		return Object.fromEntries(
			FLAG_APP_PROPERTIES.flatMap((key) =>
				from[key] === undefined || from[key] === null ? [] : [[key, from[key]]],
			),
		);
	};

	const start = async (): Promise<Running> => {
		const backend = chooseBackend(options.storage, host.modules);
		const onError = (error: unknown) =>
			warn("What the client keeps could not be read or written.", error);
		const openQueue = (read: boolean) =>
			DeviceStore.open(backend, storeName(options.projectToken, "queue"), {
				interval: 1000,
				onError,
				read,
			});
		// Where the app asks first, the queue is read only once the answer is.
		const [store, early, verdicts] = await Promise.all([
			DeviceStore.open(backend, storeName(options.projectToken, "state"), { onError }),
			setting ? undefined : openQueue(true),
			setting === "auto"
				? DeviceStore.open(backend, storeName(options.projectToken, VERDICT.store), { onError })
				: undefined,
		]);

		// Consent (device-consent.ts): what the person answered, and whether they must.
		const keys = answerKeys(options.projectToken);
		const answer = setting ? answerOf(store.getItem(keys[0])) : undefined;
		let required = setting === "required" ? true : setting === "none" ? false : undefined;
		let country: string | null | undefined;
		let remoteConfig: RemoteConfig | undefined;
		if (setting === "auto" && answer === undefined) {
			remoteConfig = await loadRemoteConfig(
				named,
				options.apiHost,
				options.projectToken,
				options.consentTimeoutMs ?? 3000,
			);
			const said = deploymentConsent(remoteConfig);
			if (said) ({ required, country } = said);
			// Unheard: as the deployment said last, where it said no one need ask.
			else if (verdicts?.getItem(VERDICT.key) === "0") required = false;
		}
		let mode: "full" | "launch" | "off" =
			!setting || answer === "granted" || (answer === undefined && required === false)
				? "full"
				: answer === "denied"
					? "off"
					: "launch";
		// Nothing kept before is read, and nothing but the answer written.
		if (mode !== "full") store.hold(keys, { forget: true });
		const remember = (must: boolean | undefined) => {
			if (!verdicts || must === undefined) return;
			if (must) verdicts.removeItem(VERDICT.key);
			else verdicts.setItem(VERDICT.key, "0");
		};
		if (remoteConfig) remember(required);
		const queue = early ?? (await openQueue(mode === "full"));
		if (mode !== "full") queue.hold([]);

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
		const replay =
			host.replay && options.replay !== false
				? new DeviceReplay(host.replay, options.replay ?? {}, {
						remembers: () => mode === "full",
						screenName: () => screenName,
						debug: options.debug === true,
					})
				: undefined;
		const core = await createPostHogCore(
			{
				projectToken: options.projectToken,
				apiHost: options.apiHost,
				...(options.flagsHost === undefined ? {} : { flagsHost: options.flagsHost }),
				storage: store,
				navigator: false,
				capturePageview: false,
				fetch: named,
				initialPersonProperties: flagProperties(mode === "full"),
				...(remoteConfig ? { remoteConfig } : {}),
				...(options.personProfiles ? { personProfiles: options.personProfiles } : {}),
				...(options.optOutByDefault && !setting ? { optOutByDefault: true } : {}),
				...(options.debug ? { debug: true } : {}),
			},
			[
				analytics,
				...(featureFlags ? [featureFlags] : []),
				...(errors ? [errors] : []),
				...(replay ? [replay] : []),
			],
		);
		core.registerDynamicEventProperties(() => {
			const screen = screenName === undefined ? {} : { $screen_name: screenName };
			if (mode !== "full") return { ...withoutDevice(app), ...screen };
			let size: { width: number; height: number } | undefined;
			try {
				size = host.dimensions();
			} catch {
				size = undefined;
			}
			return {
				...app,
				...(size ? { $screen_width: size.width, $screen_height: size.height } : {}),
				...screen,
			};
		});
		let flagsAt: number | undefined;
		featureFlags?.onFeatureFlags(() => {
			flagsAt = Date.now();
		});
		const keep = () =>
			Promise.all([store.persist(), queue.persist(), ...(verdicts ? [verdicts.persist()] : [])]);
		const capture = (event: string, properties?: Record<string, unknown>) =>
			core.capture(event, properties);

		const listeners = new Set<(consent: PloventConsent) => void>();
		const consent = (): PloventConsent => {
			const choice = core.getConsent().choice;
			const must = setting ? required : false;
			return Object.freeze({
				choice,
				required: must,
				country,
				ask: choice === "pending" && must === true,
				mode: setting ? mode : choice === "denied" ? "off" : "full",
			});
		};
		const changed = () => {
			replay?.refresh();
			const now = consent();
			for (const listener of listeners) {
				try {
					listener(now);
				} catch (error) {
					warn("A consent listener failed.", error);
				}
			}
		};
		if (setting) {
			// Heard again, where the launch did not wait for it: what to say of asking, not how to count.
			void core.getRemoteConfig().then((config) => {
				const said = deploymentConsent(config);
				if (said) remember(said.required);
				if (!said || (said.required === required && said.country === country)) return;
				if (setting === "auto") required = said.required;
				country = said.country;
				changed();
			});
		}

		let lifecycle: Disposable | undefined;
		try {
			lifecycle = await trackLifecycle({
				capture,
				store,
				appState: host.appState,
				version: appVersion,
				build: appBuild,
				events,
				builds: mode === "full",
				initialUrl: host.initialUrl,
				onBackground: () => {
					replay?.flush();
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
				replay?.setScreen(name);
			},
			optIn() {
				const before = core.getConsent().choice;
				core.optIn();
				if (!setting) return changed();
				const kept = mode !== "full";
				mode = "full";
				// The yes recorded, as posthog-js's `opt_in_capturing` records it.
				if (before !== "granted") capture("$opt_in");
				if (kept) {
					// What the launch holds is kept from here: its id, its session, its queue.
					featureFlags?.setPersonPropertiesForFlags(flagProperties(true), true);
					if (events) recordBuild({ capture, store, version: appVersion, build: appBuild, warn });
					void Promise.all([store.release(), queue.release()]);
				}
				changed();
			},
			optOut() {
				core.optOut();
				if (setting) {
					// The device keeps the answer alone: what was kept is taken off it.
					mode = "off";
					store.hold(keys, { erase: true });
					queue.hold([], { erase: true });
					void keep();
				}
				changed();
			},
			consent,
			onConsent(listener) {
				listeners.add(listener);
				return { dispose: () => void listeners.delete(listener) };
			},
			...(replay ? { replay } : {}),
		};
	};

	return facade(start, { library: LIBRARY, capturesPages: false, warn });
}
