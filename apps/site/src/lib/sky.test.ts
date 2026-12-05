import { describe, expect, it } from "vitest";

import {
	clock,
	elevationAt,
	observedSky,
	rainDial,
	rainRate,
	rainWord,
	skyOverride,
} from "./sky.ts";

describe("the sky's dials", () => {
	it("reads the sun's height between the path's half hours", () => {
		const sun = { midnight: 0, elevations: Array.from({ length: 49 }, (_, i) => i - 24) };
		expect(elevationAt(sun, 0)).toBe(-24);
		expect(elevationAt(sun, 12)).toBe(0);
		expect(elevationAt(sun, 12.25)).toBeCloseTo(0.5);
		expect(elevationAt(sun, 24)).toBe(24);
		expect(elevationAt(sun, 30)).toBe(24);
	});

	it("turns the rain dial to a rate and back, and says it as a forecast would", () => {
		for (const dial of [0, 0.1, 0.45, 0.8, 1]) expect(rainDial(rainRate(dial))).toBeCloseTo(dial);
		expect(rainRate(2)).toBe(rainRate(1));
		expect([0, 0.1, 0.3, 0.5, 0.7, 1].map(rainWord)).toEqual([
			"Off",
			"Drizzle",
			"Light",
			"Steady",
			"Heavy",
			"Downpour",
		]);
	});

	it("says an hour as a clock does", () => {
		expect([0, 6.5, 14.25, 24].map(clock)).toEqual(["00:00", "06:30", "14:15", "24:00"]);
	});

	it("starts on what was observed, at the visitor's hour", () => {
		expect(observedSky(undefined, 9)).toEqual({
			hour: 9,
			clouds: 0,
			rain: 0,
			wind: 0,
			snow: false,
			thunder: false,
		});
		const sky = observedSky(
			{ cloudCover: 0.8, rainRate: 1, snowRate: 4, windSpeed: 40, thunder: 0.8 },
			21,
		);
		expect(sky).toMatchObject({ hour: 21, clouds: 0.8, wind: 25, snow: true, thunder: true });
		expect(rainRate(sky.rain)).toBeCloseTo(4);
	});

	it("asks the scene only for what the visitor touched", () => {
		const midnight = Date.UTC(2026, 11, 5);
		const sky = { hour: 18, clouds: 0.4, rain: 0.5, wind: 10, snow: false, thunder: true };
		expect(skyOverride(sky, new Set(), midnight)).toEqual({});
		expect(skyOverride(sky, new Set(["clouds"]), midnight)).toEqual({ cloudCover: 0.4 });
		expect(skyOverride(sky, new Set(["rain"]), midnight)).toEqual({
			rainRate: rainRate(0.5),
			snowRate: 0,
		});
		expect(skyOverride({ ...sky, snow: true }, new Set(["snow"]), midnight)).toEqual({
			rainRate: 0,
			snowRate: rainRate(0.5),
		});
		expect(skyOverride(sky, new Set(["wind", "thunder"]), midnight)).toEqual({
			windSpeed: 10,
			windGust: 14,
			windDirection: 90,
			thunder: 0.8,
		});
		expect(skyOverride(sky, new Set(["hour"]), midnight)).toEqual({
			time: midnight + 18 * 3_600_000,
		});
	});
});
