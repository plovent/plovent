/**
 * How disturbed the Earth's magnetic field is, for the aurora in the sky
 * (lib/orb-weather.ts): the planetary K index, 0 to 9, as NOAA's Space
 * Weather Prediction Center estimates it each minute. It is one figure for
 * the whole planet, asked for on the server like the forecast, so nothing
 * about a visitor goes with the request, their place included; @orb3d/core
 * sets it against where they are. NOAA's data is in the public domain.
 */

/** The last six hours of estimated Kp, a row a minute. */
export const KP_URL = "https://services.swpc.noaa.gov/json/planetary_k_index_1m.json";

/** How long an estimate is kept, in seconds: Kp moves over hours. */
export const KP_FRESH = 900;

/** Older than this, in ms, the feed has stopped and its last row says nothing of now. */
const KP_STALE = 3 * 3_600_000;

/**
 * The geographic latitude under which no storm brings aurora: the oval's edge
 * at Kp 9 is seen from about 45° of geomagnetic latitude, and the magnetic
 * pole stands some 9° off the geographic one. Nearer the equator, Kp is not asked for.
 */
export const AURORA_LATITUDE = 35;

/**
 * The latest estimate in SWPC's answer: an array of rows, each a UTC
 * `time_tag` without a zone and an `estimated_kp`. Undefined where the answer
 * has no usable row or its last one is hours old.
 */
export function kpFromSwpc(data: unknown, now: number): number | undefined {
	if (!Array.isArray(data)) return undefined;
	const row: unknown = data.findLast(
		(entry: unknown) =>
			typeof entry === "object" &&
			entry !== null &&
			Number.isFinite((entry as { estimated_kp?: unknown }).estimated_kp),
	);
	if (!row) return undefined;
	const { time_tag: tag, estimated_kp: kp } = row as { time_tag?: unknown; estimated_kp: number };
	const at = typeof tag === "string" ? Date.parse(tag.endsWith("Z") ? tag : `${tag}Z`) : Number.NaN;
	if (!Number.isFinite(at) || now - at > KP_STALE) return undefined;
	return Math.min(9, Math.max(0, kp));
}
