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
 * How a visitor who must be asked and has not answered is counted, and what
 * is kept of their events, by the project's `consent_before_answer` (API.md
 * §5.46). Either way nothing is stored on their device before a yes, and
 * who is asked does not change.
 * - `hash`: as PostHog's cookieless mode counts everyone, in every country:
 *   by the daily hash of their whole address and browser, their events kept
 *   as sent but for what was hashed (the page's whole address, the
 *   referrer, campaign tags and click ids, and what the page read of the
 *   device). No country is read strictly, hashed apart or counted by a
 *   cookie: `consent_strict_countries`, `consent_strict_counting`,
 *   `consent_hash_countries` and `consent_cookie_countries` do nothing.
 * - `by_country`: by each country's regulators' reading (`countingFor`),
 *   their events cut to what counting needs (`cookielessTreatment`).
 */
export type BeforeAnswer = "hash" | "by_country";

/** As PostHog counts them, until the project says (the owner's decision, 2026-12-11). */
export const DEFAULT_BEFORE_ANSWER: BeforeAnswer = "hash";

/**
 * The project's rule, whole, as remote config's `consent.rule` and the local
 * flags feed carry it (API.md §5.46): `required`, `true` for everywhere,
 * `false` for nowhere, or the countries asked, the default list written out;
 * `unknown_country`, whether a visitor whose country is unknown is asked;
 * `signal`, what a browser's privacy signal means where they are; and
 * `visit`, where a cookieless visit's experiment variants are kept for it
 * (`VISIT_COUNTRIES` written out, unless set); and `hash` and `cookie`,
 * where a visitor not yet asked is counted by the daily hash or by the
 * count cookie (`HASH_COUNTRIES`, `COOKIE_COUNTRIES` written out, unless
 * set; `countingFor`); and `before_answer`, whether those lists are read at
 * all (`BeforeAnswer`), always written. Not secret: it is the law's map, as the project reads it. A site's own
 * server keeps it, and decides for each visitor's country itself
 * (`consentFor`), never asking per country.
 */
export interface ConsentRule {
	required: boolean | string[];
	unknown_country: boolean;
	signal: PrivacySignalRule;
	visit: string[];
	hash: string[];
	cookie: string[];
	before_answer: BeforeAnswer;
}

/** The rule from the project's settings: null for `CONSENT_COUNTRIES`. */
export function consentRuleOf(
	required: ConsentRequired | undefined,
	unknownCountry: boolean | undefined,
	signal: PrivacySignalRule = DEFAULT_PRIVACY_SIGNAL,
	visit: readonly string[] | null | undefined = null,
	hash: readonly string[] | null | undefined = null,
	cookie: readonly string[] | null | undefined = null,
	beforeAnswer: BeforeAnswer | undefined = DEFAULT_BEFORE_ANSWER,
): ConsentRule {
	return {
		required: typeof required === "boolean" ? required : [...(required ?? CONSENT_COUNTRIES)],
		unknown_country: unknownCountry ?? true,
		signal,
		visit: [...(visit ?? VISIT_COUNTRIES)],
		hash: [...(hash ?? HASH_COUNTRIES)],
		cookie: [...(cookie ?? COOKIE_COUNTRIES)],
		before_answer: beforeAnswer ?? DEFAULT_BEFORE_ANSWER,
	};
}

/**
 * A rule as the wire carries it; null for anything that is not one. One
 * from before `signal` counts it; one from before `visit` keeps no visit,
 * as its deployment has no experiment that keeps them; one from before
 * `hash` and `cookie` reads as their defaults; and one from before
 * `before_answer` counts by country, as its deployment does: every
 * deployment that knows the setting writes it, so a rule without it is an
 * older deployment's, which a site's Worker must count as.
 */
