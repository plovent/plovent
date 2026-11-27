/**
 * The weather where a visitor is, asked for on the server so that no other
 * service hears from the visitor's browser: the place is Cloudflare's own
 * reading of the request (`request.cf`), rounded to a tenth of a degree,
 * about ten kilometres; the weather is MET Norway's forecast for that point
 * (api.met.no, Locationforecast 2.0), which its licence lets anyone use with
 * credit (NLOD and CC BY 4.0) and its terms ask to be called from a server
 * that names itself and keeps each answer until it expires.
 */

/** Who is asking, as MET Norway's terms want it: the site and where to write. */
export const MET_AGENT = "plovent.com feedback@plovent.com";

/** A place, rounded: what the forecast is asked for and the page is told. */
export interface Place {
	latitude: number;
	longitude: number;
	/** The city, else the region or country, else "Nearby". */
	label: string;
}

/** The observations the sky is drawn from, in @orb3d/core's units: °C, m/s, metres, mm an hour. */
export interface LocalWeather {
	temperature: number;
	dewPoint?: number;
	cloudCover: number;
	visibility?: number;
	windSpeed: number;
	windGust?: number;
	windDirection?: number;
	rainRate: number;
	snowRate: number;
	thunder: number;
	freezingFog: boolean;
	precipitationProbability?: number;
}

function record(data: unknown): Record<string, unknown> {
	if (!data || typeof data !== "object" || Array.isArray(data))
		throw new Error("Missing weather data");
	return data as Record<string, unknown>;
}

const finite = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Where Cloudflare places a request, to a tenth of a degree; null where it says nothing usable. */
export function placeOf(cf: unknown): Place | null {
	if (!cf || typeof cf !== "object") return null;
	const row = cf as Record<string, unknown>;
	const coordinate = (value: unknown, limit: number) => {
		if (typeof value !== "number" && (typeof value !== "string" || value.trim() === ""))
			return null;
		const number = Number(value);
		if (!Number.isFinite(number) || Math.abs(number) > limit) return null;
		// Never -0: it would print as "-0" in the forecast's address.
		return Math.round(number * 10) / 10 || 0;
	};
	const latitude = coordinate(row.latitude, 90);
	const longitude = coordinate(row.longitude, 180);
	if (latitude === null || longitude === null) return null;
	const label = [row.city, row.region, row.country].find(
		(value) => typeof value === "string" && value.trim(),
	);
	return { latitude, longitude, label: typeof label === "string" ? label.trim() : "Nearby" };
}

/** The forecast's address for a place: every field the sky uses is in `complete`. */
export function metUrl(place: Pick<Place, "latitude" | "longitude">): string {
	return `https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${place.latitude}&lon=${place.longitude}`;
}

/**
 * The hour's weather from a Locationforecast answer: the entry `now` falls
 * in, its instant readings and the hour's precipitation. The hour's symbol
 * says what falls (rain, sleet as half of each, or snow, in millimetres of
 * water) and whether it thunders; fog over half the sky, or the fog symbol,
 * is 400 metres of visibility, MET Norway giving none.
 */
export function fromMetNorway(data: unknown, now: number): LocalWeather {
	const series = record(record(data).properties).timeseries;
	if (!Array.isArray(series) || series.length === 0) throw new Error("Missing forecast");
	const entries = series.map((entry) => record(entry));
	const current =
		entries.findLast((entry) => typeof entry.time === "string" && Date.parse(entry.time) <= now) ??
		(entries[0] as Record<string, unknown>);
	const hour = record(current.data);
	const instant = record(record(hour.instant).details);
	const temperature = finite(instant.air_temperature);
	if (temperature === undefined) throw new Error("Missing temperature");
	const next = hour.next_1_hours ? record(hour.next_1_hours) : {};
	const details = next.details ? record(next.details) : {};
	const summary = next.summary ? record(next.summary) : {};
	const symbol = typeof summary.symbol_code === "string" ? summary.symbol_code : "";
	const fall = Math.max(0, finite(details.precipitation_amount) ?? 0);
	const snow = symbol.includes("snow") ? 1 : symbol.includes("sleet") ? 0.5 : 0;
	const fog = symbol.startsWith("fog") || (finite(instant.fog_area_fraction) ?? 0) >= 50;
	const chance = finite(details.probability_of_precipitation);
	const optional = <K extends string>(key: K, value: number | undefined) =>
		value === undefined ? {} : ({ [key]: value } as Record<K, number>);
	return {
		temperature,
		...optional("dewPoint", finite(instant.dew_point_temperature)),
		cloudCover: Math.min(1, Math.max(0, (finite(instant.cloud_area_fraction) ?? 0) / 100)),
		...(fog ? { visibility: 400 } : {}),
		windSpeed: Math.max(0, finite(instant.wind_speed) ?? 0),
		...optional("windGust", finite(instant.wind_speed_of_gust)),
		...optional("windDirection", finite(instant.wind_from_direction)),
		rainRate: fall * (1 - snow),
		snowRate: fall * snow,
		thunder: symbol.includes("thunder") ? 0.8 : 0,
		freezingFog: fog && temperature < 0,
		...optional("precipitationProbability", chance === undefined ? undefined : chance / 100),
	};
}

/**
 * How long an answer may be kept, in seconds: until MET Norway's `Expires`,
 * as its terms ask, and never under five minutes or over an hour.
 */
export function freshFor(expires: string | null, now: number): number {
	const until = expires ? Date.parse(expires) : Number.NaN;
	const seconds = Number.isFinite(until) ? Math.round((until - now) / 1000) : 1800;
	return Math.min(3600, Math.max(300, seconds));
}
