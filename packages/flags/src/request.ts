/**
 * `$request.*`: what a flag's rules may read of the request a page's flags
 * are asked for, rather than of the person (FLAGS.md §3, the internal plan
 * plan's A2). Each is the request's alone: worked out for that request, read
 * by the rules evaluating it, and never kept, on the person or anywhere
 * else. A rule names one as a person property, `$request.utm_campaign`, and
 * evaluation reads it from the request's own map, never from the stored
 * person (`evaluate.ts`), so it never waits on a read of them.
 *
 * Two halves, by where each is learned:
 * - **The page**, from its URL and referrer, as the page's browser sees them
 *   or the site's server serves them: the UTM tags, the kind of ad click id,
 *   the ad's own ids from Plovent's tracking suffix (`plv_*`), the
 *   referrer's host and class, the path, and whether the visitor is
 *   returning.
 * - **The visitor's own request**: Cloudflare's location of it (country,
 *   region, whether in the EU), and its headers (language, device), and
 *   whether it is a bot's, as the caller decided. Only ever from a request
 *   that is the visitor's own: a server's SDK's headers and address are its
 *   own, so for one only what it passes counts.
 *
 * A click id's value is never read, only which kind is there; no value
 * worked out here is ever part of a cache's key.
 */

import { defaultChannelType } from "@plovent/query";

/** What every request property's name starts with. */
export const REQUEST_PREFIX = "$request.";

/** Whether a property's name is a request property's. */
export const isRequestKey = (key: string): boolean => key.startsWith(REQUEST_PREFIX);

/**
 * The ad click ids whose kind `$request.click_id_kind` names, in the order
 * one is chosen where a URL has several: PostHog's campaign parameters that
 * are click ids (posthog-js's `PERSONAL_DATA_CAMPAIGN_PARAMS`), Google's
 * first.
 */
export const CLICK_ID_KINDS = [
	"gclid",
	"gbraid",
	"wbraid",
	"dclid",
	"gclsrc",
	"msclkid",
	"fbclid",
	"ttclid",
	"li_fat_id",
	"twclid",
	"rdt_cid",
	"sccid",
	"epik",
	"qclid",
	"oppref",
	"irclid",
	"igshid",
	"_kx",
] as const;

/**
 * The click ids only an ad's click adds, which make a visit `paid` beyond
 * PostHog's channel rules (which count `gclid` and `gad_source` alone):
 * Facebook's and Instagram's ids ride on shared links too, Klaviyo's and
 * Impact's on email and affiliates'.
 */
const PAID_CLICK_IDS = new Set<string>([
	"gclid",
	"gbraid",
	"wbraid",
	"dclid",
	"gclsrc",
	"msclkid",
	"ttclid",
	"li_fat_id",
	"twclid",
	"rdt_cid",
	"sccid",
	"epik",
	"qclid",
	"oppref",
]);

/**
 * What `$request.referrer_class` names: the visit's channel, PostHog's
 * default channel type (`defaultChannelType`) taken to its family, and
 * `internal` for a page reached from the site itself.
 */
export const REFERRER_CLASSES = [
	"paid",
	"search",
	"social",
	"video",
	"shopping",
	"ai",
	"email",
	"referral",
	"internal",
	"direct",
	"other",
] as const;

export type ReferrerClass = (typeof REFERRER_CLASSES)[number];

/** What `$request.device` names, posthog-js's `$device_type`s in lower case. */
export const DEVICES = ["mobile", "tablet", "desktop", "console", "wearable"] as const;

/** The UTM tags, each `$request.<tag>`. */
const UTM_TAGS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;

/**
 * The ad's own ids a landing page's URL carries in Plovent's tracking
 * suffix (the internal plan's F5, `ad_tracking_suffix`), each
 * `$request.<name>` from its `plv_` query parameter: Google Search's
 * `plv_ag={adgroupid}&plv_c={campaignid}`, Performance Max's
 * `plv_asg={assetgroupid}&plv_c={campaignid}`, Meta's
 * `plv_ad={{ad.id}}&plv_as={{adset.id}}&plv_c={{campaign.id}}`, OpenAI's
 * `plv_ad={ad_id}&plv_c={campaign_id}`. What a router reads (`routers.ts`).
 */
