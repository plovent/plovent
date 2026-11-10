/**
 * How the app names a person and says where they are, from the properties
 * the API returns: never more than it returns, and nothing kept besides.
 */

type Properties = Record<string, unknown>;

/** The properties that name someone, in the order they're tried. */
const NAMES = ["email", "$email", "name", "$name", "username"] as const;

const text = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? value : null);

/** What a list calls a person: an email or a name where they have one, else their id. */
export function nameOf(properties: Properties, fallback: string): string {
	for (const key of NAMES) {
		const named = text(properties[key]);
		if (named) return named;
	}
	return fallback;
}

/** Where they were last, as the SDKs' GeoIP says: a city and a country, either. */
export function placeOf(properties: Properties): string | null {
	const place = [properties.$geoip_city_name, properties.$geoip_country_name]
		.map(text)
		.filter(Boolean);
	return place.length ? place.join(", ") : null;
}

/** What they browse with: a browser and its OS, as first seen, else as last. */
export function deviceOf(properties: Properties): string | null {
	const browser = text(properties.$initial_browser) ?? text(properties.$browser);
	const os = text(properties.$initial_os) ?? text(properties.$os);
	const device = [browser, os].filter(Boolean);
	return device.length ? device.join(" on ") : null;
}

/** A property's value as a cell shows it: text as it is, anything else as JSON. */
export function valueText(value: unknown): string {
	if (value === null || value === undefined) return "–";
	if (typeof value === "string") return value;
	return JSON.stringify(value);
}

/** A person's id, as the person objects make one. */
const PERSON_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isPersonId = (id: string) => PERSON_ID.test(id.trim().toLowerCase());

/**
 * Ids pasted one to a line, or by commas or spaces, split into person ids
 * and distinct ids, as a static cohort's people are added: each once.
 */
export function idsOf(pasted: string): { person_ids: string[]; distinct_ids: string[] } {
	const ids = pasted.split(/[\s,]+/).filter(Boolean);
	return {
		person_ids: [...new Set(ids.filter(isPersonId).map((id) => id.toLowerCase()))],
		distinct_ids: [...new Set(ids.filter((id) => !isPersonId(id)))],
	};
}
