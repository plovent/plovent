/**
 * The tour's replay recorder: the visitor's pointer, clicks, scroll and
 * window size on this page, kept in memory for the last minute and nowhere
 * else. Passive listeners, moves thinned to one every 24 ms, scroll read
 * once a frame. Nothing here is sent: the replay panel draws from it in the
 * page, and it is gone when the page is.
 *
 * Not Plovent's session recorder, which records the page itself (rrweb); this
 * one keeps only where the pointer and the scroll were, enough to draw a sketch.
 */

export type Sample =
	| { readonly t: number; readonly k: "move" | "click"; readonly x: number; readonly y: number }
	| { readonly t: number; readonly k: "scroll"; readonly y: number }
	| { readonly t: number; readonly k: "size"; readonly w: number; readonly h: number };

export interface Recording {
	/** When the recording kept starts, and when the snapshot was taken. */
	readonly from: number;
	readonly to: number;
	readonly samples: readonly Sample[];
	/** Where the page was scrolled, and how big its window was, at `from`. */
	readonly scroll: number;
	readonly size: { readonly w: number; readonly h: number };
}

export const KEEP_MS = 60_000;
const MOVE_MS = 24;
const MAX_SAMPLES = 8000;

let started = false;
let startedAt = 0;
const samples: Sample[] = [];
// What fell off the front: the scroll and size as of the oldest sample kept.
let baseScroll = 0;
let baseSize = { w: 0, h: 0 };
let lastMove = 0;
let scrollQueued = false;
let sizeQueued = false;

const push = (sample: Sample) => {
	samples.push(sample);
	const cutoff = sample.t - KEEP_MS;
	let drop = 0;
	while (
		drop < samples.length &&
		((samples[drop]?.t ?? 0) < cutoff || samples.length - drop > MAX_SAMPLES)
	) {
		const old = samples[drop];
		if (old?.k === "scroll") baseScroll = old.y;
		if (old?.k === "size") baseSize = { w: old.w, h: old.h };
		drop++;
	}
	if (drop) samples.splice(0, drop);
};

const onMove = (event: PointerEvent) => {
	const t = Date.now();
	if (t - lastMove < MOVE_MS) return;
	lastMove = t;
	push({ t, k: "move", x: event.clientX, y: event.clientY });
};
const onDown = (event: PointerEvent) => {
	push({ t: Date.now(), k: "click", x: event.clientX, y: event.clientY });
};
const onScroll = () => {
	if (scrollQueued) return;
	scrollQueued = true;
	requestAnimationFrame(() => {
		scrollQueued = false;
		push({ t: Date.now(), k: "scroll", y: window.scrollY });
	});
};
const onResize = () => {
	if (sizeQueued) return;
	sizeQueued = true;
	requestAnimationFrame(() => {
		sizeQueued = false;
		push({ t: Date.now(), k: "size", w: window.innerWidth, h: window.innerHeight });
	});
};

/** Starts recording, once; a call after the first does nothing. */
export function startRecorder() {
	if (started || typeof window === "undefined") return;
	started = true;
	startedAt = Date.now();
	baseScroll = window.scrollY;
	baseSize = { w: window.innerWidth, h: window.innerHeight };
	const passive = { passive: true, capture: true } as const;
	window.addEventListener("pointermove", onMove, passive);
	window.addEventListener("pointerdown", onDown, passive);
	window.addEventListener("scroll", onScroll, { passive: true });
	window.addEventListener("resize", onResize, { passive: true });
}

/** What is held now: a copy, so the panel can play it while recording goes on. */
export function snapshot(): Recording {
	const to = Date.now();
	return {
		from: Math.max(startedAt || to, to - KEEP_MS),
		to,
		samples: samples.slice(),
		scroll: baseScroll,
		size: baseSize,
	};
}
