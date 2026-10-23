/**
 * The hero's rack, drawn with Anatomy's kit (scripts/anatomy): writes
 * src/features/landing/rack/art.gen.ts, the static drawing, and data.gen.ts,
 * what the live code needs to light it. Re-run it rather than editing them.
 *
 *   node scripts/rack.mjs                  write the drawing
 *   node scripts/rack.mjs --audit          and prove its geometry
 *   node scripts/rack.mjs --preview <dir>  and write standalone pages to check it in
 *
 * The machine is the pipeline. A laptop, or a phone on a touch screen, is
 * this browser: it logs each event it records. A batch leaves it over the air
 * as one pulse of light, one Capture V1 request, to the antennas on a ten-unit
 * desktop rack, whose edge server's ACK light blinks once per `ok`. A patch
 * cable takes the batch down to the queue, the Pipelines stream: its LED bar
 * holds what waits, and its timer counts down to the roll, every five minutes
 * and every 5 s here. At the roll the bar drains down a second patch cable
 * into the storage shelf, the Iceberg table in your R2, a light per event.
 * A third patch cable runs from the shelf to your agent, a small box on the
 * desk: it reads what landed, its ring of lights turning while it works, and
 * sends a change back over the air to the site on the device's screen.
 *
 * The scene is built twice, with each device, and each is audited; the drawing
 * holds both, and the page shows the one that fits the visitor's screen.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as A from "./anatomy/audit.mjs";
import * as k from "./anatomy/iso-kit.mjs";
import * as G from "./anatomy/lathe.mjs";
import { tubePieces, tubeSvg } from "./anatomy/tube.mjs";

const FEATURE = resolve(dirname(fileURLToPath(import.meta.url)), "../src/features/landing/rack");
const option = (name) => {
	const at = process.argv.indexOf(name);
	return at === -1 ? null : process.argv[at + 1];
};

const W = 600;
const H = 520;
const DEG = Math.PI / 180;
const AZIMUTH = Number(option("--azimuth") ?? 58);

/* World units are about 4 mm. The desk mat everything stands on. */
const MAT = { x: -80, y: -46, w: 172, d: 88, r: 8 };
const MAT_H = 2;

/* The rack: a 10-inch frame, ten units tall, its front facing +y. */
const U = 11.1;
const RACK = { x: 20, y: -40, w: 64, d: 54 };
const RAIL = 5;
const FRONT = RACK.y + RACK.d;
const PANEL = { x: RACK.x + 1.5, w: RACK.w - 3, t: 1.6 };
const FACE = FRONT + PANEL.t;
const FOOT_H = 3;
const BASE_H = 3;
const Z0 = FOOT_H + BASE_H;
const STACK = [
	["pdu", 1],
	["vent", 1],
	["storage", 3],
	["fan", 1],
	["queue", 2],
	["manager", 1],
	["edge", 1],
];
const TOP = Z0 + STACK.reduce((sum, [, units]) => sum + units, 0) * U;
const UNIT = (() => {
	let z = Z0;
	const out = {};
	for (const [name, units] of STACK) {
		out[name] = [z, z + units * U];
		z += units * U;
	}
	return out;
})();

/* The laptop: its base, and its lid tilted back from the hinge. */
const LAP = { x: -72, y: -6, w: 60, d: 42, r: 3 };
const LAP_H = 3.6;
const LID = { tilt: 14, height: 40, thick: 1.4, r: 2.6 };
const DISPLAY = { x: 2.6, w: LAP.w - 5.2, top: LID.height - 2.6, bottom: 4.2 };
const LOG_LINES = 5;

/* Your agent: a small box on the mat in front of the rack, a ring of lights on its top. */
const AGENT = { x: 37, y: 24, w: 26, d: 16, r: 3.5 };
const AGENT_H = 8;
const RING = { r: 5.6, lights: 12 };
/* Where its cable plugs into the storage shelf's front, left of the sleds, and how high it meets the agent's side. */
const SHELF_PORT = { x: 26, z: 40 };
const AGENT_PORT = { w: 3, d: 4, z: 3 };

/* The phone, on a desk stand where the laptop would be. */
const DOCK = { x: -66, y: -2, w: 36, d: 18, r: 3 };
const DOCK_H = 2.4;
const PHONE = { x: -59, y: DOCK.y + DOCK.d - 2.4, w: 22, height: 46, thick: 1.6, r: 3.2, tilt: 16 };
const PHONE_SCREEN = { x: 1.2, w: PHONE.w - 2.4, top: PHONE.height - 3.2, bottom: 3.6 };

/* Two paddle antennas on the rack's top, at its back corners: where the device's batches arrive. */
const ANTENNA = {
	at: [
		[27, -34],
		[77, -34],
	],
	base: 2.4,
	w: 3.4,
	d: 1.6,
	height: 17,
};

/* Plugs and patch cables down the rack. */
const PLUG = { w: 4, d: 3.8, h: 4 };
const CABLE_Y = FACE + PLUG.d / 2;
const EDGE_PORTS = [30, 36, 42, 48];
const BAR = 16;
const CELLS = 16;

const P = k.fitProjection(
	[
		...k.boxCorners(MAT, -MAT_H, 0),
		...k.boxCorners(RACK, 0, TOP + 5 + ANTENNA.height + 1),
		[LAP.x, LAP.y - LID.height * Math.sin(LID.tilt * DEG), LAP_H + LID.height],
	],
	W,
	H,
	{ pad: 14, azimuth: AZIMUTH },
);
const at = (point) => k.iso(point, P);
const S = (paths, style) => k.solidSvg(paths, style);
const Ln = (d, style) => k.lineSvg(d, style);
const Dots = (points, style) => k.dotsSvg(points, style);
const byDepth = (points) =>
	[...points].sort((a, b) => k.depthOf([a[0], a[1], 0], P) - k.depthOf([b[0], b[1], 0], P));
