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
 * 289645c66b); the names are the page's, laid over it, so they follow what
 * is typed.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as k from "./anatomy/iso-kit.mjs";
import { ICONS } from "./install-scene-icons.mjs";

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), "../src/components/install-scene");
const option = (name) => {
	const at = process.argv.indexOf(name);
	return at === -1 ? null : process.argv[at + 1];
};

const W = 1100;
const H = 340;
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
		i: 0,
		f: 0,
		w: 15,
		d: 11,
		h: 1.2,
		icon: null,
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
const projection = k.fitProjection(corners, W, H, { pad: 60, headroom: 34 });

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
		// Not made by the install: drawn as an outline on the ground, dashed.
		return [
			k.lineSvg(k.planOutline(planOf(piece), 0, projection), { tone: "lo", dashed: true }),
			k.lineSvg(k.planOutline(k.insetPlan(planOf(piece), 2.4), 0, projection), {
				tone: "faint",
				dashed: true,
			}),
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
const body = [
	`<g data-name="links">${LINKS.map(linkOf).join("")}</g>`,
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

mkdirSync(OUT, { recursive: true });
writeFileSync(
	join(OUT, "art.gen.ts"),
	`// Written by scripts/install-scene.mjs: re-run it rather than editing this file.\n\n/** The install diagram: the pieces, their links, and Cloudflare's product icons on their tops. */\nexport const SVG =\n\t${JSON.stringify(body)};\n`,
);
writeFileSync(
	join(OUT, "data.gen.ts"),
	`// Written by scripts/install-scene.mjs: re-run it rather than editing this file.\n\nexport const WIDTH = ${W};\nexport const HEIGHT = ${H};\n\n/** Where each piece's label goes, in the drawing's units: above its top, or below its front. */\nexport const LABELS = ${JSON.stringify(LABELS, null, "\t")} as const;\n`,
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