export function readConsentRule(value: unknown): ConsentRule | null {
	if (value === null || typeof value !== "object") return null;
	const {
		required,
		unknown_country: unknown,
		signal: said,
		visit: listed,
		hash: hashed,
		cookie: kept,
		before_answer: before,
	} = value as Record<string, unknown>;
	if (typeof unknown !== "boolean") return null;
	const signal: PrivacySignalRule = said === "refuse" ? "refuse" : DEFAULT_PRIVACY_SIGNAL;
	const codes = (given: unknown, otherwise: readonly string[]): string[] =>
		Array.isArray(given)
			? given.map(countryCode).filter((code): code is string => code !== null)
			: [...otherwise];
	const visit = codes(listed, []);
	const hash = codes(hashed, HASH_COUNTRIES);
	const cookie = codes(kept, COOKIE_COUNTRIES);
	const beforeAnswer: BeforeAnswer = before === "hash" ? "hash" : "by_country";
	const rest = {
		unknown_country: unknown,
		signal,
		visit,
		hash,
		cookie,
		before_answer: beforeAnswer,
	};
	if (typeof required === "boolean") return { required, ...rest };
	if (!Array.isArray(required)) return null;
	const countries = required.map(countryCode);
	return countries.every((code): code is string => code !== null)
		? { required: countries, ...rest }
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

/**
 * Where a visitor not yet asked may be counted by the daily hash of their
 * address and browser before they answer, where consent is asked (API.md
 * §5.46, `countingFor`): France, whose CNIL accepts a fingerprint with a
 * part of its own to the site and a part that expires for audience
 * measurement, given the address is cut before it is hashed (its
 * self-assessment tool, July 2025), and Switzerland, an opt-out regime
 * (TCA Art. 45c). A project's `consent_hash_countries` replaces the list.
 * A careful reading as of November 2026, not legal advice.
 */
export const HASH_COUNTRIES: readonly string[] = ["FR", "CH"];

/**
 * Where a visitor not yet asked is counted by a random id kept in a
 * first-party session cookie, the count cookie, instead of the daily hash
 * (API.md §5.46, `countingFor`): the countries whose law or regulator
 * exempts a first-party analytics cookie for the site's own statistics,
 * given a notice and a free opt-out, but reads a hash of what the device
 * sends as needing consent: the United Kingdom (PECR Sch. A1 para 5, whose
 * para 5(2) leaves out what the device emits), Italy (the Garante's 2021
 * guidelines, §7.2), Spain (the AEPD's audience-measurement guide, January
 * 2024) and the Netherlands (Telecommunicatiewet 11.7a(3)(b)). A project's
 * `consent_cookie_countries` replaces the list. A careful reading as of
 * November 2026, not legal advice.
 */
export const COOKIE_COUNTRIES: readonly string[] = ["GB", "IT", "ES", "NL"];

/**
 * How a visitor's cookieless events are counted (API.md §5.46):
 * - `hash`: by the daily hash of their address and browser, as ever; where
 *   consent is asked, the address cut before it is hashed (`truncated`).
 * - `cookie`: by the random id their count cookie holds, in its place; an
 *   event without one is counted as `pages` counts it.
 * - `pages`: each event on its own, with no visitor or session.
 * - `none`: not at all.
 */
export type CountingMode = "hash" | "cookie" | "pages" | "none";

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
	/** `consent_hash_countries`, written out; `HASH_COUNTRIES` where absent. */
	hashCountries?: readonly string[] | undefined;
	/** `consent_cookie_countries`, written out; `COOKIE_COUNTRIES` where absent. */
	cookieCountries?: readonly string[] | undefined;
	/** `consent_before_answer`; `DEFAULT_BEFORE_ANSWER` where absent. */
	beforeAnswer?: BeforeAnswer | undefined;
}

/** A project's policy until it sets any of it. */
export const DEFAULT_COOKIELESS_POLICY: CookielessPolicy = {
	required: null,
	unknownCountry: true,
	strictCountries: STRICT_COUNTRIES,
	strictCounting: DEFAULT_STRICT_COUNTING,
	privacySignal: DEFAULT_PRIVACY_SIGNAL,
	hashCountries: HASH_COUNTRIES,
	cookieCountries: COOKIE_COUNTRIES,
	beforeAnswer: DEFAULT_BEFORE_ANSWER,
};

/** Whether a policy counts by each country's reading: only where the project says `by_country`. */
export const countsByCountry = (policy: Pick<CookielessPolicy, "beforeAnswer">): boolean =>
	(policy.beforeAnswer ?? DEFAULT_BEFORE_ANSWER) === "by_country";

/**
 * The countries a project reads strictly, as what acts: its
 * `consent_strict_countries` (`STRICT_COUNTRIES` unless set) where it counts
 * by country, and none where it does not, since no country is then read
 * apart. What `/flags`, the local flags feed and a kept visit read, so that
 * a copy of the definitions from before the setting holds no one either.
 */
export function actingStrictCountries(
	beforeAnswer: BeforeAnswer | undefined,
	set: readonly string[] | null | undefined,
): string[] {
	return (beforeAnswer ?? DEFAULT_BEFORE_ANSWER) === "by_country"
		? [...(set ?? STRICT_COUNTRIES)]
		: [];
}

/**
 * How a visitor in `country` is counted before they answer (`CountingMode`),
 * by the project's policy. Where they are not asked, by the hash, as ever;
 * and everywhere, by the hash, unless the project counts by country
 * (`consent_before_answer: "by_country"`). Where it does and they are
 * asked: in a strict country, as `consent_strict_counting` says
 * (`pages` unless set); in a hash country (`consent_hash_countries`, France
 * and Switzerland unless set), by the hash, the address cut; in a cookie
 * country (`consent_cookie_countries`, the UK, Italy, Spain and the
 * Netherlands unless set), by the count cookie; anywhere else whose law
 * they are asked (the rest of the EU and the EEA, and any country only the
 * project asks in) and for a visitor not placed, page by page: where a
 * visitor is asked, nothing recognizes them before they answer unless one
 * of the lists names their country. A strict country wins over the lists,
 * and the hash list over the cookie list.
 */