const f2 = (value) => Math.round(value * 100) / 100;

/** The pass being built: the scene is built once for each device, each with its own recorder. */
let R = A.recorder(P);
const record = (shape) => R.solid(shape);
function put(name, ref, svg, shapes, { bias = 0 } = {}) {
	return R.put({ name, at: ref, bias, svg, shapes, piece: "rack" });
}

/** A box standing on the floor plane. */
function box(name, plan, z, h, style = {}, { extra = "", bias = 0, bevel = 0.5, steps = 3 } = {}) {
	const centre = [plan.x + plan.w / 2, plan.y + plan.d / 2, z + h / 2];
	const shape = record(A.slab(plan, z, h, { name }, steps));
	put(
		name,
		centre,
		S(k.slabOf(plan, z, h, P, steps, bevel), { tone: "mid", ...style }) + extra,
		[shape],
		{
			bias,
		},
	);
	return shape;
}

/** A round post standing on the floor plane. */
function post(name, [x, y], r, z, h, style = {}, { extra = "", steps = 24, bevel = 0 } = {}) {
	const shape = record(A.cylinder(x, y, r, z, h, { name }));
	put(
		name,
		[x, y, z + h / 2],
		S(k.cylinder(x, y, r, z, h, P, steps, bevel), { tone: "mid", ...style }) + extra,
		[shape],
	);
	return shape;
}

/** A cable along `control`, in depth-sortable pieces; its ends sit on plug faces. */
function cable(name, control, r, { tone = "hi", bend = 3, touch } = {}) {
	const line = G.fillet(control, Math.max(r * bend, 3), 10, { P, tube: r });
	R.route(name, line, r, { owner: name, piece: "rack", touch });
	tubePieces(line, r, P, { maxLength: 14, spacing: 1 }).forEach((part, index) =>
		put(`${name}:${index}`, part.mid, tubeSvg(part, { tone }), [A.tube(part.points, part.radii)]),
	);
	return line;
}

/** A transform that draws in the plane of the rack's front: x along it from `x`, y down from `z`. */
const faceAt = (x, z) => k.sideMatrix([x, FACE + 0.05], z, P, "left");

/** The rack's front, as drawn: a unit's panel, its ears' screws, and what is on its face. */
function panel(name, [z0, z1], drawing, { lit = false, tone = "hi" } = {}) {
	const plan = { x: PANEL.x, y: FRONT, w: PANEL.w, d: PANEL.t, r: 0.6 };
	const screws = [];
	for (let u = z0; u < z1 - 1; u += U)
		for (const x of [PANEL.x + 1.6, PANEL.x + PANEL.w - 1.6]) screws.push(at([x, FACE, u + U / 2]));
	box(
		`${name}.panel`,
		plan,
		z0 + 0.15,
		z1 - z0 - 0.3,
		{ tone, lit },
		{
			bevel: 0.4,
			steps: 2,
			extra:
				`<g transform="${faceAt(PANEL.x, z1)}">${drawing}</g>` +
				Dots(screws, { size: 0.5, tone: "mid" }),
		},
	);
	// Behind the panel, the unit itself, seen through the rack's open side, its side vented.
	const side = RACK.x + RACK.w - RAIL;
	const vents = [];
	for (let u = z0; u < z1 - 1; u += U)
		for (let i = 0; i < 9; i++) {
			const y = RACK.y + RAIL + 6 + i * 4;
			const z = u + U / 2;
			vents.push(
				k.pathOf(
					[
						[side, y, z - 3],
						[side, y + 1.4, z - 3],
						[side, y + 1.4, z + 3],
						[side, y, z + 3],
					].map(at),
					true,
				),
			);
		}
	box(
		`${name}.body`,
		{
			x: RACK.x + RAIL,
			y: RACK.y + RAIL + 1,
			w: RACK.w - 2 * RAIL,
			d: RACK.d - 2 * RAIL - 0.2,
			r: 0.4,
		},
		z0 + 0.3,
		z1 - z0 - 0.6,
		{ tone: "mid" },
		{ bevel: 0, steps: 2, extra: `<path class="dw-slot" d="${vents.join("")}"/>` },
	);
}

/** A plug in a socket on the rack's front, its cable leaving `side`: "left" or "down" or "up". */
function plug(name, x, z) {
	box(
		name,
		{ x: x - PLUG.w / 2, y: FACE, w: PLUG.w, d: PLUG.d, r: 0.5 },
		z - PLUG.h / 2,
		PLUG.h,
		{ tone: "hi" },
		{
			bevel: 0.3,
			steps: 2,
		},
	);
}

/* 2D pieces in a face's own coordinates. */
const rect = (cls, x, y, w, h, rx = 0.4, extra = "") =>
	`<rect class="${cls}" x="${f2(x)}" y="${f2(y)}" width="${f2(w)}" height="${f2(h)}" rx="${f2(rx)}"${extra}/>`;
const led = (x, y, r, extra = "") =>
	`<circle class="dw-led" cx="${f2(x)}" cy="${f2(y)}" r="${f2(r)}"${extra}/>`;
