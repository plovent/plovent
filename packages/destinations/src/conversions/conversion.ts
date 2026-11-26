/**
 * What an ad platform is told of a stored event, read once from the
 * destination's globals for every platform alike (each normalises and
 * hashes it its own way, `normalize.ts`), and whether the visitor's
 * consent lets it be sent at all.
 *
 * **Consent.** An event is sent only where Plovent kept the visitor, and
 * what of them is sent follows their consent to advertising, which is not
 * the consent Plovent's prompt asks for (measuring the site):
 *
 * - A browser's event counted cookieless (`$cookieless_mode`, anything
 *   truthy, as ingest reads it) is never sent: that is every event before a
 *   yes where consent is asked, after a browser's own no (Global Privacy
 *   Control, Do Not Track), and a site's `cookielessMode: "always"`. Its id
 *   is Plovent's daily hash, which no platform joins to anything, and
 *   sending it would share a visitor who has not said yes; Global Privacy
 *   Control is an opt-out of exactly this sharing. A visitor who said no is
 *   captured not at all, so there is nothing of theirs to send.
 * - An event that says `ad_consent: false` (or `"denied"`) is never sent;
 *   one that says `ad_consent: true` (or `"granted"`) is sent with ad user
 *   data granted. The browser library writes it on every event once the
 *   visitor answered Plovent's own banner's question about advertising,
 *   which it asks where the project has an ad destination; a site's own
 *   consent tool, or a server for its customer, may say it too.
 * - An event that says nothing of it is held to the visitor's last answer,
 *   kept on their person (`$ad_consent`, true or false, which ingest keeps
 *   from each event of theirs that says `ad_consent`): a server's conversion
 *   for a customer who said no in their browser is never sent, and one for a
 *   customer who said yes is, ad user data granted.
 * - A server's conversion with neither is sent only where its visitor is
 *   not asked: a visitor who refused everything sends nothing more, so
 *   their refusal never reaches the deployment, and a server cannot be
 *   taken to speak for a visitor who was asked and may have said no. So not
 *   in Switzerland, where a browser's event is sent (it comes from a visitor
 *   who accepted, and says so if they unticked the box), nor in a country
 *   only the project asks in (`consent_required`, where the consumer is
 *   given it), unless the destination says the site's prompt covers
 *   advertising.
 * - Otherwise, by the visitor's country (`$geoip_country_code`, else their
 *   person's): where consent is asked before counting (the EU, the EEA, the
 *   UK and Switzerland, `AD_CONSENT_COUNTRIES`, and an unknown country), a
 *   yes to Plovent's prompt is no yes to advertising, so nothing is sent to
 *   any platform, unless the destination says the site's prompt covers
 *   sharing with advertising platforms (`ad_consent: "covered_by_prompt"`);
 *   but in Switzerland (`AD_OPT_OUT_COUNTRIES`, `@plovent/schema`), where
 *   the law asks only that the visitor may refuse (TCA Art. 45c(b)), it is
 *   sent, ad user data granted, unless they refused (`ad_consent: false`,
 *   the banner's box, which it shows ticked there, unticked), as it is
 *   elsewhere [changed 2026-11-24]. Until 2026-11-23 Google and
 *   Microsoft were sent the conversion and its click id there, marked not
 *   consented to; no longer, as an ad click tied to a conversion measures
 *   the ad, which regulators there read as needing consent (the ICO names
 *   it; the owner's call).
 * - Where a platform has a consent field it is sent on every event, as
 *   the visitor's state is (`google.ts`, `microsoft.ts`): never a default.
 *
 * **A server's conversion** is one `POST /v0/conversions` stored: its
 * `$lib` (`plovent-conversions`) and `$conversion_*` properties are that
 * endpoint's alone, as ingest strips them from any other caller's events, a
 * page's capture with the public token among them (`withoutConversionMarks`).
 *
 * **Dedupe.** Each platform's dedupe key is the event's uuid, which
 * `@plovent/browser`'s `capture(event, properties, {uuid})` lets a page
 * choose and hand its own pixel too; a server's conversion's is the
 * customer's own `event_id` (`$conversion_event_id`, an order's id), which
 * their pixel can know where Plovent's uuid for it, derived from the key,
 * it cannot.
 *
 * **Click ids** come from the event, else the session's landing page
 * (`$session_entry_gclid` and the like, which the browser library records
 * as it records UTM parameters), else the person's first (`$initial_…`);
 * Meta's `fbc` is made from `fbclid` where the page did not keep Meta's own
 * cookie's. A masked value (`<masked>`) is none.
 */

