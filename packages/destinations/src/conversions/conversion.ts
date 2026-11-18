/**
 * What an ad platform is told of a stored event, read once from the
 * destination's globals for every platform alike (each normalises and
 * hashes it its own way, `normalize.ts`), and whether the visitor's
 * consent lets it be sent at all.
 *
 * **Consent.** An event is sent only where Plovent kept the visitor:
 *
 * - A browser's event counted cookieless (`$cookieless_mode`) is never sent:
 *   that is every event before a yes where consent is asked, after a
 *   browser's own no (Global Privacy Control, Do Not Track), and a site's
 *   `cookielessMode: "always"`. Its id is Plovent's daily hash, which no
 *   platform joins to anything, and sending it would share a visitor who
 *   has not said yes; Global Privacy Control is an opt-out of exactly this
 *   sharing. A visitor who said no is captured not at all, so there is
 *   nothing of theirs to send. No destination setting sends them.
 * - A server's conversion (`POST /v0/conversions`) is the customer's
 *   server's to vouch for, sent unless it says `ad_consent: false` (or
 *   `"denied"`), which any event may say.
 * - Where a platform has a consent field it is sent on every event,
 *   explicitly (`google.ts`, `microsoft.ts`): never left to a default.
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

import type { InvocationGlobals } from "../types.ts";

/** The library the conversions endpoint stores its events with (`@plovent/api`'s `CONVERSIONS_LIB`). */
export const CONVERSIONS_LIB = "plovent-conversions";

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

export type ConsentVerdict = { send: true } | { send: false; reason: string };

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

/** Whether the visitor's consent lets this event go to an ad platform (see the top of this file). */
export function consentOf(globals: Pick<InvocationGlobals, "event">): ConsentVerdict {
	const properties = globals.event.properties;
	if (properties.$cookieless_mode === true || properties.$cookieless_mode === "true") {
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
	return { send: true };
}

const CLICK_KEYS = ["gclid", "gbraid", "wbraid", "fbclid", "msclkid", "oppref"] as const;

/** The conversion a stored event is, read from a destination's globals. */
export function conversionOf(globals: InvocationGlobals): Conversion {
	const { event } = globals;
	const properties = event.properties;
	const person = isObject(globals.person?.properties) ? globals.person.properties : {};
	const time = Date.parse(event.timestamp);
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
		distinctId: event.distinct_id,
		identified:
			properties.$is_identified === true ||
			(server && properties.$conversion_matched_by === "distinct_id"),
		emails: allOf(["email", "$email"], properties, person),
		emailHashes: allOf(["email_sha256"], properties)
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
