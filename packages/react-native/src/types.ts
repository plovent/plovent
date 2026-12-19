/*
 * The client's options and what it answers, the same on a device and on the
 * web (index.ts, index.web.ts).
 */

import type { ConsentSetting, PloventConsent } from "./consent.ts";
import type { PloventErrorsOptions } from "./errors.ts";
import type { StorageKind } from "./storage.ts";

/** Session replay's options; each as posthog-react-native's replay plugin has it by default. */
export interface PloventReplayOptions {
	/** Text fields, and React Native's text, masked: on unless false. */
	maskAllTextInputs?: boolean;
	/** Images masked, but for symbols and the app's own assets: on unless false. */
	maskAllImages?: boolean;
	/** Views drawn by another process, such as the system's pickers, on iOS: masked unless false. */
	maskAllSandboxedViews?: boolean;
	/** Where the person touches the screen: recorded unless false. */
	captureTouches?: boolean;
	/** The least time between screenshots: 1000 milliseconds unless set. */
	throttleDelayMs?: number;
	/** Screenshots at this share of the screen's pixels, 0.1 to 1; one pixel a point unless set. */
	screenshotScale?: number;
}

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
	/** The deployment's address with `/posthog`, such as `https://plovent.example.com/posthog`. */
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
	/**
	 * Whether the app asks the person before it keeps anything on their
	 * device: `"auto"`, the default, where the deployment says their country
	 * requires it; `"required"` everywhere; `"none"` nowhere; `false` leaves
	 * consent to the app, and so does `optOutByDefault` where this is unset.
	 * Until they answer, where they must, each launch is counted under an id
	 * held in memory for it alone, nothing is written to the device, and
	 * events leave out the device's model, OS version, locale, time zone and
	 * screen. On a yes (`optIn()`) what the launch holds is kept, and they are
	 * one person from then on; on a no (`optOut()`) nothing more is captured,
	 * and the device keeps the answer alone. `getConsent().ask` says when to
	 * ask. On the web, the browser client's `consent`, which counts a visitor
	 * who has not answered without cookies.
	 */
	consent?: ConsentSetting | false;
	/** How long `consent: "auto"` waits at launch to hear whether to ask: 3 seconds unless set. */
	consentTimeoutMs?: number;
	/**
	 * Captures nothing until `optIn()`, the app asking the person itself:
	 * `consent` is then off unless set, and where it is set, overrides it.
	 */
	optOutByDefault?: boolean;
	/** Events a batch: 20 unless set, at most 100. */
	flushAt?: number;
	/** How long an event waits for its batch, in milliseconds: 3000 unless set. */
	flushInterval?: number;
	/** Errors as `$exception` events, nothing caught as the project says unless set: on unless false. */
	errors?: false | PloventErrorsOptions;
	/** Feature flags from `/flags`: on unless false. */
	flags?: false | PloventFlagsOptions;
	/**
	 * Session replay, where the app has `@plovent/react-native-replay`: the
	 * app's screens as masked screenshots, recorded when the project records,
	 * as the deployment says, and only once the person may be remembered. On
	 * unless false.
	 */
	replay?: false | PloventReplayOptions;
	/** Says on the console what the client does. */
	debug?: boolean;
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
	/**
	 * The person says yes: captures again after an opt-out, and from the start
	 * where opted out by default. With `consent`, what the launch holds is kept.
	 */
	optIn(): void;
	/**
	 * The person says no: captures nothing more, and keeps the answer. With
	 * `consent`, the device keeps the answer alone.
	 */
	optOut(): void;
	/** Whether the person opted out; false until `ready()`. */
	hasOptedOut(): boolean;
	/** The person's consent now: their answer, whether to ask them, how they are counted. */
	getConsent(): PloventConsent;
	/** Hears each change of `getConsent()`, from when the client is ready. */
	onConsent(listener: (consent: PloventConsent) => void): () => void;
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
	/**
	 * Records again after `stopSessionRecording()`, when the project records;
	 * with `true`, this session whatever its sample, linked flag and triggers
	 * say. Needs `@plovent/react-native-replay`.
	 */
	startSessionRecording(override?: boolean): void;
	/** Stops recording, sending what it holds, until `startSessionRecording()`. */
	stopSessionRecording(): void;
	/** Whether the app's screens are being recorded. */
	isSessionReplayActive(): boolean;
	/** The person's id; undefined until `ready()`. */
	readonly distinctId: string | undefined;
	/** The session's id; undefined until `ready()`. */
	readonly sessionId: string | undefined;
	/**
	 * Where the client keeps what it keeps; undefined until `ready()`. On the
	 * web, `"browser"`: the browser client's own cookie and local storage.
	 */
	readonly storage: StorageKind | "browser" | undefined;
	/**
	 * Whether the client captures the pages it is shown itself, as on the web,
	 * where `PloventProvider` leaves Expo Router's paths to it.
	 */
	readonly capturesPages: boolean;
	/** The library and version events are sent as. */
	readonly library: { readonly name: string; readonly version: string };
}
