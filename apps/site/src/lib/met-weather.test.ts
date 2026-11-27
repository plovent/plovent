import { describe, expect, it } from "vitest";

import { freshFor, fromMetNorway, MET_AGENT, metUrl, placeOf } from "./met-weather.ts";

const NOW = Date.parse("2026-11-27T19:20:00Z");

/** A Locationforecast 2.0 `complete` answer's shape, as api.met.no gave it on 2026-11-27. */
function forecast(
	instant: Record<string, unknown>,
	next: { symbol?: string; amount?: number; chance?: number } = {},
) {
	const entry = (time: string, details: Record<string, unknown>) => ({
		time,
		data: {
			instant: { details },
			next_1_hours: {
				summary: { symbol_code: next.symbol ?? "cloudy" },
				details: {
					precipitation_amount: next.amount ?? 0,
					probability_of_precipitation: next.chance ?? 0,
				},
			},
		},
	});
	return {
		type: "Feature",
		properties: {
			timeseries: [
				entry("2026-11-27T18:00:00Z", { air_temperature: 99 }),
				entry("2026-11-27T19:00:00Z", instant),
				entry("2026-11-27T20:00:00Z", { air_temperature: -99 }),
			],
		},
	};
}

const OSLO = {
	air_temperature: -0.6,
	cloud_area_fraction: 100,
	dew_point_temperature: -3.4,
	fog_area_fraction: 0,
	wind_from_direction: 53,
	wind_speed: 3.1,
	wind_speed_of_gust: 4.5,
};

describe("where Cloudflare places a request", () => {
	it("is rounded to a tenth of a degree, and named by its city, region or country", () => {
		expect(placeOf({ latitude: "43.6519", longitude: "-79.3819", city: " Toronto " })).toEqual({
			latitude: 43.7,
			longitude: -79.4,
			label: "Toronto",
		});
		expect(placeOf({ latitude: "0.04", longitude: "-0.04", country: "GH" })).toEqual({
			latitude: 0,
			longitude: 0,
			label: "GH",
		});
		expect(placeOf({ latitude: 59.91, longitude: 10.75 })?.label).toBe("Nearby");
	});

	it.each([
		undefined,
		null,
		"cf",
		{},
		{ latitude: " ", longitude: "0" },
		{ latitude: "91", longitude: "0" },
		{ latitude: "0", longitude: "-181" },
		{ latitude: null, longitude: "0" },
		{ latitude: "north", longitude: "0" },
	])("is nowhere where it says nothing usable: %j", (cf) => {
		expect(placeOf(cf)).toBeNull();
	});
});

describe("MET Norway's forecast", () => {
	it("is asked for the rounded point, by a caller that names itself", () => {
		expect(metUrl({ latitude: 43.7, longitude: -79.4 })).toBe(
			"https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=43.7&lon=-79.4",
		);
		expect(MET_AGENT).toMatch(/^plovent\.com \S+@plovent\.com$/);
	});

	it("gives the hour now is in, in the sky's units", () => {
		expect(fromMetNorway(forecast(OSLO), NOW)).toEqual({
			temperature: -0.6,
			dewPoint: -3.4,
			cloudCover: 1,
			windSpeed: 3.1,
			windGust: 4.5,
			windDirection: 53,
			rainRate: 0,
			snowRate: 0,
			thunder: 0,
			freezingFog: false,
			precipitationProbability: 0,
		});
		// Before the first hour it has: the first.
		expect(fromMetNorway(forecast(OSLO), Date.parse("2026-11-27T12:00:00Z")).temperature).toBe(99);
	});

	it("reads what falls from the hour's symbol: rain, sleet as half of each, snow, thunder", () => {
		const fall = (symbol: string, temperature = 4) =>
			fromMetNorway(
				forecast({ ...OSLO, air_temperature: temperature }, { symbol, amount: 2, chance: 80 }),
				NOW,
			);
		expect(fall("heavyrain")).toMatchObject({ rainRate: 2, snowRate: 0, thunder: 0 });
		expect(fall("lightsleetshowers_night")).toMatchObject({ rainRate: 1, snowRate: 1 });
		expect(fall("snow", -3)).toMatchObject({ rainRate: 0, snowRate: 2 });
		expect(fall("rainshowersandthunder_day")).toMatchObject({ rainRate: 2, thunder: 0.8 });
		expect(fall("rain").precipitationProbability).toBe(0.8);
	});

	it("turns fog into visibility, freezing below zero", () => {
		expect(fromMetNorway(forecast(OSLO, { symbol: "fog" }), NOW)).toMatchObject({
			visibility: 400,
			freezingFog: true,
		});
		const mild = fromMetNorway(
			forecast({ ...OSLO, air_temperature: 6, fog_area_fraction: 70 }),
			NOW,
		);
		expect(mild).toMatchObject({ visibility: 400, freezingFog: false });
		expect(fromMetNorway(forecast(OSLO), NOW)).not.toHaveProperty("visibility");
	});

	it.each([
		null,
		{},
		{ properties: { timeseries: [] } },
		{
			properties: {
				timeseries: [{ time: "2026-11-27T19:00:00Z", data: { instant: { details: {} } } }],
			},
		},
	])("is refused where it has no temperature: %j", (data) => {
		expect(() => fromMetNorway(data, NOW)).toThrow();
	});

	it("is kept until it expires, never under five minutes or over an hour", () => {
		expect(freshFor("Fri, 27 Nov 2026 19:50:00 GMT", NOW)).toBe(1800);
		expect(freshFor("Fri, 27 Nov 2026 19:21:00 GMT", NOW)).toBe(300);
		expect(freshFor("Sat, 28 Nov 2026 19:20:00 GMT", NOW)).toBe(3600);
		expect(freshFor(null, NOW)).toBe(1800);
		expect(freshFor("soon", NOW)).toBe(1800);
	});
});
