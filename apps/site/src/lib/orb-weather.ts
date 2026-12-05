import {
	CONTENTS,
	ensureOrbConfig,
	normalizeWeather,
	weatherConfig,
	type WeatherSnapshot,
} from "@orb3d/core";

import type { ObservedSky, SkyOverride } from "./sky.ts";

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
			/** Draw on a software rasterizer too, as orb3d's `webgl: "force"` does. */
			force: boolean;
	  }
	| { type: "resize"; width: number; height: number }
	| { type: "active"; active: boolean }
	| { type: "motion"; reduced: boolean }
	| { type: "dispose" }
	/** The sky as a visitor set it, over the observation, for every scene; null for the observation again. */
	| { type: "sky"; sky: SkyOverride | null }
);
export type WeatherTarget = "orb" | "hero";
export type OrbReply = { id: number } & (
	| { type: "ready" }
	| { type: "weather"; label: string; observed: ObservedSky }
	| { type: "error" }
);

function record(data: unknown): Record<string, unknown> {
	if (!data || typeof data !== "object" || Array.isArray(data))
		throw new Error("Missing weather data");
	return data as Record<string, unknown>;
}

/**
 * What `/api/weather` answered, as the sky's observation: the visitor's
 * place, rounded on the server, and the hour's weather there in
 * @orb3d/core's own units (lib/met-weather.ts). Only numbers and flags are
 * taken from it, and a place or a temperature that is not one is refused.
 */
export function localWeather(data: unknown, time: number) {
	const row = record(data);
	const place = record(row.place);
	const { latitude, longitude } = place;
	if (
		typeof latitude !== "number" ||
		typeof longitude !== "number" ||
		!Number.isFinite(latitude) ||
		!Number.isFinite(longitude) ||
		Math.abs(latitude) > 90 ||
		Math.abs(longitude) > 180
	)
		throw new Error("Invalid location");
	const weather = Object.fromEntries(
		Object.entries(record(row.weather)).filter(
			([, value]) =>
				typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)),
		),
	) as Partial<WeatherSnapshot>;
	if (typeof weather.temperature !== "number") throw new Error("Missing temperature");
	const location = {
		latitude,
		longitude,
		label: typeof place.label === "string" && place.label.trim() ? place.label.trim() : "Nearby",
	};
	const observation = normalizeWeather({ ...weather, latitude, longitude, time });
	return {
		observation,
		location,
		label: `${location.label} · ${Math.round(observation.temperature)}°C`,
	};
}

export function localSky(time: number, offset: number) {
	// A clock-driven sky while the place is unknown; no invented observations.
	return normalizeWeather({
		time,
		latitude: 0,
		longitude: Math.max(-180, Math.min(180, -offset / 4)),
	});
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
	// Legible: light precipitation still reads on an o this small; the rates stay as observed.
	return weatherConfig(observation, { reducedMotion: reduced, legible: true }, base);
}

/** Full-canvas sky and airborne effects, driven by the same snapshot as the logo. */
export function heroConfig(observation: WeatherSnapshot, reduced: boolean) {
	return weatherConfig(
		observation,
		{ target: "hero", reducedMotion: reduced, legible: true },
		{ background: "transparent", speed: 1 },
	);
}

/**
 * The weather where the visitor is, from the site's own server, which places
 * the request and asks MET Norway (routes/api/weather.ts): the browser
 * reaches no other service, and sends this one no cookie. A place the server
 * cannot tell, or a forecast it cannot get, is an error here, and the caller
 * keeps the sky of its clock.
 */
export async function fetchLocalWeather(time: number, fetcher: typeof fetch = fetch) {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 3000);
	try {
		const response = await fetcher("/api/weather", {
			signal: controller.signal,
			credentials: "omit",
		});
		if (response.status !== 200) throw new Error("Weather unavailable");
		return localWeather(await response.json(), time);
	} finally {
		clearTimeout(timeout);
	}
}
