/**
 * The player: rrweb's own Replayer, the recorder's release (2.1.6), one for
 * each window the session recorded, shown one at a time, and the clock the
 * controls drive. Events are added as their blocks arrive, so playback
 * starts at the first full snapshot and waits where the blocks have not
 * reached yet.
 *
 * Windows and inactivity follow PostHog's player
 * (`common/replay-shared/src/segmenter.ts`, at 7010e51660030249f57b81af64b48e408be9fff5):
 * the window shown is the one with the latest activity, and with skipping on,
 * more than five seconds without any (a snapshot, or the pointer, scrolling,
 * resizing, input, touch, media or dragging) is jumped over. rrweb's own
 * `skipInactive` stays off: it scans the recording from its start for every
 * event it casts.
 *
 * The Replayer renders into an iframe sandboxed `allow-same-origin` alone, so
 * no script of the recording runs. Canvases show as first drawn: replaying
 * their drawing needs rrweb's `UNSAFE_replayCanvas`, which turns scripts on,
 * and PostHog's player keeps it off too.
 */

import { type eventWithTime, Replayer } from "rrweb";
import type { Line } from "./blocks.ts";
import { FULL_SNAPSHOT, INCREMENTAL_SNAPSHOT, META, type RecordedEvent } from "./events.ts";

/** PostHog's active sources: the pointer, scrolling, resizing, input, touch, media and dragging. */
const ACTIVE_SOURCES = new Set([1, 2, 3, 4, 5, 6, 7, 12]);

/** PostHog's `ACTIVITY_THRESHOLD_MS`: a longer stretch without activity is inactive. */
export const INACTIVE_MS = 5000;

/** How long after the last activity a skip waits, so that what it did is seen. */
const SKIP_AFTER_MS = 1000;

/** What a recording shows before its viewport is known: a laptop's. */
const DEFAULT_SIZE = { width: 1280, height: 800 };

/**
 * PostHog's placeholder for an element the recorder left out
 * (`common/replay-shared/src/mobile/transformer/shared.ts`), for both
 * libraries' classes (`ph-no-capture`, and `plovent-no-capture`).
 */
const PLACEHOLDER =
	'url("data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMTYiIGhlaWdodD0iMTYiIHZpZXdCb3g9IjAgMCAxNiAxNiIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4KPHJlY3Qgd2lkdGg9IjE2IiBoZWlnaHQ9IjE2IiBmaWxsPSJibGFjayIvPgo8cGF0aCBkPSJNOCAwSDE2TDAgMTZWOEw4IDBaIiBmaWxsPSIjMkQyRDJEIi8+CjxwYXRoIGQ9Ik0xNiA4VjE2SDhMMTYgOFoiIGZpbGw9IiMyRDJEMkQiLz4KPC9zdmc+Cg==")';

/** PostHog's `COMMON_REPLAYER_CONFIG`, and rrweb's warnings kept out of the console; the still's too (`still.ts`). */
export const REPLAYER_CONFIG = {
	triggerFocus: false,
	UNSAFE_replayCanvas: false,
	insertStyleRules: [`.ph-no-capture, .plovent-no-capture { background-image: ${PLACEHOLDER}; }`],
	skipInactive: false,
	showWarning: false,
};

const isActive = (event: RecordedEvent): boolean =>
	event.type === FULL_SNAPSHOT ||
	event.type === META ||
	(event.type === INCREMENTAL_SNAPSHOT &&
		ACTIVE_SOURCES.has((event.data as { source?: number } | undefined)?.source ?? -1));

/** Where `value` goes in sorted `values`: after every one not above it. */
function upper<T>(values: readonly T[], value: number, of: (item: T) => number): number {
	let low = 0;
	let high = values.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (of(values[mid] as T) <= value) low = mid + 1;
		else high = mid;
	}
	return low;
}

const itself = (value: number) => value;
const timeOf = (event: RecordedEvent) => event.timestamp;

/** `item` into sorted `values`, after any equal to it: in the order they came. */
function insertSorted<T>(values: T[], item: T, of: (item: T) => number): void {
	const last = values.at(-1);
	if (last === undefined || of(last) <= of(item)) values.push(item);
	else values.splice(upper(values, of(item), of), 0, item);
}

