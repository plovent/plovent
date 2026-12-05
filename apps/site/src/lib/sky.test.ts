import { describe, expect, it } from "vitest";

import { clock, observedSky, rainDial, rainRate, rainWord, skyOverride, sunAt } from "./sky.ts";

describe("the sky's dials", () => {
	it("puts the sun on the horizon at six, overhead at noon and under at midnight", () => {
		expect(sunAt(6).solarElevation).toBeCloseTo(0);
		expect(sunAt(18).solarElevation).toBeCloseTo(0);
		expect(sunAt(12).solarElevation).toBeGreaterThan(45);
		expect(sunAt(0).solarElevation).toBeLessThan(-45);
		expect(sunAt(6).solarAzimuth).toBeCloseTo(90);
		expect(sunAt(12).solarAzimuth).toBeCloseTo(180);
		expect(sunAt(24).solarAzimuth).toBeCloseTo(0);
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
		const sky = { hour: 18, clouds: 0.4, rain: 0.5, wind: 10, snow: false, thunder: true };
		expect(skyOverride(sky, new Set())).toEqual({});
		expect(skyOverride(sky, new Set(["clouds"]))).toEqual({ cloudCover: 0.4 });
		expect(skyOverride(sky, new Set(["rain"]))).toEqual({ rainRate: rainRate(0.5), snowRate: 0 });
		expect(skyOverride({ ...sky, snow: true }, new Set(["snow"]))).toEqual({
			rainRate: 0,
			snowRate: rainRate(0.5),
		});
		expect(skyOverride(sky, new Set(["wind", "thunder"]))).toEqual({
			windSpeed: 10,
			windGust: 14,
			windDirection: 90,
			thunder: 0.8,
		});
		expect(skyOverride(sky, new Set(["hour"])).solarElevation).toBeCloseTo(0);
	});
});
