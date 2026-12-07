import {
	ensureOrbConfig,
	normalizeWeather,
	solarPosition,
	weatherConfig,
	type WeatherSnapshot,
} from "@orb3d/core";

import { MARK_ACROSS, markOrb } from "./mark.ts";
import { lunarPosition } from "./moon.ts";

export type OrbCommand = { id: number } & (
	| {
			type: "init";
			canvas: OffscreenCanvas;
			target: WeatherTarget;
			width: number;
			height: number;
			/** Whether the veil the type is read on covers all of this sky, as it does a narrow hero's. */
			veiled: boolean;
			time: number;
			offset: number;
			reduced: boolean;
			/** Draw on a software rasterizer too, as orb3d's `webgl: "force"` does. */
			force: boolean;
	  }
	| { type: "resize"; width: number; height: number; veiled: boolean }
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

const RAD = Math.PI / 180;
/** orb3d puts its light this far along the sun's direction, of half a hero's height. */
const REACH = 0.85;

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

/**
 * The way a scene faces, in degrees from north, for `body` to stand `aside` of its middle, in
 * the scene's units (1 is half a hero's height). A high body reaches less far aside than a low
 * one, and no turn takes it further than it reaches.
 */
function facing(body: Body, aside: number): number {
	const reach = REACH * Math.cos(body.elevation * RAD);
	return body.azimuth - Math.asin(Math.min(0.95, aside / Math.max(reach, 0.01))) / RAD;
}

/** The mark, as the wordmark's o and the hero's orb draw it: lib/mark.ts, the same whatever the weather. */
export function markConfig() {
	return ensureOrbConfig(markOrb());
}

/** How far across the hero a rainbow's middle stands: in the clear of its sky, right of the veil the headline is read on. */
const BOW_ACROSS = 0.7;
/** A bow's radius in the hero, over orb3d's 0.57: the product's frame covers the sky's lower half, and a bow that size hides behind it under a high sun. */
const BOW_RADIUS = 0.8;

/**
 * The sky behind a pane of glass, full-canvas: orb3d's `pane`, its hero sky with the rain
 * beading on the glass and trickling down it and the snow landing on it as crystals, drawn from
 * the clock at about the sky's own cost. `aspect` is the canvas's width over its height, which
 * places what stands in the sky.
 *
 * The mark stands in the clear of the hero, on the right, and the sky has no disc of its own for
 * it to sit in front of: neither the sun's nor the moon's is drawn. The sun's glow is, which has
 * no edge, and the scene faces where it falls behind the mark, as far over as the sun's height
 * lets a turn take it, so the mark is lit from behind by day. A rainbow turns the scene to face
 * the bow instead, opposite the sun, whose glow is then behind whoever looks and out of the
 * picture. Where the hero is `veiled` all over, as a narrow one is, there is no mark and no clear
 * to stand in: the scene faces south, as orb3d does.
 */
export function heroConfig(
	observation: WeatherSnapshot,
	reduced: boolean,
	aspect = 1.6,
	veiled = false,
) {
	// The scene's units are half its height; its width is `aspect` of them either side.
	const aside = (across: number) => (across * 2 - 1) * aspect;
	const { sun, moon } = bodies(observation);
	const seen = { ...observation, moonAzimuth: moon.azimuth, moonElevation: moon.elevation };
	const facingIt = (bearing: number) =>
		weatherConfig(
			seen,
			{ target: "pane", reducedMotion: reduced, legible: true, bearing },
			{ background: "transparent", speed: 1 },
		);
	let config = facingIt(veiled ? 180 : facing(sun, aside(MARK_ACROSS)));
	const bow = config.weather.rainbow.amount > 0;
	if (bow) {
		// Opposite the sun, which is where a bow stands.
		config = facingIt(facing(sun, aside(BOW_ACROSS)) + 180);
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