/** One window of the session, and its Replayer once it has a full snapshot. */
interface Track {
	id: string;
	/** Its place among the session's windows, in the order they were first seen. */
	number: number;
	/** Its events, in time order: what its Replayer is made from. */
	events: RecordedEvent[];
	/** When it was active, in order. */
	active: number[];
	/** The element its Replayer renders into. */
	frame: HTMLDivElement;
	replayer: Replayer | null;
	/** The latest event its Replayer was given: one older than it means making it again. */
	latest: number;
	stale: boolean;
	/** Whether its Replayer has played its last event, and stopped. */
	finished: boolean;
	size: { width: number; height: number } | null;
	/** The addresses it was at, in order: each from its moment on. */
	pages: Array<{ at: number; href: string }>;
}

export class Player {
	/** Where the session starts and ends, epoch ms. */
	readonly start: number;
	end: number;
	/** Where playback is, epoch ms. */
	position: number;
	playing = false;
	/** Played to the end. */
	ended = false;
	/** Playing, at a moment whose blocks have not arrived. */
	waiting = false;
	speed = 1;
	skip = true;
	/** Called whenever what the controls show may have changed. */
	onChange: () => void = () => {};
	/** Called as playback jumps a stretch without activity, with how long it was. */
	onSkip: (ms: number) => void = () => {};

	private readonly stage: HTMLElement;
	private readonly tracks = new Map<string, Track>();
	private current: Track | null = null;
	/** Every window's activity, in order: what skipping reads. */
	private readonly activity: number[] = [];
	/** Everything before this has arrived. */
	private loadedUntil: number;
	private complete = false;
	private lastFrame = 0;
	private frameRequest = 0;

	constructor(stage: HTMLElement, start: number, end: number) {
		this.stage = stage;
		this.start = start;
		this.end = Math.max(start, end);
		this.position = start;
		this.loadedUntil = start;
		new ResizeObserver(() => this.fit()).observe(stage);
	}

	/** Whether any window can be shown yet. */
	get ready(): boolean {
		return this.current !== null;
	}

	/** Which window is shown, where the session has several: "2 of 3". */
	get window(): string | null {
		return this.tracks.size > 1 && this.current
			? `${this.current.number} of ${this.tracks.size}`
			: null;
	}

	/** The address of the page shown, as the recorder said it; null where it said none. */
	get href(): string | null {
		const pages = this.current?.pages ?? [];
		return pages[Math.max(0, upper(pages, this.position, (page) => page.at) - 1)]?.href ?? null;
	}

	/** The shown window's size, as recorded. */
	get viewport(): { width: number; height: number } | null {
		return this.current?.size ?? null;
	}

	/** Everything before this has arrived, epoch ms. */
	get buffered(): number {
		return this.loadedUntil;
	}

	/** The stretches skipping jumps, of what has arrived: from the last activity to the next. */
	idle(): Array<[number, number]> {
		const stretches: Array<[number, number]> = [];
		let last = this.activity[0];
		if (last === undefined) return stretches;
		for (const at of [...this.activity, ...(this.complete ? [this.end] : [])]) {
			if (at - last > INACTIVE_MS) stretches.push([last, at]);
			last = at;
		}
		return stretches;
	}

	/** Events from a block, in time order. */
	add(lines: readonly Line[]): void {
		const touched = new Set<Track>();
		for (const { windowId, event } of lines) {
			const track = this.track(windowId);
			touched.add(track);
			insertSorted(track.events, event, timeOf);
			if (isActive(event)) {
				insertSorted(track.active, event.timestamp, itself);
				insertSorted(this.activity, event.timestamp, itself);
			}
			this.end = Math.max(this.end, event.timestamp);
			const href = event.type === META ? (event.data as { href?: unknown } | undefined)?.href : "";
			if (typeof href === "string" && href !== "")
				insertSorted(track.pages, { at: event.timestamp, href }, (page) => page.at);
			if (!track.replayer) continue;
			// Older than what its Replayer has, which would cast it at once, out of
			// order: the Replayer is made again from the window's events instead.
			if (event.timestamp < track.latest) track.stale = true;
			else if (!track.stale) {
				track.replayer.addEvent(event as eventWithTime);
				track.latest = event.timestamp;
			}
		}
		for (const track of touched) {
			if (track.stale) this.remake(track);
			else if (!track.replayer) this.make(track);
		}
		if (!this.current) {
			const first = this.trackAt(this.position);
			if (first) this.show(first);
		}
		// Played to where its events ran out, and now there are more.
		const current = this.current;
		if (this.playing && current && touched.has(current)) this.resume(current);
		this.onChange();
	}

