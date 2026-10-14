/**
 * The hero's rain gauge, drawn with Anatomy's kit (scripts/anatomy): writes
 * src/features/landing/rain-gauge/art.gen.ts, the static drawing and what the
 * live code needs to move its parts. Re-run it rather than editing that file.
 *
 *   node scripts/rain-gauge.mjs                  write the drawing
 *   node scripts/rain-gauge.mjs --audit          and prove its geometry
 *   node scripts/rain-gauge.mjs --preview <dir>  and write standalone pages to check it in
 *
 * The machine is the pipeline. Rain falls into a collector: this browser
 * records an event. A tipping bucket under it tips at four drops, or when the
 * client's 1.2 s timer flushes a smaller batch: one Capture V1 request. The
 * batch runs down a pipe through a meter whose register counts each answer:
 * the nearest Cloudflare location, `ok` per event. It waits in a graduated
 * glass tube, the Pipelines stream, until the clock beside it comes round, the
 * roll, every five minutes and every 20 s here, and a flap drops it into your
 * bucket: the Iceberg table in your R2.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as A from "./anatomy/audit.mjs";
import * as k from "./anatomy/iso-kit.mjs";
import * as G from "./anatomy/lathe.mjs";
import { tubePieces, tubeSvg } from "./anatomy/tube.mjs";

const FEATURE = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../src/features/landing/rain-gauge",
);
const option = (name) => {
	const at = process.argv.indexOf(name);
	return at === -1 ? null : process.argv[at + 1];
};

const W = 560;
const H = 540;
const DEG = Math.PI / 180;
const AZIMUTH = Number(option("--azimuth") ?? 58);

/* The bench: a plate on four feet. */
const PLATE = { x: -122, y: -44, w: 202, d: 80, r: 8 };
const PLATE_H = 10;
const FOOT_H = 5;

/* Left: the collector over the tipping bucket, on a mast. */
const XL = -100;
const MAST = [XL, -34];
const MAST_R = 3.4;
const COLLECTOR = { spout: 183, neck: 190, cone: 200, rim: 216, r: 24, wall: 1.2 };
const TRAY = { x: XL - 31, y: -18, w: 62, d: 36, r: 3 };
const TRAY_Z = [142, 152];
const TRAY_WALL = 1.2;
const PIVOT = 168;
const CUP = { half: 19, depth: 11, floor: [1.2, 2], divider: 12.5, tilt: 18 };
const STOPS = [XL - 18, XL + 18];
const STOP_TOP = 163.4;

/* Middle: the meter, inline on the pipe. */
const XM = -30;
const PIPE_Z = 132;
const PIPE_R = 2.5;
const METER = { x: XM - 13, y: -9, w: 26, d: 18, r: 3 };
const METER_Z = [123, 141];
const REGISTER = { r: 10, z: [141, 146] };
const PORT = 5;

/* Right: the graduated tube, its clock and the bucket. */
const XT = 40;
const STAND = [XT, -27];
const TUBE = { r: 9, z: [60, 106] };
const CAP = { r: 11, top: [106, 114], bottom: [52, 60] };
const STUB = { r: 4.4, z: [114, 120] };
const DROP = 3;
const BEAD = { r: DROP, pitch: 6.3 };
/** Where a cup holds its four drops, two by two: along the cup from the divider, and across it. */
const CUP_SLOTS = [
	[3.8, -4.2],
	[3.8, 4.2],
	[10.2, -4.2],
	[10.2, 4.2],
];
/* The roll's timer stands on the bench between the two stands, its dial to the front. */
const TIMER = { x: -66, y: -24, w: 34, d: 14, r: 2.5, h: 36 };
const CLOCK = { at: [TIMER.x + TIMER.w / 2, TIMER.y + TIMER.d, 19], r: 13 };
const BUCKET = { at: [XT, 6], z: [5, 30], r: [20, 25] };
const PLINTH = { x: XT - 27, y: -19, w: 54, d: 52, r: 4 };
/* The bucket's bail: how far its ears reach, its wire, how far past the ears it turns, how far it lies back. */
const BAIL = { ear: 28.4, r: 0.55, hook: 2, lie: 38 };

const P = k.fitProjection(
	[
		...k.boxCorners(PLATE, -PLATE_H - FOOT_H, 0),
		[XL - COLLECTOR.r, 0, COLLECTOR.rim + 1],
		[XL + COLLECTOR.r, 0, COLLECTOR.rim + 1],
		[XL, -COLLECTOR.r, COLLECTOR.rim + 1],
	],
	W,
	H,
	{ pad: 14, azimuth: AZIMUTH },
);
const V = G.viewOf(P);
const at = (point) => k.iso(point, P);
const S = (paths, style) => k.solidSvg(paths, style);
/** A solid whose paths the live code rewrites: every slot is there, empty or not. */
const slots = (paths, { tone = "hi", className, name }) =>
	`<g class="iso-solid${className ? ` ${className}` : ""}" data-solid="${name}">` +
	`<path class="iso-fill" data-d="fill" d="${paths.fill}"/>` +
	paths.shades
		.map(
			(d, shade) =>
				`<path class="iso-shade" data-shade="${shade}" data-d="shade${shade}" d="${d}"/>`,
		)
		.join("") +
	`<path class="iso-top" data-d="top" d="${paths.top}"/>` +
	`<path class="iso-line iso-crease" data-tone="faint" data-d="crease" d="${paths.crease}"/>` +
	`<path class="iso-line iso-edge" data-tone="${tone}" data-d="outline" d="${paths.outline}"/></g>`;
/** A frame turned about the world's y axis: u starts along ±x and turns down by `angle` degrees. */
const turnedAboutY = (o, angle, from) => {
	const t = angle * DEG;
	return G.frameOf(
		o,
		[0, 1, 0],
		[from * Math.cos(t), 0, -Math.sin(t)],
		[from * Math.sin(t), 0, Math.cos(t)],
	);
};
const Ln = (d, style) => k.lineSvg(d, style);
const Dots = (points, style) => k.dotsSvg(points, style);
const byDepth = (points) =>
	[...points].sort((a, b) => k.depthOf([a[0], a[1], 0], P) - k.depthOf([b[0], b[1], 0], P));
