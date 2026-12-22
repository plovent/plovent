/**
 * How the app names a person and says where they are, from the properties
 * the API returns: never more than it returns, and nothing kept besides.
 */

import { shortId } from "../../lib/format.ts";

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

/**
 * What a list or a heading calls a person: an email or a name where they
 * have one, else that they're anonymous, or only a person, and the end of
 * their id, which tells two apart where the whole of it is only noise.
 */
export const labelOf = (properties: Properties, id: string, identified: boolean): string =>
	nameOf(properties, `${identified ? "Person" : "Anonymous"} ${shortId(id)}`);

/** An id made by an SDK, a UUID of any version, as against one a site chose, such as an email. */
const MADE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/** A distinct id as a list shows it: its end where an SDK made it, whole where the site chose it. */
export const shownId = (id: string): string => (MADE_ID.test(id) ? shortId(id) : id);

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

/** The ids pasted, one to a line, or by commas or spaces, each as written. */
export const pastedIds = (pasted: string) => pasted.split(/[\s,]+/).filter(Boolean);

/**
 * Ids pasted one to a line, or by commas or spaces, split into person ids
 * and distinct ids, as a static cohort's people are added: each once. One
 * shaped as a person's id may be a distinct id too, as an anonymous
 * visitor's is: `addPasted` tries it as that where it names no person.
 */
export function idsOf(pasted: string): { person_ids: string[]; distinct_ids: string[] } {
	const ids = pastedIds(pasted);
	return {
		person_ids: [...new Set(ids.filter(isPersonId).map((id) => id.toLowerCase()))],
		distinct_ids: [...new Set(ids.filter((id) => !isPersonId(id)))],
	};
}
