const RAD = Math.PI / 180;
const sin = (degrees: number) => Math.sin(degrees * RAD);
const cos = (degrees: number) => Math.cos(degrees * RAD);

/**
 * Where the moon is in the sky of a place: its bearing in degrees from north, and its height in
 * degrees over the horizon, under it when negative, as @orb3d/core's `solarPosition` gives the
 * sun's. Worked out here, in the browser, from the clock and the place the sky is already drawn
 * for: nothing is asked of any service.
 *
 * The Astronomical Almanac's low-precision series for the moon, good to about a third of a
 * degree, which is less than the moon's own width; then the place's sidereal time, and the
 * parallax of a body this near, which lowers it by up to a degree at the horizon. Refraction is
 * left out: it matters only within a degree of the horizon.
 */
export function lunarPosition(time: number, latitude: number, longitude: number) {
	// Days, and Julian centuries, from noon on 1 January 2000.
	const days = time / 86_400_000 - 10_957.5;
	const t = days / 36_525;
	const anomaly = 134.9 + 477_198.85 * t;
	const evection = 259.2 - 413_335.38 * t;
	const variation = 235.7 + 890_534.23 * t;
	const twice = 269.9 + 954_397.7 * t;
	// Along the ecliptic, and off it.
	const along =
		218.32 +
		481_267.8813 * t +
		6.29 * sin(anomaly) -
		1.27 * sin(evection) +
		0.66 * sin(variation) +
		0.21 * sin(twice) -
		0.19 * sin(357.5 + 35_999.05 * t) -
		0.11 * sin(186.6 + 966_404.05 * t);
	const off =
		5.13 * sin(93.3 + 483_202.03 * t) +
		0.28 * sin(228.2 + 960_400.87 * t) -
		0.28 * sin(318.3 + 6003.18 * t) -
		0.17 * sin(217.6 - 407_332.2 * t);
	const parallax =
		0.9508 +
		0.0518 * cos(anomaly) +
		0.0095 * cos(evection) +
		0.0078 * cos(variation) +
		0.0028 * cos(twice);
	// From the ecliptic to the equator's own measures: right ascension and declination.
	const tilt = 23.439_291 - 0.013_004_2 * t;
	const x = cos(off) * cos(along);
	const y = cos(tilt) * cos(off) * sin(along) - sin(tilt) * sin(off);
	const z = sin(tilt) * cos(off) * sin(along) + cos(tilt) * sin(off);
	const ascension = Math.atan2(y, x) / RAD;
	const declination = Math.asin(z) / RAD;
	// How far the moon is past the place's meridian, by Greenwich's sidereal time.
	const hour = 280.460_618_37 + 360.985_647_366_29 * days + longitude - ascension;
	const centred =
		Math.asin(sin(latitude) * sin(declination) + cos(latitude) * cos(declination) * cos(hour)) /
		RAD;
	const azimuth =
		Math.atan2(sin(hour), cos(hour) * sin(latitude) - Math.tan(declination * RAD) * cos(latitude)) /
			RAD +
		180;
	return {
		azimuth: ((azimuth % 360) + 360) % 360,
		// As seen from the ground, not from the Earth's middle.
		elevation: centred - parallax * cos(centred),
	};
}
