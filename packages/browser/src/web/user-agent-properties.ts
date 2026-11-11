/**
 * The browser, system and device an event names, worked out from its user
 * agent and what only the page could tell beside it (`BrowserHints`).
 *
 * Plovent's browser client leaves them to the deployment: its events carry
 * `$raw_user_agent` and, where the page has any, `$browser_hints`, and the
 * deployment names the browser, system and device from them as the page
 * would have (`@plovent/wire-posthog`'s prepare step), so no page carries the
 * detection. A server recording a page's view from its request names them
 * from the user agent alone (request-context.ts), and replay's trigger
 * conditions work them out in the page where a condition asks for one
 * (replay/trigger-groups.ts).
 */

import type { BrowserHints } from "./browser-hints.ts";
import { stripEmptyProperties } from "./helpers.ts";
import {
	detectBrowser,
	detectBrowserVersion,
	detectDevice,
	detectDeviceType,
	detectOS,
} from "./user-agent.ts";
import { detectWebviewApp } from "./webview-app.ts";

export { BROWSER_HINTS, type BrowserHints } from "./browser-hints.ts";

/** What the browser, system and device are named by, as an event carries them. */
export const USER_AGENT_PROPERTIES: ReadonlySet<string> = new Set([
	"$browser",
	"$browser_version",
	"$os",
	"$os_version",
	"$device",
	"$device_type",
	"$webview_app",
	"$webview_app_version",
]);

const text = (value: unknown): string | undefined =>
	typeof value === "string" && value.length > 0 ? value : undefined;

const count = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * The browser, system and device a user agent names, with the page's hints
 * and screen where there are any: `$browser`, `$browser_version`, `$os`,
 * `$os_version`, `$device`, `$device_type`, and an in-app browser's
 * `$webview_app` and `$webview_app_version`. One not told is left out.
 * `hints` and `screen` are read as untrusted: a value of the wrong type is
 * no hint.
 */
export function userAgentProperties(
	userAgent: string,
	given: BrowserHints | Readonly<Record<string, unknown>> = {},
	screen: { readonly width?: unknown; readonly height?: unknown } = {},
): Record<string, unknown> {
	const hints = given as Readonly<Record<string, unknown>>;
	const vendor = text(hints.vendor);
	const detection = hints.brave === true ? { brave: true } : {};
	const device: Parameters<typeof detectDeviceType>[1] & Record<string, unknown> = {};
	const platform = text(hints.platform);
	if (platform !== undefined) device.userAgentDataPlatform = platform;
	const touch = count(hints.touch);
	if (touch !== undefined) device.maxTouchPoints = touch;
	const dpr = count(hints.dpr);
	if (dpr !== undefined && dpr > 0) device.devicePixelRatio = dpr;
	const width = count(screen.width);
	if (width !== undefined) device.screenWidth = width;
	const height = count(screen.height);
	if (height !== undefined) device.screenHeight = height;
	const [os, osVersion] = detectOS(userAgent);
	const [webviewApp, webviewAppVersion] = detectWebviewApp(userAgent);
	const properties = stripEmptyProperties({
		$os: os,
		$os_version: osVersion,
		$browser: detectBrowser(userAgent, vendor, detection),
		$webview_app: webviewApp,
		$webview_app_version: webviewAppVersion,
		$device: detectDevice(userAgent),
		$device_type: detectDeviceType(userAgent, device),
	});
	const version = detectBrowserVersion(userAgent, vendor, detection);
	if (version !== null) properties.$browser_version = version;
	return properties;
}
