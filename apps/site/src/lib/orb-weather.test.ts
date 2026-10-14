import { compileOrb, OrbRuntime } from "@orb3d/core/program";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	approximateLocation,
	fetchLocalWeather,
	heroConfig,
	localSky,
	orbConfig,
	weatherObservation,
} from "./orb-weather.ts";
import { weatherDimensions } from "./weather-scene.ts";

const location = { latitude: 43.65, longitude: -79.38 };
const time = Date.UTC(2026, 9, 11, 16);
const current = {
	temperature_2m: 12,
	dew_point_2m: 10,
	cloud_cover: 80,
	visibility: 4000,
	wind_speed_10m: 36,
	wind_gusts_10m: 54,
	rain: 0.5,
	snowfall: 0.7,
	interval: 900,
	weather_code: 95,
};

afterEach(() => vi.useRealTimers());

describe("the weather in the logo and hero", () => {
	it("converts provider units and produces a finite orb frame for the small logo", () => {
		const observation = weatherObservation({ current }, location, time);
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
		const config = orbConfig(weatherObservation({ current }, location, time), true);
		expect(config.weather.reducedMotion).toBe(true);
		expect(config.weather.clouds.coverage).toBe(0.8);
	});

	it("renders a full hero sky with precipitation matching the observations", () => {
		const observation = weatherObservation({ current }, location, time);
		const config = heroConfig(observation, false);
		expect(config.weather.view).toBe("sky");
		expect(config.weather.air.amount).toBe(1);
		expect(config.weather.rain.density).toBeGreaterThan(0);
		expect(config.weather.snow.density).toBeGreaterThan(0);
		const program = compileOrb(config);
		expect(program.weather.view).toBe(1);
		const runtime = new OrbRuntime(program);
		runtime.advance(1 / 24);
		expect([...runtime.write(1280, 720)].every(Number.isFinite)).toBe(true);
	});

	it("keeps clear skies dry, follows local solar time, and honors reduced motion", () => {
		const observation = weatherObservation(
			{ current: { temperature_2m: 15, rain: 0, snowfall: 0, weather_code: 0 } },
			location,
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

	it("refreshes current weather without repeating the IP lookup", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response(JSON.stringify({ current })));
		const result = await fetchLocalWeather(time, fetcher, { ...location, label: "Toronto" });
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(fetcher.mock.calls[0]?.[0]).toContain("https://api.open-meteo.com/v1/forecast?");
		expect(result.location).toEqual({ ...location, label: "Toronto" });
	});

	it.each([
		null,
		[],
		{ latitude: " ", longitude: 0 },
		{ latitude: 91, longitude: 0 },
		{ latitude: 0, longitude: -181 },
		{ latitude: null, longitude: 0 },
	])("rejects invalid IP locations: %j", (data) => {
		expect(() => approximateLocation(data)).toThrow();
	});

	it.each([
		null,
		{ current: [] },
		{ current: {} },
		{ current: { temperature_2m: null } },
		{ current: { temperature_2m: Infinity } },
	])("rejects incomplete weather: %j", (data) => {
		expect(() => weatherObservation(data, location, time)).toThrow();
	});

	it("accepts numeric-string coordinates, including zero", () => {
		expect(approximateLocation({ latitude: "0", longitude: "0", city: " Equator " })).toEqual({
			latitude: 0,
			longitude: 0,
			label: "Equator",
		});
	});

	it("fetches rounded coordinates and current observations with explicit units and no credentials", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({ latitude: "43.6519", longitude: "-79.3819", city: "Toronto" }),
				),
			)
			.mockResolvedValueOnce(new Response(JSON.stringify({ current })));
		expect((await fetchLocalWeather(time, fetcher)).label).toBe("Toronto · 12°C");
		const url = new URL(fetcher.mock.calls[1]?.[0] as string);
		expect(url.searchParams.get("latitude")).toBe("43.65");
		expect(url.searchParams.get("longitude")).toBe("-79.38");
		expect(url.searchParams.get("timeformat")).toBe("unixtime");
		expect(url.searchParams.get("temperature_unit")).toBe("celsius");
		expect(url.searchParams.get("wind_speed_unit")).toBe("kmh");
		expect(url.searchParams.get("precipitation_unit")).toBe("mm");
		for (const [, options] of fetcher.mock.calls)
			expect(options).toMatchObject({ cache: "no-store", credentials: "omit" });
	});

	it("rejects provider errors so the caller can retain the local sky", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 503 }));
		await expect(fetchLocalWeather(time, fetcher)).rejects.toThrow("Weather provider unavailable");
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("bounds a hung provider request and clears its timeout", async () => {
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
