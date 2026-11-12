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

/**
 * The project's rule, whole, as remote config's `consent.rule` and the local
 * flags feed carry it (API.md §5.46): `required`, `true` for everywhere,
 * `false` for nowhere, or the countries asked, the default list written out;
 * and `unknown_country`, whether a visitor whose country is unknown is asked.
 * Not secret: it is the law's map, as the project reads it. A site's own
 * server keeps it, and decides for each visitor's country itself
 * (`consentFor`), never asking per country.
 */
export interface ConsentRule {
	required: boolean | string[];
	unknown_country: boolean;
}

/** The rule from the project's settings: null for `CONSENT_COUNTRIES`. */
export function consentRuleOf(
	required: ConsentRequired | undefined,
	unknownCountry: boolean | undefined,
): ConsentRule {
	return {
		required: typeof required === "boolean" ? required : [...(required ?? CONSENT_COUNTRIES)],
		unknown_country: unknownCountry ?? true,
	};
}

/** A rule as the wire carries it; null for anything that is not one. */
export function readConsentRule(value: unknown): ConsentRule | null {
	if (value === null || typeof value !== "object") return null;
	const { required, unknown_country: unknown } = value as Record<string, unknown>;
	if (typeof unknown !== "boolean") return null;
	if (typeof required === "boolean") return { required, unknown_country: unknown };
	if (!Array.isArray(required)) return null;
	const countries = required.map(countryCode);
	return countries.every((code): code is string => code !== null)
		? { required: countries, unknown_country: unknown }
		: null;
}

/**
 * Where regulators read the rule strictly enough that counting without
 * cookies before a yes is itself contested: Germany, whose DSK counts a
 * script reading the device as access to it and visitor counting as not
 * necessary in itself (OH Digitale Dienste v1.2, ¶24 and ¶90). A project's
 * `consent_strict_countries` replaces the list.
 */
export const STRICT_COUNTRIES: readonly string[] = ["DE"];

/**
 * How a visitor in a strict country is counted before a yes: each event
 * on its own, with no visitor or session (`pages`), or not at all (`none`).
 */
export type StrictCounting = "pages" | "none";

/** Each event on its own, until the project says. */
export const DEFAULT_STRICT_COUNTING: StrictCounting = "pages";

/** What cookieless counting reads of a project's consent settings (`step.ts`). */
export interface CookielessPolicy {
	/** `consent_required`: where a visitor must be asked. */
	required: ConsentRequired;
	/** `consent_required_unknown_country`. */
	unknownCountry: boolean;
	/** `consent_strict_countries`, written out. */
	strictCountries: readonly string[];
	/** `consent_strict_counting`. */
	strictCounting: StrictCounting;
}

/** A project's policy until it sets any of it. */
export const DEFAULT_COOKIELESS_POLICY: CookielessPolicy = {
	required: null,
	unknownCountry: true,
	strictCountries: STRICT_COUNTRIES,
	strictCounting: DEFAULT_STRICT_COUNTING,
};

/**
 * How a visitor's cookieless events are kept, by their country: cut to
 * what counting needs where they must be asked (`minimize`: the page's
 * address without its query, the referrer's site alone, no campaign, and
 * nothing read of the device); and, in a strict country, with no visitor or
 * not at all (`unlinked`). A visitor of unknown country is in no strict
 * country, and is asked as the project says.
 */
export function cookielessTreatment(
	country: string | null,
	policy: CookielessPolicy,
): { minimize: boolean; unlinked: StrictCounting | null } {
	return {
		minimize: consentFor(country, policy.required, policy.unknownCountry).required,
		unlinked:
			country !== null && policy.strictCountries.includes(country) ? policy.strictCounting : null,
	};
}
