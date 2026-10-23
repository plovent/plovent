/**
 * The install form's diagram, drawn with Anatomy's kit (scripts/anatomy):
 * writes src/components/install-scene/art.gen.ts, the drawing, and data.gen.ts,
 * its size and where each piece's label goes. Re-run it rather than editing
 * them.
 *
 *   node scripts/install-scene.mjs                  write the drawing
 *   node scripts/install-scene.mjs --preview <dir>  and a standalone page to check it in
 *
 * What an install makes, laid out across the page as the events run: the
 * sites, then the deployment's Worker, its Pipelines streams and the R2
 * bucket that holds its tables. In front, what serves beside them: the
 * sign-in Worker and its D1, the queue, the daily job's container, and the
 * token that can only redeploy the Workers. Each wears Cloudflare's own
 * product icon on its top face (cloudflare-docs, src/icons, CC BY 4.0, at
 * 289645c66b); the sites, not the install's, wear a browser of our own. All
 * the install makes, names and all, stands in plovent's ground (GROUND: the
 * page draws it); the events cross into it from the sites as lights along
 * the path, coloured by stage as the hero's rack colours them. The names are
 * the page's, laid over the drawing, so they follow what is typed.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as k from "./anatomy/iso-kit.mjs";
import { ICONS as CLOUDFLARE } from "./install-scene-icons.mjs";

/** The sites' own mark: a browser window, a page in it. Lines in its ink, a block filled. */
const SITES_ICON = {
	width: 40,
	height: 32,
	body:
		'<path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round" d="M4 2.5h32a2.5 2.5 0 0 1 2.5 2.5v22a2.5 2.5 0 0 1-2.5 2.5H4A2.5 2.5 0 0 1 1.5 27V5A2.5 2.5 0 0 1 4 2.5ZM1.5 9.5h37"/>' +
		'<circle cx="6" cy="6" r="1.3"/><circle cx="10" cy="6" r="1.3"/><circle cx="14" cy="6" r="1.3"/>' +
		'<path d="M7 14h11v10H7z"/>' +
		'<path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M23 15h10M23 19.5h10M23 24h6"/>',
};
const ICONS = { ...CLOUDFLARE, sites: SITES_ICON };

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), "../src/components/install-scene");
const option = (name) => {
	const at = process.argv.indexOf(name);
	return at === -1 ? null : process.argv[at + 1];
};

const W = 1100;
const H = 372;
/** Along the row, one step: the main row runs (1, -1), across the screen. */
const STEP = 30;
/** The front row, toward the viewer. */
const FRONT = 26;

/** A point `i` steps along the main row, `f` steps toward the viewer, at height `z`. */
const at = (i, f = 0, z = 0) => [i * STEP + f * FRONT, -i * STEP + f * FRONT, z];

/** Each piece: where it stands, its plan and height, its icon, and which side its label goes. */
const PIECES = [
	{
		id: "sites",
		kind: "box",
		i: -0.35,
		f: 0,
		w: 17,
		d: 13,
		h: 1.2,
		icon: "sites",
		outside: true,
		label: "above",
	},
	{ id: "worker", kind: "box", i: 1, f: 0, w: 16, d: 16, h: 7, icon: "workers", label: "above" },
	{
		id: "streams",
		kind: "stack",
		i: 2,
		f: 0,
		w: 15,
		d: 15,
		h: 2,
		layers: 3,
		icon: "pipelines",
		label: "above",
	},
	{ id: "bucket", kind: "cylinder", i: 3, f: 0, r: 8.5, h: 9, icon: "r2", label: "above" },
	{ id: "auth", kind: "box", i: 0.45, f: 1, w: 12, d: 12, h: 5, icon: "workers", label: "below" },
	{ id: "database", kind: "cylinder", i: 0.85, f: 1, r: 4.6, h: 4, icon: "d1", label: null },
	{ id: "queue", kind: "box", i: 1.6, f: 1, w: 12, d: 12, h: 4, icon: "queues", label: "below" },
	{
		id: "daily",
		kind: "box",
		i: 2.6,
		f: 1,
		w: 12,
		d: 12,
		h: 6,
		icon: "containers",
		label: "below",
	},
	{ id: "token", kind: "box", i: 3.6, f: 1, w: 10, d: 10, h: 1.6, icon: "api", label: "below" },
];

/** The links between pieces, from and to, each running along the ground, `flow` for the events. */
const LINKS = [
	{ from: "sites", to: "worker", flow: true },
	{ from: "worker", to: "streams", flow: true },
	{ from: "streams", to: "bucket", flow: true },
	{ from: "auth", to: "worker" },
	{ from: "database", to: "auth" },
	{ from: "worker", to: "queue" },
	{ from: "daily", to: "bucket" },
	{ from: "token", to: "daily", dotted: true },
];

const centreOf = (piece) => {
	const [x, y] = at(piece.i, piece.f);
	return [x, y];
};
const planOf = (piece) => {
	const [cx, cy] = centreOf(piece);
	return { x: cx - piece.w / 2, y: cy - piece.d / 2, w: piece.w, d: piece.d, r: 1.6 };
};
const heightOf = (piece) =>
	piece.kind === "stack" ? piece.layers * piece.h + (piece.layers - 1) * 0.8 : piece.h;

