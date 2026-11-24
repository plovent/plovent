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
 * What a browser's privacy signal (Global Privacy Control, `Sec-GPC: 1`)
 * means where a visitor must be asked, by the project's
 * `consent_privacy_signal`: `count`, counted without cookies as one who has
 * not answered, never asked; or `refuse`, a no, nothing counted but the
 * pages served. Elsewhere it is always counted: it opts out of selling and
 * sharing (California's CCPA), not of a site counting its own visits.
 */
export type PrivacySignalRule = "count" | "refuse";

/** Counted, until the project says. */
export const DEFAULT_PRIVACY_SIGNAL: PrivacySignalRule = "count";

/**
 * The project's rule, whole, as remote config's `consent.rule` and the local
 * flags feed carry it (API.md §5.46): `required`, `true` for everywhere,
 * `false` for nowhere, or the countries asked, the default list written out;
 * `unknown_country`, whether a visitor whose country is unknown is asked;
 * `signal`, what a browser's privacy signal means where they are; and
 * `visit`, where a cookieless visit's experiment variants are kept for it
 * (`VISIT_COUNTRIES` written out, unless set). Not secret: it is the law's map, as the project reads it. A site's own
 * server keeps it, and decides for each visitor's country itself
 * (`consentFor`), never asking per country.
 */
export interface ConsentRule {
	required: boolean | string[];
	unknown_country: boolean;
	signal: PrivacySignalRule;
	visit: string[];
}

/** The rule from the project's settings: null for `CONSENT_COUNTRIES`. */
export function consentRuleOf(
	required: ConsentRequired | undefined,
	unknownCountry: boolean | undefined,
	signal: PrivacySignalRule = DEFAULT_PRIVACY_SIGNAL,
	visit: readonly string[] | null | undefined = null,
): ConsentRule {
	return {
		required: typeof required === "boolean" ? required : [...(required ?? CONSENT_COUNTRIES)],
		unknown_country: unknownCountry ?? true,
		signal,
		visit: [...(visit ?? VISIT_COUNTRIES)],
	};
}

/**
 * A rule as the wire carries it; null for anything that is not one. One
 * from before `signal` counts it; one from before `visit` keeps no visit,
 * as its deployment has no experiment that keeps them.
 */
export function readConsentRule(value: unknown): ConsentRule | null {
	if (value === null || typeof value !== "object") return null;
	const {
		required,
		unknown_country: unknown,
		signal: said,
		visit: listed,
	} = value as Record<string, unknown>;
	if (typeof unknown !== "boolean") return null;
	const signal: PrivacySignalRule = said === "refuse" ? "refuse" : DEFAULT_PRIVACY_SIGNAL;
	const visit = Array.isArray(listed)
		? listed.map(countryCode).filter((code): code is string => code !== null)
		: [];
	if (typeof required === "boolean") return { required, unknown_country: unknown, signal, visit };
	if (!Array.isArray(required)) return null;
	const countries = required.map(countryCode);
	return countries.every((code): code is string => code !== null)
		? { required: countries, unknown_country: unknown, signal, visit }
		: null;
}

/** Whether a request's browser sends its privacy signal: Global Privacy Control's `Sec-GPC: 1`. */
export function sendsPrivacySignal(headers: Headers): boolean {
	return headers.get("sec-gpc")?.trim() === "1";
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

/**
 * Where a cookieless visitor's experiment variants may be kept for their
 * visit before they answer (API.md §5.46, `visits`): a first-party session
 * cookie holding each running experiment's id and the variant the visit
 * was shown, and nothing else, no visitor id and no click id, read for
 * nothing but showing the visit the same variant and counting the test in
 * aggregate. By default the countries whose law or regulator exempts
 * storage for A/B testing's statistics, given a notice and a free opt-out:
 * the United Kingdom (PECR Sch. A1 para 5, in force 5 February 2026, which
 * the ICO's guidance reads as covering A/B testing), France (the CNIL's
 * Sheet 16, which lists A/B testing among exempt trackers), the
 * Netherlands (Telecommunicatiewet 11.7a(3)(b), storage to learn of the
 * service's quality or effectiveness with little or no effect on privacy)
 * and Switzerland (TCA Art. 45c, an opt-out regime). Elsewhere where
 * consent is asked, Germany, Italy and Spain among them, nothing is kept,
 * and an experiment holds the visitor in its control. A project's
 * `consent_visit_countries` replaces the list; empty keeps nothing anywhere.
 * A careful reading as of November 2026, not legal advice.
 */
export const VISIT_COUNTRIES: readonly string[] = ["GB", "FR", "NL", "CH"];

/**
 * Whether a cookieless visitor in `country` may have their variants kept
 * for the visit: one of the project's visit countries (`VISIT_COUNTRIES`
 * unless set), and never a country it reads strictly.
 */
export function keepsVisit(
	country: string | null,
	visitCountries: readonly string[] | null | undefined,
	strictCountries: readonly string[] | null | undefined = STRICT_COUNTRIES,
): boolean {
	if (country === null) return false;
	if ((strictCountries ?? STRICT_COUNTRIES).includes(country)) return false;
	return (visitCountries ?? VISIT_COUNTRIES).includes(country);
}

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
	/** `consent_privacy_signal`. */
	privacySignal: PrivacySignalRule;
}

/** A project's policy until it sets any of it. */
export const DEFAULT_COOKIELESS_POLICY: CookielessPolicy = {
	required: null,
	unknownCountry: true,
	strictCountries: STRICT_COUNTRIES,
	strictCounting: DEFAULT_STRICT_COUNTING,
	privacySignal: DEFAULT_PRIVACY_SIGNAL,
};

/**
 * How a visitor's cookieless events are kept, by their country: cut to
 * what counting needs where they must be asked (`minimize`: the page's
 * address without its query, the referrer's site alone, no campaign, and
 * nothing read of the device); in a strict country, with no visitor or not
 * at all (`unlinked`); and not at all where they must be asked and their
 * browser sends its privacy signal (`signalled`) to a project that takes it
 * as a no (`refused`). A visitor of unknown country is in no strict
 * country, and is asked as the project says.
 */
export function cookielessTreatment(
	country: string | null,
	policy: CookielessPolicy,
	signalled = false,
): { minimize: boolean; unlinked: StrictCounting | null; refused: boolean } {
	const required = consentFor(country, policy.required, policy.unknownCountry).required;
	return {
		minimize: required,
		unlinked:
			country !== null && policy.strictCountries.includes(country) ? policy.strictCounting : null,
		refused: required && signalled && policy.privacySignal === "refuse",
	};
}