import { AD_OPT_OUT_COUNTRIES } from "@plovent/schema";
import type { InvocationGlobals } from "../types.ts";

/** The library the conversions endpoint stores its events with (`@plovent/api`'s `CONVERSIONS_LIB`). */
export const CONVERSIONS_LIB = "plovent-conversions";

/**
 * Where a visitor is asked before anything is kept on their device, so a yes
 * to measuring the site is no yes to advertising: `@plovent/cookieless`'s
 * `CONSENT_COUNTRIES`, the EU, the EEA, the UK and Switzerland, which a test
 * in `@plovent/api` holds this list to.
 */
export const AD_CONSENT_COUNTRIES: readonly string[] = [
	"AT",
	"BE",
	"BG",
	"HR",
	"CY",
	"CZ",
	"DK",
	"EE",
	"FI",
	"FR",
	"DE",
	"GR",
	"HU",
	"IE",
	"IT",
	"LV",
	"LT",
	"LU",
	"MT",
	"NL",
	"PL",
	"PT",
	"RO",
	"SK",
	"SI",
	"ES",
	"SE",
	"IS",
	"LI",
	"NO",
	"GB",
	"CH",
];

/**
 * What a destination says of the site's consent to advertising: its prompt
 * asks about measuring the site alone (`prompt_countries`, unless said), so
 * a visitor where consent is asked gives none; or it asks about sharing with
 * advertising platforms too (`covered_by_prompt`), so their yes, which
 * every visitor counted with cookies there gave, gives it.
 */
export type AdConsentMode = "prompt_countries" | "covered_by_prompt";

export const AD_CONSENT_MODES: readonly AdConsentMode[] = ["prompt_countries", "covered_by_prompt"];

/** A destination's `ad_consent`: `prompt_countries` unless it says `covered_by_prompt`. */
export function adConsentModeOf(inputs: Readonly<Record<string, unknown>>): AdConsentMode {
	return inputs.ad_consent === "covered_by_prompt" ? "covered_by_prompt" : "prompt_countries";
}

/** Whether ad user data may go with an event: the visitor's consent to advertising. */
export type AdUserData = "granted" | "denied";

/** What the browser library writes for a value it was told to mask. */
const MASKED = "<masked>";

export interface ClickIds {
	gclid?: string;
	gbraid?: string;
	wbraid?: string;
	fbclid?: string;
	/** Meta's click cookie's value, `fb.1.<ms>.<fbclid>`. */
	fbc?: string;
	/** Meta's browser cookie's value. */
	fbp?: string;
	msclkid?: string;
	/** OpenAI's attribution reference, as the landing URL carried it. */
	oppref?: string;
	/** OpenAI's pixel cookie, `__obref`. */
	obref?: string;
}

/** One stored event as a conversion, before any platform's rules. */
export interface Conversion {
	/** The stored event's uuid: the invocation's. */
	uuid: string;
	/** What platforms dedupe it by: the uuid, or a server's own `event_id`. */
	dedupeKey: string;
	/** The event's name in Plovent. */
	event: string;
	/** Epoch ms. */
	time: number;
	/** Sent by a server through `POST /v0/conversions`, not captured in a browser. */
	server: boolean;
	/** The visitor's consent to advertising: denied, nothing that names them is here. */
	adUserData: AdUserData;
	distinctId: string;
	identified: boolean;
	url?: string;
	userAgent?: string;
	ip?: string;
	value?: number;
	currency?: string;
	emails: string[];
	/** Emails a server hashed already (trimmed and lower-cased, SHA-256 hex): Meta's and OpenAI's rule, no other's. */
	emailHashes: string[];
	phones: string[];
	firstName?: string;
	lastName?: string;
	city?: string;
	state?: string;
	zip?: string;
	country?: string;
	clicks: ClickIds;
}

export type ConsentVerdict =
	| { send: true; adUserData: AdUserData; reason?: string }
	| { send: false; reason: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** A string worth sending: set, not blank, not masked. */
function text(value: unknown): string | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" || trimmed === MASKED ? undefined : trimmed;
}

/** The first of these keys set, in the event's properties and then the person's. */
function firstOf(
	keys: readonly string[],
	...sources: readonly Record<string, unknown>[]
): string | undefined {
	for (const source of sources)
		for (const key of keys) {
			const found = text(source[key]);
			if (found !== undefined) return found;
		}
	return undefined;
}

/** Every distinct value of these keys, in the event's properties and then the person's. */
function allOf(keys: readonly string[], ...sources: readonly Record<string, unknown>[]): string[] {
	const found = new Set<string>();
	for (const source of sources)
		for (const key of keys) {
			const value = text(source[key]);
			if (value !== undefined) found.add(value);
		}
	return [...found];
}