const slots = (x, y, count, pitch, w, h) =>
	Array.from({ length: count }, (_, i) =>
		rect("dw-slot", x + i * pitch, y, w, h, Math.min(w, h) / 2),
	).join("");
const digits = (x, y, w, h, part, text) =>
	rect("dw-window", x, y, w, h, 0.5) +
	`<text class="dw-digits" data-part="${part}" x="${f2(x + w / 2)}" y="${f2(y + h * 0.76)}" text-anchor="middle" font-size="${f2(h * 0.74)}">${text}</text>`;
/** A unit's face drawing is in panel coordinates: x from the panel's left edge, y down from its top. */
const px = (x) => x - PANEL.x;

/* ----------------------------------------------------------------- the mat */

function mat() {
	const out = [`<path class="iso-halo" d="${k.haloOf(MAT, -MAT_H, MAT_H, P)}"/>`];
	out.push(S(k.slabOf(MAT, -MAT_H, MAT_H, P, 8, 0.6), { tone: "lo" }));
	// Its stitched edge.
	out.push(Ln(k.planOutline(k.insetPlan(MAT, 3), 0, P), { tone: "faint", dotted: true }));
	record(A.slab(MAT, -MAT_H, MAT_H, { name: "stand.mat" }));
	return out.join("");
}

/* ------------------------------------------------------------ the devices */

/**
 * A terminal on a device's screen: `tail -f events`, its last few events with
 * a light for each one's stage, and a cursor. `size` is the type, `pitch` the
 * line spacing and `title` the heading's size.
 */
function terminal(screen, size, pitch, title) {
	const first = title * 1.7 + pitch * 1.1;
	const lines = Array.from(
		{ length: LOG_LINES },
		(_, i) =>
			`<g data-line="${i}"><circle class="dw-dot" cx="${f2(size * 0.85)}" cy="${f2(first + i * pitch - size * 0.36)}" r="${f2(size * 0.32)}"/>` +
			`<text class="dw-log" x="${f2(size * 1.6)}" y="${f2(first + i * pitch)}" font-size="${size}"></text></g>`,
	).join("");
	return (
		rect("dw-screen", 0, 0, screen.w, screen.top - screen.bottom, size * 0.4) +
		`<text class="dw-log" data-tone="faint" x="${f2(size * 0.66)}" y="${f2(title * 1.7)}" font-size="${title}">tail -f events</text>` +
		`<g data-part="log">${lines}</g>` +
		rect(
			"dw-cursor",
			size * 0.85,
			first + LOG_LINES * pitch - size * 0.62,
			size * 0.5,
			size * 0.86,
			0.2,
		)
	);
}

/** A transform that draws on a screen in frame F (x along F.u, up F.v): x from its left edge, y down from its top. */
function planeMatrix(F, screen) {
	const o = G.add3(
		G.add3(F.o, G.mul3(F.u, screen.x)),
		G.add3(G.mul3(F.v, screen.top), G.mul3(F.a, 0.05)),
	);
	const [ox, oy] = at(o);
	const [xx, xy] = at(G.add3(o, F.u));
	const [yx, yy] = at(G.add3(o, G.mul3(F.v, -1)));
	return `matrix(${[xx - ox, xy - oy, yx - ox, yy - oy, ox, oy].map((v) => v.toFixed(4)).join(" ")})`;
}

/** The lid's frame: x along the hinge, up its face, and out of the screen toward the viewer. */
const LID_F = (() => {
	const t = LID.tilt * DEG;
	return G.frameOf(
		[LAP.x, LAP.y, LAP_H],
		[0, Math.cos(t), Math.sin(t)],
		[1, 0, 0],
		[0, -Math.sin(t), Math.cos(t)],
	);
})();
function laptop() {
	// The base: keys and a trackpad.
	const keys = [];
	const pitch = 5;
	for (let row = 0; row < 4; row++)
		for (let col = 0; col < 11; col++)
			keys.push({ x: LAP.x + 3 + col * pitch, y: LAP.y + 3 + row * pitch, w: 4, d: 4, r: 0.6 });
	keys.push({ x: LAP.x + 16, y: LAP.y + 3 + 4 * pitch, w: 28, d: 4, r: 0.6 });
	const pad = { x: LAP.x + 20, y: LAP.y + 28.5, w: 20, d: 10.5, r: 1.2 };
	box(
		"laptop.base",
		LAP,
		0,
		LAP_H,
		{ tone: "hi" },
		{
			bevel: 0.6,
			steps: 4,
			extra:
				Ln(keys.map((key) => k.planOutline(key, LAP_H, P, 2)).join(""), { tone: "faint" }) +
				Ln(k.planOutline(pad, LAP_H, P, 3), { tone: "lo" }),
		},
	);
	// The lid, standing on the base's back edge.
	const lid = k.roundedPlan({ x: 0, y: 0, w: LAP.w, d: LID.height, r: LID.r }, 4);
	const display = `<g transform="${planeMatrix(LID_F, DISPLAY)}">${terminal(DISPLAY, 3, 5, 2.6)}</g>`;
	put(
		"laptop.lid",
		G.add3(LID_F.o, G.mul3(LID_F.v, LID.height / 2)),
		S(G.prismOf(LID_F, lid, -LID.thick, 0, P), { tone: "hi" }) + display,
		[record(A.prism(LID_F, lid, -LID.thick, 0, { name: "laptop.lid" }))],
	);
}

/** The phone's frame: x along its width, up its face, and out of the screen toward the viewer. */
const PHONE_F = (() => {
	const t = PHONE.tilt * DEG;
	return G.frameOf(
		[PHONE.x, PHONE.y, DOCK_H],
		[0, Math.cos(t), Math.sin(t)],
		[1, 0, 0],
		[0, -Math.sin(t), Math.cos(t)],
	);
})();