// Fit the camera to every piece's corners and tops, with room round them for the labels.
const corners = PIECES.flatMap((piece) => {
	const [cx, cy] = centreOf(piece);
	const half = piece.kind === "cylinder" ? piece.r : Math.max(piece.w, piece.d) / 2;
	const top = heightOf(piece);
	return [
		[cx - half, cy - half, 0],
		[cx + half, cy + half, 0],
		[cx - half, cy + half, 0],
		[cx + half, cy - half, top],
		[cx, cy, top + 6],
	];
});
const PAD = 60;
const HEADROOM = 34;
/** How far plovent's ground reaches past what the install makes, in the drawing's units. */
const MARGIN = 26;

/**
 * The camera, fitted so plovent's ground is centred, not the whole scene:
 * the ground is what the eye takes as the drawing, and the sites hang
 * outside it to the left. Fitted to the pieces first, then zoomed out about
 * the ground's centre until the sites fit too.
 */
const projection = (() => {
	const first = k.fitProjection(corners, W, H, { pad: PAD, headroom: HEADROOM });
	const across = (piece) => {
		const [cx, cy] = centreOf(piece);
		const half = piece.kind === "cylinder" ? piece.r : Math.max(piece.w, piece.d) / 2;
		return [
			[cx - half, cy - half, 0],
			[cx + half, cy + half, 0],
			[cx - half, cy + half, 0],
			[cx + half, cy - half, 0],
		].map((point) => k.iso(point, first)[0]);
	};
	const made = PIECES.filter((piece) => !piece.outside).flatMap(across);
	const outside = PIECES.filter((piece) => piece.outside).flatMap(across);
	const left = Math.min(...made) - MARGIN;
	const right = Math.max(...made) + MARGIN;
	const centre = (left + right) / 2;
	const half = Math.max(centre - Math.min(...outside, left), right - centre);
	const zoom = Math.min(1, (W / 2 - PAD / 2) / half);
	const middle = HEADROOM + (H - HEADROOM) / 2;
	return {
		...first,
		scale: first.scale * zoom,
		origin: [W / 2 + (first.origin[0] - centre) * zoom, middle + (first.origin[1] - middle) * zoom],
	};
})();

/** An icon laid flat on a piece's top face, `size` world units across, centred. */
function iconOn(piece, top) {
	const icon = ICONS[piece.icon];
	if (!icon) return "";
	const [cx, cy] = centreOf(piece);
	const size = piece.kind === "cylinder" ? piece.r * 1.3 : Math.min(piece.w, piece.d) * 0.7;
	const scale = size / icon.width;
	// The icon's own x runs along the plan's x, its y along the plan's y: it reads across the top face.
	const origin = [cx - size / 2, cy - (icon.height * scale) / 2];
	return `<g class="scene-icon" transform="${k.topMatrix(origin, top, projection)} scale(${scale.toFixed(4)})">${icon.body}</g>`;
}

function solidOf(piece) {
	const top = heightOf(piece);
	if (piece.kind === "cylinder") {
		const [cx, cy] = centreOf(piece);
		const paths = k.cylinder(cx, cy, piece.r, 0, piece.h, projection, 40, 0.4);
		return k.solidSvg(paths, { tone: "hi", halo: true, inner: iconOn(piece, top) });
	}
	if (piece.kind === "stack") {
		const plan = planOf(piece);
		const layers = Array.from({ length: piece.layers }, (_, layer) => {
			const z = layer * (piece.h + 0.8);
			const paths = k.slabOf(plan, z, piece.h, projection, 8, 0.3);
			return k.solidSvg(paths, {
				tone: "hi",
				halo: layer === 0,
				inner: layer === piece.layers - 1 ? iconOn(piece, top) : "",
			});
		});
		return layers.join("");
	}
	const paths = k.slabOf(planOf(piece), 0, piece.h, projection, 8, 0.4);
	if (piece.outside) {
		// Not made by the install: drawn as an outline on the ground, dashed, its mark lying in it.
		return [
			k.lineSvg(k.planOutline(planOf(piece), 0, projection), { tone: "lo", dashed: true }),
			k.lineSvg(k.planOutline(k.insetPlan(planOf(piece), 2.4), 0, projection), {
				tone: "faint",
				dashed: true,
			}),
			iconOn(piece, 0),
		].join("");
	}
	return k.solidSvg(paths, { tone: "hi", halo: true, inner: iconOn(piece, top) });
}

function linkOf({ from, to, flow, dotted }) {
	const a = PIECES.find((piece) => piece.id === from);
	const b = PIECES.find((piece) => piece.id === to);
	// Straight along the ground, centre to centre: the pieces stand on it and cover its ends.
	const points = [
		[...centreOf(a), 0],
		[...centreOf(b), 0],
	].map((point) => k.iso(point, projection));
	return k.lineSvg(k.pathOf(points), { tone: flow ? "mid" : "lo", flow, dotted, dashed: !dotted });
}