/** A country code, upper case; null for none, Cloudflare's `XX` and Tor's `T1`. */
function countryCode(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const code = value.trim().toUpperCase();
	return /^[A-Z]{2}$/.test(code) && code !== "XX" && code !== "T1" ? code : null;
}

/** The person property a visitor's last answer about advertising is kept in (`@plovent/ingest`'s `withAdAnswer`). */
export const AD_ANSWER_PROPERTY = "$ad_consent";

/**
 * Where the project asks its visitors for consent, its `consent_required`
 * (API.md §5.46): null or absent for the law's own map, `true` everywhere,
 * `false` nowhere, or the countries.
 */
export type ConsentRequiredRule = boolean | readonly string[] | null;

/**
 * Whether the visitor's consent lets this event go to an ad platform, and
 * with what of them (see the top of this file): never where it was counted
 * cookieless or says `ad_consent: false`, nor where the visitor's last
 * answer, kept on their person, is a no, nor where consent is asked and
 * nothing says a yes to advertising; ad user data granted where it says
 * `ad_consent: true`, or their last answer was a yes, where the visitor is
 * in no country that asks consent or in one where advertising is an opt-out
 * (`AD_OPT_OUT_COUNTRIES`), or where the destination says the site's prompt
 * covers advertising. A server's conversion that says nothing, for a visitor
 * with no answer kept, is held wherever they are asked: an opt-out country
 * too, and a country only the project asks in (`required`).
 */
export function consentOf(
	globals: Pick<InvocationGlobals, "event" | "person">,
	mode: AdConsentMode = "prompt_countries",
	required: ConsentRequiredRule = null,
): ConsentVerdict {
	const properties = globals.event.properties;
	if (properties.$cookieless_mode) {
		return {
			send: false,
			reason:
				"counted cookieless: before a yes where consent is asked, or after the browser's own no, so not the visitor's to share",
		};
	}
	const said = properties.ad_consent;
	if (said === false || said === "denied" || said === "false") {
		return { send: false, reason: "the event says `ad_consent: false`" };
	}
	if (said === true || said === "granted" || said === "true") {
		return { send: true, adUserData: "granted" };
	}
	const person = isObject(globals.person?.properties) ? globals.person.properties : {};
	// The event says nothing: the visitor's last answer, where one is kept, is theirs still.
	const kept = person[AD_ANSWER_PROPERTY];
	if (kept === false) {
		return {
			send: false,
			reason: "the visitor's last answer about advertising, kept on their person, is a no",
		};
	}
	if (kept === true) return { send: true, adUserData: "granted" };
	const country =
		countryCode(properties.$geoip_country_code) ??
		countryCode(person.$geoip_country_code) ??
		countryCode(person.$initial_geoip_country_code);
	// A server's conversion comes from no browser: nothing says its visitor accepted anything,
	// and one who refused everything was heard from no more.
	const server = properties.$lib === CONVERSIONS_LIB;
	if (country !== null && !AD_CONSENT_COUNTRIES.includes(country)) {
		const asked = required === true || (Array.isArray(required) && required.includes(country));
		if (!server || !asked) return { send: true, adUserData: "granted" };
	}
	// An opt-out country: a browser's event is sent unless the visitor refused, which it would
	// have said above.
	else if (country !== null && AD_OPT_OUT_COUNTRIES.includes(country) && !server)
		return { send: true, adUserData: "granted" };
	if (mode === "covered_by_prompt") return { send: true, adUserData: "granted" };
	const where = country === null ? "in an unknown country" : `in ${country}`;
	return {
		send: false,
		reason:
			server && country !== null && !HELD_COUNTRIES.has(country)
				? `a server's conversion for a visitor ${where}, where they are asked, and nothing says their answer about advertising (the conversion's \`ad_consent\`, or the last answer kept on their person)`
				: `the visitor is ${where}, where consent is asked, and nothing says their yes covers advertising (\`ad_consent: true\`, or the destination's \`ad_consent: "covered_by_prompt"\`)`,
	};
}

/** Where nothing is sent before a yes to advertising, whoever sends the event: the law's map less its opt-out countries. */
const HELD_COUNTRIES: ReadonlySet<string> = new Set(
	AD_CONSENT_COUNTRIES.filter((country) => !AD_OPT_OUT_COUNTRIES.includes(country)),
);

const CLICK_KEYS = ["gclid", "gbraid", "wbraid", "fbclid", "msclkid", "oppref"] as const;

