// Written by scripts/install-scene.mjs: re-run it rather than editing this file.

export const WIDTH = 1100;
export const HEIGHT = 372;

/** Where each piece's label goes, in the drawing's units: above its top, or below its front. */
export const LABELS = {
	sites: {
		x: 81,
		y: 180,
		side: "above",
	},
	worker: {
		x: 306,
		y: 120,
		side: "above",
	},
	streams: {
		x: 549,
		y: 117,
		side: "above",
	},
	bucket: {
		x: 791,
		y: 112,
		side: "above",
	},
	daily: {
		x: 791,
		y: 296,
		side: "below",
	},
	queue: {
		x: 629,
		y: 296,
		side: "below",
	},
	auth: {
		x: 468,
		y: 296,
		side: "below",
	},
	token: {
		x: 306,
		y: 293,
		side: "below",
	},
} as const;

/** Plovent's ground, in the drawing's units: round all the install makes and their names. */
export const GROUND = { x: 232, y: 56, w: 636, h: 294 } as const;

/** Where hovering explains each piece, in the drawing's units: the piece and its label. */
export const HITS = {
	sites: {
		x: 26,
		y: 134,
		w: 110,
		h: 109,
	},
	worker: {
		x: 251,
		y: 74,
		w: 110,
		h: 129,
	},
	streams: {
		x: 494,
		y: 71,
		w: 110,
		h: 130,
	},
	bucket: {
		x: 736,
		y: 66,
		w: 110,
		h: 138,
	},
	daily: {
		x: 736,
		y: 224,
		w: 110,
		h: 118,
	},
	queue: {
		x: 574,
		y: 232,
		w: 110,
		h: 110,
	},
	auth: {
		x: 413,
		y: 195,
		w: 110,
		h: 147,
	},
	token: {
		x: 251,
		y: 244,
		w: 110,
		h: 95,
	},
} as const;
