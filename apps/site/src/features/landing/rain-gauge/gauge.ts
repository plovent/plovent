/**
 * The rain gauge, live. Each event this page records falls into the
 * collector and waits there, as it waits in the client's queue. When the
 * client sends a batch, its drops drip into the tipping bucket, which tips
 * them down the pipe; the meter ticks once for each answer, and they stack up
 * in the glass. At the roll the flap opens and they drop into the bucket.
 *
 * Nothing moves unless `live` says so, and the counts are what the machine
 * holds right now, so the drawing never runs ahead of the model. Offscreen,
 * or under reduced motion, every move completes at once.
 */

import { live, ROLL_MS, type LiveEntry } from "../../../lib/live/live.ts";
import type { Stage } from "../../../lib/stage.ts";
import { DATA } from "./data.gen.ts";
import { iso, prism, scaleOf, turnedAboutY, type SolidPaths, type Vec3 } from "./geometry.ts";

export interface GaugeCounts {
	/** In the collector or further on: events this browser has recorded. */
	readonly recorded: number;
	/** Past the meter: events the nearest Cloudflare location answered. */
	readonly ok: number;
	/** In the glass, waiting for the roll. */
	readonly waiting: number;
	/** In the bucket. */
	readonly landed: number;
}

export const NO_COUNTS: GaugeCounts = { recorded: 0, ok: 0, waiting: 0, landed: 0 };

interface GaugeOptions {
	/** Called whenever a count changes. */
	readonly onCounts: (counts: GaugeCounts) => void;
	/** Called with the time to the next roll each time its text changes. */
	readonly onReadout: (text: string) => void;
	/** Says what a roll did, for a screen reader. */
	readonly onSay: (text: string) => void;
}

type Phase =
	| "fall" // rain, into the collector
	| "held" // in the collector until its batch is sent
	| "drip" // from the spout into the cup that is up
	| "cup" // in the cup, until it tips
	| "spill" // off the cup's lip into the tray
	| "drain" // across the tray into the drain
	| "pipe" // down the pipe to the meter
	| "onward" // from the meter to the glass
	| "sink" // down the glass onto the stack
	| "wait" // on the stack, until the roll
	| "release"; // through the flap into the bucket

type SlotName = "collector" | "cup0" | "cup1" | "tray" | "tube" | "bucket";

interface Drop {
	readonly id: number;
	readonly node: SVGGElement;
	phase: Phase;
	/** When the phase started and ends, in ms on the animation clock. */
	at: number;
	until: number;
	from: Vec3;
	to: Vec3;
	/** Which cup it is in, and its place there or on the stack. */
	cup: 0 | 1;
	place: number;
	/** The roll has taken it: it goes straight through the glass. */
	landed: boolean;
}

const P = DATA.projection;
const K = scaleOf(P);
const SVG_NS = "http://www.w3.org/2000/svg";
const R = DATA.drop;
const SIN_E = Math.sin((P.elevation * Math.PI) / 180);

/* Time is in ms and distance in world units, about a px each. */
const GRAVITY = 0.0009;
const FLOW = 0.26;
const DRIP_GAP = 110;
const TIP = 460;
const SPILL = 280;
const DRAIN = 240;
const METER_SPAN = 26;
const FLAP_OPEN = 260;
const FLAP_CLOSE = 420;
const RELEASE_GAP = 70;
const SPLASH = 520;
const PER_CUP = 4;
const LEVELS = 48;

const fallTime = (height: number) => Math.sqrt((2 * Math.max(height, 1)) / GRAVITY);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (t: number) => Math.min(1, Math.max(0, t));
const easeOut = (t: number) => 1 - (1 - t) ** 3;
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const jitter = (spread: number) => (Math.random() * 2 - 1) * spread;
/** The cup's tilt through a tip: it falls away under the water's weight and bounces off its stop. */
const tipCurve = (t: number) =>
	t < 0.78 ? (t / 0.78) ** 2 : 1 - 0.07 * Math.sin((Math.PI * (t - 0.78)) / 0.22);

