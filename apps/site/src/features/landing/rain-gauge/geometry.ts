/**
 * Anatomy's camera and prism (scripts/anatomy: iso-kit.mjs and lathe.mjs),
 * ported for the parts the page moves. The tipping bucket and the flap turn,
 * so their paths are rebuilt each frame exactly as the build draws them at
 * rest; geometry.test.ts holds the two to the same output.
 */

export type Vec3 = readonly [number, number, number];
export type Flat = readonly [number, number];

export interface Projection {
	readonly origin: Flat;
	readonly scale: number;
	readonly azimuth: number;
	readonly elevation: number;
}

/** An origin, an axis, and two unit directions across it. */
export interface Frame {
	readonly o: Vec3;
	readonly a: Vec3;
	readonly u: Vec3;
	readonly v: Vec3;
}

/** A solid as the kit paints it: paper fill, four side tones, top, crease and outline. */
export interface SolidPaths {
	readonly fill: string;
	readonly outline: string;
	readonly crease: string;
	readonly top: string;
	readonly shades: readonly [string, string, string, string];
}

const RADIANS = Math.PI / 180;
// The kit's unit: one world unit is √1.6 viewBox units at scale 1.
const UNIT = Math.sqrt(1.6);
const LIGHT_UP = 1.2;
const BANDS = [0, 0.2, 0.42, 0.62];

const camera = ({ scale, azimuth, elevation }: Projection) => {
	const a = azimuth * RADIANS;
	const e = elevation * RADIANS;
	return {
		sinA: Math.sin(a),
		cosA: Math.cos(a),
		sinE: Math.sin(e),
		cosE: Math.cos(e),
		k: scale * UNIT,
	};
};

/** World to viewBox. */
export const iso = ([x, y, z]: Vec3, P: Projection): Flat => {
	const { sinA, cosA, sinE, cosE, k } = camera(P);
	return [
		P.origin[0] + (x * sinA - y * cosA) * k,
		P.origin[1] + ((x * cosA + y * sinA) * sinE - z * cosE) * k,
	];
};

/** viewBox units per world unit. */
export const scaleOf = (P: Projection) => camera(P).k;

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const unit = (a: Vec3): Vec3 => {
	const length = Math.hypot(a[0], a[1], a[2]) || 1;
	return [a[0] / length, a[1] / length, a[2] / length];
};

const viewOf = (P: Projection): Vec3 => {
	const { sinA, cosA, sinE, cosE } = camera(P);
	return [cosA * cosE, sinA * cosE, sinE];
};
const lightOf = (P: Projection): Vec3 => {
	const { sinA, cosA } = camera(P);
	return unit([-sinA, cosA, LIGHT_UP]);
};
const bandOf = (score: number) => {
	let tone = 0;
	while (tone < BANDS.length && score >= (BANDS[tone] ?? Infinity)) tone++;
	return tone;
};

const tenth = (value: number) => {
	const text = (Math.round(value * 10) / 10).toFixed(1).replace(/\.0$/, "");
	return text === "-0" ? "0" : text;
};
export const pathOf = (points: readonly Flat[], closed = false) =>
	points.length
		? points.map(([x, y], at) => `${at ? "L" : "M"}${tenth(x)} ${tenth(y)}`).join("") +
			(closed ? "Z" : "")
		: "";

