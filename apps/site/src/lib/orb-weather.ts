import {
	CONTENTS,
	ensureOrbConfig,
	fromOpenMeteo,
	normalizeWeather,
	weatherConfig,
	type WeatherSnapshot,
} from "@orb3d/core";

export type OrbCommand = { id: number } & (
	| {
			type: "init";
			canvas: OffscreenCanvas;
			target: WeatherTarget;
			width: number;
			height: number;
			time: number;
			offset: number;
			reduced: boolean;
	  }
	| { type: "resize"; width: number; height: number }
	| { type: "active"; active: boolean }
	| { type: "motion"; reduced: boolean }
	| { type: "dispose" }
);
export type WeatherTarget = "orb" | "hero";
export type OrbReply = { id: number } & (
	| { type: "ready" }
	| { type: "weather"; label: string }
	| { type: "error" }
);

function record(data: unknown): Record<string, unknown> {
	if (!data || typeof data !== "object" || Array.isArray(data))
		throw new Error("Missing weather data");
	return data as Record<string, unknown>;
}

export function approximateLocation(data: unknown) {
	const row = record(data);
	const coordinate = (value: unknown, limit: number) => {
		if (
			(typeof value !== "number" && typeof value !== "string") ||
			(typeof value === "string" && value.trim() === "")
		)
			throw new Error("Missing location");
		const number = Number(value);
		if (!Number.isFinite(number) || Math.abs(number) > limit) throw new Error("Invalid location");
		return number;
	};
	const label = [row.city, row.region, row.country].find(
		(value) => typeof value === "string" && value.trim(),
	);
	return {
		latitude: coordinate(row.latitude, 90),
		longitude: coordinate(row.longitude, 180),
		label: typeof label === "string" ? label.trim() : "Nearby",
	};
}

export function weatherObservation(
	data: unknown,
	location: { latitude: number; longitude: number },
	time: number,
) {
	const current = record(record(data).current);
	const row = Object.fromEntries(
		Object.entries(current).filter(
			([, value]) => typeof value === "number" && Number.isFinite(value),
		),
	) as Record<string, number>;
	if (typeof row.temperature_2m !== "number") throw new Error("Missing temperature");
	return fromOpenMeteo(row, { ...location, time, intervalSeconds: row.interval ?? 900 });
}

export function localSky(time: number, offset: number) {
	// A clock-driven sky while IP location is unavailable; no invented observations.
	return normalizeWeather({
		time,
		latitude: 0,
		longitude: Math.max(-180, Math.min(180, -offset / 4)),
	});
}

/** Artistic visibility for small orbs and hero backgrounds; provider rates stay unchanged. */
function visibleWeather(config: ReturnType<typeof weatherConfig>) {
	const { rain, snow, hail, air } = config.weather;
	const visible = (value: number, floor: number) =>
		value > 0 ? floor + (1 - floor) * Math.sqrt(Math.min(1, value)) : 0;
	if (rain.density > 0) {
		rain.density = visible(rain.density, 0.75);
		rain.amount = 0.35 + rain.density * 0.4;
		rain.size = 1.2 + rain.density * 0.6;
	}
	if (snow.amount > 0) {
		snow.amount = visible(snow.amount, 0.65);
		snow.density = visible(snow.density, 0.7);
		snow.size = 2;
	}
	if (hail.amount > 0) {
		hail.amount = visible(hail.amount, 0.65);
		hail.density = visible(hail.density, 0.7);
		hail.size = 1.6;
	}
	if (rain.density + snow.amount + hail.amount > 0) air.amount = 1;
	return config;
}

export function orbConfig(observation: WeatherSnapshot, reduced: boolean) {
	// The sphere fills the o exactly; exterior halo/shadow would shrink the letter.
	const base = ensureOrbConfig({
		size: 1,
		background: "transparent",
		speed: 1,
		contents: CONTENTS.celestial.defaults(),
	});
	base.halo.amount = 0;
	base.shadow.amount = 0;
	return visibleWeather(weatherConfig(observation, { reducedMotion: reduced }, base));
}

/** Full-canvas sky and airborne effects, driven by the same snapshot as the logo. */
export function heroConfig(observation: WeatherSnapshot, reduced: boolean) {
	return visibleWeather(
		weatherConfig(
			observation,
			{ target: "hero", reducedMotion: reduced },
			{
				background: "transparent",
				speed: 1,
			},
		),
	);
}

async function json(url: string, fetcher: typeof fetch) {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 3000);
	try {
		const response = await fetcher(url, {
			signal: controller.signal,
			cache: "no-store",
			credentials: "omit",
		});
		if (!response.ok) throw new Error("Weather provider unavailable");
		return (await response.json()) as unknown;
	} finally {
		clearTimeout(timeout);
	}
}

/** The reference site's GeoJS → Open-Meteo flow, with rounded coordinates and no credentials. */
export async function fetchLocalWeather(
	time: number,
	fetcher: typeof fetch = fetch,
	knownLocation?: ReturnType<typeof approximateLocation>,
) {
	const location =
		knownLocation ??
		approximateLocation(await json("https://get.geojs.io/v1/ip/geo.json", fetcher));
	const url = new URL("https://api.open-meteo.com/v1/forecast");
	url.search = new URLSearchParams({
		latitude: location.latitude.toFixed(2),
		longitude: location.longitude.toFixed(2),
		current:
			"temperature_2m,dew_point_2m,cloud_cover,visibility,wind_speed_10m,wind_gusts_10m,wind_direction_10m,rain,showers,snowfall,weather_code",
		temperature_unit: "celsius",
		wind_speed_unit: "kmh",
		precipitation_unit: "mm",
		timeformat: "unixtime",
		timezone: "GMT",
		forecast_days: "1",
	}).toString();
	const observation = weatherObservation(await json(url.href, fetcher), location, time);
	return {
		observation,
		location,
		label: `${location.label} · ${Math.round(observation.temperature)}°C`,
	};
}