const PIVOT = DATA.cup.pivot;
const COLLECTOR: Vec3 = [DATA.collector.at[0], DATA.collector.at[1], DATA.collector.rim];
const SPOUT: Vec3 = [DATA.collector.at[0], DATA.collector.at[1], DATA.collector.spout];
const DRAIN_AT: Vec3 = [DATA.tray.at[0], DATA.tray.at[1], DATA.tray.floor + R * 0.4];
const TUBE = { x: DATA.tube.at[0], y: DATA.tube.at[1], z0: DATA.tube.z[0], z1: DATA.tube.z[1] };
const TUBE_TOP: Vec3 = [TUBE.x, TUBE.y, TUBE.z1 - R - 1];
const CAPACITY = Math.floor((TUBE.z1 - TUBE.z0 - 2 * R) / DATA.tube.pitch) + 1;
const BUCKET = {
	x: DATA.bucket.at[0],
	y: DATA.bucket.at[1],
	z0: DATA.bucket.z[0],
	z1: DATA.bucket.z[1],
};

const cupFrame = (angle: number) => turnedAboutY(PIVOT, angle, 1);
const side = (cup: 0 | 1) => (cup === 0 ? -1 : 1);
const inFrame = (angle: number, u: number, v: number): Vec3 => {
	const F = cupFrame(angle);
	return [PIVOT[0] + F.u[0] * u + F.v[0] * v, PIVOT[1], PIVOT[2] + F.u[2] * u + F.v[2] * v];
};
/** A drop's place in a cup: two by two, along the cup from the divider and across it. */
const inCup = (cup: 0 | 1, index: number, angle: number): Vec3 => {
	const [u, y] = DATA.cup.slots[index % DATA.cup.slots.length] ?? [0, 0];
	const point = inFrame(angle, side(cup) * u, DATA.cup.floor + R + 0.1);
	return [point[0], PIVOT[1] + y, point[2]];
};
const VIEW: Vec3 = [
	Math.cos((P.azimuth * Math.PI) / 180) * Math.cos((P.elevation * Math.PI) / 180),
	Math.sin((P.azimuth * Math.PI) / 180) * Math.cos((P.elevation * Math.PI) / 180),
	SIN_E,
];
const depthOf = (p: Vec3) => p[0] * VIEW[0] + p[1] * VIEW[1] + p[2] * VIEW[2];
const lipOf = (cup: 0 | 1, angle: number) =>
	inFrame(angle, side(cup) * (DATA.cup.half + 0.6), DATA.cup.floor + R);
const trayFloor = (cup: 0 | 1): Vec3 => [
	PIVOT[0] + side(cup) * (DATA.cup.half + 3 + Math.random() * 3),
	jitter(DATA.tray.inner[1] - R - 2),
	DATA.tray.floor + R,
];
const stackAt = (index: number): Vec3 => [
	TUBE.x,
	TUBE.y,
	TUBE.z0 + R + 0.2 + Math.min(index, CAPACITY - 1) * DATA.tube.pitch,
];
const bucketRadius = (z: number) =>
	DATA.bucket.r[0] +
	((z - BUCKET.z0) / (BUCKET.z1 - BUCKET.z0)) * (DATA.bucket.r[1] - DATA.bucket.r[0]) -
	0.4;
const levelOf = (landed: number) =>
	lerp(BUCKET.z0 + 3, DATA.bucket.lip - 3, Math.min(landed, LEVELS) / LEVELS);

/** A horizontal circle as a closed path. */
const circle = (x: number, y: number, r: number, z: number) => {
	const points: string[] = [];
	for (let i = 0; i < 40; i++) {
		const a = (i / 40) * Math.PI * 2;
		const [sx, sy] = iso([x + r * Math.cos(a), y + r * Math.sin(a), z], P);
		points.push(`${i ? "L" : "M"}${sx.toFixed(1)} ${sy.toFixed(1)}`);
	}
	return `${points.join("")}Z`;
};

/** Writes a rebuilt solid into the path slots the build left for it. */
const paint = (group: Element | null, paths: SolidPaths) => {
	if (!group) return;
	const set = (key: string, d: string) =>
		group.querySelector(`[data-d="${key}"]`)?.setAttribute("d", d);
	set("fill", paths.fill);
	paths.shades.forEach((d, index) => set(`shade${index}`, d));
	set("top", paths.top);
	set("crease", paths.crease);
	set("outline", paths.outline);
};

