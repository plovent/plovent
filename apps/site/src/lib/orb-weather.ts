import {
	CONTENTS,
	ensureOrbConfig,
	normalizeWeather,
	solarPosition,
	weatherConfig,
	type OrbConfig,
	type WeatherOptions,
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
			/** Draw on a software rasterizer too, as orb3d's `webgl: "force"` does. */
			force: boolean;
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

/**
 * The way a scene faces, in degrees from north, to show a rainbow: toward the bow, which stands
 * opposite the sun, turned so its middle falls `aside` of the scene's own, in the orb's units (1
 * is the glass's edge, and half a hero's height). orb3d draws the bow round the point opposite
 * its light, and its light 0.85 of the way along the sun's direction.
 */
export function facingBow(observation: WeatherSnapshot, aside: number): number {
	const sun = solarPosition(observation.time, observation.latitude, observation.longitude);
	const elevation = observation.solarElevation ?? sun.elevation;
	const azimuth = observation.solarAzimuth ?? sun.azimuth;
	const reach = 0.85 * Math.cos((elevation * Math.PI) / 180);
	const turn = Math.asin(Math.min(0.95, aside / Math.max(reach, 0.01)));
	return azimuth + 180 - (turn * 180) / Math.PI;
}

/**
 * A scene of the observed sky. It faces south, as orb3d does, until a rainbow is out: left
 * there, the bow falls wherever the sun's bearing puts it, which is off the logo's glass or
 * under the hero's veil as often as not. So the scene turns to face the bow, its middle `aside`;
 * and the sun, now behind whoever looks, is out of the picture, though its light still falls.
 */
function scene(
	observation: WeatherSnapshot,
	options: WeatherOptions,
	base: () => Partial<OrbConfig>,
	aside: number,
) {
	const south = weatherConfig(observation, options, base());
	if (south.weather.rainbow.amount <= 0) return south;
	const bearing = facingBow(observation, aside);
	const facing = weatherConfig(observation, { ...options, bearing }, base());
	if (facing.contents.type === "celestial") {
		facing.contents.sun.radius = 0;
		facing.contents.sun.glow = 0;
	}
	return facing;
}

export function orbConfig(observation: WeatherSnapshot, reduced: boolean) {
	// Legible: light precipitation still reads on an o this small; the rates stay as observed.
	return scene(
		observation,
		{ reducedMotion: reduced, legible: true },
		() => {
			// The sphere fills the o exactly; exterior halo/shadow would shrink the letter.
			const base = ensureOrbConfig({
				size: 1,
				background: "transparent",
				speed: 1,
				contents: CONTENTS.celestial.defaults(),
			});
			base.halo.amount = 0;
			base.shadow.amount = 0;
			return base;
		},
		// A little right of the glass's middle, so the arc crosses it.
		0.12,
	);
}

/** How far across the hero a rainbow's middle stands: in the clear of its sky, right of the veil the headline is read on. */
const BOW_ACROSS = 0.7;
/** A bow's radius in the hero, over orb3d's 0.57: the product's frame covers the sky's lower half, and a bow that size hides behind it under a high sun. */
const BOW_RADIUS = 0.8;

/**
 * Full-canvas sky and airborne effects, driven by the same snapshot as the logo. `aspect` is
 * the canvas's width over its height, which places a rainbow.
 */
export function heroConfig(observation: WeatherSnapshot, reduced: boolean, aspect = 1.6) {
	const config = scene(
		observation,
		{ target: "hero", reducedMotion: reduced, legible: true },
		() => ({ background: "transparent", speed: 1 }),
		// The scene's units are half its height; its width is `aspect` of them either side.
		(BOW_ACROSS * 2 - 1) * aspect,
	);
	if (config.weather.rainbow.amount > 0) config.weather.rainbow.radius = BOW_RADIUS;
	return config;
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
