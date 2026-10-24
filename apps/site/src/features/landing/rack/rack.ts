/**
 * The rack, live. Each event this page records is a line on the device's
 * terminal: a laptop, or a phone on a touch screen. When the client sends a
 * batch, it leaves the device over the air, a pulse of light to the rack's
 * antennas, and the edge server's ACK light blinks once for each answer; a
 * second pulse takes the batch down the patch cable into the queue's LED bar.
 * At the roll the bar drains down to the storage shelf, a light per event.
 * Then your agent, the box on the desk, reads what landed down its own cable,
 * its ring of lights turning while it works, and when what it read calls for
 * one, sends a change back over the air to the site on the device, where it
 * shows as a line of its own and the page itself changes (../tweaks.ts).
 *
 * Nothing moves unless `live` says so, and every display reads what the
 * rack holds right now. Offscreen, or under reduced motion, it all arrives at
 * once. Frames run only while something is moving; the roll timer ticks once a
 * second, and only while it can be seen.
 */

import { live, ROLL_MS, type LiveEntry } from "../../../lib/live/live.ts";
import type { Stage } from "../../../lib/stage.ts";
import { drawAgent, makeChange, nextChange, THINK_MS } from "../tweaks.ts";
import { DATA, HEIGHT, WIDTH } from "./data.gen.ts";

export interface RackCounts {
	/** On the laptop's terminal: events this browser has recorded. */
	readonly recorded: number;
	/** Answered `ok` by the edge server. */
	readonly ok: number;
	/** On the queue's LED bar, waiting for the roll. */
	readonly waiting: number;
	/** On the storage shelf. */
	readonly landed: number;
	/** Sent to the site by your agent. */
	readonly changes: number;
}

const NO_COUNTS: RackCounts = { recorded: 0, ok: 0, waiting: 0, landed: 0, changes: 0 };

interface RackOptions {
	/** Called whenever a count changes. */
	readonly onCounts: (counts: RackCounts) => void;
	/** Says what a roll did, for a screen reader. */
	readonly onSay: (text: string) => void;
}

/** A mounted rack. */
export interface Rack {
	/** Over the device's screen, in the page's pixels: where a tapped event's label shows. */
	readonly display: () => { readonly x: number; readonly y: number };
	readonly stop: () => void;
}

type Flat = readonly [number, number];
/** What a pulse of light carries: events at a stage, or a change from your agent. */
type Light = Stage | "change";
type Line = readonly Flat[];

/** Where an event is in the rack, in the order it passes through. */
const PLACES = ["laptop", "cable", "edge", "patch", "queue", "drain", "shelf"] as const;
type Place = (typeof PLACES)[number];

interface Tracked {
	readonly id: number;
	readonly event: string;
	place: Place;
	/** The roll has taken it: once it reaches the queue it goes straight on down. */
	rolled: boolean;
}

const SVG_NS = "http://www.w3.org/2000/svg";
/** The device that stands for this browser: a phone where the screen is touched, a laptop elsewhere. */
const deviceOf = (): "laptop" | "phone" =>
	matchMedia("(hover: none) and (pointer: coarse)").matches ? "phone" : "laptop";
/* Speeds in viewBox units a ms, beats in ms. */
const LIGHT_SPEED = 0.42;
const BLINK = 110;
const STEP = 70;
const RIPPLE = 620;
/** How fast your agent's ring turns while it works on what it read (THINK_MS). */
const TURN = 80;

const lengthOf = (line: Line) => {
	let total = 0;
	for (let i = 1; i < line.length; i++) {
		const [ax, ay] = line[i - 1] as Flat;
		const [bx, by] = line[i] as Flat;
		total += Math.hypot(bx - ax, by - ay);
	}
	return total;
};

/** The point a fraction `t` along a line. */
const along = (line: Line, t: number): Flat => {
	let left = lengthOf(line) * Math.min(1, Math.max(0, t));
	for (let i = 1; i < line.length; i++) {
		const [ax, ay] = line[i - 1] as Flat;
		const [bx, by] = line[i] as Flat;
		const step = Math.hypot(bx - ax, by - ay);
		if (left <= step) {
			const s = step ? left / step : 0;
			return [ax + (bx - ax) * s, ay + (by - ay) * s];
		}
		left -= step;
	}
	return line[line.length - 1] ?? [0, 0];
};

const pad = (value: number) => String(value % 10_000).padStart(4, "0");