const UP = (o) => G.frameOf(o, [0, 0, 1], [1, 0, 0], [0, 1, 0]);
const ALONG_X = (o) => G.frameOf(o, [1, 0, 0], [0, 1, 0], [0, 0, 1]);
const ALONG_Y = (o) => G.frameOf(o, [0, 1, 0], [1, 0, 0], [0, 0, 1]);
/** The point on a horizontal circle that faces the viewer, turned by `turn` radians. */
const facing = Math.atan2(V[1], V[0]);
const onCircle = (cx, cy, r, z, turn = 0) => [
	cx + r * Math.cos(facing + turn),
	cy + r * Math.sin(facing + turn),
	z,
];

const R = A.recorder(P);
const record = R.solid;
function put(name, ref, svg, shapes, { bias = 0 } = {}) {
	return R.put({ name, at: ref, bias, svg, shapes, piece: "gauge" });
}

/** A turned part: `profile` is its half-section along F's axis. */
function turned(name, F, profile, style = {}, { extra = "", inner = "", bias = 0, owner } = {}) {
	const paths = G.solidOf(profile, F, P);
	const mid = (profile[0][0] + profile[profile.length - 1][0]) / 2;
	const shape = record(A.solid(F, profile, { name, owner }));
	put(
		name,
		G.add3(F.o, G.mul3(F.a, mid)),
		S(paths, { tone: "hi", ...style, inner: inner ? Ln(inner, { tone: "faint" }) : "" }) + extra,
		[shape],
		{ bias },
	);
	return shape;
}

/** A ring round a turned part, from `rIn` (its host's radius) to `rOut`. */
function collar(name, F, [s0, s1], rIn, rOut, style = {}, { extra = "", bias = 0, owner } = {}) {
	const shape = record(A.ring(F, s0, s1, rIn, rOut, { name, owner }));
	put(
		name,
		G.add3(F.o, G.mul3(F.a, (s0 + s1) / 2)),
		S(G.ringBand(s0, s1, rIn, rOut, F, P), { tone: "mid", ...style }) + extra,
		[shape],
		{ bias },
	);
	return shape;
}

