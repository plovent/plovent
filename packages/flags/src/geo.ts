/**
 * PostHog's `$geoip_*` person properties, from Cloudflare's own location of
 * the request (`request.cf`) where PostHog's service uses MaxMind
 * (`rust/feature-flags/src/handler/properties.rs`, the names from
 * `rust/common/geoip/src/lib.rs` at e060b5d349). Cloudflare gives codes;
 * the country's and continent's names are made from them. Its region is the
 * first subdivision, `regionCode` and `region`; it names no second, nor
 * PostHog's flags any latitude or longitude.
 */

const CONTINENTS: Readonly<Record<string, string>> = {
	AF: "Africa",
	AN: "Antarctica",
	AS: "Asia",
	EU: "Europe",
	NA: "North America",
	OC: "Oceania",
	SA: "South America",
};

/** What `request.cf` holds that flags read. */
export interface CloudflareLocation {
	country?: unknown;
	city?: unknown;
	continent?: unknown;
	postalCode?: unknown;
	timezone?: unknown;
	region?: unknown;
	regionCode?: unknown;
}

let countries: Intl.DisplayNames | null = null;

function countryName(code: string): string | null {
	try {
		countries ??= new Intl.DisplayNames(["en"], { type: "region" });
		return countries.of(code) ?? null;
	} catch {
		return null;
	}
}

export function geoipProperties(cf: CloudflareLocation | undefined): Record<string, string> {
	if (!cf) return {};
	const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
	const country = text(cf.country);
	// "T1" is Tor, and "XX" unknown: Cloudflare's, not countries.
	const realCountry =
		country && /^[A-Z]{2}$/.test(country) && country !== "T1" && country !== "XX" ? country : null;
	const continent = text(cf.continent);
	const found: Record<string, string | null> = {
		$geoip_country_code: realCountry,
		$geoip_country_name: realCountry ? countryName(realCountry) : null,
		$geoip_city_name: text(cf.city),
		$geoip_subdivision_1_code: realCountry ? text(cf.regionCode) : null,
		$geoip_subdivision_1_name: realCountry ? text(cf.region) : null,
		$geoip_continent_code: continent,
		$geoip_continent_name: continent ? (CONTINENTS[continent] ?? null) : null,
		$geoip_postal_code: text(cf.postalCode),
		$geoip_time_zone: text(cf.timezone),
	};
	return Object.fromEntries(Object.entries(found).filter(([, v]) => v !== null)) as Record<
		string,
		string
	>;
}
