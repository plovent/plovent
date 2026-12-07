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
/** orb3d puts its light this far along the sun's direction, of the glass's radius or half a hero's height. */
const REACH = 0.85;

/** A body's place in the sky, in degrees: its bearing from north, and its height over the horizon. */
type Body = { azimuth: number; elevation: number };

/**
 * Where the sun and the moon are for an observation: what it says of them, else worked out from
 * its clock and place. /api/weather says nothing of the moon, and orb3d, given nothing, puts one
 * opposite the sun and never lower than a quarter of the way up, every night: so the moon's own
 * place is worked out here (lib/moon.ts), and a moon that has set is not drawn.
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
 * the orb's units (1 is the glass's edge, and half a hero's height). A high body reaches less
 * far aside than a low one, and no turn takes it further than it reaches.
 */
function facing(body: Body, aside: number): number {
	const reach = REACH * Math.cos(body.elevation * RAD);
	return body.azimuth - Math.asin(Math.min(0.95, aside / Math.max(reach, 0.01))) / RAD;
}

/** Where `body` falls in a scene facing `bearing`, as orb3d places its sun; `high` is where one overhead would stand. */
function placed(body: Body, bearing: number, high = REACH) {
	return {
		x: REACH * Math.sin((body.azimuth - bearing) * RAD) * Math.cos(body.elevation * RAD),
		y: high * Math.sin(body.elevation * RAD),
	};
}

/**
 * A scene of the observed sky. It faces south, as orb3d does, or so that its sun, or by night
 * its moon if one is up, stands `aside.disc` of its middle where that is given. A rainbow turns
 * it either way: left alone, the bow falls wherever the sun's bearing puts it, which is off the
 * logo's glass or under the hero's veil as often as not, so the scene faces the bow, its middle
 * `aside.bow`; and the sun, now behind whoever looks, is out of the picture, though its light
 * still falls.
 *
 * The moon is drawn where it is, by the same measure as the sun: orb3d's own, for a moon it is
 * told the place of, leaves out how a high body draws in toward the middle, and puts it off the
 * glass. `high` is where a moon overhead would stand.
 */
function scene(
	observation: WeatherSnapshot,
	options: WeatherOptions,
	base: () => Partial<OrbConfig>,
	aside: { bow: number; disc?: number },
	high = REACH,
) {
	const { sun, moon } = bodies(observation);
	const seen = { ...observation, moonAzimuth: moon.azimuth, moonElevation: moon.elevation };
	const facingIt = (bearing: number) => weatherConfig(seen, { ...options, bearing }, base());
	let bearing =
		aside.disc === undefined
			? 180
			: facing(sun.elevation < 0 && moon.elevation > 0 ? moon : sun, aside.disc);
	let config = facingIt(bearing);
	const bow = config.weather.rainbow.amount > 0;
	if (bow) {
		// Opposite the sun, which is where a bow stands.
		bearing = facing(sun, aside.bow) + 180;
		config = facingIt(bearing);
	}
	if (config.contents.type === "celestial") {
		if (bow) {
			config.contents.sun.radius = 0;
			config.contents.sun.glow = 0;
		}
		Object.assign(config.contents.moon, placed(moon, bearing, high));
	}
	return config;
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
		// A bow's middle a little right of the glass's, so the arc crosses it.
		{ bow: 0.12 },
	);
}

/** How far across the hero a rainbow's middle stands: in the clear of its sky, right of the veil the headline is read on. */
const BOW_ACROSS = 0.7;
/** A bow's radius in the hero, over orb3d's 0.57: the product's frame covers the sky's lower half, and a bow that size hides behind it under a high sun. */
const BOW_RADIUS = 0.8;
/** How far across the hero the sun and the moon stand: further than a bow's middle, a disc being whole only past the veil's edge. */
const DISC_ACROSS = 0.8;
/** How far across a wide hero its type reaches, the buttons under the headline furthest: a moon left of this is behind it. */
const TYPE_ACROSS = 0.6;
/** Where a moon overhead stands in the hero, of half its height: under the bar across its top, where the sun's 0.85 would put a high moon behind it. */
const MOON_HIGH = 0.72;

/**
 * The sky behind a pane of glass, full-canvas, driven by the same snapshot as the logo: orb3d's
 * `pane`, its hero sky with the rain beading on the glass and trickling down it and the snow
 * landing on it as crystals, drawn from the clock at about the sky's own cost. (The logo's glass
 * simulates every drop, which is too much for a canvas this size.) `aspect` is the canvas's
 * width over its height, which places what stands in the sky.
 *
 * The headline is read on a veil over the hero's left, and a sun or a moon under it is a pale
 * disc behind the type. So the scene faces where its sun stands in the clear on the right, as
 * far over as the sun's height lets a turn take it; and once the sun is down it faces where the
 * moon does, if the moon is up. Each is where it is in the sky: only the way the scene looks is
 * chosen. A moon that still falls behind the type is left out: in the dusk and dawn, while the
 * scene faces its sun, facing a bow, or overhead, where no turn takes it aside. Where the hero
 * is `veiled` all over, as a narrow one is, there is no clear to stand in: the scene faces
 * south and both discs are left out, the sun's glow, which has no edge, staying.
 */
export function heroConfig(
	observation: WeatherSnapshot,
	reduced: boolean,
	aspect = 1.6,
	veiled = false,
) {
	// The scene's units are half its height; its width is `aspect` of them either side.
	const aside = (across: number) => (across * 2 - 1) * aspect;
	const config = scene(
		observation,
		{ target: "pane", reducedMotion: reduced, legible: true },
		() => ({ background: "transparent", speed: 1 }),
		{ bow: aside(BOW_ACROSS), disc: veiled ? undefined : aside(DISC_ACROSS) },
		MOON_HIGH,
	);
	if (config.weather.rainbow.amount > 0) config.weather.rainbow.radius = BOW_RADIUS;
	if (config.contents.type === "celestial") {
		const { sun, moon } = config.contents;
		if (veiled) sun.radius = 0;
		if (veiled || moon.x < aside(TYPE_ACROSS)) moon.amount = 0;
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
