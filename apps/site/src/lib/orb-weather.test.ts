import { compileOrb, OrbRuntime } from "@orb3d/core/program";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchLocalWeather, heroConfig, localSky, localWeather, orbConfig } from "./orb-weather.ts";
import { weatherDimensions } from "./weather-scene.ts";

const place = { latitude: 43.7, longitude: -79.4, label: "Toronto" };
const time = Date.UTC(2026, 9, 11, 16);
/** What `/api/weather` answers: the hour's weather, in the sky's own units. */
const weather = {
	temperature: 12,
	dewPoint: 10,
	cloudCover: 0.8,
	visibility: 4000,
	windSpeed: 10,
	windGust: 15,
	rainRate: 2,
	snowRate: 4,
	thunder: 0.8,
	freezingFog: false,
};
const answered = { place, weather };
const observed = () => localWeather(answered, time).observation;

afterEach(() => vi.useRealTimers());

describe("the weather in the logo and hero", () => {
	it("reads the server's answer and produces a finite orb frame for the small logo", () => {
		const observation = observed();
		expect(observation).toMatchObject({
			time,
			cloudCover: 0.8,
			windSpeed: 10,
			windGust: 15,
			rainRate: 2,
		});
		expect(observation.snowRate).toBeCloseTo(4);
		expect(observation.thunder).toBeGreaterThan(0);
		const program = compileOrb(orbConfig(observation, false));
		expect(program.contents).toBe("celestial");
		const runtime = new OrbRuntime(program);
		runtime.advance(1 / 24);
		expect([...runtime.write(22, 22)].every(Number.isFinite)).toBe(true);
	});

	it("uses the device clock while location is unknown, and suppresses weather motion when requested", () => {
		const observation = localSky(time, 240);
		expect(observation.longitude).toBe(-60);
		expect(observation.rainRate).toBe(0);
		const config = orbConfig(observed(), true);
		expect(config.weather.reducedMotion).toBe(true);
		expect(config.weather.clouds.coverage).toBe(0.8);
	});

	it("renders a full hero sky behind a pane of glass, with precipitation matching the observations", () => {
		const observation = observed();
		const config = heroConfig(observation, false);
		// orb3d's pane: the hero sky, with the rain and the snow on the glass in front of it.
		expect(config.weather.view).toBe("pane");
		expect(config.weather.air.amount).toBe(1);
		expect(config.weather.rain.density).toBeGreaterThan(0);
		expect(config.weather.snow.density).toBeGreaterThan(0);
		const program = compileOrb(config);
		expect(program.weather.view).toBe(3);
		const runtime = new OrbRuntime(program);
		runtime.advance(1 / 24);
		expect([...runtime.write(1280, 720)].every(Number.isFinite)).toBe(true);
	});

	it("keeps clear skies dry, follows local solar time, and honors reduced motion", () => {
		const { observation } = localWeather(
			{ place, weather: { temperature: 15, rainRate: 0, snowRate: 0 } },
			time,
		);
		const day = heroConfig(observation, false);
		const night = heroConfig({ ...observation, time: time + 12 * 60 * 60 * 1000 }, true);
		expect(day.weather.rain.density).toBe(0);
		expect(day.weather.snow.density).toBe(0);
		expect(day.weather.hail.density).toBe(0);
		expect(day.contents).toMatchObject({ type: "celestial", elevation: expect.any(Number) });
		expect((day.contents as { elevation: number }).elevation).toBeGreaterThan(0);
		expect((night.contents as { elevation: number }).elevation).toBeLessThan(0);
		expect(night.weather.reducedMotion).toBe(true);
	});

	it.each([0.001, 0.05, 2])(
		"makes small observed precipitation visible without changing its rates: %s",
		(rate) => {
			const observation = {
				...localSky(time, 240),
				rainRate: rate,
				snowRate: rate,
				hailRate: rate,
			};
			const config = orbConfig(observation, false);
			expect(config.weather.rain.density).toBeGreaterThan(0.75);
			expect(config.weather.rain.amount).toBeGreaterThan(0.6);
			expect(config.weather.rain.size).toBeGreaterThan(1.6);
			expect(config.weather.snow.amount).toBeGreaterThan(0.65);
			expect(config.weather.snow.density).toBeGreaterThan(0.7);
			expect(config.weather.snow.size).toBe(2);
			expect(config.weather.hail.amount).toBeGreaterThan(0.65);
			expect(config.weather.hail.density).toBeGreaterThan(0.7);
			expect(config.weather.hail.size).toBe(1.6);
			expect(config.weather.air.amount).toBe(1);
			expect(config.speed).toBe(1);
			expect(observation).toMatchObject({ rainRate: rate, snowRate: rate, hailRate: rate });
		},
	);

	it("keeps the visibility boost dry and respects reduced motion", () => {
		const config = orbConfig(localSky(time, 240), true);
		expect(config.weather.rain.density).toBe(0);
		expect(config.weather.rain.amount).toBe(0);
		expect(config.weather.snow.amount).toBe(0);
		expect(config.weather.snow.density).toBe(0);
		expect(config.weather.hail.amount).toBe(0);
		expect(config.weather.hail.density).toBe(0);
		expect(config.weather.reducedMotion).toBe(true);
	});

	it("uses the same visible light snowfall in the hero and logo", () => {
		const observation = { ...localSky(time, 240), snowRate: 0.001 };
		const hero = heroConfig(observation, true);
		const orb = orbConfig(observation, true);
		expect(hero.weather.snow).toEqual(orb.weather.snow);
		expect(hero.weather.snow.size).toBe(2);
		expect(hero.weather.reducedMotion).toBe(true);
	});

	it("bounds high-DPI hero resolution without changing its aspect, while retaining sharp logos", () => {
		expect(weatherDimensions(3840, 2160, 2, "hero")).toEqual({ width: 1280, height: 720 });
		expect(weatherDimensions(390, 1000, 3, "hero")).toEqual({ width: 390, height: 1000 });
		expect(weatherDimensions(11, 11, 3, "orb")).toEqual({ width: 22, height: 22 });
	});

	it.each([
		null,
		[],
		{ weather },
		{ place: { latitude: " ", longitude: 0 }, weather },
		{ place: { latitude: 91, longitude: 0 }, weather },
		{ place: { latitude: 0, longitude: -181 }, weather },
		{ place: { latitude: null, longitude: 0 }, weather },
	])("rejects an answer with no usable place: %j", (data) => {
		expect(() => localWeather(data, time)).toThrow();
	});

	it.each([
		{ place },
		{ place, weather: [] },
		{ place, weather: {} },
		{ place, weather: { temperature: null } },
		{ place, weather: { temperature: "12" } },
	])("rejects incomplete weather: %j", (data) => {
		expect(() => localWeather(data, time)).toThrow();
	});

	it("takes only numbers and flags from the answer, and labels a place with no name", () => {
		const read = localWeather(
			{
				place: { latitude: 0, longitude: 0, label: " " },
				weather: { temperature: 21.4, cloudCover: "0.9", windSpeed: Number.NaN, rainRate: 1 },
			},
			time,
		);
		expect(read.label).toBe("Nearby · 21°C");
		expect(read.observation).toMatchObject({ temperature: 21.4, cloudCover: 0, rainRate: 1 });
	});

	it("asks the site's own server, once, with no cookie", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(answered));
		const result = await fetchLocalWeather(time, fetcher);
		expect(result.label).toBe("Toronto · 12°C");
		expect(result.location).toEqual(place);
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(fetcher.mock.calls[0]?.[0]).toBe("/api/weather");
		expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ credentials: "omit" });
	});

	describe("a rainbow", () => {
		/** A shower under a low sun, the sun at `azimuth`. */
		const shower = (azimuth: number, elevation = 16) => ({
			...localSky(time, 240),
			rainRate: 2,
			cloudCover: 0.5,
			solarElevation: elevation,
			solarAzimuth: azimuth,
		});
		/** Where the bow's middle stands: orb3d draws it opposite its light. */
		const middle = (config: { light: { x: number } }) => -config.light.x;

		it.each([85, 180, 265, 350])(
			"stands in the clear of the hero's sky and across the logo's glass, wherever the sun is: %s°",
			(azimuth) => {
				const hero = heroConfig(shower(azimuth), false, 1.2);
				expect(hero.weather.rainbow.amount).toBeGreaterThan(0);
				// 70% of the way across a canvas 1.2 wide of its height.
				expect(middle(hero)).toBeCloseTo(0.48, 5);
				expect(hero.weather.rainbow.radius).toBe(0.8);
				const orb = orbConfig(shower(azimuth), false);
				expect(middle(orb)).toBeCloseTo(0.12, 5);
				expect(orb.weather.rainbow.radius).toBe(0.57);
				// The sun is behind whoever faces a bow.
				for (const config of [hero, orb])
					expect(config.contents).toMatchObject({ sun: { radius: 0, glow: 0 } });
			},
		);

		it("goes no further aside than the sun's direction reaches on a wide hero", () => {
			const hero = heroConfig(shower(265, 30), false, 2.4);
			expect(middle(hero)).toBeCloseTo(0.95 * 0.85 * Math.cos((30 * Math.PI) / 180), 5);
		});

		it("turns the logo's glass nowhere where there is none: it faces south", () => {
			const dry = { ...shower(265), rainRate: 0 };
			const orb = orbConfig(dry, false);
			expect(orb.weather.rainbow.amount).toBe(0);
			expect(orb.light.x).toBeCloseTo(
				0.85 * Math.sin((85 * Math.PI) / 180) * Math.cos((16 * Math.PI) / 180),
				5,
			);
			expect((orb.contents as { sun: { radius: number } }).sun.radius).toBeGreaterThan(0);
		});
	});

	describe("the hero's sun and moon", () => {
		type Discs = {
			sun: { radius: number; glow: number };
			moon: { x: number; y: number; amount: number };
		};
		/** A dry sky with the sun at `azimuth` and `elevation`, and the moon where `moon` says. */
		const dry = (azimuth: number, elevation: number, moon: [number, number] = [0, -30]) => ({
			...localSky(time, 240),
			solarElevation: elevation,
			solarAzimuth: azimuth,
			moonAzimuth: moon[0],
			moonElevation: moon[1],
		});
		const discs = (config: { contents: unknown }) => config.contents as Discs;
		const sine = (degrees: number) => Math.sin((degrees * Math.PI) / 180);
		const cosine = (degrees: number) => Math.cos((degrees * Math.PI) / 180);

		it.each([85, 180, 265, 350])(
			"stand in the clear on the right, wherever they are in the sky: %s°",
			(azimuth) => {
				// 80% of the way across a canvas 1.1 wide of its height.
				const day = heroConfig(dry(azimuth, 25), false, 1.1);
				expect(day.light.x).toBeCloseTo(0.66, 5);
				expect(discs(day).sun.radius).toBeGreaterThan(0);
				// By night the scene faces its moon, wherever the sun went down.
				const night = heroConfig(dry(40, -30, [azimuth, 35]), false, 1.1);
				expect(discs(night).moon.amount).toBe(0.7);
				expect(discs(night).moon.x).toBeCloseTo(0.66, 5);
				// A moon overhead would stand 0.72 of the way up, under the bar across the top.
				expect(discs(night).moon.y).toBeCloseTo(0.72 * sine(35), 5);
			},
		);

		it("take a high sun only as far over as it reaches", () => {
			const noon = heroConfig(dry(180, 65), false, 1.1);
			expect(noon.light.x).toBeCloseTo(0.95 * 0.85 * cosine(65), 5);
		});

		it("draw no moon that has set, and face the sun's place through a night without one", () => {
			const night = heroConfig(dry(300, -30, [120, -10]), false, 1.1);
			expect(discs(night).moon.amount).toBe(0);
			expect(night.light.x).toBeCloseTo(0.66, 5);
		});

		it("leave out a moon that falls behind the type", () => {
			// At dusk the scene still faces its sun, and a full moon is opposite, under the veil.
			const dusk = heroConfig(dry(250, 3, [70, 10]), false, 1.1);
			expect(discs(dusk).moon.x).toBeLessThan(0);
			expect(discs(dusk).moon.amount).toBe(0);
			// A young moon follows the sun down, beside it in the clear.
			const young = heroConfig(dry(250, 3, [235, 20]), false, 1.1);
			expect(discs(young).moon.x).toBeGreaterThan(0.22);
			expect(discs(young).moon.amount).toBe(0.7);
			// Overhead, no turn takes it aside of the middle, where the type reaches.
			const overhead = heroConfig(dry(40, -30, [180, 85]), false, 1.1);
			expect(discs(overhead).moon.x).toBeLessThan(0.22);
			expect(discs(overhead).moon.amount).toBe(0);
		});

		it("are left out of a hero veiled all over, which faces south and keeps the sun's glow", () => {
			const day = heroConfig(dry(120, 25), false, 0.4, true);
			expect(day.light.x).toBeCloseTo(0.85 * sine(-60) * cosine(25), 5);
			expect(discs(day).sun.radius).toBe(0);
			expect(discs(day).sun.glow).toBeGreaterThan(0);
			expect(discs(heroConfig(dry(300, -30, [180, 35]), false, 0.4, true)).moon.amount).toBe(0);
		});

		it("are where they are on the logo's glass, which faces south and nothing veils", () => {
			const orb = orbConfig(dry(120, 25, [240, 50]), false);
			expect(orb.light.x).toBeCloseTo(0.85 * sine(-60) * cosine(25), 5);
			expect(discs(orb).sun.radius).toBeGreaterThan(0);
			// By the sun's measure, so a high moon is on the glass and not past its edge.
			expect(discs(orb).moon.x).toBeCloseTo(0.85 * sine(60) * cosine(50), 5);
			expect(discs(orb).moon.y).toBeCloseTo(0.85 * sine(50), 5);
			expect(discs(orbConfig(dry(120, 25, [240, -5]), false)).moon.amount).toBe(0);
		});

		it("works the moon's place out from the clock and the place where the weather names none", () => {
			// 7 September 2025, 18:12 UTC: a full moon in eclipse, well up over Nairobi and down in Lima.
			const at = Date.UTC(2025, 8, 7, 18, 12);
			const sky = (latitude: number, longitude: number) =>
				discs(orbConfig({ ...localSky(at, 0), latitude, longitude, time: at }, false)).moon;
			expect(sky(-1.29, 36.82).amount).toBe(0.7);
			expect(sky(-1.29, 36.82).y).toBeGreaterThan(0.5);
			expect(sky(-12.05, -77.04).amount).toBe(0);
		});
	});

	it("keeps the local sky where the server has no weather to give", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
		await expect(fetchLocalWeather(time, fetcher)).rejects.toThrow("Weather unavailable");
	});

	it("rejects the server's errors so the caller can retain the local sky", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 503 }));
		await expect(fetchLocalWeather(time, fetcher)).rejects.toThrow("Weather unavailable");
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("bounds a hung request and clears its timeout", async () => {
		vi.useFakeTimers();
		const fetcher = vi.fn<typeof fetch>(
			(_url, options) =>
				new Promise((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(new Error("Timed out")), {
						once: true,
					});
				}),
		);
		// Attach the rejection assertion before advancing the clock to avoid an
		// unhandled rejection; it is awaited immediately after the timer fires.
		// oxlint-disable-next-line vitest/valid-expect
		const rejected = expect(fetchLocalWeather(time, fetcher)).rejects.toThrow("Timed out");
		await vi.advanceTimersByTimeAsync(3001);
		await rejected;
		expect(vi.getTimerCount()).toBe(0);
	});
});