	/** A window's Replayer given the clock back, where it stopped short of events it now has. */
	private resume(track: Track): void {
		const last = track.events.at(-1);
		if (track.replayer && track.finished && last && last.timestamp > this.position) {
			this.waiting = false;
			this.playFrom(track, this.position);
		}
	}

	/** Everything before `until` has arrived; `complete`, everything. */
	loaded(until: number, complete = false): void {
		this.loadedUntil = Math.max(this.loadedUntil, until);
		this.complete = complete;
		if (complete) this.loadedUntil = this.end;
		this.onChange();
	}

	play(): void {
		if (this.playing || !this.current) return;
		if (this.ended || this.position >= this.end) this.seek(this.start);
		this.playing = true;
		this.ended = false;
		this.lastFrame = performance.now();
		this.playFrom(this.current, this.position);
		this.frameRequest = requestAnimationFrame(this.tick);
		this.onChange();
	}

	pause(): void {
		if (!this.playing) return;
		this.position = this.now();
		this.playing = false;
		this.waiting = false;
		cancelAnimationFrame(this.frameRequest);
		this.current?.replayer?.pause();
		this.onChange();
	}

	toggle(): void {
		if (this.playing) this.pause();
		else this.play();
	}

	/** To a moment of the session, epoch ms, playing on if it was. */
	seek(to: number): void {
		this.position = Math.min(Math.max(to, this.start), this.end);
		this.ended = false;
		const track = this.trackAt(this.position);
		if (track && track !== this.current) this.show(track);
		else if (this.current) {
			if (this.playing) this.playFrom(this.current, this.position);
			else this.pauseAt(this.current, this.position);
		}
		this.onChange();
	}

	setSpeed(speed: number): void {
		this.speed = speed;
		for (const track of this.tracks.values()) track.replayer?.setConfig({ speed });
		this.onChange();
	}

	setSkip(skip: boolean): void {
		this.skip = skip;
		this.onChange();
	}

	/** Where playback is now: the shown Replayer's clock while it plays its events. */
	private now(): number {
		const track = this.current;
		if (!this.playing || !track?.replayer || track.finished) return this.position;
		return track.replayer.getMetaData().startTime + track.replayer.getCurrentTime();
	}

	/**
	 * A frame of playback. The shown window's Replayer keeps the time while it
	 * has events to play; past them, between windows or where none was
	 * recorded, the session's own clock does, up to what has arrived.
	 */
	private readonly tick = (time: number): void => {
		if (!this.playing) return;
		const elapsed = Math.max(0, time - this.lastFrame) * this.speed;
		this.lastFrame = time;
		const track = this.current;
		if (track?.replayer && !track.finished) {
			this.position = this.now();
		} else {
			const to = Math.min(this.position + elapsed, this.end);
			this.waiting = !this.complete && to > this.loadedUntil;
			if (!this.waiting) this.position = to;
			if (track) this.resume(track);
		}
		// The window with the latest activity.
		const next = this.trackAt(this.position);
		if (next && next !== this.current) this.show(next);
		if (this.skip) this.skipInactivity();
		if (this.complete && this.position >= this.end) {
			this.position = this.end;
			this.playing = false;
			this.ended = true;
			this.current?.replayer?.pause();
			this.onChange();
			return;
		}
		this.onChange();
		this.frameRequest = requestAnimationFrame(this.tick);
	};

	/** Over a stretch of more than `INACTIVE_MS` without activity, in any window. */
	private skipInactivity(): void {
		const index = upper(this.activity, this.position, itself);
		const last = this.activity[index - 1];
		const next = this.activity[index];
		if (last === undefined || this.position - last < SKIP_AFTER_MS) return;
		const to = next ?? (this.complete ? this.end : undefined);
		if (to === undefined || to - last <= INACTIVE_MS) return;
		this.onSkip(to - this.position);
		this.seek(to);
	}

