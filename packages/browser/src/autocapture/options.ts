/**
 * `autocapture()`'s options, and what it keeps across pages: shared by its
 * entry (index.ts) and the part it loads (capture.ts), and holding no code
 * either needs to load up front beyond a constant.
 */

import type {
	AutocaptureCompatibleElement,
	DomAutocaptureEvents,
	RageclickOptions,
} from "../dom/types.ts";

export type { RageclickOptions } from "../dom/types.ts";

/** What a project's remote config last said of autocapture, kept across pages: posthog-js's key. */
export const AUTOCAPTURE_DISABLED_SERVER_SIDE = "$autocapture_disabled_server_side";

/** posthog-js's autocapture settings, in camel case. */
export interface AutocaptureOptions {
	/**
	 * Rage clicks, as `$rageclick`: on by default, with posthog-js's newest
	 * defaults (controls labelled as pagers or steppers, and text-editing
	 * surfaces, left out). `false` turns them off; `true` counts every
	 * control; an object adjusts the defaults.
	 */
	rageclick?: boolean | RageclickOptions | undefined;
	/** URLs to autocapture on, strings to match or regular expressions. */
	urlAllowlist?: (string | RegExp)[] | undefined;
	/** URLs not to autocapture on; checked after the allowlist, which it overrides. */
	urlIgnorelist?: (string | RegExp)[] | undefined;
	/** The DOM events to capture. Default `click`, `change` and `submit`. */
	domEventAllowlist?: DomAutocaptureEvents[] | undefined;
	/** Capture only where an element from the target up has one of these tags. */
	elementAllowlist?: AutocaptureCompatibleElement[] | undefined;
	/** Capture only where an element from the target up matches one of these. */
	cssSelectorAllowlist?: string[] | undefined;
	/**
	 * Never capture where an element from the target up matches one of these.
	 * Unset, `.ph-no-autocapture`, `[data-ph-no-autocapture]`,
	 * `.plovent-no-autocapture` and `[data-plovent-no-autocapture]`.
	 */
	cssSelectorIgnorelist?: string[] | undefined;
	/** Element attributes never to capture, e.g. `['aria-label']`. */
	elementAttributeIgnorelist?: string[] | undefined;
	/** Capture cut, copy and paste as `$copy_autocapture`. Pasted text is never kept. */
	captureCopiedText?: boolean | undefined;
	/** Capture no element attributes. */
	maskAllElementAttributes?: boolean | undefined;
	/** Capture no element text. */
	maskAllText?: boolean | undefined;
	/** Leave the `#hash` out of captured links. */
	disableCaptureUrlHashes?: boolean | undefined;
	/** The URL the allow and ignore lists match, from the browser's. */
	getCurrentUrl?: ((defaultUrl: string) => string) | undefined;
	/**
	 * Start without waiting for the project's remote config, which decides
	 * whether a project autocaptures: for a client that loads none
	 * (`remoteConfigLoader: false`). Default `true`.
	 */
	waitForRemoteConfig?: boolean | undefined;
}