function phone() {
	// The stand: a base, a lip its foot rests against, and a strut it leans back on.
	box("phone.dock", DOCK, 0, DOCK_H, { tone: "mid" }, { bevel: 0.5, steps: 3 });
	box(
		"phone.lip",
		{ x: DOCK.x + 2, y: PHONE.y, w: DOCK.w - 4, d: 1.6, r: 0.5 },
		DOCK_H,
		1.8,
		{ tone: "mid" },
		{ bevel: 0.3, steps: 2 },
	);
	const lean = G.add3(
		G.add3(PHONE_F.o, G.mul3(PHONE_F.v, 27)),
		G.mul3(PHONE_F.a, -PHONE.thick + 0.08),
	);
	const strut = [
		[DOCK.y + 2.2, DOCK_H],
		[DOCK.y + 5.4, DOCK_H],
		[lean[1], lean[2]],
		[lean[1] - 2.2, lean[2]],
	];
	const SF = G.frameOf([DOCK.x + DOCK.w / 2 - 5, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]);
	put(
		"phone.strut",
		[DOCK.x + DOCK.w / 2, (DOCK.y + lean[1]) / 2, lean[2] / 2],
		S(G.prismOf(SF, strut, 0, 10, P), { tone: "mid" }),
		[record(A.prism(SF, strut, 0, 10, { name: "phone.strut" }))],
	);
	// The phone: its screen runs the same terminal, smaller.
	const body = k.roundedPlan({ x: 0, y: 0, w: PHONE.w, d: PHONE.height, r: PHONE.r }, 5);
	const screen =
		`<g transform="${planeMatrix(PHONE_F, PHONE_SCREEN)}">${terminal(PHONE_SCREEN, 2.3, 3.9, 2)}</g>` +
		`<g transform="${planeMatrix(PHONE_F, { x: 0, top: PHONE.height })}">` +
		`<circle class="dw-port" cx="${PHONE.w / 2}" cy="1.7" r="0.55"/>` +
		rect("dw-pin", PHONE.w / 2 - 3, PHONE.height - 2, 6, 0.6, 0.3) +
		`</g>`;
	put(
		"phone.body",
		G.add3(PHONE_F.o, G.mul3(PHONE_F.v, PHONE.height / 2)),
		S(G.prismOf(PHONE_F, body, -PHONE.thick, 0, P), { tone: "hi" }) + screen,
		[record(A.prism(PHONE_F, body, -PHONE.thick, 0, { name: "phone.body" }))],
	);
}

/** Two paddle antennas on round feet at the top's back corners. */
function antennas() {
	ANTENNA.at.forEach(([x, y], i) => {
		const side = i ? "Right" : "Left";
		post(
			`rack.antennaFoot${side}`,
			[x, y],
			ANTENNA.base,
			TOP + 3,
			2,
			{ tone: "mid" },
			{
				steps: 20,
				bevel: 0.3,
			},
		);
		box(
			`rack.antenna${side}`,
			{
				x: x - ANTENNA.w / 2,
				y: y - ANTENNA.d / 2,
				w: ANTENNA.w,
				d: ANTENNA.d,
				r: ANTENNA.d / 2 - 0.05,
			},
			TOP + 5,
			ANTENNA.height,
			{ tone: "mid" },
			{ bevel: 0.3, steps: 4 },
		);
	});
}

/* -------------------------------------------------------------- the agent */

/**
 * Your agent: a box on the mat, a ring of lights on its top that turns while
 * it works, a count of the changes it has sent on its front, and a plug in
 * its far side for the cable from the storage shelf.
 */
function agent() {
	const cx = AGENT.x + AGENT.w / 2;
	const cy = AGENT.y + AGENT.d / 2;
	const lights = Array.from({ length: RING.lights }, (_, i) => {
		const angle = (i / RING.lights) * Math.PI * 2;
		const [x, y] = at([cx + RING.r * Math.cos(angle), cy + RING.r * Math.sin(angle), AGENT_H]);
		return `<circle class="dw-led" data-ring="${i}" cx="${f2(x)}" cy="${f2(y)}" r="1"/>`;
	}).join("");
	const front = AGENT.y + AGENT.d;
	box(
		"agent.body",
		AGENT,
		0,
		AGENT_H,
		{ tone: "hi" },
		{
			bevel: 0.6,
			steps: 4,
			extra:
				Ln(k.ring(cx, cy, RING.r + 1.6, AGENT_H, P), { tone: "lo" }) +
				Ln(k.ring(cx, cy, RING.r - 1.6, AGENT_H, P), { tone: "faint" }) +
				`<g data-part="ring">${lights}</g>` +
				`<g transform="${k.sideMatrix([AGENT.x, front + 0.05], AGENT_H, P, "left")}">` +
				digits(3, 2, 12, 4, "changes", "0000") +
				led(AGENT.w - 3.4, 4, 0.7, ' data-led="power"') +
				`</g>`,
		},
	);
	box(
		"agent.plug",
		{
			x: AGENT.x - AGENT_PORT.w,
			y: cy - AGENT_PORT.d / 2,
			w: AGENT_PORT.w,
			d: AGENT_PORT.d,
			r: 0.5,
		},
		AGENT_PORT.z - 1.8,
		3.6,
		{ tone: "hi" },
		{ bevel: 0.3, steps: 2 },
	);
}

