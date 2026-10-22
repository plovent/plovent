// Written by scripts/install-scene.mjs: re-run it rather than editing this file.

export const WIDTH = 1100;
export const HEIGHT = 340;

/** Where each piece's label goes, in the drawing's units: above its top, or below its front. */
export const LABELS = {
	sites: {
		x: 160,
		y: 121,
		side: "above",
	},
	worker: {
		x: 382,
		y: 95,
		side: "above",
	},
	streams: {
		x: 604,
		y: 92,
		side: "above",
	},
	bucket: {
		x: 825,
		y: 86,
		side: "above",
	},
	auth: {
		x: 260,
		y: 294,
		side: "below",
	},
	queue: {
		x: 515,
		y: 294,
		side: "below",
	},
	daily: {
		x: 736,
		y: 294,
		side: "below",
	},
	token: {
		x: 958,
		y: 290,
		side: "below",
	},
} as const;
