/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/version.ts.
 *
 * Changed for plovent: the library's own name and version define.
 */

declare const __PLOVENT_BROWSER_VERSION__: string;

/** The library name, as `$lib` and in the PostHog-Sdk-Info header. */
export const LIBRARY_NAME = "plovent-browser";

export const version =
	typeof __PLOVENT_BROWSER_VERSION__ === "string" ? __PLOVENT_BROWSER_VERSION__ : "0.0.0";