export function mountGauge(
	svg: SVGSVGElement,
	{ onCounts, onReadout, onSay }: GaugeOptions,
): () => void {
	const slotOf = (name: SlotName) => svg.querySelector<SVGGElement>(`[data-slot="${name}"]`);
	const slots: Record<SlotName, SVGGElement | null> = {
		collector: slotOf("collector"),
		cup0: slotOf("cup0"),
		cup1: slotOf("cup1"),
		tray: slotOf("tray"),
		tube: slotOf("tube"),
		bucket: slotOf("bucket"),
	};
	const cupGroup = svg.querySelector('[data-part="cup"]');
	const flapGroup = svg.querySelector('[data-part="flap"]');
	const hand = svg.querySelector('[data-part="hand"]');
	const tell = svg.querySelector('[data-part="tell"]');
	const digits = svg.querySelector('[data-part="ok"]');
	const water = svg.querySelector('[data-part="water"]');

	const still = matchMedia("(prefers-reduced-motion: reduce)");
	let visible = false;
	const instant = () => still.matches || !visible;

	const drops = new Map<number, Drop>();
	const batches: number[][] = [];
	let counts: GaugeCounts = NO_COUNTS;
	const count = (change: Partial<GaugeCounts>) => {
		const next = { ...counts, ...change };
		if (
			next.recorded === counts.recorded &&
			next.ok === counts.ok &&
			next.waiting === counts.waiting &&
			next.landed === counts.landed
		)
			return;
		counts = next;
		onCounts(counts);
	};

	// The tipping bucket: which cup is up, its tilt, and the batch it is taking.
	let up: 0 | 1 = 0;
	let tilt: number = DATA.cup.tilt;
	let tip: { at: number; until: number; from: number; to: number; cup: 0 | 1 } | null = null;
	let tipAt = 0;
	let freeAt = 0;
	let filling = false;

	// The flap, the meter's tell-tale and the water each move to a target.
	let flap = 0;
	let flapMove: { at: number; until: number; from: number; to: number } | null = null;
	let tellAngle = 0;
	let tellTarget = 0;
	let level = levelOf(0);
	let levelTarget = level;
	const splashes: Array<{ node: SVGEllipseElement; at: number; point: Vec3 }> = [];

	/* ------------------------------------------------------------ drops */

	const makeNode = (stage: Stage) => {
		const g = document.createElementNS(SVG_NS, "g");
		g.setAttribute("class", "rg-drop");
		g.dataset.stage = stage;
		const body = document.createElementNS(SVG_NS, "circle");
		body.setAttribute("r", (R * K).toFixed(2));
		const shine = document.createElementNS(SVG_NS, "circle");
		shine.setAttribute("class", "rg-drop-shine");
		shine.setAttribute("cx", (-R * K * 0.32).toFixed(2));
		shine.setAttribute("cy", (-R * K * 0.32).toFixed(2));
		shine.setAttribute("r", (R * K * 0.3).toFixed(2));
		g.append(body, shine);
		return g;
	};

	const create = (id: number, stage: Stage, phase: Phase): Drop => {
		const drop: Drop = {
			id,
			node: makeNode(stage),
			phase,
			at: 0,
			until: 0,
			from: COLLECTOR,
			to: COLLECTOR,
			cup: 0,
			place: 0,
			landed: false,
		};
		drops.set(id, drop);
		return drop;
	};

	const show = (drop: Drop, name: SlotName | null) => {
		const parent = name ? slots[name] : null;
		if (!parent) drop.node.remove();
		else if (drop.node.parentNode !== parent) parent.append(drop.node);
	};

	const place = (drop: Drop, point: Vec3, fade = 1) => {
		drop.node.dataset.depth = depthOf(point).toFixed(2);
		const [x, y] = iso(point, P);
		const scale = fade < 1 ? ` scale(${fade.toFixed(2)})` : "";
		drop.node.setAttribute("transform", `translate(${x.toFixed(1)} ${y.toFixed(1)})${scale}`);
		drop.node.style.opacity = fade < 1 ? fade.toFixed(2) : "";
	};

	const begin = (drop: Drop, phase: Phase, at: number, duration: number, from: Vec3, to: Vec3) => {
		drop.phase = phase;
		drop.at = at;
		drop.until = at + duration;
		drop.from = from;
		drop.to = to;
	};

	/** Drops in the glass; `stacked` leaves out those the roll has already taken. */
	const inGlass = () => [...drops.values()].filter((d) => d.phase === "sink" || d.phase === "wait");
	const stacked = () => inGlass().filter((d) => !d.landed);

	/* ------------------------------------------------------- the phases */

	const release = (drop: Drop, at: number, from: Vec3) => {
		openFlap(at);
		const to: Vec3 = [BUCKET.x + jitter(5), BUCKET.y - 6 + jitter(4), levelTarget];
		begin(drop, "release", at, fallTime(from[2] - to[2]), from, to);
	};

	const land = (drop: Drop, at: number) => {
		drops.delete(drop.id);
		drop.node.remove();
		if (!instant()) {
			const node = document.createElementNS(SVG_NS, "ellipse");
			node.setAttribute("class", "rg-splash");
			slots.bucket?.append(node);
			splashes.push({ node, at, point: drop.to });
		}
		levelTarget = levelOf(counts.landed + 1);
		count({ landed: counts.landed + 1 });
	};

	/** A drop's phase has ended at `drop.until`: the next one starts from there. */
	const advance = (drop: Drop) => {
		const t = drop.until;
		switch (drop.phase) {
			case "fall":
				drop.phase = "held";
				count({ recorded: counts.recorded + 1 });
				return;
			case "drip":
				drop.phase = "cup";
				return;
			case "spill":
				begin(drop, "drain", t, DRAIN, drop.to, DRAIN_AT);
				return;
			case "drain":
				begin(drop, "pipe", t, (DATA.pipes[0] ?? 0) / FLOW, DRAIN_AT, DRAIN_AT);
				return;
			case "pipe":
				// Through the meter: the nearest Cloudflare location answered it.
				drop.node.dataset.stage = "sent";
				tellTarget += 36;
				count({ ok: counts.ok + 1 });
				begin(drop, "onward", t, (METER_SPAN + (DATA.pipes[1] ?? 0)) / FLOW, DRAIN_AT, DRAIN_AT);
				return;
			case "onward": {
				if (drop.landed) {
					release(drop, t, TUBE_TOP);
					return;
				}
				drop.place = stacked().length;
				const to = stackAt(drop.place);
				begin(drop, "sink", t, fallTime(TUBE_TOP[2] - to[2]), TUBE_TOP, to);
				return;
			}
			case "sink":
				drop.phase = "wait";
				return;
			case "wait":
				// Only a landed drop's wait ends: its turn through the flap.
				release(drop, t, drop.to);
				return;
			case "release":
				drop.node.dataset.stage = "landed";
				land(drop, t);
				return;
			case "held":
			case "cup":
				return;
		}
	};

	const resting = (drop: Drop) =>
		drop.phase === "held" || drop.phase === "cup" || (drop.phase === "wait" && !drop.landed);

	const openFlap = (at: number) => {
		if ((flapMove ? flapMove.to : flap) === DATA.flap.open) return;
		flapMove = { at, until: at + FLAP_OPEN, from: flap, to: DATA.flap.open };
	};

	/* ------------------------------------------- batches and the bucket */

	/** Drips the next batch into the cup that is up once its drops are in, and tips it when they are. */
	const runCup = (now: number) => {
		if (tip) {
			const t = clamp01((now - tip.at) / (tip.until - tip.at));
			tilt = lerp(tip.from, tip.to, tipCurve(t));
			// Past level the water runs off the lip, the outermost drop first.
			for (const drop of drops.values()) {
				if (drop.phase !== "cup" || drop.cup !== tip.cup) continue;
				if (t < 0.42 + (PER_CUP - 1 - drop.place) * 0.05) continue;
				show(drop, "tray");
				begin(drop, "spill", now, SPILL, lipOf(tip.cup, tilt), trayFloor(tip.cup));
			}
			if (t < 1) return;
			tilt = tip.to;
			up = up === 0 ? 1 : 0;
			tip = null;
			filling = false;
			freeAt = now + 80;
			return;
		}
		if (filling) {
			if (now >= tipAt) tip = { at: now, until: now + TIP, from: tilt, to: -tilt, cup: up };
			return;
		}
		const batch = batches[0];
		if (!batch || now < freeAt) return;
		if (!batch.every((id) => (drops.get(id)?.phase ?? "held") === "held")) return;
		batches.shift();
		const ids = batch.slice(0, PER_CUP);
		if (batch.length > PER_CUP) batches.unshift(batch.slice(PER_CUP));
		let last = now;
		ids.forEach((id, index) => {
			const drop = drops.get(id) ?? create(id, "recorded", "held");
			const to = inCup(up, index, tilt);
			drop.cup = up;
			drop.place = index;
			begin(drop, "drip", now + index * DRIP_GAP, fallTime(SPOUT[2] - to[2]), SPOUT, to);
			last = drop.until;
		});
		filling = true;
		tipAt = last + 160;
	};

	/** The same story with no time in it: what is in flight arrives now. */
	const settle = () => {
		const now = performance.now();
		for (const batch of batches.splice(0)) {
			for (const id of batch) {
				const drop = drops.get(id) ?? create(id, "recorded", "held");
				if (drop.phase === "fall") advance(drop);
				if (drop.phase === "held") begin(drop, "spill", now, 0, DRAIN_AT, DRAIN_AT);
			}
			up = up === 0 ? 1 : 0;
		}
		if (tip || filling) {
			for (const drop of drops.values())
				if (drop.phase === "cup" || drop.phase === "drip")
					begin(drop, "spill", now, 0, DRAIN_AT, DRAIN_AT);
			up = up === 0 ? 1 : 0;
			tip = null;
			filling = false;
		}
		tilt = up === 0 ? DATA.cup.tilt : -DATA.cup.tilt;
		for (const drop of drops.values()) {
			for (let guard = 0; guard < 12 && drops.has(drop.id) && !resting(drop); guard++) {
				drop.until = Math.min(drop.until, now);
				advance(drop);
			}
		}
		// Settled drops sit on the stack, packed from the bottom.
		stacked()
			.sort((a, b) => a.place - b.place)
			.forEach((drop, index) => {
				drop.place = index;
				drop.phase = "wait";
				drop.to = stackAt(index);
			});
		flap = 0;
		flapMove = null;
		tellAngle = tellTarget;
		level = levelTarget;
		for (const s of splashes.splice(0)) s.node.remove();
	};

	/* ----------------------------------------------------------- the roll */

	const roll = (landed: readonly LiveEntry[], now: number) => {
		const ids = new Set(landed.map((entry) => entry.id));
		const going: Drop[] = [];
		for (const drop of drops.values()) {
			if (!ids.has(drop.id)) continue;
			if (drop.phase === "wait" || drop.phase === "sink") going.push(drop);
			drop.landed = true;
		}
		// Bottom first, a beat apart: each waits on the stack for its turn.
		going
			.sort((a, b) => a.place - b.place)
			.forEach((drop, index) => {
				drop.phase = "wait";
				drop.from = drop.to;
				drop.at = now;
				drop.until = now + 140 + index * RELEASE_GAP;
			});
		if (going.length) openFlap(now);
		if (ids.size)
			onSay(`Rolled: ${ids.size} ${ids.size === 1 ? "event lands" : "events land"} in your table.`);
	};

	/* ---------------------------------------------------------- the frame */

	const update = (now: number) => {
		if (instant()) settle();
		else {
			runCup(now);
			for (const drop of drops.values()) {
				for (
					let guard = 0;
					guard < 8 && drops.has(drop.id) && !resting(drop) && now >= drop.until;
					guard++
				)
					advance(drop);
			}
		}
		count({ waiting: inGlass().length });
	};

	let readout = "";
	let drawnTilt = Number.NaN;
	let drawnFlap = Number.NaN;
	let drawnLevel = Number.NaN;
	let drawnTell = Number.NaN;
	let drawnOk = -1;

	const draw = (now: number) => {
		const quick = instant();
		for (const drop of drops.values()) {
			const t = clamp01((now - drop.at) / Math.max(1, drop.until - drop.at));
			const fallen = (from: number, to: number) => lerp(from, to, t * t);
			switch (drop.phase) {
				case "fall":
					show(drop, "collector");
					place(
						drop,
						[drop.from[0], drop.from[1], fallen(drop.from[2], drop.to[2])],
						t > 0.85 ? 1 - (t - 0.85) / 0.15 : 1,
					);
					break;
				case "drip":
					show(drop, now < drop.at ? null : drop.cup === 0 ? "cup0" : "cup1");
					place(drop, [drop.to[0], drop.to[1], fallen(drop.from[2], drop.to[2])]);
					break;
				case "cup":
					show(drop, drop.cup === 0 ? "cup0" : "cup1");
					place(drop, inCup(drop.cup, drop.place, tilt));
					break;
				case "spill":
					show(drop, "tray");
					place(drop, [
						lerp(drop.from[0], drop.to[0], t),
						lerp(drop.from[1], drop.to[1], t),
						fallen(drop.from[2], drop.to[2]),
					]);
					break;
				case "drain": {
					const e = easeInOut(t);
					show(drop, "tray");
					place(
						drop,
						[lerp(drop.from[0], drop.to[0], e), lerp(drop.from[1], drop.to[1], e), drop.to[2]],
						1 - t,
					);
					break;
				}
				case "sink":
					show(drop, "tube");
					place(drop, [drop.to[0], drop.to[1], fallen(drop.from[2], drop.to[2])]);
					break;
				case "wait":
					show(drop, drop.place < CAPACITY ? "tube" : null);
					place(drop, drop.to);
					break;
				case "release": {
					const z = fallen(drop.from[2], drop.to[2]);
					// Inside the glass, hidden in the cap, then in the open over the bucket.
					show(drop, z > TUBE.z0 ? "tube" : z > DATA.tube.outlet ? null : "bucket");
					const s = clamp01((DATA.tube.outlet - z) / Math.max(1, DATA.tube.outlet - drop.to[2]));
					place(drop, [lerp(drop.from[0], drop.to[0], s), lerp(drop.from[1], drop.to[1], s), z]);
					break;
				}
				case "held":
				case "pipe":
				case "onward":
					show(drop, null);
					break;
			}
		}

		// Drops that overlap are drawn far to near, as everything else is.
		for (const group of Object.values(slots)) {
			if (!group || group.childElementCount < 2) continue;
			const nodes = [...group.children] as SVGElement[];
			const depth = (node: SVGElement) => Number(node.dataset.depth ?? 0);
			if (nodes.every((node, i) => i === 0 || depth(nodes[i - 1] as SVGElement) <= depth(node)))
				continue;
			for (const node of nodes.sort((a, b) => depth(a) - depth(b))) group.append(node);
		}

		// The tipping bucket is rebuilt only while it turns.
		if (cupGroup && drawnTilt !== tilt) {
			drawnTilt = tilt;
			const F = cupFrame(tilt);
			for (const { name, polygon, s } of DATA.cup.parts)
				paint(cupGroup.querySelector(`[data-solid="${name}"]`), prism(F, polygon, s[0], s[1], P));
		}

		// The flap opens at the roll and closes once nothing is falling through it.
		if (flapMove) {
			const t = quick ? 1 : clamp01((now - flapMove.at) / (flapMove.until - flapMove.at));
			flap = lerp(
				flapMove.from,
				flapMove.to,
				flapMove.to > flapMove.from ? easeOut(t) : easeInOut(t),
			);
			if (t >= 1) flapMove = null;
		} else if (flap > 0 && ![...drops.values()].some((d) => d.landed)) {
			flapMove = { at: now + 220, until: now + 220 + FLAP_CLOSE, from: flap, to: 0 };
		}
		if (flapGroup && drawnFlap !== flap) {
			drawnFlap = flap;
			const F = turnedAboutY(DATA.flap.hinge, flap, -1);
			for (const { name, polygon, s } of DATA.flap.parts)
				paint(flapGroup.querySelector(`[data-solid="${name}"]`), prism(F, polygon, s[0], s[1], P));
		}

		// The meter: a tenth of a turn of the tell-tale for each answer, and its count.
		tellAngle = quick ? tellTarget : tellAngle + (tellTarget - tellAngle) * 0.18;
		if (Math.abs(tellTarget - tellAngle) < 0.05) tellAngle = tellTarget;
		if (drawnTell !== tellAngle) {
			drawnTell = tellAngle;
			tell?.setAttribute("transform", `rotate(${tellAngle.toFixed(1)})`);
		}
		if (digits && drawnOk !== counts.ok) {
			drawnOk = counts.ok;
			digits.textContent = String(counts.ok % 10_000).padStart(4, "0");
		}

		// The water rises a step for each drop that lands.
		level = quick ? levelTarget : level + (levelTarget - level) * 0.12;
		if (Math.abs(levelTarget - level) < 0.01) level = levelTarget;
		if (water && drawnLevel !== level) {
			drawnLevel = level;
			water.setAttribute("d", circle(BUCKET.x, BUCKET.y, bucketRadius(level), level));
		}
		for (let i = splashes.length - 1; i >= 0; i--) {
			const splash = splashes[i];
			if (!splash) continue;
			const t = clamp01((now - splash.at) / SPLASH);
			const r = lerp(1.2, 7, easeOut(t)) * K;
			const [x, y] = iso(splash.point, P);
			splash.node.setAttribute("cx", x.toFixed(1));
			splash.node.setAttribute("cy", y.toFixed(1));
			splash.node.setAttribute("rx", r.toFixed(1));
			splash.node.setAttribute("ry", (r * SIN_E).toFixed(1));
			splash.node.style.opacity = (1 - t).toFixed(2);
			if (t >= 1) {
				splash.node.remove();
				splashes.splice(i, 1);
			}
		}

		// The clock turns once a roll, read from the model's own next roll.
		const { nextRollAt } = live.getSnapshot();
		const left = nextRollAt ? Math.max(0, nextRollAt - Date.now()) : ROLL_MS;
		hand?.setAttribute("transform", `rotate(${((1 - left / ROLL_MS) * 360).toFixed(1)})`);
		const text = `next roll 0:${String(Math.ceil(left / 1000)).padStart(2, "0")}`;
		if (text !== readout) {
			readout = text;
			onReadout(text);
		}
	};

	/* ---------------------------------------------------- live and the loop */

	// What has happened already: a visitor back on this page finds things where the model has them.
	for (const entry of live.getSnapshot().entries) {
		counts = { ...counts, recorded: counts.recorded + 1 };
		if (entry.stage === "recorded") {
			create(entry.id, "recorded", "held");
			continue;
		}
		counts = { ...counts, ok: counts.ok + 1 };
		if (entry.stage === "landed") {
			counts = { ...counts, landed: counts.landed + 1 };
			continue;
		}
		const drop = create(entry.id, "sent", "wait");
		drop.place = stacked().length - 1;
		drop.to = stackAt(drop.place);
	}
	counts = { ...counts, waiting: stacked().length };
	level = levelTarget = levelOf(counts.landed);
	tellAngle = tellTarget = counts.ok * 36;
	onCounts(counts);

	let frame = 0;
	const tick = (now: number) => {
		update(now);
		draw(now);
		frame = visible ? requestAnimationFrame(tick) : 0;
	};
	const kick = () => {
		if (visible) {
			if (!frame) frame = requestAnimationFrame(tick);
			return;
		}
		const now = performance.now();
		update(now);
		draw(now);
	};

	const offRecorded = live.on("recorded", (entry) => {
		const drop = create(entry.id, "recorded", "fall");
		const from: Vec3 = [COLLECTOR[0] + jitter(7), COLLECTOR[1] + jitter(7), COLLECTOR[2] + 46];
		begin(drop, "fall", performance.now(), fallTime(56), from, [
			from[0],
			from[1],
			COLLECTOR[2] - 10,
		]);
		kick();
	});
	const offSent = live.on("sent", ({ entries }) => {
		batches.push(entries.map((entry) => entry.id));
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
		},
		{ rootMargin: "120px 0px" },
	);
	observer.observe(svg);
	draw(performance.now());

	return () => {
		cancelAnimationFrame(frame);
		frame = 0;
		observer.disconnect();
		offRecorded();
		offSent();
		offRoll();
		for (const drop of drops.values()) drop.node.remove();
		for (const splash of splashes) splash.node.remove();
	};
}
