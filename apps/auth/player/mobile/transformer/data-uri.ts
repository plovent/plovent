/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 904f80264e6788cdaf4514fd225b71e59b402632,
 * common/replay-shared/src/mobile/transformer/data-uri.ts: part of PostHog's mobile transformer,
 * which turns a mobile app's recorded wireframes into rrweb's events.
 *
 * Changed for Plovent: imports only (`@rrweb/types` for posthog-js's copy of
 * rrweb's types, and support.ts for PostHog's telemetry and utils).
 */

export function dataURIOrPNG(src: string): string {
	src = src.replace(/\r?\n|\r/g, "");
	if (!src.startsWith("data:image/")) {
		return "data:image/png;base64," + src;
	}
	return src;
}