export const AD_PARAMETERS: Readonly<Record<string, string>> = Object.freeze({
	ad_group: "plv_ag",
	campaign: "plv_c",
	asset_group: "plv_asg",
	ad: "plv_ad",
	ad_set: "plv_as",
});

/**
 * An ad's id as a suffix gives one: letters, digits, `_`, `-`, `.` and
 * `:`, up to 128. A template the ad platform left unexpanded (`{adgroupid}`,
 * `{{ad.id}}`) and anything else is none.
 */
const AD_ID = /^[A-Za-z0-9_.:-]{1,128}$/u;

/** One request property: what its value is, and where it is learned. */
export interface RequestPropertySpec {
	/** `page`: from the page's URL and referrer; `request`: from the visitor's own request. */
	from: "page" | "request";
	type: "text" | "boolean";
	/** The values it can have, where they are a fixed few. */
	values?: readonly string[];
}

/** Every request property, by its name after `$request.` (FLAGS.md §3). */
export const REQUEST_PROPERTIES: Readonly<Record<string, RequestPropertySpec>> = Object.freeze({
	utm_source: { from: "page", type: "text" },
	utm_medium: { from: "page", type: "text" },
	utm_campaign: { from: "page", type: "text" },
	utm_term: { from: "page", type: "text" },
	utm_content: { from: "page", type: "text" },
	click_id_kind: { from: "page", type: "text", values: CLICK_ID_KINDS },
	ad_group: { from: "page", type: "text" },
	campaign: { from: "page", type: "text" },
	asset_group: { from: "page", type: "text" },
	ad: { from: "page", type: "text" },
	ad_set: { from: "page", type: "text" },
	referrer_host: { from: "page", type: "text" },
	referrer_class: { from: "page", type: "text", values: REFERRER_CLASSES },
	path: { from: "page", type: "text" },
	returning: { from: "page", type: "boolean" },
	country: { from: "request", type: "text" },
	region: { from: "request", type: "text" },
	is_eu: { from: "request", type: "boolean" },
	language: { from: "request", type: "text" },
	device: { from: "request", type: "text", values: DEVICES },
	bot: { from: "request", type: "boolean" },
});

/** The page a request's flags are for, as its browser or its site's server knows it. */
export interface PageFacts {
	/** The page's URL: http or https. */
	url?: string | null;
	/** Its referrer, `document.referrer` or the `Referer` header: a URL, or a host; empty for none. */
	referrer?: string | null;
	/** Whether the visitor was here before this visit, where the caller knows. */
	returning?: boolean | null;
}

/**
 * Where Cloudflare placed the visitor's own request, as `request.cf` names
 * it: what of it is read.
 */
export interface RequestPlace {
	country?: unknown;
	regionCode?: unknown;
}

/** What a request property is worked out from; each part absent where it is not the visitor's. */
export interface RequestFacts {
	/**
	 * The visitor's own request's headers: `User-Agent`, `Sec-CH-UA-Mobile`
	 * and `Accept-Language`. Never a server's or an app's SDK's own.
	 */
	headers?: Headers | null;
	/** Cloudflare's location of the visitor's own request, as `request.cf`. */
	place?: RequestPlace | null;
	/** The page the flags are for. */
	page?: PageFacts | null;
	/** Whether the visitor's request is a bot's, as the caller read it. */
	bot?: boolean;
}

/** The longest text a request property keeps: a URL's tag or path past it is cut. */
const TEXT_MAX = 1000;

const cut = (text: string) => (text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) : text);

/**
 * The EU's member states, by ISO 3166-1 alpha-2 code: Cloudflare's
 * `isEUCountry` holds for the same 27.
 */
const EU = new Set([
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
]);

/** A country code as Cloudflare gives one, upper case; null for none, its unknown `XX`, and Tor's `T1`. */
function countryOf(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const code = value.trim().toUpperCase();
	return /^[A-Z]{2}$/u.test(code) && code !== "XX" && code !== "T1" ? code : null;
}