export function countingFor(country: string | null, policy: CookielessPolicy): CountingMode {
	if (!countsByCountry(policy)) return "hash";
	if (!consentFor(country, policy.required, policy.unknownCountry).required) return "hash";
	if (country === null) return "pages";
	if (policy.strictCountries.includes(country)) return policy.strictCounting;
	if ((policy.hashCountries ?? HASH_COUNTRIES).includes(country)) return "hash";
	if ((policy.cookieCountries ?? COOKIE_COUNTRIES).includes(country)) return "cookie";
	return "pages";
}

/**
 * An address as it is hashed where the visitor must be asked: an IPv4
 * address without its last octet (`192.0.2.0`), an IPv6 address as its
 * /64 (`2001:db8:1:2::`), as the CNIL asks of an address an audience
 * measurement keeps ("en enlevant au moins le dernier octet"). An IPv4
 * address written as IPv6 (`::ffff:192.0.2.7`, as a proxy may hand it on,
 * its last 32 bits dotted or in hex) is cut as the IPv4 address it is, and
 * any other IPv6 address ending in a dotted quad as its /64. Anything else
 * as it was.
 */
export function truncatedAddress(ip: string): string {
	const v4 = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/u.exec(ip);
	if (v4) return `${v4[1]}.0`;
	if (!ip.includes(":")) return ip;
	// Written out whole, `::` expanded, so that the first four groups are the /64.
	const [head = "", tail] = ip.split("::");
	const left = head === "" ? [] : head.split(":");
	const right = tail === undefined || tail === "" ? [] : tail.split(":");
	// A dotted quad in the last 32 bits, as its two groups.
	const ending = tail === undefined ? left : right;
	const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(ending.at(-1) ?? "");
	if (quad) {
		const [a = 0, b = 0, c = 0, d = 0] = quad.slice(1).map(Number);
		if (Math.max(a, b, c, d) > 255) return ip;
		ending.splice(-1, 1, ((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
	}
	if (tail === undefined && left.length !== 8) return ip;
	const groups = [
		...left,
		...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"),
		...right,
	];
	if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/iu.test(group))) return ip;
	const bits = groups.map((group) => Number.parseInt(group, 16));
	// IPv4-mapped (`::ffff:0:0/96`): the IPv4 address, without its last octet.
	if (bits.slice(0, 5).every((group) => group === 0) && bits[5] === 0xffff) {
		const [high = 0, low = 0] = bits.slice(6);
		return `${high >> 8}.${high & 0xff}.${low >> 8}.0`;
	}
	return `${groups
		.slice(0, 4)
		.map((group) => group.toLowerCase().replace(/^0+(?=.)/u, ""))
		.join(":")}::`;
}

/**
 * How a visitor's cookieless events are kept. Unless the project counts by
 * country (`consent_before_answer: "by_country"`), whole, by the hash of
 * their whole address, as PostHog's cookieless mode keeps them: nothing cut,
 * no one unlinked, no count cookie read; refused only as below. Where it
 * does, by their country: cut to
 * what counting needs where they must be asked (`minimize`: the page's
 * address without its query, the referrer's site alone, no campaign, and
 * nothing read of the device); with no visitor or not at all where they
 * are counted page by page or not at all (`unlinked`, `countingFor`); by
 * their count cookie's id where it counts them (`cookie`); by the hash of
 * their address cut where they must be asked and are counted by the hash
 * (`truncate`); and not at all where they must be asked and their browser
 * sends its privacy signal (`signalled`) to a project that takes it as a no
 * (`refused`).
 */
export function cookielessTreatment(
	country: string | null,
	policy: CookielessPolicy,
	signalled = false,
): {
	minimize: boolean;
	unlinked: StrictCounting | null;
	cookie: boolean;
	truncate: boolean;
	refused: boolean;
} {
	const required = consentFor(country, policy.required, policy.unknownCountry).required;
	const refused = required && signalled && policy.privacySignal === "refuse";
	if (!countsByCountry(policy)) {
		return { minimize: false, unlinked: null, cookie: false, truncate: false, refused };
	}
	const counting = countingFor(country, policy);
	return {
		minimize: required,
		unlinked: counting === "pages" || counting === "none" ? counting : null,
		cookie: counting === "cookie",
		truncate: required && counting === "hash",
		refused,
	};
}

/**
 * The property a cookieless event carries its count cookie's id in, where
 * the visitor is counted by it (`countingFor`'s `cookie`): read by ingest
 * in place of the daily hash's inputs, and removed before anything is
 * stored. The body's `count_id` says it to `/flags`.
 */
export const COUNT_ID_PROPERTY = "$count_id";

/** Whether a value is a count cookie's id: 16 to 64 of base64url's letters, as the browser and the site's Worker make one. */
export function isCountId(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{16,64}$/u.test(value);
}
