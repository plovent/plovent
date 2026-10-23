/*
 * Autocapture for `@plovent/browser`: clicks, changes and submits captured as
 * `$autocapture`, with the element and its ancestors as `$elements_chain`,
 * which actions match; rage clicks as `$rageclick`; and, where asked, cut,
 * copy and paste as `$copy_autocapture`.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/browser/src/autocapture.ts and its utilities, which capture.ts
 * and ../dom/ hold.
 *
 * Changed for Plovent: this entry is small. As posthog-js does, autocapture
 * waits for the project's remote config, which may opt the project out
 * (`autocapture_opt_out`), unless told not to (`waitForRemoteConfig: false`).
 * Only once it may capture is the part that captures loaded, with a dynamic
 * import (capture.ts); where the project opted out it never loads. Where the
 * last page's remote config let it capture, it is fetched when the page is
 * next idle, so it is ready when this page's config arrives. This entry keeps
 * what each page's config says itself, so once the project opts out, the next
 * page fetches nothing, whether or not the part that captures was loaded.
 */

import type {
	Client,
	DeepReadonly,
	Disposable,
	Extension,
	ExtensionToken,
	RemoteConfigResult,
} from "../common/index.ts";
import type { DomAutocapture } from "./capture.ts";
import { AUTOCAPTURE_DISABLED_SERVER_SIDE, type AutocaptureOptions } from "./options.ts";

export type { AutocaptureOptions, RageclickOptions } from "./options.ts";
export type { AutocaptureCompatibleElement, DomAutocaptureEvents } from "../dom/types.ts";

export interface Autocapture extends Extension {
	/** Whether clicks are being captured now: loaded, and allowed by the options and the project. */
	readonly isEnabled: boolean;
	/**
	 * Resolves true once the part that captures has loaded, which happens once
	 * the project allows it; false where it could not load, or nothing has
	 * asked for it yet.
	 */
	ready(): Promise<boolean>;
}

/** The installed autocapture extension, resolved without importing its implementation. */
export const AutocaptureExtension = "autocapture" as ExtensionToken<Autocapture>;

/** The part that captures, loaded once the project lets autocapture run. */
const importCapture = () => import("./capture.ts");

const PRELOAD_TIMEOUT_MS = 3000;
const PRELOAD_DELAY_MS = 1000;

/** Autocapture, rage clicks and, where asked, clipboard capture. */
export const autocapture = (options: AutocaptureOptions = {}): Autocapture => {
	// a copy the page cannot change underneath it; its functions and patterns kept as they are
	const configured: AutocaptureOptions = { ...options };
	if (options.rageclick && typeof options.rageclick === "object") {
		configured.rageclick = { ...options.rageclick };
	}
	const waitForRemoteConfig = configured.waitForRemoteConfig !== false;
	let client: Client | undefined;
	let disposed = false;
	let inner: DomAutocapture | undefined;
	let loading: Promise<boolean> | undefined;
	let serverDisabled: boolean | null = null;
	const subscriptions: Disposable[] = [];

	/** Loads the part that captures, once, and starts it with the client. */
	const load = (): Promise<boolean> => {
		if (inner) {
			return Promise.resolve(true);
		}
		if (disposed || !client) {
			return Promise.resolve(false);
		}
		loading ??= importCapture()
			.then((module) => {
				if (disposed || !client) {
					return false;
				}
				const made = module.createAutocapture(configured);
				try {
					made.setup(client);
				} catch (error) {
					// an invalid URL pattern, say: autocapture stays off, as posthog-js's does
					made.dispose();
					client.logger.error("autocapture could not start", error);
					return false;
				}
				inner = made;
				return true;
			})
			.catch(() => {
				// most often a content blocker or a failed chunk request
				client?.logger.warn("autocapture could not load: clicks are not captured");
				loading = undefined;
				return false;
			});
		return loading;
	};

	/** Whether the project last said it autocaptures, here or on an earlier page. */
	const knownEnabled = (): boolean =>
		serverDisabled === false ||
		(serverDisabled === null &&
			client?.kv.get<boolean>(AUTOCAPTURE_DISABLED_SERVER_SIDE) === false);

	/** posthog-js's rule, before anything loads: an opt-out from the project, or the last known one. */
	const onRemoteConfig = (result: DeepReadonly<RemoteConfigResult>): void => {
		if (disposed) {
			return;
		}
		if (result.ok) {
			const optOut = (result.config as Readonly<Record<string, unknown>>).autocapture_opt_out;
			if (typeof optOut === "boolean") {
				serverDisabled = optOut;
				// for the next page's preload, which the part that captures, never loaded, cannot keep
				client?.kv.set(AUTOCAPTURE_DISABLED_SERVER_SIDE, optOut);
			}
		}
		// The part that captures reads the outcome itself, as posthog-js's autocapture does.
		if (knownEnabled()) {
			void load();
		}
	};

	/** The part that captures, asked for when the page is next idle: off the path to its first paint. */
	const preload = (): void => {
		const idle = (
			globalThis as {
				requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
			}
		).requestIdleCallback;
		const go = (): void => {
			if (!disposed && knownEnabled()) {
				void load();
			}
		};
		try {
			if (typeof idle === "function") {
				idle(go, { timeout: PRELOAD_TIMEOUT_MS });
			} else {
				setTimeout(go, PRELOAD_DELAY_MS);
			}
		} catch {
			go();
		}
	};

	return {
		name: AutocaptureExtension,
		get isEnabled() {
			return inner?.isEnabled ?? false;
		},
		setup: async (value: Client) => {
			client = value;
			await value.kv.initialize();
			if (disposed) {
				return;
			}
			if (!waitForRemoteConfig) {
				void load();
				return;
			}
			subscriptions.push(value.onRemoteConfig(onRemoteConfig));
			preload();
		},
		ready: () => (inner ? Promise.resolve(true) : (loading ?? Promise.resolve(false))),
		dispose: () => {
			disposed = true;
			subscriptions.splice(0).forEach((subscription) => subscription.dispose());
			inner?.dispose();
			inner = undefined;
			client = undefined;
		},
	};
};