export function mountRack(svg: SVGSVGElement, { onCounts, onSay }: RackOptions): Rack {
	const device = deviceOf();
	const air = DATA.routes.air[device];
	const chars = DATA.chars[device];
	const lines = [
		...svg.querySelectorAll<SVGGElement>(`[data-device="${device}"] [data-part="log"] [data-line]`),
	];
	const ack = svg.querySelector('[data-part="ack"]');
	const okText = svg.querySelector('[data-part="ok"]');
	const segments = [...svg.querySelectorAll("[data-seg]")];
	const timer = svg.querySelector('[data-part="timer"]');
	const cells = [...svg.querySelectorAll("[data-cell]")];
	const landedText = svg.querySelector('[data-part="landed"]');
	const ring = [...svg.querySelectorAll("[data-ring]")];
	const changesText = svg.querySelector('[data-part="changes"]');
	const change = DATA.routes.change[device];
	const lights = svg.querySelector('[data-slot="pulse"]');

	const still = matchMedia("(prefers-reduced-motion: reduce)");
	let visible = false;
	const instant = () => still.matches || !visible;

	const tracked = new Map<number, Tracked>();
	/** The terminal's lines, oldest first: an event by its id, or a change your agent sent. */
	const log: Array<number | string> = [];
	let changes = 0;
	let counts: RackCounts = NO_COUNTS;

	/** Counts are read off where events are, so the key and the displays always agree. */
	const recount = () => {
		let ok = 0;
		let waiting = 0;
		let landed = 0;
		for (const item of tracked.values()) {
			if (
				item.place === "edge" ||
				item.place === "patch" ||
				item.place === "queue" ||
				item.place === "drain" ||
				item.place === "shelf"
			)
				ok++;
			if (item.place === "queue") waiting++;
			if (item.place === "shelf") landed++;
		}
		const next = { recorded: tracked.size, ok, waiting, landed, changes };
		const changed =
			next.recorded !== counts.recorded ||
			next.ok !== counts.ok ||
			next.waiting !== counts.waiting ||
			next.landed !== counts.landed ||
			next.changes !== counts.changes;
		counts = next;
		if (changed) onCounts(counts);
		paint();
	};

	const stageOf = (item: Tracked): Stage =>
		item.place === "laptop" || item.place === "cable"
			? "recorded"
			: item.place === "shelf"
				? "landed"
				: "sent";

	/** The displays: the terminal's last lines, the edge's count, the bar, the shelf, the agent's count. */
	const paint = () => {
		const recent = log.slice(-lines.length);
		lines.forEach((line, index) => {
			const entry = recent[index];
			const item = typeof entry === "number" ? tracked.get(entry) : undefined;
			line.dataset.stage = typeof entry === "string" ? "change" : item ? stageOf(item) : "";
			const text = line.querySelector("text");
			const said = typeof entry === "string" ? entry : (item?.event ?? "");
			const name = said.length > chars ? `${said.slice(0, chars - 1)}…` : said;
			if (text && text.textContent !== name) text.textContent = name;
		});
		if (okText) okText.textContent = pad(counts.ok);
		if (landedText) landedText.textContent = pad(counts.landed);
		if (changesText) changesText.textContent = pad(counts.changes);
		segments.forEach((segment, index) =>
			segment.toggleAttribute("data-on", index < counts.waiting),
		);
		cells.forEach((cell, index) => cell.toggleAttribute("data-on", index < counts.landed));
	};

	/* ------------------------------------------------- what happens when */

	/** Things to do later, on the animation clock: run in time order, all at once when instant. */
	const later: Array<{ at: number; run: (now: number) => void }> = [];
	const after = (now: number, wait: number, run: (now: number) => void) => {
		if (instant()) run(now);
		else later.push({ at: now + wait, run });
	};

	/** A pulse of light along a cable, and what happens when it arrives. */
	const pulses: Array<{
		node: SVGCircleElement;
		line: Line;
		at: number;
		until: number;
		onArrive: (now: number) => void;
	}> = [];
	const pulse = (now: number, line: Line, stage: Light, onArrive: (now: number) => void) => {
		if (instant() || !lights) {
			onArrive(now);
			return;
		}
		const node = document.createElementNS(SVG_NS, "circle");
		node.setAttribute("class", "dw-pulse");
		node.setAttribute("r", "2.6");
		node.dataset.stage = stage;
		lights.append(node);
		pulses.push({ node, line, at: now, until: now + lengthOf(line) / LIGHT_SPEED, onArrive });
	};

	/** Rings spreading from a radio as something leaves it over the air: a batch from the device, a change from your agent. */
	const ripples: Array<{ node: SVGCircleElement; at: number }> = [];
	const ripple = (now: number, [x, y]: Flat, light: Light) => {
		if (instant() || !lights) return;
		for (const delay of [0, 160]) {
			const node = document.createElementNS(SVG_NS, "circle");
			node.setAttribute("class", "dw-ripple");
			node.dataset.stage = light;
			node.setAttribute("cx", x.toFixed(1));
			node.setAttribute("cy", y.toFixed(1));
			node.setAttribute("r", "0");
			lights.append(node);
			ripples.push({ node, at: now + delay });
		}
	};

	let blinkUntil = 0;
	const blink = (now: number) => {
		if (instant()) return;
		blinkUntil = now + BLINK * 0.6;
		ack?.setAttribute("data-on", "");
	};

	/** Events only ever move on: a late step for one that has already gone further changes nothing. */
	const move = (ids: readonly number[], place: Place) => {
		for (const id of ids) {
			const item = tracked.get(id);
			if (item && PLACES.indexOf(place) > PLACES.indexOf(item.place)) item.place = place;
		}
		recount();
	};

	/** A batch the client sent: over the air, one answer at a time at the edge, then down to the queue. */
	const send = (ids: readonly number[], now: number) => {
		move(ids, "cable");
		ripple(now, air[0] ?? [0, 0], "recorded");
		pulse(now, air, "recorded", (arrived) => {
			ids.forEach((id, index) =>
				after(arrived, index * BLINK, (t) => {
					blink(t);
					move([id], "edge");
				}),
			);
			after(arrived, ids.length * BLINK, (t) => {
				move(ids, "patch");
				pulse(t, DATA.routes.edge, "sent", (there) => {
					const rolled = ids.filter((id) => tracked.get(id)?.rolled);
					ids
						.filter((id) => !tracked.get(id)?.rolled)
						.forEach((id, index) => after(there, index * STEP, () => move([id], "queue")));
					// The roll came while these were on their way: they go straight on down.
					if (rolled.length) after(there, 0, (t2) => drain(rolled, t2));
				});
			});
		});
	};

	/** Down from the queue to the shelf: the bar empties from the top, then the light runs down, then the shelf lights in turn. */
	const drain = (ids: readonly number[], now: number) => {
		[...ids].reverse().forEach((id, index) => after(now, index * STEP, () => move([id], "drain")));
		after(now, ids.length * STEP, (emptied) =>
			pulse(emptied, DATA.routes.stream, "landed", (arrived) => {
				ids.forEach((id, index) => after(arrived, index * STEP, () => move([id], "shelf")));
				after(arrived, ids.length * STEP, (t) => think(t));
			}),
		);
	};

	/** Your agent's ring turns while it works, from `thinking` until `thoughtUntil`. */
	let thinking = 0;
	let thoughtUntil = 0;
	/**
	 * Your agent reads what landed down its cable and works on it. When what it
	 * has read calls for a change, it sends it over the air, and the page changes
	 * as it reaches the device.
	 */
	const think = (now: number) =>
		pulse(now, DATA.routes.feedback, "landed", (arrived) => {
			if (!instant()) {
				if (arrived >= thoughtUntil) thinking = arrived;
				thoughtUntil = Math.max(thoughtUntil, arrived + THINK_MS);
			}
			after(arrived, THINK_MS, (t) => {
				const next = nextChange();
				if (!next) return;
				ripple(t, change[0] ?? [0, 0], "change");
				pulse(t, change, "change", () => {
					changes++;
					log.push(next.short);
					recount();
					// The page says the change itself, and why (TweakStatus).
					makeChange(next);
				});
			});
		});

	const roll = (landed: readonly LiveEntry[], now: number) => {
		const ready: number[] = [];
		for (const entry of landed) {
			const item = tracked.get(entry.id);
			if (!item) continue;
			if (item.place === "queue") ready.push(item.id);
			else item.rolled = true;
		}
		if (ready.length) drain(ready, now);
		if (landed.length)
			onSay(
				`Rolled: ${landed.length} ${landed.length === 1 ? "event lands" : "events land"} in your table.`,
			);
	};

	/* ----------------------------------------------------------- the frame */

	const tick = (now: number) => {
		later.sort((a, b) => a.at - b.at);
		while (later[0] && (instant() || later[0].at <= now)) {
			const next = later.shift();
			next?.run(now);
		}
		for (let i = pulses.length - 1; i >= 0; i--) {
			const light = pulses[i];
			if (!light) continue;
			const t = (now - light.at) / (light.until - light.at);
			const [x, y] = along(light.line, t);
			light.node.setAttribute("cx", x.toFixed(1));
			light.node.setAttribute("cy", y.toFixed(1));
			if (t >= 1 || instant()) {
				light.node.remove();
				pulses.splice(i, 1);
				light.onArrive(now);
			}
		}
		for (let i = ripples.length - 1; i >= 0; i--) {
			const ring = ripples[i];
			if (!ring) continue;
			const t = (now - ring.at) / RIPPLE;
			if (t >= 1 || instant()) {
				ring.node.remove();
				ripples.splice(i, 1);
				continue;
			}
			if (t < 0) continue;
			ring.node.setAttribute("r", (2 + 16 * (1 - (1 - t) ** 3)).toFixed(1));
			ring.node.style.opacity = (1 - t).toFixed(2);
		}
		if (blinkUntil && (now >= blinkUntil || instant())) {
			blinkUntil = 0;
			ack?.removeAttribute("data-on");
		}
		// The ring: one light runs round it with a short tail, until the work is done.
		const working = thoughtUntil > now && !instant();
		if (!working) thoughtUntil = 0;
		const head = Math.floor((now - thinking) / TURN);
		ring.forEach((light, index) => {
			const behind = (head - index + ring.length * 4) % ring.length;
			light.toggleAttribute("data-on", working && behind === 0);
			light.toggleAttribute("data-trail", working && behind > 0 && behind < 4);
		});
	};
	const moving = () =>
		later.length > 0 ||
		pulses.length > 0 ||
		ripples.length > 0 ||
		blinkUntil > 0 ||
		thoughtUntil > 0;

	/** The queue's timer counts down to the model's own next roll, changing on the second. */
	let clock = 0;
	const keepTime = () => {
		clearTimeout(clock);
		const { nextRollAt } = live.getSnapshot();
		const left = nextRollAt ? Math.max(0, nextRollAt - Date.now()) : ROLL_MS;
		const text = `0:${String(Math.ceil(left / 1000)).padStart(2, "0")}`;
		if (timer && timer.textContent !== text) timer.textContent = text;
		clock = visible ? window.setTimeout(keepTime, (left % 1000 || 1000) + 4) : 0;
	};

	/* ------------------------------------------------- live and the loop */

	// What has happened already: a visitor back on this page finds things where the model has them.
	for (const entry of live.getSnapshot().entries) {
		tracked.set(entry.id, {
			id: entry.id,
			event: entry.event,
			place: entry.stage === "recorded" ? "laptop" : entry.stage === "sent" ? "queue" : "shelf",
			rolled: false,
		});
		log.push(entry.id);
	}
	recount();
	onCounts(counts);

	let frame = 0;
	const loop = (now: number) => {
		tick(now);
		frame = visible && moving() ? requestAnimationFrame(loop) : 0;
	};
	const kick = () => {
		if (!visible) tick(performance.now());
		else if (!frame && moving()) frame = requestAnimationFrame(loop);
	};

	const offRecorded = live.on("recorded", (entry) => {
		tracked.set(entry.id, { id: entry.id, event: entry.event, place: "laptop", rolled: false });
		log.push(entry.id);
		recount();
		kick();
	});
	const offSent = live.on("sent", ({ entries }) => {
		send(
			entries.map((entry) => entry.id).filter((id) => tracked.has(id)),
			performance.now(),
		);
		kick();
	});
	const offRoll = live.on("roll", ({ landed }) => {
		roll(landed, performance.now());
		kick();
	});
	const observer = new IntersectionObserver(
		(entries) => {
			visible = entries[entries.length - 1]?.isIntersecting ?? false;
			kick();
			keepTime();
		},
		{ rootMargin: "120px 0px" },
	);
	observer.observe(svg);
	// While it is mounted, the rack runs your agent, and the page leaves it the rolls.
	const release = drawAgent();
	tick(performance.now());
	keepTime();

	return {
		display: () => {
			const box = svg.getBoundingClientRect();
			const [x, y] = DATA.display[device];
			return { x: box.left + (x / WIDTH) * box.width, y: box.top + (y / HEIGHT) * box.height };
		},
		stop: () => {
			cancelAnimationFrame(frame);
			frame = 0;
			clearTimeout(clock);
			observer.disconnect();
			offRecorded();
			offSent();
			offRoll();
			release();
			for (const light of pulses) light.node.remove();
			for (const ring of ripples) ring.node.remove();
		},
	};
}