/** The primary language a browser asks for most, lower case: `de` of `de-AT,de;q=0.9,en;q=0.8`. */
export function languageOf(acceptLanguage: string | null | undefined): string | null {
	if (!acceptLanguage) return null;
	let best: { tag: string; q: number } | null = null;
	for (const part of acceptLanguage.slice(0, TEXT_MAX).split(",")) {
		const [range, ...params] = part.split(";");
		const tag = range?.trim().toLowerCase() ?? "";
		const primary = tag.split("-")[0] ?? "";
		if (!/^[a-z]{2,8}$/u.test(primary)) continue;
		const weight = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
		const q = weight === undefined ? 1 : Number(weight.slice(2));
		if (!(q > 0)) continue;
		if (best === null || q > best.q) best = { tag: primary, q };
	}
	return best?.tag ?? null;
}

/**
 * The kind of device a user agent is, as posthog-js's `detectDeviceType`
 * names it from the user agent alone (`@plovent/browser`'s
 * `user-agent.ts`), lower case; with Client Hints' `Sec-CH-UA-Mobile`, which
 * a phone's Chrome asking for the desktop site still sends, over a desktop's.
 */
export function deviceOf(userAgent: string, mobileHint?: string | null): (typeof DEVICES)[number] {
	const ua = userAgent.slice(0, TEXT_MAX);
	const device = (): (typeof DEVICES)[number] => {
		if (/Nintendo \w+/iu.test(ua) || /PlayStation \w+/iu.test(ua) || /Xbox|Ouya/iu.test(ua))
			return "console";
		if (/(windows phone|wpdesktop)/iu.test(ua)) return "mobile";
		if (/iPad/u.test(ua)) return "tablet";
		if (/iPod|iPhone/u.test(ua)) return "mobile";
		if (/(watch)(?: ?os[,/]|\d,\d\/)[\d.]+/iu.test(ua)) return "wearable";
		if (/BlackBerry|PlayBook|BB10/iu.test(ua)) return "mobile";
		if (/(kobo)\s(ereader|touch)/iu.test(ua)) return "tablet";
		if (/nokia/iu.test(ua)) return "mobile";
		if (
			/(kf[a-z]{2}wi|aeo[c-r]{2})( bui|\))/iu.test(ua) ||
			/(kf[a-z]+)( bui|\)).+silk\//iu.test(ua)
		)
			return "tablet";
		if (/(Android|ZTE)/iu.test(ua)) {
			if (
				!/Mobile/u.test(ua) ||
				/(9138B|TB782B|Nexus [97]|pixel c|HUAWEISHT|BTV|noble nook|smart ultra 6)/iu.test(ua)
			) {
				if (
					(/pixel[\daxl ]{1,6}/iu.test(ua) && !/pixel c/iu.test(ua)) ||
					/(huaweimed-al00|tah-|APA|SM-G92|i980|zte|U304AA)/iu.test(ua) ||
					(/lmy47v/iu.test(ua) && !/QTAQZ3/iu.test(ua))
				) {
					return "mobile";
				}
				return "tablet";
			}
			return "mobile";
		}
		if (/(pda|Mobile)/iu.test(ua)) return "mobile";
		if (/Tablet/iu.test(ua) && !/Tablet pc/iu.test(ua)) return "tablet";
		return "desktop";
	};
	const found = device();
	return found === "desktop" && mobileHint?.trim() === "?1" ? "mobile" : found;
}

/** A URL's host, lower case and without a trailing dot; null for no URL. Takes a bare host too. */
function hostOf(referrer: string): string | null {
	const text = referrer.trim();
	if (/^[A-Za-z0-9.-]+(?::\d+)?$/u.test(text)) {
		const host = text.replace(/:\d+$/u, "").toLowerCase().replace(/\.$/u, "");
		return host === "" ? null : host;
	}
	if (!text.includes("://")) return null;
	try {
		const host = new URL(text).hostname.toLowerCase().replace(/\.$/u, "");
		return host === "" ? null : host.replace(/^\[|\]$/gu, "");
	} catch {
		return null;
	}
}

/** Whether two hosts are one site's: the same, or the same but for one's `www.`. */
const oneSite = (host: string, other: string) =>
	host.replace(/^www\./u, "") === other.replace(/^www\./u, "");

/** PostHog's channel types, taken to `$request.referrer_class`'s families. */
const FAMILY: Readonly<Record<string, ReferrerClass>> = {
	"Cross Network": "paid",
	"Paid Search": "paid",
	"Paid Social": "paid",
	"Paid Video": "paid",
	"Paid Shopping": "paid",
	"Paid Unknown": "paid",
	Display: "paid",
	"Organic Search": "search",
	"Organic Social": "social",
	"Organic Video": "video",
	"Organic Shopping": "shopping",
	AI: "ai",
	Email: "email",
	Referral: "referral",
	Direct: "direct",
};

