// Written by scripts/install-scene.mjs: re-run it rather than editing this file.

export const WIDTH = 1100;
export const HEIGHT = 400;

/** Where each piece's label goes, in the drawing's units: above its top, or below its front. */
export const LABELS = {
	sites: {
		x: 81,
		y: 194,
		side: "above",
	},
	worker: {
		x: 306,
		y: 134,
		side: "above",
	},
	streams: {
		x: 549,
		y: 131,
		side: "above",
	},
	bucket: {
		x: 791,
		y: 126,
		side: "above",
	},
	daily: {
		x: 791,
		y: 310,
		side: "below",
	},
	queue: {
		x: 629,
		y: 310,
		side: "below",
	},
	auth: {
		x: 468,
		y: 310,
		side: "below",
	},
	token: {
		x: 306,
		y: 307,
		side: "below",
	},
} as const;

/** Plovent's ground, in the drawing's units: round all the install makes and their names. */
export const GROUND = { x: 232, y: 70, w: 636, h: 336 } as const;

/** Where hovering explains each piece, in the drawing's units: the piece and its label. */
export const HITS = {
	sites: {
		x: 26,
		y: 148,
		w: 110,
		h: 109,
	},
	worker: {
		x: 251,
		y: 88,
		w: 110,
		h: 129,
	},
	streams: {
		x: 494,
		y: 85,
		w: 110,
		h: 130,
	},
	bucket: {
		x: 736,
		y: 80,
		w: 110,
		h: 138,
	},
	daily: {
		x: 736,
		y: 238,
		w: 110,
		h: 118,
	},
	queue: {
		x: 574,
		y: 246,
		w: 110,
		h: 152,
	},
	auth: {
		x: 413,
		y: 209,
		w: 110,
		h: 147,
	},
	token: {
		x: 251,
		y: 258,
		w: 110,
		h: 123,
	},
} as const;
