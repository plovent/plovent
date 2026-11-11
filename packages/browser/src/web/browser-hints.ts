/**
 * What a page can tell of its browser that its user agent does not say, as
 * its events carry it for the deployment to name the browser, system and
 * device by (user-agent-properties.ts): a module of its own, so a page that
 * sends hints never loads the detection that reads them.
 */

/** Where an event carries what its page could tell of its browser beside the user agent. */
export const BROWSER_HINTS = "$browser_hints";

/**
 * What a page can tell of its browser that its user agent does not say, as
 * an event carries it (`$browser_hints`), each only where the page has it.
 */
export interface BrowserHints {
	/** `navigator.vendor`: Safari's tells it from a WebKit browser whose user agent does not. */
	readonly vendor?: string;
	/** `navigator.brave` is there: desktop and Android Brave say nothing of it in their user agent. */
	readonly brave?: boolean;
	/**
	 * Client Hints' platform, sent for Android alone, with the touch points and
	 * pixel ratio that tell a tablet asking for desktop sites from a desktop.
	 */
	readonly platform?: string;
	readonly touch?: number;
	readonly dpr?: number;
}
