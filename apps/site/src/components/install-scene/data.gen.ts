// Written by scripts/install-scene.mjs: re-run it rather than editing this file.

export const WIDTH = 1100;
export const HEIGHT = 372;

/** Where each piece's label goes, in the drawing's units: above its top, or below its front. */
export const LABELS = {
	sites: {
		x: 123,
		y: 137,
		side: "above",
	},
	worker: {
		x: 424,
		y: 111,
		side: "above",
	},
	streams: {
		x: 647,
		y: 108,
		side: "above",
	},
	bucket: {
		x: 869,
		y: 102,
		side: "above",
	},
	auth: {
		x: 301,
		y: 310,
		side: "below",
	},
	queue: {
		x: 557,
		y: 310,
		side: "below",
	},
	daily: {
		x: 780,
		y: 310,
		side: "below",
	},
	token: {
		x: 1003,
		y: 307,
		side: "below",
	},
} as const;

/** Plovent's ground, in the drawing's units: round all the install makes and their names. */
export const GROUND = { x: 231, y: 46, w: 835, h: 318 } as const;