/** The page's half: its UTM tags, click id kind, referrer, path, and whether returning. */
function pageProperties(page: PageFacts): Record<string, string | boolean> {
	const found: Record<string, string | boolean> = {};
	let url: URL | null = null;
	if (typeof page.url === "string" && page.url !== "") {
		try {
			const parsed = new URL(page.url);
			if (parsed.protocol === "http:" || parsed.protocol === "https:") url = parsed;
		} catch {
			// Not a page's URL: nothing of it is read.
		}
	}
	const param = (name: string) => {
		const value = url?.searchParams.get(name)?.trim();
		return value ? cut(value) : null;
	};
	if (url) {
		found.path = cut(url.pathname);
		for (const tag of UTM_TAGS) {
			const value = param(tag);
			if (value !== null) found[tag] = value;
		}
		const kind = CLICK_ID_KINDS.find((name) => param(name) !== null);
		if (kind) found.click_id_kind = kind;
		for (const [name, parameter] of Object.entries(AD_PARAMETERS)) {
			const value = param(parameter);
			if (value !== null && AD_ID.test(value)) found[name] = value;
		}
	}
	const referrer = typeof page.referrer === "string" ? hostOf(page.referrer) : null;
	if (referrer !== null) found.referrer_host = referrer;
	// The class needs the page, or there is nothing to say where it was reached from.
	if (url) {
		const kind = found.click_id_kind as string | undefined;
		// Plovent's own suffix rides only on an ad's click: paid, whatever else the URL says.
		const advertised = Object.keys(AD_PARAMETERS).some((name) => found[name] !== undefined);
		const tagged =
			found.utm_source !== undefined ||
			found.utm_medium !== undefined ||
			found.utm_campaign !== undefined ||
			kind !== undefined ||
			advertised ||
			param("gad_source") !== null;
		found.referrer_class =
			advertised || (kind !== undefined && PAID_CLICK_IDS.has(kind))
				? "paid"
				: referrer !== null && !tagged && oneSite(referrer, url.hostname.toLowerCase())
					? "internal"
					: (FAMILY[
							defaultChannelType({
								source: param("utm_source"),
								medium: param("utm_medium"),
								campaign: param("utm_campaign"),
								referring_domain: referrer ?? "$direct",
								has_gclid: kind === "gclid",
								has_fbclid: param("fbclid") !== null,
								gad_source: param("gad_source"),
							})
						] ?? "other");
	}
	if (typeof page.returning === "boolean") found.returning = page.returning;
	return found;
}

/**
 * The request properties `facts` give, each named `$request.<name>`: the
 * page's from `page`, and the visitor's own request's from `headers`,
 * `place` and `bot`, each where it is given. A property that cannot be
 * worked out is absent, which a rule reads as missing, never as unknown:
 * no request property is ever looked for on the stored person.
 */
export function requestPropertiesOf(facts: RequestFacts): Record<string, string | boolean> {
	const found: Record<string, string | boolean> = facts.page ? pageProperties(facts.page) : {};
	const country = countryOf(facts.place?.country);
	if (country !== null) {
		found.country = country;
		found.is_eu = EU.has(country);
		const region = facts.place?.regionCode;
		if (typeof region === "string" && /^[A-Za-z0-9]{1,3}$/u.test(region.trim())) {
			found.region = region.trim().toUpperCase();
		}
	}
	if (facts.headers) {
		const language = languageOf(facts.headers.get("accept-language"));
		if (language !== null) found.language = language;
		const userAgent = facts.headers.get("user-agent");
		if (userAgent) found.device = deviceOf(userAgent, facts.headers.get("sec-ch-ua-mobile"));
	}
	if (facts.bot !== undefined) found.bot = facts.bot;
	return Object.fromEntries(
		Object.entries(found).map(([name, value]) => [`${REQUEST_PREFIX}${name}`, value]),
	);
}

