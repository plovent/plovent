/**
 * Where a visitor must be asked before the site stores anything on their
 * device: remote config's `consent` (API.md §5.46), from the visitor's
 * country and the project's settings.
 *
 * By default, the EU, the EEA, the UK and Switzerland, whose ePrivacy rules
 * (and the UK's PECR, and Switzerland's FADP read with them) ask consent
 * before a non-essential cookie: the 27 member states, Iceland,
 * Liechtenstein and Norway, the United Kingdom and Switzerland. A visitor
 * whose country is unknown is asked unless the project says otherwise.
 */

/** ISO 3166-1 alpha-2 codes where consent is asked by default. */
export const CONSENT_COUNTRIES: readonly string[] = [
	// The European Union.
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
	// The rest of the EEA.
	"IS",
	"LI",
	"NO",
	// The United Kingdom, and Switzerland.
	"GB",
	"CH",
];

/**
 * The project's `consent_required`: null for `CONSENT_COUNTRIES`, `true`
 * for everywhere, `false` for nowhere, or the countries, which replace the
 * default list.
 */
export type ConsentRequired = boolean | readonly string[] | null;

/** What remote config says of one visitor: whether to ask, and the country it decided by. */
export interface ConsentAnswer {
	required: boolean;
	country: string | null;
}

/** A country code as Cloudflare gives it, upper case; null for none, for its `XX`, and for Tor's `T1`. */
export function countryCode(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const code = value.trim().toUpperCase();
	if (!/^[A-Z]{2}$/.test(code) || code === "XX" || code === "T1") return null;
	return code;
}

/**
 * A country a request names itself, `?country=`, as a site's own server
 * asks for its visitor: upper case; empty, `XX` or `T1` for unknown, null;
 * and undefined for anything but two letters, which is refused.
 */
export function namedCountry(value: string): string | null | undefined {
	const code = value.trim().toUpperCase();
	if (code === "" || code === "XX" || code === "T1") return null;
	return /^[A-Z]{2}$/.test(code) ? code : undefined;
}

/**
 * The visitor's country: Cloudflare's `request.cf.country`, else the
 * request's `CF-IPCountry`; null when neither says.
 */
export function visitorCountry(request: { cf?: unknown; headers: Headers }): string | null {
	const cf = request.cf as { country?: unknown } | undefined;
	return countryCode(cf?.country) ?? countryCode(request.headers.get("cf-ipcountry"));
}

/**
 * Whether a visitor in `country` must be asked: by the project's
 * `consent_required`, and for an unknown country under the default or a
 * list, by its `consent_required_unknown_country`.
 */
export function consentFor(
	country: string | null,
	required: ConsentRequired,
	unknownCountry = true,
): ConsentAnswer {
	if (typeof required === "boolean") return { required, country };
	if (country === null) return { required: unknownCountry, country };
	const listed = required ?? CONSENT_COUNTRIES;
	return { required: listed.includes(country), country };
}
