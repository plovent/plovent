// Written by scripts/install-scene.mjs: re-run it rather than editing this file.

export const WIDTH = 1100;
export const HEIGHT = 372;

/** Where each piece's label goes, in the drawing's units: above its top, or below its front. */
export const LABELS = {
	sites: {
		x: 86,
		y: 142,
		side: "above",
	},
	worker: {
		x: 352,
		y: 118,
		side: "above",
	},
	streams: {
		x: 548,
		y: 116,
		side: "above",
	},
	bucket: {
		x: 745,
		y: 110,
		side: "above",
	},
	auth: {
		x: 243,
		y: 300,
		side: "below",
	},
	queue: {
		x: 470,
		y: 300,
		side: "below",
	},
	daily: {
		x: 666,
		y: 300,
		side: "below",
	},
	token: {
		x: 863,
		y: 296,
		side: "below",
	},
} as const;

/** Plovent's ground, in the drawing's units: round all the install makes and their names. */
export const GROUND = { x: 178, y: 54, w: 744, h: 300 } as const;
