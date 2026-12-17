/*
 * The person's consent as the app reads it, the same on a device
 * (device-consent.ts) and on the web, where the browser client's is read so
 * (`fromBrowser`). Nothing here is the device's client, which the web's
 * bundle leaves out.
 */

import type { ConsentStatus } from "./core.ts";

/** Whether the app asks first: where the deployment says by country, everywhere, or nowhere. */
export type ConsentSetting = "auto" | "required" | "none";

/**
 * The consent a client handles, from its options: `"auto"` unless set, as
 * `@plovent/vite`'s and `@plovent/astro`'s; none where `consent` is `false`,
 * or unset beside `optOutByDefault`, whose app asks the person itself.
 */
export function consentSettingOf(options: {
	consent?: ConsentSetting | false | undefined;
	optOutByDefault?: boolean | undefined;
}): ConsentSetting | undefined {
	if (options.consent === false) return undefined;
	if (options.consent === undefined && options.optOutByDefault) return undefined;
	return options.consent ?? "auto";
}

/** The person's consent, as the client sees it now. */
export interface PloventConsent {
	/** Their answer: `granted`, `denied`, or `pending` while they have given none. */
	readonly choice: "granted" | "denied" | "pending";
	/**
	 * Whether they must agree before the app keeps anything on their device:
	 * the setting's, or for `consent: "auto"` the deployment's for their
	 * country. Undefined while unknown, as before the deployment answers.
	 */
	readonly required: boolean | undefined;
	/** Their country, as the deployment placed them (ISO 3166-1 alpha-2); null where it could not, undefined until it says. */
	readonly country: string | null | undefined;
	/** Whether to ask them now: they have not answered, and must. */
	readonly ask: boolean;
	/**
	 * How the client counts them now. On a device: `full`, kept on the device;
	 * `launch`, an id for this launch alone, in memory; `off`, nothing. On the
	 * web, the browser client's: `full`, `cookieless`, `off`, or `waiting`
	 * while it waits to hear whether they must be asked. `waiting` too until
	 * the client is ready.
	 */
	readonly mode: "full" | "launch" | "cookieless" | "off" | "waiting";
}

/** What the client says before it is ready. */
export const UNKNOWN_CONSENT: PloventConsent = Object.freeze({
	choice: "pending",
	required: undefined,
	country: undefined,
	ask: false,
	mode: "waiting",
});

/** A site's consent, from the browser client, as the device's reads. */
export const fromBrowser = (status: ConsentStatus): PloventConsent =>
	Object.freeze({
		choice: status.choice,
		required: status.required,
		country: status.country,
		ask: status.ask,
		mode: status.mode,
	});