/* --------------------------------------------------------------- the rack */

function frame() {
	// Rubber feet under a base plate, four rails, and a top plate with a handle.
	for (const [x, y] of byDepth(k.corners(RACK, 6)))
		post(`rack.foot${x}${y}`, [x, y], 2.8, 0, FOOT_H, { tone: "lo" }, { steps: 20 });
	box(
		"rack.base",
		{ ...RACK, r: 2 },
		FOOT_H,
		BASE_H,
		{ tone: "mid" },
		{
			bevel: 0.6,
			steps: 3,
		},
	);
	const rails = {
		FrontLeft: [RACK.x, FRONT - RAIL],
		FrontRight: [RACK.x + RACK.w - RAIL, FRONT - RAIL],
		BackLeft: [RACK.x, RACK.y],
		BackRight: [RACK.x + RACK.w - RAIL, RACK.y],
	};
	for (const [side, [x, y]] of Object.entries(rails)) {
		// The square holes a 10-inch rail is punched with, three to a unit, on the side you see.
		const holes = [];
		if (side === "FrontRight") {
			const face = x + RAIL;
			for (let z = Z0 + U / 6; z < TOP; z += U / 3) {
				const square = [
					[face, y + 1.8, z - 0.7],
					[face, y + 3.2, z - 0.7],
					[face, y + 3.2, z + 0.7],
					[face, y + 1.8, z + 0.7],
				];
				holes.push(`<path class="dw-hole" d="${k.pathOf(square.map(at), true)}"/>`);
			}
		}
		box(
			`rack.rail${side}`,
			{ x, y, w: RAIL, d: RAIL, r: 0.4 },
			Z0,
			TOP - Z0,
			{ tone: "mid" },
			{
				bevel: 0.3,
				steps: 2,
				extra: holes.join(""),
			},
		);
	}
	box(
		"rack.top",
		{ ...RACK, r: 2 },
		TOP,
		3,
		{ tone: "mid" },
		{
			bevel: 0.6,
			steps: 3,
			extra:
				Dots(
					k.corners(RACK, 2.5).map(([x, y]) => at([x, y, TOP + 3])),
					{ size: 0.5 },
				) +
				// Perforations, front and back of the handle.
				Dots(
					[
						...k.dotGrid(RACK.x + 8, RACK.y + 6, 16, 4, 3.2, TOP + 3, P),
						...k.dotGrid(RACK.x + 8, RACK.y + RACK.d - 15, 16, 4, 3.2, TOP + 3, P),
					],
					{ size: 0.5, tone: "lo" },
				),
		},
	);
	cable(
		"rack.handle",
		[
			[34, RACK.y + RACK.d / 2, TOP + 3],
			[34, RACK.y + RACK.d / 2, TOP + 9],
			[70, RACK.y + RACK.d / 2, TOP + 9],
			[70, RACK.y + RACK.d / 2, TOP + 3],
		],
		1.3,
		{ tone: "mid", bend: 3.4 },
	);
}