const hull = (points: readonly Flat[]): Flat[] => {
	const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	if (sorted.length < 3) return sorted;
	const cross = (o: Flat, a: Flat, b: Flat) =>
		(a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
	const chain = (list: readonly Flat[]) => {
		const out: Flat[] = [];
		for (const point of list) {
			while (
				out.length >= 2 &&
				cross(out[out.length - 2] as Flat, out[out.length - 1] as Flat, point) <= 1e-9
			)
				out.pop();
			out.push(point);
		}
		return out;
	};
	const lower = chain(sorted);
	const upper = chain([...sorted].reverse());
	return [...lower.slice(0, -1), ...upper.slice(0, -1)];
};

const signedArea = (points: readonly Flat[]) =>
	points.reduce((sum, [x, y], index) => {
		const [nx, ny] = points[(index + 1) % points.length] as Flat;
		return sum + x * ny - nx * y;
	}, 0);

/**
 * A prism: a convex polygon in F's u, v plane, extruded along F's axis from
 * s0 to s1, shaded by facing. The kit's `prismOf`, line for line.
 */
export function prism(
	F: Frame,
	polygon: readonly Flat[],
	s0: number,
	s1: number,
	P: Projection,
): SolidPaths {
	const V = viewOf(P);
	const L = lightOf(P);
	const ring = signedArea(polygon) < 0 ? [...polygon].reverse() : [...polygon];
	const n = ring.length;
	const at = (s: number, [x, y]: Flat): Vec3 =>
		add(add(add(F.o, mul(F.a, s)), mul(F.u, x)), mul(F.v, y));
	const low = ring.map((point) => iso(at(s0, point), P));
	const high = ring.map((point) => iso(at(s1, point), P));
	const buckets: string[][] = [[], [], [], [], []];
	const seen: boolean[] = [];
	for (let j = 0; j < n; j++) {
		const [x0, y0] = ring[j] as Flat;
		const [x1, y1] = ring[(j + 1) % n] as Flat;
		const normal = unit(add(mul(F.u, y1 - y0), mul(F.v, -(x1 - x0))));
		const visible = dot(normal, V) > 1e-6;
		seen.push(visible);
		if (visible)
			buckets[bandOf(dot(normal, L))]?.push(
				pathOf(
					[low[j] as Flat, low[(j + 1) % n] as Flat, high[(j + 1) % n] as Flat, high[j] as Flat],
					true,
				),
			);
	}
	const ends: Array<readonly [readonly Flat[], Vec3]> = [
		[low, mul(F.a, -1)],
		[high, F.a],
	];
	const capSeen = ends.map(([, normal]) => dot(normal, V) > 1e-6);
	ends.forEach(([points, normal], index) => {
		if (capSeen[index]) buckets[bandOf(dot(normal, L))]?.push(pathOf(points, true));
	});
	const outline = pathOf(hull([...low, ...high]), true);
	const creases: string[] = [];
	for (let j = 0; j < n; j++) {
		const prev = (j - 1 + n) % n;
		const here = ring[j] as Flat;
		const before = ring[prev] as Flat;
		const after = ring[(j + 1) % n] as Flat;
		const a = [here[0] - before[0], here[1] - before[1]] as const;
		const b = [after[0] - here[0], after[1] - here[1]] as const;
		const sharp =
			(a[0] * b[0] + a[1] * b[1]) / (Math.hypot(a[0], a[1]) * Math.hypot(b[0], b[1]) || 1) <
			Math.cos(0.35);
		if (sharp && seen[j] && seen[prev]) creases.push(pathOf([low[j] as Flat, high[j] as Flat]));
		ends.forEach(([points], index) => {
			if (capSeen[index] && seen[j])
				creases.push(pathOf([points[j] as Flat, points[(j + 1) % n] as Flat]));
		});
	}
	const shades = buckets.slice(0, 4).map((list) => list.join(""));
	return {
		fill: outline,
		outline,
		crease: creases.join(""),
		top: (buckets[4] ?? []).join(""),
		shades: [shades[0] ?? "", shades[1] ?? "", shades[2] ?? "", shades[3] ?? ""],
	};
}

/** A frame turned about the world's y axis: u starts along `from` and turns down by `angle` degrees. */
export const turnedAboutY = (o: Vec3, angle: number, from: 1 | -1): Frame => {
	const t = angle * RADIANS;
	return {
		o,
		a: [0, 1, 0],
		u: [from * Math.cos(t), 0, -Math.sin(t)],
		v: [from * Math.sin(t), 0, Math.cos(t)],
	};
};