/**
 * The conversion a stored event is, read from a destination's globals, with
 * the visitor's consent to advertising (`consentOf`): denied, it holds
 * nothing that names them, its click ids alone.
 */
export function conversionOf(
	globals: InvocationGlobals,
	adUserData: AdUserData = "granted",
): Conversion {
	const { event } = globals;
	const properties = event.properties;
	const person = isObject(globals.person?.properties) ? globals.person.properties : {};
	const time = Date.parse(event.timestamp);
	// Trusted: ingest strips the endpoint's marks from every other caller's events.
	const server = properties.$lib === CONVERSIONS_LIB;
	const dedupeKey = (server ? text(properties.$conversion_event_id) : undefined) ?? event.uuid;

	const clicks: ClickIds = {};
	for (const key of CLICK_KEYS) {
		const value =
			text(properties[key]) ??
			text(properties[`$session_entry_${key}`]) ??
			text(person[`$initial_${key}`]);
		if (value !== undefined) clicks[key] = value;
	}
	const fbc = text(properties.fbc) ?? text(properties._fbc);
	if (fbc !== undefined) clicks.fbc = fbc;
	else if (clicks.fbclid !== undefined) clicks.fbc = `fb.1.${time}.${clicks.fbclid}`;
	const fbp = text(properties.fbp) ?? text(properties._fbp);
	if (fbp !== undefined) clicks.fbp = fbp;
	const obref = text(properties.obref) ?? text(properties.__obref);
	if (obref !== undefined) clicks.obref = obref;

	const revenue = [properties.revenue, properties.value, properties.$revenue].find(
		(one) => typeof one === "number" && Number.isFinite(one),
	) as number | undefined;
	const currency = firstOf(["currency", "$currency"], properties)?.toUpperCase();
	const country =
		firstOf(["country", "country_code"], properties, person) ??
		text(properties.$geoip_country_code);

	const conversion: Conversion = {
		uuid: event.uuid,
		dedupeKey,
		event: event.event,
		time,
		server,
		adUserData,
		distinctId: event.distinct_id,
		// A server's matched by its distinct id, or by an email only an identified person set.
		identified:
			properties.$is_identified === true ||
			(server &&
				(properties.$conversion_matched_by === "distinct_id" ||
					properties.$conversion_matched_by === "email")),
		emails: allOf(["email", "$email"], properties, person),
		emailHashes: allOf(
			server ? ["email_sha256", "$conversion_email_sha256"] : ["email_sha256"],
			properties,
		)
			.filter((one) => /^[0-9a-f]{64}$/i.test(one))
			.map((one) => one.toLowerCase()),
		phones: allOf(["phone", "phone_number", "$phone"], properties, person),
		clicks,
	};
	const optional = {
		url: text(properties.$current_url) ?? text(properties.url),
		userAgent: text(properties.$raw_user_agent) ?? text(properties.user_agent),
		ip: text(properties.$ip) ?? text(properties.ip_address),
		value: revenue,
		currency,
		firstName: firstOf(["first_name", "firstName", "given_name"], properties, person),
		lastName: firstOf(["last_name", "lastName", "family_name"], properties, person),
		city: firstOf(["city"], properties, person),
		state: firstOf(["state", "region"], properties, person),
		zip: firstOf(["zip", "postal_code", "zip_code"], properties, person),
		country,
	};
	for (const [key, value] of Object.entries(optional))
		if (value !== undefined) (conversion as unknown as Record<string, unknown>)[key] = value;
	if (adUserData === "denied") {
		// Nothing that names the visitor: the event, its value and its click alone.
		conversion.identified = false;
		conversion.emails = [];
		conversion.emailHashes = [];
		conversion.phones = [];
		for (const key of ["firstName", "lastName", "city", "state", "zip", "ip", "userAgent"] as const)
			delete conversion[key];
	}
	return conversion;
}

/** Currencies whose minor unit is not a hundredth (ISO 4217): none, or a thousandth. */
const ZERO_DECIMAL = new Set([
	"BIF",
	"CLP",
	"DJF",
	"GNF",
	"ISK",
	"JPY",
	"KMF",
	"KRW",
	"PYG",
	"RWF",
	"UGX",
	"UYI",
	"VND",
	"VUV",
	"XAF",
	"XOF",
	"XPF",
]);
const THREE_DECIMAL = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

/** An amount in its currency's minor unit: `42` USD → `4200`. */
export function minorUnits(value: number, currency: string): number {
	const exponent = ZERO_DECIMAL.has(currency) ? 0 : THREE_DECIMAL.has(currency) ? 3 : 2;
	return Math.round(value * 10 ** exponent);
}
