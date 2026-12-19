/*
 * What the app holds: a client that answers at once, as posthog-react-native's
 * `new PostHog()` does. What it is asked before the client has started waits,
 * in order, each event with the time it was captured, and runs once it has
 * (`ready()` says when). The same on a device (client.ts) and on the web
 * (web.ts), each of which starts its own.
 */

import { type PloventConsent, UNKNOWN_CONSENT } from "./consent.ts";
import type { FeatureFlags, PostHog } from "./core.ts";
import type { Caught } from "./errors.ts";
import type { FlagValue, Plovent } from "./types.ts";

/** A client once started, whatever it runs on. */
export interface Running {
	core: PostHog;
	featureFlags: FeatureFlags | undefined;
	/** Sends an error the app caught, with when and where it was caught. */
	captureException: (
		error: unknown,
		properties: Record<string, unknown> | undefined,
		caught: Caught,
	) => void;
	/** Writes what it keeps to the device. */
	persist: () => Promise<unknown>;
	/** Stops following the app. */
	stop: () => void;
	readonly storage: Plovent["storage"];
	/** Names the screen on the events after it; undefined forgets it. */
	setScreen: (name: string | undefined) => void;
	/** The person says yes. */
	optIn: () => void;
	/** The person says no. */
	optOut: () => void;
	/** Their consent now. */
	consent: () => PloventConsent;
	/** Hears each change of `consent()`. */
	onConsent: (listener: (consent: PloventConsent) => void) => { dispose(): void };
	/** Session replay, where the app has the native module. */
	replay?: { start(override?: boolean): void; stop(): void; readonly started: boolean };
}

export interface FacadeSettings {
	library: Plovent["library"];
	capturesPages: boolean;
	warn: (message: string, error?: unknown) => void;
}

/** Every flag's value, without reporting any as shown. */
const valuesOf = (featureFlags: FeatureFlags | undefined): Record<string, FlagValue> =>
	Object.fromEntries(
		(featureFlags?.getAllFeatureFlags() ?? []).map((flag) => [flag.key, flag.value]),
	);

export function facade(start: () => Promise<Running>, settings: FacadeSettings): Plovent {
	const { warn } = settings;
	let started: Running | undefined;
	const waiting: Array<(started: Running) => void> = [];

	const starting = start().then((value) => {
		started = value;
		for (const call of waiting.splice(0)) {
			try {
				call(value);
			} catch (error) {
				warn("A call made before the client was ready failed.", error);
			}
		}
		return value;
	});
	starting.catch((error: unknown) => warn("The client could not start.", error));

	/** Runs at once once started, else in order once started. */
	const run = (call: (started: Running) => void): void => {
		if (started) call(started);
		else waiting.push(call);
	};
	const runAsync = <T>(call: (started: Running) => Promise<T>): Promise<T> =>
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
			run(({ core, setScreen }) => {
				setScreen(name);
				core.capture("$screen", { ...properties, $screen_name: name }, when);
			});
		},
		identify: (distinctId, set, setOnce) =>
			runAsync(({ core }) => core.identify(distinctId, set, setOnce)),
		group: (type, key, properties) => runAsync(({ core }) => core.group(type, key, properties)),
		reset() {
			run(({ core, setScreen }) => {
				setScreen(undefined);
				core.reset();
			});
		},
		optIn() {
			run((running) => running.optIn());
		},
		optOut() {
			run((running) => running.optOut());
		},
		getConsent: () => started?.consent() ?? UNKNOWN_CONSENT,
		onConsent(listener) {
			let subscription: { dispose(): void } | undefined;
			let removed = false;
			run((running) => {
				if (removed) return;
				subscription = running.onConsent(listener);
			});
			return () => {
				removed = true;
				subscription?.dispose();
			};
		},
		hasOptedOut: () => started?.core.hasOptedOut() ?? false,
		startSessionRecording(override) {
			run(({ replay }) => replay?.start(override === true));
		},
		stopSessionRecording() {
			run(({ replay }) => replay?.stop());
		},
		isSessionReplayActive: () => started?.replay?.started ?? false,
		flush: () =>
			runAsync(async ({ core, persist }) => {
				await core.flush();
				await persist();
			}),
		shutdown: (timeoutMs) =>
			runAsync(async ({ core, persist, stop }) => {
				stop();
				await core.shutdown(timeoutMs);
				await persist();
			}),
		captureException(error, properties) {
			// Its time and the stack it was caught on, not those of when it runs.
			const caught = {
				at: new Date(),
				syntheticException: new Error("Plovent syntheticException"),
			};
			run((running) => running.captureException(error, properties, caught));
		},
		getFeatureFlag: (key) => started?.featureFlags?.getFeatureFlagValue(key),
		isFeatureEnabled: (key) => started?.featureFlags?.isFeatureEnabled(key),
		getFeatureFlagPayload: (key) => started?.featureFlags?.getFeatureFlagPayload(key),
		getFeatureFlags: () => valuesOf(started?.featureFlags),
		onFeatureFlags(callback) {
			let subscription: { dispose(): void } | undefined;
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
			return started?.storage;
		},
		capturesPages: settings.capturesPages,
		library: settings.library,
	};
}
