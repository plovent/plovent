/**
 * What the page sees of a program driving the browser, sent with each event
 * as `$bot_signals` where it sees any, for the deployment's bot filter to
 * weigh (API.md §4.9). Only signs, never a verdict: the deployment marks an
 * event on them and leaves none out, so a site that keeps bots in its data
 * (`disableBotDetection`) still has them, labelled.
 *
 * Each is a property read, once a page: no fingerprinting, nothing timed or
 * drawn, nothing sent for a person's browser, which shows none of them.
 * - `webdriver`: `navigator.webdriver`, which WebDriver, Puppeteer and
 *   Playwright set (the default bot filter does not send these at all).
 * - `automation`: a global an automation tool leaves on the page: PhantomJS,
 *   Nightmare, Selenium's and its drivers', chromedriver's `cdc_` keys on
 *   the document, Cypress, Playwright's bindings.
 * - `headless`: Client Hints naming HeadlessChrome among the brands.
 * - `no_languages`: an empty `navigator.languages`, which old headless
 *   Chrome had; a weak sign, the deployment needs others with it.
 */

import type { BrowserNavigator } from "./types.ts";

/** Globals automation tools leave on a page. */
const AUTOMATION_GLOBALS = [
	"callPhantom",
	"_phantom",
	"__nightmare",
	"domAutomation",
	"domAutomationController",
	"_selenium",
	"__selenium_unwrapped",
	"__webdriver_evaluate",
	"__driver_evaluate",
	"__webdriver_script_fn",
	"__fxdriver_unwrapped",
	"Cypress",
	"__playwright__binding__",
	"__pwInitScripts",
] as const;

/** chromedriver's keys on the document: `$cdc_…` or `cdc_…`. */
const CHROMEDRIVER_KEY = /^\$?cdc_/;

/** The signs the page shows, in a fixed order; none for a person's browser. */
export function botSignals(
	navigator: BrowserNavigator | undefined,
	scope: object | undefined = typeof globalThis === "object" ? globalThis : undefined,
): string[] {
	const signals: string[] = [];
	try {
		if (navigator?.webdriver === true) signals.push("webdriver");
	} catch {
		// Unread, then: nothing said.
	}
	try {
		if (scope && automated(scope)) signals.push("automation");
	} catch {
		// As above.
	}
	try {
		const brands = navigator?.userAgentData?.brands;
		if (Array.isArray(brands) && brands.some((entry) => /headlesschrome/i.test(entry.brand))) {
			signals.push("headless");
		}
	} catch {
		// As above.
	}
	try {
		const languages = navigator?.languages;
		if (Array.isArray(languages) && languages.length === 0) signals.push("no_languages");
	} catch {
		// As above.
	}
	return signals;
}

function automated(scope: object): boolean {
	const globals = scope as Record<string, unknown>;
	if (AUTOMATION_GLOBALS.some((name) => globals[name] !== undefined)) return true;
	const document = globals.document;
	if (typeof document !== "object" || document === null) return false;
	return Object.keys(document).some((key) => CHROMEDRIVER_KEY.test(key));
}