// Back to front, so nearer pieces cover farther ones.
const order = [...PIECES].sort(
	(a, b) => k.depthOf([...centreOf(a), 0], projection) - k.depthOf([...centreOf(b), 0], projection),
);
/** The events' path, centre to centre along the flow: what the pulses travel. */
const FLOW = ["sites", "worker", "streams", "bucket"].map((id) =>
	k.iso([...centreOf(PIECES.find((piece) => piece.id === id)), 0], projection),
);
/** Lights on the path, a third of the way apart; CSS moves them and colours each by stage. */
const PULSES = 3;
const pulses = Array.from(
	{ length: PULSES },
	(_, n) =>
		`<circle class="scene-pulse" r="4.2" style="offset-path:path('${k.pathOf(FLOW)}');--n:${n}"/>`,
).join("");

const body = [
	`<g data-name="links">${LINKS.map(linkOf).join("")}</g>`,
	`<g class="scene-pulses">${pulses}</g>`,
	...order.map(
		(piece) => `<g data-name="${piece.id}" data-group="${piece.id}">${solidOf(piece)}</g>`,
	),
].join("");

/** Where each label goes: over a piece's top, or under its front corner, in the drawing's units. */
const LABELS = Object.fromEntries(
	PIECES.filter((piece) => piece.label).map((piece) => {
		const [cx, cy] = centreOf(piece);
		const half = piece.kind === "cylinder" ? piece.r : Math.max(piece.w, piece.d) / 2;
		const [x, y] =
			piece.label === "above"
				? k.iso([cx, cy, heightOf(piece) + 2], projection)
				: k.iso([cx + half, cy + half, 0], projection);
		return [
			piece.id,
			{
				x: Math.round(x),
				y: Math.round(piece.label === "above" ? y - 26 : y + 14),
				side: piece.label,
			},
		];
	}),
);

/**
 * Plovent's ground, in the drawing's units: a box round all the install makes
 * and their names, the sites left outside. The page draws it (a dotted line
 * in the accent, the one corner), so its corners are the page's.
 */
const GROUND = (() => {
	/** About a label's height, two lines, in the drawing's units. */
	const LABEL = 46;
	const made = PIECES.filter((piece) => !piece.outside);
	const points = made.flatMap((piece) => {
		const [cx, cy] = centreOf(piece);
		const half = piece.kind === "cylinder" ? piece.r : Math.max(piece.w, piece.d) / 2;
		return [
			[cx - half, cy - half, 0],
			[cx + half, cy + half, 0],
			[cx - half, cy + half, 0],
			[cx + half, cy - half, heightOf(piece)],
		].map((point) => k.iso(point, projection));
	});
	const named = made.map((piece) => LABELS[piece.id]).filter(Boolean);
	const x0 = Math.min(...points.map(([x]) => x)) - MARGIN;
	const x1 = Math.max(...points.map(([x]) => x)) + MARGIN;
	const y0 =
		Math.min(...named.filter(({ side }) => side === "above").map(({ y }) => y)) - LABEL - 10;
	const y1 =
		Math.max(...named.filter(({ side }) => side === "below").map(({ y }) => y)) + LABEL + 8;
	return { x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0) };
})();

mkdirSync(OUT, { recursive: true });
writeFileSync(
	join(OUT, "art.gen.ts"),
	`// Written by scripts/install-scene.mjs: re-run it rather than editing this file.\n\n/** The install diagram: the pieces, their links, and Cloudflare's product icons on their tops. */\nexport const SVG =\n\t${JSON.stringify(body)};\n`,
);
writeFileSync(
	join(OUT, "data.gen.ts"),
	`// Written by scripts/install-scene.mjs: re-run it rather than editing this file.\n\nexport const WIDTH = ${W};\nexport const HEIGHT = ${H};\n\n/** Where each piece's label goes, in the drawing's units: above its top, or below its front. */\nexport const LABELS = ${JSON.stringify(LABELS, null, "\t")} as const;\n\n/** Plovent's ground, in the drawing's units: round all the install makes and their names. */\nexport const GROUND = ${JSON.stringify(GROUND)} as const;\n`,
);

const preview = option("--preview");
if (preview) {
	mkdirSync(preview, { recursive: true });
	const svg = k.figureSvg({
		width: W,
		height: H,
		label: "What installing makes",
		body,
		standalone: true,
	});
	const dots = Object.entries(LABELS)
		.map(
			([id, { x, y }]) =>
				`<circle cx="${x}" cy="${y}" r="3" fill="red"/><text x="${x + 5}" y="${y}" font-size="11">${id}</text>`,
		)
		.join("");
	writeFileSync(
		join(preview, "install-scene.html"),
		k.pageHtml({
			title: "Install scene",
			theme: "light",
			width: W,
			body: svg.replace("</svg>", `${dots}</svg>`),
		}),
	);
}
console.log(`Wrote the install scene: ${PIECES.length} pieces, ${LINKS.length} links.`);
