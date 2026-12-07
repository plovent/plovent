import { solarPosition } from "@orb3d/core";
import { describe, expect, it } from "vitest";

import { lunarPosition } from "./moon.ts";

describe("where the moon is", () => {
	// At the middle of a total eclipse of the sun, where it is longest, the moon covers the sun:
	// the two are in one place in the sky, which checks every step of this against orb3d's sun.
	it.each([
		["8 April 2024", Date.UTC(2024, 3, 8, 18, 17, 20), 25.29, -104.14],
		["12 August 2026", Date.UTC(2026, 7, 12, 17, 45, 53), 65.22, -25.22],
	])("is where the sun is at the middle of the eclipse of %s", (_, time, latitude, longitude) => {
		const sun = solarPosition(time, latitude, longitude);
		const moon = lunarPosition(time, latitude, longitude);
		expect(Math.abs(moon.elevation - sun.elevation)).toBeLessThan(0.6);
		// Degrees of bearing are shorter the higher the body: measured along the sky.
		const apart = (moon.azimuth - sun.azimuth) * Math.cos((sun.elevation * Math.PI) / 180);
		expect(Math.abs(apart)).toBeLessThan(0.6);
	});

	it("is opposite the sun at the middle of an eclipse of the moon", () => {
		// 7 September 2025, total, seen from Nairobi with the moon well up.
		const time = Date.UTC(2025, 8, 7, 18, 11, 47);
		const sun = solarPosition(time, -1.29, 36.82);
		const moon = lunarPosition(time, -1.29, 36.82);
		// Lower than opposite by its parallax, which is most of a degree.
		expect(Math.abs(moon.elevation + sun.elevation)).toBeLessThan(1.5);
		const apart = ((((moon.azimuth - sun.azimuth - 180) % 360) + 540) % 360) - 180;
		expect(Math.abs(apart * Math.cos((sun.elevation * Math.PI) / 180))).toBeLessThan(1);
		expect(moon.elevation).toBeGreaterThan(20);
	});

	it("gives a bearing from north, all the way round", () => {
		for (let hour = 0; hour < 25; hour++) {
			const { azimuth, elevation } = lunarPosition(Date.UTC(2026, 11, 6, hour), 59.9, 10.7);
			expect(azimuth).toBeGreaterThanOrEqual(0);
			expect(azimuth).toBeLessThan(360);
			expect(Math.abs(elevation)).toBeLessThanOrEqual(90);
		}
	});
});