/**
 * A request's own request properties: what the deployment or the site's
 * server read of the visitor's request (`read`), under what the caller sent
 * itself in `person_properties` (`sent`), which counts from anyone, a
 * server's SDK's included. The page's sent in a request's body come under
 * both.
 */
export function requestPropertiesFor(
	sent: Readonly<Record<string, unknown>>,
	read: Readonly<Record<string, unknown>> | undefined,
	page: PageFacts | undefined,
): Record<string, unknown> {
	const merged: Record<string, unknown> = Object.assign(
		Object.create(null) as Record<string, unknown>,
		page ? requestPropertiesOf({ page }) : {},
		read ?? {},
	);
	for (const [key, value] of Object.entries(sent)) {
		if (isRequestKey(key) && value !== undefined) merged[key] = value;
	}
	return merged;
}

/** The operators a request property may be compared by: none numeric, by version or by date. */
const REQUEST_OPERATORS = new Set([
	"exact",
	"is_not",
	"is_set",
	"is_not_set",
	"icontains",
	"not_icontains",
	"icontains_multi",
	"not_icontains_multi",
	"starts_with",
	"not_starts_with",
	"ends_with",
	"not_ends_with",
	"regex",
	"not_regex",
]);

/** The values `exact` and `is_not` compare a request property with: the one written, or each of a list. */
const valuesOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

/**
 * What is wrong with a person predicate naming a request property, as a
 * flag is written; null for nothing. `attr` is the predicate's field. Says
 * what is wrong, never what it holds.
 */
export function requestPropertyProblem(
	key: string,
	operator: unknown,
	value: unknown,
): { attr: "key" | "operator" | "value"; detail: string } | null {
	const spec = Object.hasOwn(REQUEST_PROPERTIES, key.slice(REQUEST_PREFIX.length))
		? REQUEST_PROPERTIES[key.slice(REQUEST_PREFIX.length)]
		: undefined;
	if (!spec) {
		return {
			attr: "key",
			detail: `Not a request property: \`$request.\` names one of ${Object.keys(REQUEST_PROPERTIES).join(", ")}.`,
		};
	}
	const op = operator ?? "exact";
	if (typeof op !== "string" || !REQUEST_OPERATORS.has(op)) {
		return {
			attr: "operator",
			detail:
				"A request property is compared as text: exact, is_not, is_set, is_not_set, or a text operator.",
		};
	}
	if (
		spec.type === "boolean" &&
		op !== "exact" &&
		op !== "is_not" &&
		op !== "is_set" &&
		op !== "is_not_set"
	) {
		return {
			attr: "operator",
			detail: "A request property that is true or false takes exact, is_not, is_set or is_not_set.",
		};
	}
	if (op !== "exact" && op !== "is_not") return null;
	const values = valuesOf(value);
	if (values.length === 0) return { attr: "value", detail: "Must name at least one value." };
	if (spec.type === "boolean") {
		return values.every((one) => one === true || one === false || one === "true" || one === "false")
			? null
			: { attr: "value", detail: "Must be true or false." };
	}
	if (spec.values) {
		const known = new Set(spec.values);
		return values.every((one) => typeof one === "string" && known.has(one.toLowerCase()))
			? null
			: { attr: "value", detail: `Must be among ${spec.values.join(", ")}.` };
	}
	if (key === `${REQUEST_PREFIX}country`) {
		return values.every((one) => typeof one === "string" && /^[A-Za-z]{2}$/u.test(one))
			? null
			: { attr: "value", detail: "Must be a two-letter country code, ISO 3166-1 alpha-2." };
	}
	return values.every((one) => typeof one === "string" || typeof one === "number")
		? null
		: { attr: "value", detail: "Must be text." };
}

/**
 * The page a request body names, `page: {url, referrer, returning}`, as
 * Plovent's browser library sends it; undefined for none or none of it.
 * Only what is read is kept, cut to what is read of it.
 */
export function readPage(value: unknown): PageFacts | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const sent = value as Record<string, unknown>;
	const page: PageFacts = {};
	if (typeof sent.url === "string" && sent.url !== "") page.url = sent.url.slice(0, 8192);
	if (typeof sent.referrer === "string") page.referrer = sent.referrer.slice(0, 8192);
	if (typeof sent.returning === "boolean") page.returning = sent.returning;
	return Object.keys(page).length > 0 ? page : undefined;
}