/** A box standing on the floor plane. */
function box(
	name,
	plan,
	z,
	h,
	style = {},
	{ extra = "", bias = 0, bevel = 0.5, steps = 3, owner } = {},
) {
	const centre = [plan.x + plan.w / 2, plan.y + plan.d / 2, z + h / 2];
	const shape = record(A.slab(plan, z, h, { name, owner }, steps));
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
function post(
	name,
	[x, y],
	r,
	z,
	h,
	style = {},
	{ extra = "", bias = 0, steps = 28, bevel = 0, owner } = {},
) {
	const shape = record(A.cylinder(x, y, r, z, h, { name, owner }));
	put(
		name,
		[x, y, z + h / 2],
		S(k.cylinder(x, y, r, z, h, P, steps, bevel), { tone: "mid", ...style }) + extra,
		[shape],
		{ bias },
	);
	return shape;
}

function flangeAt(name, centre, axis, r, thick, { tone = "hi", owner } = {}) {
	const F = G.frameAlong(centre, axis);
	const toward = G.dot3(F.a, V) > 0 ? thick / 2 : -thick / 2;
	const bolts =
		Math.abs(G.dot3(F.a, V)) > 0.12
			? Dots(G.dotsOf(F, toward, r * 0.72, 4, P, { all: true }), { size: 0.4 })
			: "";
	put(name, centre, S(G.disc(-thick / 2, thick / 2, r, F, P), { tone }) + bolts, [
		record(A.disc(F, -thick / 2, thick / 2, r, { name, owner })),
	]);
}

/** A pipe through `control`, flanged at both ends, drawn in depth-sortable pieces. */
function pipe(name, control, r, { tone = "hi", flangeR = 1.6, bend = 2.8 } = {}) {
	const line = G.fillet(control, Math.max(r * bend, 3), 12, { P, tube: r });
	const total = G.pathLength(line);
	const thick = Math.max(1, r * 0.6);
	const collars = [0, total].map((along, index) => {
		const sign = index ? 1 : -1;
		const tangent = G.tangentAlong(line, along);
		return {
			centre: G.add3(G.pointAlong(line, along), G.mul3(tangent, (-sign * thick) / 2)),
			tangent,
			gap: index ? [total - thick, total] : [0, thick],
		};
	});
	const gaps = collars.map(({ gap }) => gap);
	R.route(name, line, r, { owner: name, gaps, rims: [r * flangeR, r * flangeR], piece: "gauge" });
	tubePieces(line, r, P, { maxLength: 22, spacing: 1.4, gaps }).forEach((part, index) =>
		put(`${name}:${index}`, part.mid, tubeSvg(part, { tone }), [A.tube(part.points, part.radii)]),
	);
	collars.forEach(({ centre, tangent }, index) =>
		flangeAt(`${name}.flange${index}`, centre, tangent, r * flangeR, thick, { tone, owner: name }),
	);
	return line;
}

/* ---------------------------------------------------------------- bench */

function bench() {
	const out = [`<path class="iso-halo" d="${k.haloOf(PLATE, -PLATE_H - FOOT_H, PLATE_H, P)}"/>`];
	for (const [x, y] of byDepth(k.corners(PLATE, 20))) {
		out.push(S(k.cylinder(x, y, 7, -PLATE_H - FOOT_H, 1.6, P, 28), { tone: "lo" }));
		out.push(
			S(k.cylinder(x, y, 5.4, -PLATE_H - FOOT_H + 1.6, FOOT_H - 1.6, P, 28), { tone: "mid" }),
		);
	}
	out.push(S(k.slabOf(PLATE, -PLATE_H, PLATE_H, P, 8, 1.6), { tone: "mid" }));
	out.push(Ln(k.planOutline(k.insetPlan(PLATE, 5), 0, P), { tone: "lo" }));
	const screws = k.corners(PLATE, 10);
	out.push(Ln(screws.map(([x, y]) => k.ring(x, y, 2.2, 0, P, 16)).join(""), { tone: "lo" }));
	out.push(
		Dots(
			screws.map(([x, y]) => at([x, y, 0])),
			{ size: 0.5 },
		),
	);
	// The maker's plate, front left: three rule lines stand for its print.
	const plate = { x: -112, y: 18, w: 46, d: 12, r: 1.5 };
	out.push(S(k.slabOf(plate, 0, 0.8, P, 4), { tone: "lo", crease: "none" }));
	out.push(Ln(k.planOutline(k.insetPlan(plate, 1.6), 0.8, P), { tone: "faint" }));
	out.push(
		Ln(
			[
				k.lineOnTop([plate.x + 5, plate.y + 4], [plate.x + 30, plate.y + 4], 0.8, P),
				k.lineOnTop([plate.x + 5, plate.y + 6.4], [plate.x + 36, plate.y + 6.4], 0.8, P),
				k.lineOnTop([plate.x + 5, plate.y + 8.8], [plate.x + 22, plate.y + 8.8], 0.8, P),
			].join(""),
			{ tone: "lo", free: true },
		),
	);
	out.push(
		Dots([at([plate.x + 2.6, plate.y + 6, 0.8]), at([plate.x + plate.w - 2.6, plate.y + 6, 0.8])], {
			size: 0.45,
		}),
	);
	// A ruler strip along the front, ticks every 4, a long one every fifth.
	const strip = { x: -58, y: 24, w: 64, d: 6, r: 1 };
	out.push(S(k.slabOf(strip, 0, 0.6, P, 3), { tone: "lo", crease: "none" }));
	const ticks = k.topTicks(
		strip.x + 4,
		strip.x + strip.w - 4,
		4,
		5,
		strip.y + 0.8,
		0.6,
		[2, 3.6],
		P,
	);
	out.push(Ln(ticks.minor, { tone: "lo" }), Ln(ticks.major, { tone: "mid" }));
	out.push(
		Dots([at([strip.x + 2, strip.y + 3, 0.6]), at([strip.x + strip.w - 2, strip.y + 3, 0.6])], {
			size: 0.45,
		}),
	);
	record(A.slab(PLATE, -PLATE_H, PLATE_H, { name: "stand.plate" }));
	return out.join("");
}

/* ----------------------------------------------------------------- mast */

function mast() {
	const foot = { x: MAST[0] - 8, y: MAST[1] - 8, w: 16, d: 16, r: 2.5 };
	box(
		"mast.foot",
		foot,
		0,
		5,
		{},
		{
			extra: Dots(
				k.corners(foot, 3).map(([x, y]) => at([x, y, 5])),
				{ size: 0.45 },
			),
			bevel: 0.6,
		},
	);
	const top = COLLECTOR.cone + 6;
	post(
		"mast.post",
		MAST,
		MAST_R,
		5,
		top - 5,
		{ crease: "none" },
		{
			extra: Ln([46, 102].map((z) => k.sideArc(MAST[0], MAST[1], MAST_R, z, P, 16)).join(""), {
				tone: "faint",
			}),
		},
	);
	post("mast.cap", MAST, MAST_R + 0.6, top, 2, {}, { bevel: 0.4 });
}

/* ------------------------------------------------------------ collector */

function collector() {
	const F = UP([XL, 0, 0]);
	const { spout, neck, cone, rim, r, wall } = COLLECTOR;
	turned("collector.spout", F, [
		[spout, 1.7],
		[neck, 1.7],
	]);
	// The funnel and its receiver, cut where the clamp ring wraps it.
	const ring = [cone + 2, cone + 6];
	turned(
		"collector.funnel",
		F,
		[
			[neck, 2.6],
			[cone, r],
			[ring[0], r],
		],
		{ tone: "hi" },
	);
	collar("collector.clamp", F, ring, r, r + 1.4, { tone: "mid" });
	// Looking in: the far inside wall down to where the funnel starts, then the funnel.
	const mouth = G.circleOf(F, rim, r - wall, P);
	const funnel = G.circleOf(F, cone, r - wall, P);
	const inside =
		`<g clip-path="url(#rg-collector)"><path class="rg-cavity-wall" d="${mouth}"/><path class="rg-cavity" d="${funnel}"/></g>` +
		Ln(mouth, { tone: "lo" });
	turned(
		"collector.body",
		F,
		[
			[ring[1], r],
			[rim, r],
		],
		{ tone: "hi" },
		{ extra: inside },
	);
	const from = MAST[1] + MAST_R - 0.2;
	box(
		"collector.arm",
		{ x: XL - 3, y: from, w: 6, d: -(r + 1.2) - from, r: 1 },
		ring[0],
		4,
		{},
		{
			extra: Dots([at([XL, from + 3, ring[1]])], { size: 0.45 }),
		},
	);
}

/* --------------------------------------------------------- tipping bucket */

/** The seesaw's parts in its own frame: u along the bench, v up, extruded along y. */
const CUP_PARTS = (() => {
	const { half, depth, floor, divider } = CUP;
	const side = [
		[-half, floor[1]],
		[half, floor[1]],
		[0, divider],
	];
	return [
		{ name: "back", polygon: side, s: [-depth - 0.6, -depth], tone: "mid" },
		{
			name: "floor",
			polygon: [
				[-half, floor[0]],
				[half, floor[0]],
				[half, floor[1]],
				[-half, floor[1]],
			],
			s: [-depth, depth],
			tone: "hi",
		},
		{
			name: "divider",
			polygon: [
				[-0.5, floor[1]],
				[0.5, floor[1]],
				[0.5, divider],
				[-0.5, divider],
			],
			s: [-depth, depth],
			tone: "hi",
		},
		{ name: "front", polygon: side, s: [depth, depth + 0.6], tone: "hi", glass: true },
	];
})();

/** The seesaw's frame at `tilt` degrees: +tilt lowers the +x end. */
const cupFrame = (tilt) => turnedAboutY([XL, 0, PIVOT], tilt, 1);

function tipper() {
	// The tray it tips into: a floor and four walls, open on top.
	const [z0, z1] = TRAY_Z;
	const T = TRAY_WALL;
	const floorTop = z0 + 1.6;
	// The drain the drops run to, in the middle of the floor.
	const drain = G.circleOf(UP([XL, 0, 0]), floorTop, 2.6, P);
	box(
		"tray.floor",
		{ ...TRAY, r: 0.8 },
		z0,
		floorTop - z0,
		{ tone: "mid", className: "rg-floor" },
		{ bevel: 0.4, extra: `<path class="rg-hole" d="${drain}"/>` + Ln(drain, { tone: "lo" }) },
	);
	const walls = {
		Back: { x: TRAY.x, y: TRAY.y, w: TRAY.w, d: T, r: 0.3 },
		Front: { x: TRAY.x, y: TRAY.y + TRAY.d - T, w: TRAY.w, d: T, r: 0.3 },
		Left: { x: TRAY.x, y: TRAY.y + T, w: T, d: TRAY.d - 2 * T, r: 0.2 },
		Right: { x: TRAY.x + TRAY.w - T, y: TRAY.y + T, w: T, d: TRAY.d - 2 * T, r: 0.2 },
	};
	for (const [side, plan] of Object.entries(walls))
		box(
			`tray.wall${side}`,
			plan,
			floorTop,
			z1 - floorTop,
			{ tone: "mid" },
			{ bevel: 0.3, steps: 2 },
		);
	const from = MAST[1] + MAST_R - 0.2;
	box(
		"tray.arm",
		{ x: XL - 3, y: from, w: 6, d: TRAY.y - from + 0.2, r: 1 },
		z0 + 1,
		5,
		{},
		{
			extra: Dots([at([XL, from + 3, z0 + 6])], { size: 0.45 }),
		},
	);
	// Two pillars carry the axle; stop screws under each end set the tilt.
	for (const y of [-CUP.depth - 3, CUP.depth + 3]) {
		const plan = { x: XL - 2, y: y - 1.5, w: 4, d: 3, r: 0.6 };
		box(
			`tipper.pillar${y < 0 ? "Back" : "Front"}`,
			plan,
			floorTop,
			PIVOT + 3 - floorTop,
			{ tone: "mid" },
			{
				extra: Dots([at([XL, y, PIVOT + 3])], { size: 0.45 }),
			},
		);
	}
	const AX = ALONG_Y([XL, 0, PIVOT]);
	turned(
		"tipper.axle",
		AX,
		[
			[-CUP.depth - 1.5, 1.1],
			[CUP.depth + 1.5, 1.1],
		],
		{ tone: "lo" },
	);
	// The axle's bearing caps, on the outside of each pillar.
	for (const sign of [-1, 1]) {
		const face = sign * (CUP.depth + 4.5);
		const span = sign < 0 ? [face - 1, face] : [face, face + 1];
		turned(
			`tipper.bearing${sign < 0 ? "Back" : "Front"}`,
			AX,
			[
				[span[0], 1.9],
				[span[1], 1.9],
			],
			{ tone: "mid" },
		);
	}
	for (const x of STOPS) {
		const side = x < XL ? "Left" : "Right";
		const nut = [floorTop + 3.4, floorTop + 5.2];
		post(
			`tipper.stop${side}`,
			[x, 0],
			1.1,
			floorTop,
			nut[0] - floorTop,
			{ tone: "lo", crease: "none" },
			{ steps: 16 },
		);
		post(`tipper.nut${side}`, [x, 0], 2.3, nut[0], nut[1] - nut[0], { tone: "mid" }, { steps: 6 });
		post(
			`tipper.stopUpper${side}`,
			[x, 0],
			1.1,
			nut[1],
			STOP_TOP - 1.4 - nut[1],
			{ tone: "lo", crease: "none" },
			{ steps: 16 },
		);
		post(
			`tipper.stopHead${side}`,
			[x, 0],
			1.6,
			STOP_TOP - 1.4,
			1.4,
			{ tone: "mid" },
			{ steps: 16 },
		);
	}
	// The seesaw at rest, left cup up under the spout; the live code rebuilds it as it tips.
	const F = cupFrame(CUP.tilt);
	const parts = CUP_PARTS.map(({ name, polygon, s: [s0, s1], tone, glass }) =>
		slots(G.prismOf(F, polygon, s0, s1, P), {
			tone,
			name,
			className: glass ? "rg-glass" : undefined,
		}),
	);
	// Drops in the left cup lie behind the divider, drops in the right cup in front of it.
	parts.splice(2, 0, `<g data-slot="cup0"></g>`);
	parts.splice(4, 0, `<g data-slot="cup1"></g>`);
	put(
		"tipper.cup",
		[XL, 0, PIVOT + 6],
		`<g data-part="cup">${parts.join("")}</g>`,
		CUP_PARTS.map(({ name, polygon, s: [s0, s1] }) =>
			record(A.prism(F, polygon, s0, s1, { name: `tipper.cup.${name}` })),
		),
	);
}

/* ---------------------------------------------------------------- meter */

function meter() {
	const screws = k.corners(METER, 3.2);
	box(
		"meter.body",
		METER,
		METER_Z[0],
		METER_Z[1] - METER_Z[0],
		{ tone: "hi" },
		{
			bevel: 1,
			steps: 4,
			extra:
				Dots(
					screws.map(([x, y]) => at([x, y, METER_Z[1]])),
					{ size: 0.45 },
				) +
				// The flow arrow cast in its front face, pointing the way the water goes.
				`<g transform="${k.sideMatrix([XM, METER.y + METER.d], (METER_Z[0] + METER_Z[1]) / 2, P, "left")}">` +
				`<path class="iso-line" data-tone="lo" d="M-6 -1.1H2.2V-2.8L6.2 0L2.2 2.8V1.1H-6Z"/></g>`,
		},
	);
	// Each port: a neck from the body, then a union collar the pipe's flange bolts to.
	const F = ALONG_X([XM, 0, PIPE_Z]);
	for (const sign of [-1, 1]) {
		const face = sign * (METER.w / 2);
		const step = face + sign * 2.4;
		const end = face + sign * PORT;
		const profile = [
			[face, 3.6],
			[step, 3.6],
			[step, 4.6],
			[end, 4.6],
		];
		turned(`meter.port${sign < 0 ? "In" : "Out"}`, F, sign < 0 ? profile.reverse() : profile, {
			tone: "hi",
		});
	}
	const [z0, z1] = REGISTER.z;
	post(
		"meter.register",
		[XM, 0],
		REGISTER.r,
		z0,
		z1 - z0,
		{ tone: "hi" },
		{
			extra:
				Ln(k.knurl(XM, 0, REGISTER.r, z1 - 2.2, z1, 60, P, 0.3), { tone: "lo" }) +
				Ln(k.sideArc(XM, 0, REGISTER.r, z1 - 2.2, P, 32), { tone: "faint" }),
			steps: 48,
			bevel: 0.6,
		},
	);
	// The register's face: a scale, the odometer counting answers, and a tell-tale hand.
	const ticks = k.radialTicks(XM, 0, REGISTER.r - 1.8, 40, 5, z1, [0.9, 1.8], P);
	const face = k.topMatrix([XM, 0], z1, P, "x");
	put(
		"meter.face",
		[XM, 0, z1 + 0.1],
		Ln(k.ring(XM, 0, REGISTER.r - 1.2, z1, P, 48), { tone: "lo" }) +
			Ln(ticks.minor, { tone: "lo" }) +
			Ln(ticks.major, { tone: "mid" }) +
			`<g transform="${face}"><rect class="rg-window" x="-5.2" y="1.4" width="10.4" height="3.8" rx="0.5"/>` +
			`<text class="rg-digits" data-part="ok" x="0" y="4.35" text-anchor="middle">0000</text>` +
			`<g data-part="tell"><path class="iso-line" data-tone="hi" data-free="end" d="M0 1.2V-6.4"/><circle class="rg-hub" r="0.9"/></g></g>`,
		[record(A.cylinder(XM, 0, REGISTER.r - 0.4, z1, 0.2, { name: "meter.face" }))],
		{ bias: 0.5 },
	);
}

/* ------------------------------------------------------------ the tube */

function tube() {
	post("stand.foot", STAND, 8, 0, 4, { tone: "mid" }, { bevel: 0.6, steps: 32 });
	const top = CAP.top[1] + 4;
	// The stand passes through both clamp blocks: drawn in pieces between them.
	const blocks = [CAP.bottom[0] + 1, CAP.top[0] + 1];
	const pieces = [
		[4, blocks[0]],
		[blocks[0] + 6, blocks[1]],
		[blocks[1] + 6, top],
	];
	pieces.forEach(([from, to], index) =>
		post(
			`tube.stand${index}`,
			STAND,
			3.2,
			from,
			to - from,
			{ crease: "none" },
			{
				extra:
					index === 0
						? Ln([30, 46].map((z) => k.sideArc(STAND[0], STAND[1], 3.2, z, P, 16)).join(""), {
								tone: "faint",
							})
						: "",
			},
		),
	);
	post("tube.standCap", STAND, 3.8, top, 2, {}, { bevel: 0.4 });
	const F = UP([XT, 0, 0]);
	for (const [label, [z0, z1]] of [
		["Bottom", CAP.bottom],
		["Top", CAP.top],
	]) {
		turned(
			`tube.cap${label}`,
			F,
			[
				[z0, CAP.r],
				[z1, CAP.r],
			],
			{ tone: "mid" },
			{
				extra: Dots(G.dotsOf(F, z1, CAP.r - 2.2, 6, P, { all: true }), { size: 0.4 }),
				inner: k.sideArc(XT, 0, CAP.r, (z0 + z1) / 2, P, 32),
			},
		);
	}
	turned(
		"tube.stub",
		F,
		[
			[STUB.z[0], STUB.r],
			[STUB.z[1], STUB.r],
		],
		{ tone: "hi" },
	);
	// The glass: its far wall, then whatever is in it, then its near wall.
	const [z0, z1] = TUBE.z;
	const glass = G.solidOf(
		[
			[z0, TUBE.r],
			[z1, TUBE.r],
		],
		F,
		P,
	);
	// Printed graduations, one for each drop the tube holds, every fifth long.
	const marks = [];
	for (let z = z0 + BEAD.pitch, i = 1; z < z1 - 1; z += BEAD.pitch, i++) {
		const half = i % 5 === 0 ? 0.42 : 0.24;
		marks.push(
			k.pathOf(
				Array.from({ length: 7 }, (_, j) =>
					at(onCircle(XT, 0, TUBE.r, z, -0.25 + (j / 6 - 0.5) * half)),
				),
				false,
			),
		);
	}
	const shine = k.pathOf([
		at(onCircle(XT, 0, TUBE.r, z0 + 3, -0.95)),
		at(onCircle(XT, 0, TUBE.r, z1 - 3, -0.95)),
	]);
	put(
		"tube.glass",
		[XT, 0, (z0 + z1) / 2],
		`<path class="rg-cavity" d="${glass.fill}"/><g data-slot="tube"></g>` +
			S(glass, { tone: "hi", className: "rg-glass" }) +
			Ln(marks.join(""), { tone: "mid", free: true }) +
			`<path class="rg-shine" d="${shine}"/>`,
		[
			record(
				A.solid(
					F,
					[
						[z0, TUBE.r],
						[z1, TUBE.r],
					],
					{ name: "tube.glass" },
				),
			),
		],
	);
	// Clamps from the stand to each cap.
	for (const [label, z] of [
		["Bottom", CAP.bottom[0] + 1],
		["Top", CAP.top[0] + 1],
	]) {
		const block = { x: STAND[0] - 4.5, y: STAND[1] - 4.5, w: 9, d: 9, r: 1.6 };
		box(`tube.block${label}`, block, z, 6, {}, { bevel: 0.4 });
		box(
			`tube.arm${label}`,
			{ x: XT - 2.5, y: block.y + block.d, w: 5, d: -CAP.r + 0.3 - (block.y + block.d), r: 0.8 },
			z + 1,
			4,
		);
	}
}

/* ----------------------------------------------------------------- flap */

/** Under the tube, hinged on its +x side: it swings down at the roll and lets the drops go. */
const FLAP = {
	hinge: [XT + 7.5, 0, CAP.bottom[0] - 0.9],
	knuckle: 1.2,
	length: 14.5,
	width: 11,
	thick: 1.2,
	open: 76,
};
const FLAP_PARTS = [
	{
		name: "plate",
		polygon: [
			[FLAP.knuckle - 0.1, -FLAP.thick / 2],
			[FLAP.length, -FLAP.thick / 2],
			[FLAP.length, FLAP.thick / 2],
			[FLAP.knuckle - 0.1, FLAP.thick / 2],
		],
		s: [-FLAP.width / 2, FLAP.width / 2],
	},
];
const flapFrame = (angle) => turnedAboutY(FLAP.hinge, angle, -1);

function flap() {
	const H = ALONG_Y(FLAP.hinge);
	turned(
		"flap.knuckle",
		H,
		[
			[-FLAP.width / 2 - 0.6, FLAP.knuckle],
			[FLAP.width / 2 + 0.6, FLAP.knuckle],
		],
		{ tone: "mid" },
	);
	const F = flapFrame(0);
	put(
		"flap.plate",
		G.add3(FLAP.hinge, [-FLAP.length / 2, 0, 0]),
		`<g data-part="flap">${FLAP_PARTS.map(({ name, polygon, s: [s0, s1] }) => slots(G.prismOf(F, polygon, s0, s1, P), { tone: "hi", name })).join("")}</g>`,
		FLAP_PARTS.map(({ name, polygon, s: [s0, s1] }) =>
			record(A.prism(F, polygon, s0, s1, { name: `flap.${name}` })),
		),
	);
}

/* ---------------------------------------------------------------- clock */

const BEZEL = { depth: 2.2, wall: 1.6 };
const CLOCK_FACE = () => {
	const [cx, cy, cz] = CLOCK.at;
	return k.sideMatrix([cx, cy + 0.3], cz, P, "left");
};

function clock() {
	const [cx, cy, cz] = CLOCK.at;
	// A bench timer: a case on four small feet, its dial on the front.
	for (const [x, y] of byDepth(k.corners(TIMER, 4)))
		post(`timer.foot${x}${y}`, [x, y], 1.8, 0, 1.6, { tone: "lo" }, { steps: 16 });
	box(
		"timer.case",
		TIMER,
		1.6,
		TIMER.h,
		{ tone: "mid" },
		{
			bevel: 0.8,
			steps: 4,
			extra:
				Ln(k.sideSeam(TIMER, TIMER.h - 4, P, 4), { tone: "faint" }) +
				Dots(
					k.corners(TIMER, 3).map(([x, y]) => at([x, y, TIMER.h + 1.6])),
					{ size: 0.45 },
				),
		},
	);
	const F = ALONG_Y([cx, cy, cz]);
	// The dial, seen through the bezel: one turn is one roll, a tick a second, a long tick every five.
	const ticks = [];
	const long = [];
	const opening = CLOCK.r - BEZEL.wall;
	const outer = opening - 0.8;
	for (let i = 0; i < 20; i++) {
		const a = (i / 20) * Math.PI * 2;
		const inner = i % 5 === 0 ? outer - 3 : outer - 1.8;
		const list = i % 5 === 0 ? long : ticks;
		list.push(
			`M${(Math.sin(a) * inner).toFixed(2)} ${(-Math.cos(a) * inner).toFixed(2)}L${(Math.sin(a) * outer).toFixed(2)} ${(-Math.cos(a) * outer).toFixed(2)}`,
		);
	}
	const glass = G.circleOf(F, BEZEL.depth, opening, P);
	put(
		"timer.bezel",
		[cx, cy + BEZEL.depth / 2, cz],
		S(G.ringBand(0, BEZEL.depth, opening, CLOCK.r, F, P), { tone: "mid" }) +
			`<clipPath id="rg-dial"><path d="${glass}"/></clipPath>` +
			`<g clip-path="url(#rg-dial)"><path class="rg-cavity-wall" d="${glass}"/>` +
			`<g transform="${CLOCK_FACE()}">` +
			`<circle class="rg-dial" r="${opening}"/>` +
			`<path class="iso-line" data-tone="lo" data-free="" d="${ticks.join("")}"/>` +
			`<path class="iso-line" data-tone="hi" data-free="" d="${long.join("")}"/>` +
			`<g data-part="hand"><path class="iso-line rg-hand" data-tone="lit" data-free="" d="M0 2.4V-${(outer - 1).toFixed(1)}"/><circle class="rg-hub" r="1"/></g>` +
			`</g></g>` +
			Ln(glass, { tone: "lo" }),
		[
			record(A.ring(F, 0, BEZEL.depth, opening, CLOCK.r, { name: "timer.bezel" })),
			record(A.disc(F, 0, 0.3, opening, { name: "timer.dial" })),
		],
	);
	// A start button on top.
	post(
		"timer.button",
		[cx + 9, TIMER.y + TIMER.d / 2],
		2.4,
		TIMER.h + 1.6,
		2.2,
		{ tone: "hi" },
		{ steps: 20, bevel: 0.4 },
	);
}

/* ---------------------------------------------------------------- bucket */

const BUCKET_MOUTH = () => {
	const [z0, z1] = BUCKET.z;
	const lip = z1 - 2.4;
	const r = BUCKET.r[0] + ((lip - z0) / (z1 - z0)) * (BUCKET.r[1] - BUCKET.r[0]) - 0.2;
	return G.circleOf(UP([...BUCKET.at, 0]), z1, r, P);
};

function bucket() {
	const [bx, by] = BUCKET.at;
	box(
		"bucket.plinth",
		PLINTH,
		0,
		BUCKET.z[0],
		{ tone: "lo" },
		{
			bevel: 0.6,
			steps: 4,
			extra: k.faceTextSvg(
				k.sideMatrix([PLINTH.x + PLINTH.w - 10, PLINTH.y + PLINTH.d], BUCKET.z[0] - 1.2, P, "left"),
				"R2",
				{
					size: 3,
					tone: "mid",
				},
			),
		},
	);
	const F = UP([bx, by, 0]);
	const [z0, z1] = BUCKET.z;
	// The pail, its rolled rim, then what you see over the rim: the far wall and the water.
	const lip = z1 - 2.4;
	const radiusAt = (z) => BUCKET.r[0] + ((z - z0) / (z1 - z0)) * (BUCKET.r[1] - BUCKET.r[0]);
	turned(
		"bucket.body",
		F,
		[
			[z0, BUCKET.r[0]],
			[lip, radiusAt(lip)],
		],
		{ tone: "hi", lit: true },
	);
	const inner = radiusAt(lip) - 0.2;
	const mouth = G.circleOf(F, z1, inner, P);
	collar(
		"bucket.rim",
		F,
		[lip, z1],
		radiusAt(lip),
		radiusAt(lip) + 1.6,
		{ tone: "hi", lit: true },
		{
			extra:
				`<g clip-path="url(#rg-bucket)"><path class="rg-cavity-wall" d="${mouth}"/>` +
				`<path class="rg-water" data-part="water" d="${G.circleOf(F, z0 + 3, radiusAt(z0 + 3) - 0.2, P)}"/></g>` +
				Ln(mouth, { tone: "lo" }),
		},
	);
	// An ear each side, and the bail hooked through them, lying back over the far rim.
	const away = [-Math.cos(AZIMUTH * DEG), -Math.sin(AZIMUTH * DEG), 0];
	const across = [-Math.sin(AZIMUTH * DEG), Math.cos(AZIMUTH * DEG), 0];
	const earZ = z1 - 4.2;
	const centre = [bx, by, earZ];
	const wall = radiusAt(earZ);
	const reach = BAIL.ear;
	for (const sign of [-1, 1]) {
		const name = `bucket.ear${sign < 0 ? "Left" : "Right"}`;
		const axis = G.mul3(across, sign);
		const E = G.frameAlong(G.add3(centre, G.mul3(axis, wall - 0.1)), axis);
		const length = reach - wall + 0.1;
		put(
			name,
			G.add3(centre, G.mul3(axis, (wall + reach) / 2)),
			S(G.disc(0, length, 1.5, E, P), { tone: "hi", lit: true }),
			[record(A.disc(E, 0, length, 1.5, { name }))],
		);
	}
	const lie = G.add3(G.mul3(away, Math.cos(BAIL.lie * DEG)), [0, 0, Math.sin(BAIL.lie * DEG)]);
	const out = (sign) => G.add3(centre, G.mul3(across, sign * (reach + BAIL.hook)));
	const arc = Array.from({ length: 33 }, (_, i) => {
		const t = (i / 32) * Math.PI;
		const r = reach + BAIL.hook;
		return G.add3(centre, G.add3(G.mul3(across, -r * Math.cos(t)), G.mul3(lie, r * Math.sin(t))));
	});
	const route = G.fillet(
		[
			G.add3(centre, G.mul3(across, -reach)),
			...arc.slice(0, 1),
			...arc.slice(1, -1),
			out(1),
			G.add3(centre, G.mul3(across, reach)),
		],
		1.2,
		6,
		{ P, tube: BAIL.r },
	);
	R.route("bucket.bail", route, BAIL.r, { owner: "bucket.bail", limp: false, piece: "gauge" });
	tubePieces(route, BAIL.r, P, { maxLength: 10, spacing: 0.8 }).forEach((part, index) =>
		put(`bucket.bail:${index}`, part.mid, tubeSvg(part, { tone: "hi" }), [
			A.tube(part.points, part.radii),
		]),
	);
}

/* ------------------------------------------------------------- the pipes */

const PIPES = [];
function pipes() {
	PIPES.push(
		pipe(
			"pipe.in",
			[
				[XL, 0, TRAY_Z[0]],
				[XL, 0, PIPE_Z],
				[XM - METER.w / 2 - PORT, 0, PIPE_Z],
			],
			PIPE_R,
		),
	);
	PIPES.push(
		pipe(
			"pipe.out",
			[
				[XM + METER.w / 2 + PORT, 0, PIPE_Z],
				[XT, 0, PIPE_Z],
				[XT, 0, STUB.z[1]],
			],
			PIPE_R,
		),
	);
}

/* ------------------------------------------------------------- assemble */

const back = bench();
mast();
collector();
tipper();
meter();
pipes();
tube();
flap();
clock();
bucket();

A.settle(R, P);
R.items.sort((a, b) => a.key - b.key);

// Falling drops go just in front of whatever they fall into, clipped to its mouth below the rim.
const slotAfter = {
	"collector.body": ["collector"],
	"tray.floor": ["tray"],
	"tray.wallBack": ["tray"],
	"tray.wallLeft": ["tray"],
	"bucket.rim": ["bucket"],
};
const above = (cy) => `<rect x="-${W}" y="-${H}" width="${W * 3}" height="${H + cy}"/>`;
const mouthClip = (id, d, cy) => `<clipPath id="${id}"><path d="${d}"/>${above(cy)}</clipPath>`;
const centreY = (point) => at(point)[1];
const CLIPS =
	`<defs>` +
	`<clipPath id="rg-collector"><path d="${G.circleOf(UP([XL, 0, 0]), COLLECTOR.rim, COLLECTOR.r - COLLECTOR.wall, P)}"/></clipPath>` +
	`<clipPath id="rg-tray"><path d="${k.planOutline(k.insetPlan(TRAY, 1.2), TRAY_Z[1], P)}"/></clipPath>` +
	`<clipPath id="rg-bucket"><path d="${BUCKET_MOUTH()}"/></clipPath>` +
	mouthClip(
		"rg-collector-fall",
		G.circleOf(UP([XL, 0, 0]), COLLECTOR.rim, COLLECTOR.r - COLLECTOR.wall, P),
		centreY([XL, 0, COLLECTOR.rim]),
	) +
	mouthClip(
		"rg-tray-fall",
		k.planOutline(k.insetPlan(TRAY, 1.2), TRAY_Z[1], P),
		centreY([XL, 0, TRAY_Z[1]]),
	) +
	mouthClip("rg-bucket-fall", BUCKET_MOUTH(), centreY([...BUCKET.at, BUCKET.z[1]])) +
	`</defs>`;
// Each slot goes after the last item it must be drawn over.
const slotAt = new Map();
for (const [name, slots] of Object.entries(slotAfter)) {
	const index = R.items.findIndex((item) => item.name === name);
	for (const slot of slots) slotAt.set(slot, Math.max(slotAt.get(slot) ?? -1, index));
}
// Each stage of the pipeline is a group of parts the key can light up.
const GROUPS = [
	["browser", /^(collector|tipper|tray|mast)\./],
	["edge", /^(meter|pipe)\./],
	["stream", /^(tube|flap|timer|stand\.foot)/],
	["table", /^bucket\./],
];
const groupOf = (name) => GROUPS.find(([, pattern]) => pattern.test(name))?.[0];
const items = R.items.map((item, index) => {
	const slots = [...slotAt].filter(([, after]) => after === index).map(([slot]) => slot);
	const group = groupOf(item.name);
	return `<g data-name="${item.name}"${group ? ` data-group="${group}"` : ""}>${item.svg}</g>${slots.map((slot) => `<g data-slot="${slot}" clip-path="url(#rg-${slot}-fall)"></g>`).join("")}`;
});
const BODY = CLIPS + `<g data-name="bench" data-group="bench">${back}</g>` + items.join("");
if (process.argv.includes("--sizes")) {
	const sizes = R.items.map((item) => [item.name, item.svg.length]).sort((a, b) => b[1] - a[1]);
	console.log("back", back.length, "clips", CLIPS.length, "total", BODY.length);
	for (const [name, size] of sizes.slice(0, 25)) console.log(String(size).padStart(7), name);
}

const PREVIEW_CSS = `
.iso{--rg-cavity:#121212;--rg-cavity-wall:#0d0d0d}
.iso[data-theme="light"]{--rg-cavity:#c9c9c4;--rg-cavity-wall:#dadad6}
.rg-cavity{fill:var(--rg-cavity);stroke:none}
.rg-cavity-wall{fill:var(--rg-cavity-wall);stroke:none}
.rg-glass>.iso-fill{fill:var(--anatomy-paper);fill-opacity:.25}
.rg-glass>.iso-shade,.rg-glass>.iso-top{fill-opacity:.25}
.rg-glass>.iso-edge{stroke:var(--anatomy-mid)}
.rg-dial{fill:var(--anatomy-face);stroke:var(--anatomy-lo);stroke-width:.3}
.rg-hand{stroke-width:1}
.rg-shine{fill:none;stroke:var(--anatomy-face);stroke-width:1.4;stroke-linecap:round;opacity:.8}
.rg-window{fill:var(--anatomy-shade-0);stroke:var(--anatomy-lo);stroke-width:.3}
.rg-digits{fill:var(--anatomy-hi);font:500 3px var(--anatomy-mono)}
.rg-hub{fill:var(--anatomy-hi)}
.rg-ring{fill:none;stroke:var(--anatomy-lo);stroke-width:var(--anatomy-weight)}
.rg-floor>.iso-top{fill:var(--rg-cavity)}
.rg-hole{fill:#9a9591}
.rg-water{fill:var(--anatomy-shade-1);stroke:var(--anatomy-lo);stroke-width:.4}
`;

/* ---------------------------------------------------------------- write */

const round = (value) =>
	Array.isArray(value)
		? value.map(round)
		: typeof value === "number"
			? Math.round(value * 1e4) / 1e4
			: value;
const DATA = {
	projection: { origin: P.origin, scale: P.scale, azimuth: P.azimuth, elevation: P.elevation },
	drop: DROP,
	collector: {
		at: [XL, 0],
		rim: COLLECTOR.rim,
		mouth: COLLECTOR.r - COLLECTOR.wall,
		spout: COLLECTOR.spout,
	},
	cup: {
		pivot: [XL, 0, PIVOT],
		tilt: CUP.tilt,
		half: CUP.half,
		floor: CUP.floor[1],
		slots: CUP_SLOTS,
		parts: CUP_PARTS.map(({ name, polygon, s: span }) => ({ name, polygon, s: span })),
	},
	tray: {
		at: [XL, 0],
		floor: TRAY_Z[0] + 1.6,
		inner: [TRAY.w / 2 - TRAY_WALL, TRAY.d / 2 - TRAY_WALL],
	},
	pipes: PIPES.map((line) => round(G.pathLength(line))),
	tube: { at: [XT, 0], z: TUBE.z, pitch: BEAD.pitch, outlet: CAP.bottom[0] },
	flap: { hinge: FLAP.hinge, open: FLAP.open, parts: FLAP_PARTS },
	bucket: { at: BUCKET.at, z: BUCKET.z, r: BUCKET.r, lip: BUCKET.z[1] - 2.4 },
};
const REST = {
	cup: CUP_PARTS.map(({ polygon, s: [s0, s1] }) =>
		G.prismOf(cupFrame(CUP.tilt), polygon, s0, s1, P),
	),
	flap: FLAP_PARTS.map(({ polygon, s: [s0, s1] }) => G.prismOf(flapFrame(0), polygon, s0, s1, P)),
};
const HEAD = "// Written by scripts/rain-gauge.mjs: re-run it rather than editing this file.\n";
writeFileSync(
	join(FEATURE, "art.gen.ts"),
	`${HEAD}\n/** The drawing at rest: every part that stands still, the slots drops are drawn into, and the parts the live code moves. */\nexport const SVG =\n\t${JSON.stringify(BODY)};\n`,
);
writeFileSync(
	join(FEATURE, "data.gen.ts"),
	`${HEAD}\n/** The drawing's box, in viewBox units. */\nexport const WIDTH = ${W};\nexport const HEIGHT = ${H};\n\n` +
		`/** Where the moving parts are, in the drawing's world units, and the camera that draws them. */\nexport const DATA = ${JSON.stringify(DATA)} as const;\n\n` +
		`/** The tipping bucket and the flap at rest, as the build drew them: geometry.test.ts holds the page's port to these. */\nexport const REST = ${JSON.stringify(REST)};\n`,
);

const preview = option("--preview");
if (preview) {
	mkdirSync(preview, { recursive: true });
	for (const theme of ["dark", "light"]) {
		const svg = k.figureSvg({ width: W, height: H, label: "Rain gauge", body: BODY });
		const plate = k.plateHtml({
			fig: "Fig 1",
			title: "Rain gauge",
			hint: "Tap to send an event",
			readout: "next roll 0:20",
			body: `<div class="iso-stage">${svg}</div>`,
		});
		const page = k.pageHtml({
			title: "Rain gauge",
			theme,
			body: `<style>${PREVIEW_CSS}</style>${plate}`,
		});
		writeFileSync(
			join(preview, theme === "light" ? "rain-gauge-light.html" : "rain-gauge.html"),
			page,
		);
	}
	console.log(
		"wrote previews to",
		preview,
		`${R.items.length} items`,
		`scale ${G.scaleOf(P).toFixed(3)}`,
	);
}

A.auditOrExit(R, P, {});