function units() {
	const [e0, e1] = UNIT.edge;
	const eTop = e1 - 0.15;
	const socket = (x) => rect("dw-port", px(x) - 1.8, eTop - (e0 + e1) / 2 - 1.5, 3.6, 3, 0.3);
	panel(
		"edge",
		UNIT.edge,
		EDGE_PORTS.map(socket).join("") +
			// A link light over each socket, lit where something is plugged in.
			EDGE_PORTS.map((x, i) =>
				led(px(x) - 1.1, eTop - (e0 + e1) / 2 - 2.6, 0.45, i === 2 ? ' data-link=""' : ""),
			).join("") +
			slots(px(53), 2.2, 6, 1.7, 0.8, 6.4) +
			digits(px(64), 3.6, 12, 3.8, "ok", "0000") +
			led(px(79.2), 3.4, 0.7, ' data-led="power"') +
			led(px(79.2), 7.6, 0.7, ' data-part="ack"'),
	);
	plug("edge.plugQueue", EDGE_PORTS[2], (e0 + e1) / 2);

	// The cable manager: a brush strip the patch cables pass in front of.
	// Its brushes run between the slot's straight edges, clear of its rounded ends.
	const teeth = Array.from({ length: 22 }, (_, i) => px(28) + 3 + i * 2)
		.map((x) => `M${f2(x)} 3.4V7.6`)
		.join("");
	panel(
		"manager",
		UNIT.manager,
		rect("dw-slot", px(28), 3.4, 48, 4.2, 2.1) +
			`<path class="iso-line" data-tone="faint" d="${teeth}"/>`,
		{ tone: "mid" },
	);

	// The queue: the stream's waiting events on an LED bar, and its timer to the roll.
	const q1 = UNIT.queue[1];
	const qTop = q1 - 0.15;
	const bar = Array.from({ length: BAR }, (_, i) =>
		rect("dw-seg", px(48) + i * 2, 2.6, 1.5, 3.2, 0.2, ` data-seg="${i}"`),
	).join("");
	panel(
		"queue",
		UNIT.queue,
		rect("dw-port", px(EDGE_PORTS[2]) - 1.8, qTop - 90.6 - 1.5, 3.6, 3, 0.3) +
			`<g data-part="bar">${bar}</g>` +
			digits(px(50), qTop - 82.6, 16, 5.2, "timer", "0:05") +
			rect("dw-port", px(74) - 1.8, qTop - 77.4 - 1.5, 3.6, 3, 0.3) +
			slots(px(26), 3, 3, 2, 0.9, 14) +
			led(px(34), 3.4, 0.6, ' data-led="power"'),
	);
	plug("queue.plugEdge", EDGE_PORTS[2], 90.6);
	plug("queue.plugStorage", 74, 77.4);

	// A fan, its round grille.
	const [f0, f1] = UNIT.fan;
	const fTop = f1 - 0.15;
	const cy = fTop - (f0 + f1) / 2;
	const grille =
		[4.6, 3.2, 1.8]
			.map((r) => `<circle class="dw-grille" cx="${px(52)}" cy="${f2(cy)}" r="${r}"/>`)
			.join("") +
		`<path class="iso-line" data-tone="lo" d="M${px(52) - 4.6} ${f2(cy)}H${px(52) + 4.6}M${px(52)} ${f2(cy - 4.6)}V${f2(cy + 4.6)}"/>`;
	panel(
		"fan",
		UNIT.fan,
		grille + slots(px(26), 2.6, 8, 2, 0.9, 5.8) + slots(px(62), 2.6, 8, 2, 0.9, 5.8),
		{ tone: "mid" },
	);

	// The storage shelf: four drive sleds, a light on each for every event that lands.
	const [s0, s1] = UNIT.storage;
	const sTop = s1 - 0.15;
	panel(
		"storage",
		UNIT.storage,
		digits(px(26), sTop - 58.6, 14, 4.2, "landed", "0000") +
			k
				.faceTextSvg("", "R2", { size: 3.2, tone: "mid" })
				.replace("<text", `<text x="${px(43.5)}" y="${f2(sTop - 54.9)}"`) +
			rect("dw-port", px(74) - 1.8, sTop - 56.6 - 1.5, 3.6, 3, 0.3) +
			rect("dw-port", px(SHELF_PORT.x) - 1.8, sTop - SHELF_PORT.z - 1.5, 3.6, 3, 0.3),
		{ lit: true },
	);
	for (let sled = 0; sled < 4; sled++) {
		const x = 30 + sled * 11.75;
		// Each sled's face: its vents, and a column of four lights, one for each event it holds.
		const cells = Array.from({ length: CELLS / 4 }, (_, j) =>
			led(8.9, 2.8 + j * 2.6, 0.62, ` data-cell="${sled * (CELLS / 4) + j}"`),
		).join("");
		box(
			`storage.sled${sled}`,
			{ x, y: FACE, w: 10.75, d: 0.8, r: 0.5 },
			s0 + 2.8,
			22,
			{ tone: "hi", lit: true },
			{
				bevel: 0.3,
				steps: 2,
				extra: `<g transform="${k.sideMatrix([x, FACE + 0.85], s0 + 24.8, P, "left")}">${slots(1.2, 2, 3, 1.6, 0.7, 14)}${cells}</g>`,
			},
		);
		box(
			`storage.handle${sled}`,
			{ x: x + 1.4, y: FACE + 0.8, w: 6.4, d: 1.2, r: 0.4 },
			s0 + 3.8,
			2,
			{ tone: "hi", lit: true },
			{
				bevel: 0.2,
				steps: 2,
			},
		);
	}
	plug("storage.plugQueue", 74, 56.6);
	plug("storage.plugAgent", SHELF_PORT.x, SHELF_PORT.z);

	// A vent, and the power strip at the bottom.
	// Its slots start right of the agent's cable, which runs down past it.
	panel("vent", UNIT.vent, slots(px(29), 2.6, 17, 2.9, 1.2, 5.8), { tone: "mid" });
	const [p0, p1] = UNIT.pdu;
	const pTop = p1 - 0.15;
	const outlet = (x) =>
		rect("dw-port", px(x), 2, 8, 7, 1.6) +
		rect("dw-pin", px(x) + 2.4, 3.6, 0.8, 2.4, 0.3) +
		rect("dw-pin", px(x) + 4.8, 3.6, 0.8, 2.4, 0.3);
	panel(
		"pdu",
		UNIT.pdu,
		[28, 40, 52].map(outlet).join("") +
			rect("dw-window", px(68), 2.4, 6, 6.2, 0.6) +
			led(px(78), pTop - (p0 + p1) / 2, 0.6, ' data-led="power"'),
		{
			tone: "mid",
		},
	);
}

/* -------------------------------------------------------------- the cables */

const ROUTES = {};
function cables() {
	const [e0, e1] = UNIT.edge;
	const ez = (e0 + e1) / 2;
	// Patch cables down the front: edge to queue, past the cable manager; queue to storage, past the fan.
	ROUTES.edge = cable(
		"patch.edge",
		[
			[EDGE_PORTS[2], CABLE_Y, ez - PLUG.h / 2],
			[EDGE_PORTS[2], CABLE_Y, 90.6 + PLUG.h / 2],
		],
		0.8,
	);
	ROUTES.stream = cable(
		"patch.stream",
		[
			[74, CABLE_Y, 77.4 - PLUG.h / 2],
			[74, CABLE_Y, 56.6 + PLUG.h / 2],
		],
		0.8,
	);
	// From the shelf down past the vent and the power strip, out over the mat to the agent's far side.
	const side = AGENT.x - AGENT_PORT.w;
	const cy = AGENT.y + AGENT.d / 2;
	ROUTES.agent = cable(
		"patch.agent",
		[
			[SHELF_PORT.x, CABLE_Y, SHELF_PORT.z - PLUG.h / 2],
			[SHELF_PORT.x, CABLE_Y, AGENT_PORT.z],
			[SHELF_PORT.x, cy, AGENT_PORT.z],
			[side, cy, AGENT_PORT.z],
		],
		0.8,
	);
}

