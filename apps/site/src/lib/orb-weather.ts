import {
	ensureOrbConfig,
	normalizeWeather,
	solarPosition,
	weatherConfig,
	type WeatherSnapshot,
} from "@orb3d/core";

import { markOrb } from "./mark.ts";
import { lunarPosition } from "./moon.ts";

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
/** The mark, in the wordmark and the hero, or the hero's sky. */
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

/** A body's place in the sky, in degrees: its bearing from north, and its height over the horizon. */
type Body = { azimuth: number; elevation: number };

/**
 * Where the sun and the moon are for an observation: what it says of them, else worked out from
 * its clock and place. /api/weather says nothing of the moon, and orb3d, given nothing, takes one
 * to be up all night: so the moon's own place is worked out here (lib/moon.ts), and only a moon
 * that is up washes out the stars.
 */
function bodies(observation: WeatherSnapshot): { sun: Body; moon: Body } {
	const { time, latitude, longitude } = observation;
	const sun = solarPosition(time, latitude, longitude);
	const moon = lunarPosition(time, latitude, longitude);
	return {
		sun: {
			azimuth: observation.solarAzimuth ?? sun.azimuth,
			elevation: observation.solarElevation ?? sun.elevation,
		},
		moon: {
			azimuth: observation.moonAzimuth ?? moon.azimuth,
			elevation: observation.moonElevation ?? moon.elevation,
		},
	};
}

/** The mark, as the wordmark's o and the hero's orb draw it: lib/mark.ts, the same whatever the weather. */
export function markConfig() {
	return ensureOrbConfig(markOrb());
}

/** A bow's radius in the hero, twice orb3d's 0.57: the hero's type stands in the middle of the sky, and a bow this size arches over it and the mark, where a smaller one's top ran behind the pitch, washed out by the veil the type is read on. */
const BOW_RADIUS = 1.15;

/**
 * The sky behind a pane of glass, full-canvas: orb3d's `pane`, its hero sky with the rain
 * beading on the glass and trickling down it and the snow landing on it as crystals, drawn from
 * the clock at about the sky's own cost.
 *
 * The hero is centred, the mark at its head, and the sky has no disc of its own for the mark to
 * sit in front of: neither the sun's nor the moon's is drawn. The sun's glow is, which has no
 * edge, and the scene faces the sun, so the glow falls behind the mark and lights it from
 * behind by day. A rainbow turns the scene about to face the bow, which stands opposite the
 * sun and so arches over the middle too; the sun's glow is then behind whoever looks, and out
 * of the picture.
 */
export function heroConfig(observation: WeatherSnapshot, reduced: boolean) {
	const { sun, moon } = bodies(observation);
	const seen = { ...observation, moonAzimuth: moon.azimuth, moonElevation: moon.elevation };
	const facing = (bearing: number) =>
		weatherConfig(
			seen,
			{ target: "pane", reducedMotion: reduced, legible: true, bearing },
			{ background: "transparent", speed: 1 },
		);
	let config = facing(sun.azimuth);
	const bow = config.weather.rainbow.amount > 0;
	if (bow) {
		config = facing(sun.azimuth + 180);
		config.weather.rainbow.radius = BOW_RADIUS;
	}
	if (config.contents.type === "celestial") {
		config.contents.sun.radius = 0;
		if (bow) config.contents.sun.glow = 0;
		config.contents.moon.amount = 0;
	}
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