	/**
	 * The window to show at a moment: of those begun by then, the one active
	 * last; before any has begun, the first to begin.
	 */
	private trackAt(at: number): Track | null {
		let best: Track | null = null;
		let bestActive = Number.NEGATIVE_INFINITY;
		let first: Track | null = null;
		for (const track of this.tracks.values()) {
			if (!track.replayer) continue;
			const begins = (track.events[0] as RecordedEvent).timestamp;
			if (!first || begins < (first.events[0] as RecordedEvent).timestamp) first = track;
			if (begins > at) continue;
			const active = track.active[upper(track.active, at, itself) - 1] ?? begins;
			if (active > bestActive || (active === bestActive && track === this.current)) {
				best = track;
				bestActive = active;
			}
		}
		return best ?? first;
	}

	private track(id: string): Track {
		let track = this.tracks.get(id);
		if (!track) {
			const frame = document.createElement("div");
			frame.className = "frame inactive";
			this.stage.append(frame);
			track = {
				id,
				number: this.tracks.size + 1,
				events: [],
				active: [],
				frame,
				replayer: null,
				latest: Number.NEGATIVE_INFINITY,
				stale: false,
				finished: false,
				size: null,
				pages: [],
			};
			this.tracks.set(id, track);
			this.retitle();
		}
		return track;
	}

	/** A window's Replayer, once it has a full snapshot to build from. */
	private make(track: Track): void {
		if (track.events.length < 2 || !track.events.some((event) => event.type === FULL_SNAPSHOT)) {
			return;
		}
		const replayer = new Replayer(track.events as eventWithTime[], {
			...REPLAYER_CONFIG,
			root: track.frame,
			speed: this.speed,
		});
		// The recording is shown, not used: focus stays on the player's controls.
		replayer.iframe.tabIndex = -1;
		replayer.on("resize", (size) => {
			track.size = size as { width: number; height: number };
			if (track === this.current) this.fit();
		});
		replayer.on("finish", () => {
			track.finished = true;
		});
		track.replayer = replayer;
		track.latest = (track.events.at(-1) as RecordedEvent).timestamp;
		track.stale = false;
		track.finished = false;
		this.retitle();
	}

	/** Each window's frame named for people, by its place among the session's. */
	private retitle(): void {
		for (const track of this.tracks.values()) {
			if (!track.replayer) continue;
			track.replayer.iframe.title =
				this.tracks.size > 1
					? `The recorded page, window ${track.number} of ${this.tracks.size}`
					: "The recorded page";
		}
	}

	/** A window's Replayer made again, from its events in order. */
	private remake(track: Track): void {
		track.replayer?.destroy();
		track.replayer = null;
		this.make(track);
		if (track === this.current) {
			if (this.playing) this.playFrom(track, this.position);
			else this.pauseAt(track, this.position);
		}
	}

	private show(track: Track): void {
		const previous = this.current;
		if (previous && previous !== track) {
			previous.replayer?.pause();
			previous.frame.classList.add("inactive");
		}
		this.current = track;
		track.frame.classList.remove("inactive");
		if (this.playing) this.playFrom(track, this.position);
		else this.pauseAt(track, this.position);
		this.fit();
	}

	private offset(track: Track, at: number): number {
		const replayer = track.replayer as Replayer;
		return Math.max(0, at - replayer.getMetaData().startTime);
	}

	private playFrom(track: Track, at: number): void {
		if (!track.replayer) return;
		track.finished = false;
		track.replayer.play(this.offset(track, at));
	}

	private pauseAt(track: Track, at: number): void {
		if (!track.replayer) return;
		track.replayer.pause(this.offset(track, at));
	}

	/** The shown window scaled to the stage, whole, at its recorded size. */
	private fit(): void {
		const track = this.current;
		if (!track?.replayer) return;
		const { width, height } = track.size ?? DEFAULT_SIZE;
		this.stage.style.aspectRatio = `${width} / ${height}`;
		const scale = Math.min(this.stage.clientWidth / width, this.stage.clientHeight / height) || 1;
		const wrapper = track.replayer.wrapper;
		wrapper.style.transformOrigin = "0 0";
		wrapper.style.transform = `scale(${scale})`;
		track.frame.style.width = `${width * scale}px`;
		track.frame.style.height = `${height * scale}px`;
	}
}