/* ---------------------------------------------------------------- assemble */

/** One pass: the rack with one device, settled and in painter's order. */
function build(device) {
	R = A.recorder(P);
	const back = mat();
	frame();
	antennas();
	units();
	agent();
	if (device === "laptop") laptop();
	else phone();
	cables();
	A.settle(R, P);
	R.items.sort((a, b) => a.key - b.key);
	return { R, back };
}
const PASSES = { laptop: build("laptop"), phone: build("phone") };

// Each stage of the pipeline is a group of parts the key can light up.
const GROUPS = [
	["agent", /^(agent\.|patch\.agent|storage\.plugAgent)/],
	["browser", /^(laptop|phone)\./],
	["edge", /^(edge\.|rack\.antenna)/],
	["stream", /^(queue|patch\.edge)/],
	["table", /^(storage|patch\.stream)/],
];
const groupOf = (name) => GROUPS.find(([, pattern]) => pattern.test(name))?.[0];
const markup = (item) => {
	const group = groupOf(item.name);
	return `<g data-name="${item.name}"${group ? ` data-group="${group}"` : ""}>${item.svg}</g>`;
};
const isDevice = (item) => /^(laptop|phone)\./.test(item.name);
// The devices stand clear of the rack on screen, so either can go first; the page shows one.
const BODY =
	`<g data-name="mat" data-group="bench">${PASSES.laptop.back}</g>` +
	["laptop", "phone"]
		.map(
			(device) =>
				`<g data-device="${device}">${PASSES[device].R.items.filter(isDevice).map(markup).join("")}</g>`,
		)
		.join("") +
	PASSES.laptop.R.items
		.filter((item) => !isDevice(item))
		.map(markup)
		.join("") +
	`<g data-slot="pulse"></g>`;

if (process.argv.includes("--sizes")) {
	const sizes = PASSES.laptop.R.items
		.map((item) => [item.name, item.svg.length])
		.sort((a, b) => b[1] - a[1]);
	console.log("total", BODY.length);
	for (const [name, size] of sizes.slice(0, 20)) console.log(String(size).padStart(7), name);
}

/* ------------------------------------------------------------------- write */

const screenOf = (line) => line.map((point) => at(point).map(f2));
/** The middle of a screen's top edge, where its device's radio is. */
const topOf = (F, w, h) => G.add3(G.add3(F.o, G.mul3(F.u, w / 2)), G.mul3(F.v, h));
/** A flight over the air: up from `from`, over, and down onto `to`. */
const flight = (from, to) => {
	const lift = G.add3(G.mul3(G.add3(from, to), 0.5), [0, 0, 26]);
	return Array.from({ length: 33 }, (_, i) => {
		const t = i / 32;
		return G.add3(
			G.add3(G.mul3(from, (1 - t) ** 2), G.mul3(lift, 2 * t * (1 - t))),
			G.mul3(to, t * t),
		);
	});
};
/** Each device's radio, and the left antenna's tip, where a batch lands. */
const RADIO = {
	laptop: topOf(LID_F, LAP.w, LID.height),
	phone: topOf(PHONE_F, PHONE.w, PHONE.height),
};
const TIP = [ANTENNA.at[0][0], ANTENNA.at[0][1], TOP + 5 + ANTENNA.height];
/** The middle of the agent's ring, where its changes leave over the air. */
const RING_AT = [AGENT.x + AGENT.w / 2, AGENT.y + AGENT.d / 2, AGENT_H];
const AIR = {
	laptop: flight(RADIO.laptop, TIP),
	phone: flight(RADIO.phone, TIP),
};
const CHANGE = {
	laptop: flight(RING_AT, RADIO.laptop),
	phone: flight(RING_AT, RADIO.phone),
};
const DATA = {
	routes: {
		air: { laptop: screenOf(AIR.laptop), phone: screenOf(AIR.phone) },
		edge: screenOf(ROUTES.edge),
		stream: screenOf(ROUTES.stream),
		feedback: screenOf(ROUTES.agent),
		change: { laptop: screenOf(CHANGE.laptop), phone: screenOf(CHANGE.phone) },
	},
	/** How many characters of an event's name each device's terminal has room for. */
	chars: { laptop: 15, phone: 10 },
	/** Over each device's screen, where a tapped event's label shows. */
	display: {
		laptop: at(G.add3(topOf(LID_F, LAP.w, LID.height), [0, 0, 4])).map(f2),
		phone: at(G.add3(topOf(PHONE_F, PHONE.w, PHONE.height), [0, 0, 4])).map(f2),
	},
};
/** A number as short as it can be written: a decimal at most, and no leading zero. */
const short = (value) => String(Math.round(value * 10) / 10).replace(/^(-?)0\./, "$1.");
/**
 * Path data, shorter: each step absolute or relative, whichever writes shorter,
 * without repeating its command. The kit writes one decimal, so each step's
 * difference is exact and nothing drifts.
 */
