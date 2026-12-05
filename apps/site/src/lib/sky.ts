/**
 * The hero's sky, as a visitor sets it: the dials of the sky controls
 * (components/sky-controls.tsx) and what each asks of the weather scene. Only
 * numbers, and nothing from @orb3d/core: this runs on the page, the scene in a
 * worker (lib/orb-weather.worker.ts).
 */

/** The dials: an hour of the day, shares from 0 to 1, a wind in metres a second. */
export interface Sky {
	hour: number;
	clouds: number;
	rain: number;
	wind: number;
	snow: boolean;
	thunder: boolean;
}
export type SkyControl = keyof Sky;

/** What the scene is told in place of its observation, in @orb3d/core's units. */
export interface SkyOverride {
	/** The moment the sky is drawn for, in place of now: the sun and moon are where they are then. */
	time?: number;
	cloudCover?: number;
	rainRate?: number;
	snowRate?: number;
	windSpeed?: number;
	windGust?: number;
	windDirection?: number;
	thunder?: number;
}

/**
 * The sun over the visitor's day, where the scene takes them to be: its height
 * in degrees each half hour from their midnight, by the same arithmetic the
 * scene draws with (@orb3d/core's solarPosition), so the dial and the sky agree.
 */
export interface SunPath {
	/** The visitor's last midnight, in epoch ms. */
	midnight: number;
	/** 49 heights: 00:00, 00:30 … 24:00. Negative under the horizon. */
	elevations: readonly number[];
}

/** What the scene observed, for the dials to start from. */
export interface ObservedSky {
	cloudCover: number;
	rainRate: number;
	snowRate: number;
	windSpeed: number;
	thunder: number;
}

/** The dial's fastest wind, in metres a second: a storm. */
export const WIND_MAX = 25;
/** The rain dial's most, in millimetres an hour: a downpour. */
const RAIN_MAX = 25;

/** The sun's height at an hour of the visitor's day, between the path's half hours. */
export function elevationAt(sun: SunPath, hour: number) {
	const at = Math.min(48, Math.max(0, hour * 2));
	const before = Math.floor(at);
	const low = sun.elevations[before] ?? 0;
	const high = sun.elevations[Math.min(48, before + 1)] ?? low;
	return low + (high - low) * (at - before);
}

/** The rain dial's rate: squared, so its first half is drizzle to light rain. */
export const rainRate = (dial: number) => RAIN_MAX * Math.min(1, Math.max(0, dial)) ** 2;
export const rainDial = (rate: number) => Math.min(1, Math.sqrt(Math.max(0, rate) / RAIN_MAX));

/** A rate as a forecast would say it. */
export function rainWord(dial: number) {
	const rate = rainRate(dial);
	if (rate <= 0) return "Off";
	if (rate < 0.5) return "Drizzle";
	if (rate < 2.5) return "Light";
	if (rate < 7.6) return "Steady";
	if (rate < 16) return "Heavy";
	return "Downpour";
}

/** 14.5 as 14:30; the day's end as 24:00. */
export function clock(hour: number) {
	const minutes = Math.round(hour * 60);
	return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** The dials at rest: the visitor's own hour and the weather the scene observed. */
export function observedSky(observed: ObservedSky | undefined, hour: number): Sky {
	const rate = Math.max(observed?.rainRate ?? 0, observed?.snowRate ?? 0);
	return {
		hour,
		clouds: observed?.cloudCover ?? 0,
		rain: rainDial(rate),
		wind: Math.min(WIND_MAX, observed?.windSpeed ?? 0),
		snow: (observed?.snowRate ?? 0) > (observed?.rainRate ?? 0),
		thunder: (observed?.thunder ?? 0) > 0.3,
	};
}

/**
 * What the dials ask of the scene: only what the visitor has touched, so one
 * who moves the clouds keeps the rest of their own weather.
 */
export function skyOverride(
	sky: Sky,
	touched: ReadonlySet<SkyControl>,
	/** The visitor's last midnight, in epoch ms: the hour dial counts from it. */
	midnight: number,
): SkyOverride {
	const override: SkyOverride = {};
	if (touched.has("hour")) override.time = midnight + sky.hour * 3_600_000;
	if (touched.has("clouds")) override.cloudCover = sky.clouds;
	if (touched.has("rain") || touched.has("snow")) {
		const rate = rainRate(sky.rain);
		override.rainRate = sky.snow ? 0 : rate;
		override.snowRate = sky.snow ? rate : 0;
	}
	if (touched.has("wind")) {
		override.windSpeed = sky.wind;
		override.windGust = sky.wind * 1.4;
		// From the east, across the view, so the rain leans with it.
		override.windDirection = 90;
	}
	if (touched.has("thunder")) override.thunder = sky.thunder ? 0.8 : 0;
	return override;
}