const compact = (d) => {
	const tokens = d.match(/[A-Za-z]|-?(?:\d+\.?\d*|\.\d+)/g) ?? [];
	let out = "";
	let last = "";
	let tail = "";
	/** What writing a step adds: its command unless it repeats one, then its numbers, spaced only where they must be. */
	const step = (letter, numbers) => {
		let text = letter === last && !/[Mm]/.test(letter) ? "" : letter;
		let before = text ? "" : tail;
		for (const n of numbers.map(short)) {
			text +=
				before && !n.startsWith("-") && !(n.startsWith(".") && before.includes(".")) ? ` ${n}` : n;
			before = n;
		}
		return { letter, text, tail: before || (text ? "" : tail) };
	};
	const write = (...options) => {
		const best = options.reduce((a, b) => (b.text.length < a.text.length ? b : a));
		out += best.text;
		last = best.letter;
		tail = best.tail;
	};
	let x = 0;
	let y = 0;
	let startX = 0;
	let startY = 0;
	let command = "";
	for (let i = 0; i < tokens.length;) {
		if (/[A-Za-z]/.test(tokens[i])) command = tokens[i++];
		const next = () => Number(tokens[i++]);
		if (command === "M" || command === "L") {
			const [nx, ny] = [next(), next()];
			const [dx, dy] = [nx - x, ny - y];
			const move = command === "M";
			write(
				step(move ? "M" : "L", [nx, ny]),
				step(move ? "m" : "l", [dx, dy]),
				...(move ? [] : ny === y ? [step("H", [nx]), step("h", [dx])] : []),
				...(move ? [] : nx === x ? [step("V", [ny]), step("v", [dy])] : []),
			);
			[x, y] = [nx, ny];
			if (move) [startX, startY, command] = [nx, ny, "L"];
		} else if (command === "H") {
			const nx = next();
			write(step("H", [nx]), step("h", [nx - x]));
			x = nx;
		} else if (command === "V") {
			const ny = next();
			write(step("V", [ny]), step("v", [ny - y]));
			y = ny;
		} else if (command === "Z" || command === "z") {
			write(step("z", []));
			[x, y] = [startX, startY];
		} else throw new Error(`compact: ${command} in ${d.slice(0, 40)}`);
	}
	return out;
};
const ART = BODY.replace(/ d="([^"]*)"/g, (_, d) => ` d="${compact(d)}"`);

const HEAD = "// Written by scripts/rack.mjs: re-run it rather than editing this file.\n";
mkdirSync(FEATURE, { recursive: true });
writeFileSync(
	join(FEATURE, "art.gen.ts"),
	`${HEAD}\n/** The drawing at rest: every part that stands still, the lights and displays the live code sets, and a layer for pulses. */\nexport const SVG =\n\t${JSON.stringify(ART)};\n`,
);
writeFileSync(
	join(FEATURE, "data.gen.ts"),
	`${HEAD}\n/** The drawing's box, in viewBox units. */\nexport const WIDTH = ${W};\nexport const HEIGHT = ${H};\n\n` +
		`/** The pulses' paths on screen, over the air and along the patch cables, what each terminal has room for, and where a tap's label shows. */\nexport const DATA = ${JSON.stringify(DATA)} as const;\n`,
);

const PREVIEW_CSS = `
[data-device="${process.argv.includes("--phone") ? "laptop" : "phone"}"]{display:none}
.iso{--dw-screen:#141312;--dw-ink:#e9e4df;--dw-port:#0d0d0d}
.iso[data-theme="light"]{--dw-screen:#1d1c1b;--dw-ink:#efe9e4;--dw-port:#3c3936}
.dw-screen{fill:var(--dw-screen)}
.dw-log{fill:var(--dw-ink);font-family:var(--anatomy-mono)}
.dw-log[data-tone="faint"]{opacity:.5}
.dw-dot{fill:#d97a2b}
.dw-cursor{fill:var(--dw-ink);opacity:.8}
.dw-port{fill:var(--dw-port);stroke:var(--anatomy-lo);stroke-width:.3px}
.dw-pin{fill:var(--anatomy-paper)}
.dw-slot{fill:var(--anatomy-shade-0);stroke:var(--anatomy-lo);stroke-width:.3px}
.dw-hole{fill:var(--anatomy-shade-0);stroke:var(--anatomy-lo);stroke-width:.25px}
.dw-window{fill:var(--dw-screen);stroke:var(--anatomy-lo);stroke-width:.3px}
.dw-digits{fill:#ff8a3d;font:500 1px var(--anatomy-mono)}
.dw-led{fill:var(--anatomy-shade-1);stroke:var(--anatomy-lo);stroke-width:.25px}
.dw-led[data-led="power"]{fill:#ff5e1f}
.dw-seg{fill:var(--anatomy-shade-1);stroke:var(--anatomy-lo);stroke-width:.25px}
.dw-grille{fill:none;stroke:var(--anatomy-lo);stroke-width:.4px}
`;

const preview = option("--preview");
if (preview) {
	mkdirSync(preview, { recursive: true });
	for (const theme of ["dark", "light"]) {
		const svg = k.figureSvg({ width: W, height: H, label: "Rack", body: BODY });
		const plate = k.plateHtml({
			fig: "Fig. 1",
			title: "Rack",
			hint: "Tap to send an event",
			readout: "next roll 0:05",
			body: `<div class="iso-stage">${svg}</div>`,
		});
		const page = k.pageHtml({
			title: "Rack",
			theme,
			body: `<style>${PREVIEW_CSS}</style>${plate}`,
			width: 700,
		});
		writeFileSync(join(preview, theme === "light" ? "rack-light.html" : "rack.html"), page);
	}
	console.log(
		"wrote previews to",
		preview,
		`${PASSES.laptop.R.items.length} items`,
		`scale ${G.scaleOf(P).toFixed(3)}`,
	);
}

for (const [device, pass] of Object.entries(PASSES)) {
	if (process.argv.includes("--audit")) console.log(`\n— with the ${device}`);
	A.auditOrExit(pass.R, P, {});
}
