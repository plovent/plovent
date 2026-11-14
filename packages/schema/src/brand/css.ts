/**
 * CSS values read as DTCG 2025.10 values (`dtcg.ts`): colours, dimensions,
 * font families and weights, line heights and easing curves, as a site's
 * stylesheet writes them. Used by the extractor, which reads a Tailwind 4
 * `@theme` block and `:root`'s custom properties (`extract.ts`), and by the
 * lints, which read a colour a variant's props name (`lint.ts`). Pure, and
 * deterministic: no browser, no colour conversion between spaces.
 */

import { type ColourSpace, COLOUR_RANGES, type DtcgColour, type DtcgDimension } from "./dtcg.ts";

const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?`;
const NUMBER_ONLY = new RegExp(`^${NUMBER}$`, "iu");
const WITH_UNIT = new RegExp(`^(${NUMBER})([a-z%]*)$`, "iu");

/** A number rounded to at most 4 decimals, so a value written twice reads the same. */
export const round4 = (n: number): number => Math.round(n * 10_000) / 10_000 + 0;

/** Splits on top-level commas, or whitespace where none, leaving `/` as its own part. */
function argsOf(inner: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = "";
	const flush = () => {
		if (current.trim() !== "") parts.push(current.trim());
		current = "";
	};
	const commas = inner.includes(",");
	for (const ch of inner) {
		if (ch === "(") depth++;
		if (ch === ")") depth--;
		if (depth === 0 && (commas ? ch === "," : /\s/u.test(ch))) {
			flush();
			continue;
		}
		if (depth === 0 && ch === "/") {
			flush();
			parts.push("/");
			continue;
		}
		current += ch;
	}
	flush();
	// `rgba(0, 0, 0, 0.5)`: commas leave the alpha as a fourth part.
	return parts;
}

/** A component: a number, a percentage scaled to `percentOf`, or `none`. Null where it is neither. */
function component(text: string, percentOf: number): number | "none" | null {
	if (text.toLowerCase() === "none") return "none";
	const match = WITH_UNIT.exec(text);
	if (!match) return null;
	const n = Number(match[1]);
	const unit = (match[2] ?? "").toLowerCase();
	if (unit === "") return n;
	if (unit === "%") return (n / 100) * percentOf;
	if (unit === "deg") return n;
	if (unit === "turn") return n * 360;
	if (unit === "rad") return (n * 180) / Math.PI;
	if (unit === "grad") return n * 0.9;
	return null;
}

/** An alpha: a number from 0 to 1, or a percentage. */
function alphaOf(text: string | undefined): number | null {
	if (text === undefined) return 1;
	const value = component(text, 1);
	if (typeof value !== "number" || value < 0 || value > 1) return null;
	return value;
}

const hex2 = (n: number) =>
	Math.round(Math.min(1, Math.max(0, n)) * 255)
		.toString(16)
		.padStart(2, "0");

/** Which component is a hue, by space: CSS takes any angle, DTCG one from 0 up to 360. */
const HUE_AT: Partial<Record<ColourSpace, number>> = { hsl: 0, hwb: 0, lch: 2, oklch: 2 };

function colour(space: ColourSpace, parts: Array<number | "none">, alpha: number): DtcgColour {
	const hue = HUE_AT[space];
	const components = parts.map((part, i) =>
		part === "none" ? part : round4(i === hue ? ((part % 360) + 360) % 360 : part),
	);
	const value: DtcgColour = { colorSpace: space, components };
	if (alpha !== 1) value.alpha = round4(alpha);
	if (space === "srgb" && parts.every((part) => typeof part === "number")) {
		value.hex = `#${(parts as number[]).map(hex2).join("")}`;
	}
	return value;
}

function fromHex(text: string): DtcgColour | null {
	const digits = text.slice(1);
	if (!/^[0-9a-f]+$/iu.test(digits) || ![3, 4, 6, 8].includes(digits.length)) return null;
	const pairs =
		digits.length <= 4
			? [...digits].map((d) => d + d)
			: (digits.match(/../gu) ?? []).map((pair) => pair);
	const [r, g, b, a] = pairs.map((pair) => Number.parseInt(pair, 16) / 255) as number[];
	const value = colour("srgb", [r as number, g as number, b as number], a ?? 1);
	value.hex = `#${pairs.slice(0, 3).join("").toLowerCase()}`;
	return value;
}

/** How a function's three components read a percentage: its 100%. */
const PERCENT_OF: Record<string, readonly [number, number, number]> = {
	rgb: [1, 1, 1],
	hsl: [1, 100, 100],
	hwb: [1, 100, 100],
	lab: [100, 125, 125],
	lch: [100, 150, 1],
	oklab: [1, 0.4, 0.4],
	oklch: [1, 0.4, 1],
};

/** `color()`'s spaces, as DTCG names them. */
const COLOR_FUNCTION_SPACES: Record<string, ColourSpace> = {
	srgb: "srgb",
	"srgb-linear": "srgb-linear",
	"display-p3": "display-p3",
	"a98-rgb": "a98-rgb",
	"prophoto-rgb": "prophoto-rgb",
	rec2020: "rec2020",
	xyz: "xyz-d65",
	"xyz-d65": "xyz-d65",
	"xyz-d50": "xyz-d50",
};

export interface ColourOptions {
	/**
	 * Reads a bare `H S% L%` as `hsl()`: shadcn/ui's v3 themes keep their
	 * colours so (`--primary: 222.2 47.4% 11.2%`), wrapped in `hsl()` where used.
	 */
	bareHsl?: boolean;
}

/**
 * A CSS colour as a DTCG colour: a hex colour, `rgb()`, `hsl()`, `hwb()`,
 * `lab()`, `lch()`, `oklab()`, `oklch()`, `color()`, or `black`, `white`
 * or `transparent`. Null for anything else: another named colour,
 * `currentColor`, a `var()`, `color-mix()`, relative colour syntax.
 */
export function parseCssColour(input: string, options: ColourOptions = {}): DtcgColour | null {
	const text = input.trim().toLowerCase();
	if (text.startsWith("#")) return fromHex(text);
	if (text === "black") return colour("srgb", [0, 0, 0], 1);
	if (text === "white") return colour("srgb", [1, 1, 1], 1);
	if (text === "transparent") return colour("srgb", [0, 0, 0], 0);
	const call = /^([a-z0-9-]+)\((.*)\)$/su.exec(text);
	if (!call) {
		if (options.bareHsl) {
			const parts = argsOf(text);
			if (parts.length === 3 && parts[1]?.endsWith("%") && parts[2]?.endsWith("%")) {
				return parseCssColour(`hsl(${text})`);
			}
		}
		return null;
	}
	const name = (call[1] as string).replace(/^(rgb|hsl)a$/u, "$1");
	const args = argsOf(call[2] as string);
	if (args.some((arg) => arg.includes("("))) return null;
	if (name === "color") {
		const space = COLOR_FUNCTION_SPACES[args[0] ?? ""];
		if (!space) return null;
		const slash = args.indexOf("/");
		const values = slash === -1 ? args.slice(1) : args.slice(1, slash);
		if (values.length !== 3) return null;
		const parts = values.map((value) => component(value, 1));
		if (parts.some((part) => part === null)) return null;
		const alpha = alphaOf(slash === -1 ? undefined : args[slash + 1]);
		if (alpha === null || (slash !== -1 && args.length !== slash + 2)) return null;
		return colour(space, parts as Array<number | "none">, alpha);
	}
	const scale = PERCENT_OF[name];
	if (!scale) return null;
	const slash = args.indexOf("/");
	const values = slash === -1 ? args.slice(0, 3) : args.slice(0, slash);
	const alphaText = slash === -1 ? args[3] : args[slash + 1];
	if (values.length !== 3 || args.length > (slash === -1 ? 4 : slash + 2)) return null;
	const parts = values.map((value, i) => component(value, scale[i] as number));
	if (parts.some((part) => part === null)) return null;
	const alpha = alphaOf(alphaText);
	if (alpha === null) return null;
	if (name === "rgb") {
		// rgb()'s numbers are 0–255; its percentages 0–100% of 1.
		const rgb = values.map((value, i) =>
			value.endsWith("%") || parts[i] === "none" ? parts[i] : (parts[i] as number) / 255,
		);
		return colour("srgb", rgb as Array<number | "none">, alpha);
	}
	return colour(name as ColourSpace, parts as Array<number | "none">, alpha);
}

/** Whether two colours are the same, to the rounding a stylesheet writes them with. */
export function sameColour(a: DtcgColour, b: DtcgColour): boolean {
	if (a.colorSpace !== b.colorSpace) return false;
	if (Math.abs((a.alpha ?? 1) - (b.alpha ?? 1)) > 0.004) return false;
	const ranges = COLOUR_RANGES[a.colorSpace];
	return a.components.every((part, i) => {
		const other = b.components[i];
		if (part === "none" || other === "none") return part === other;
		if (other === undefined) return false;
		const range = ranges?.[i];
		const span = range && Number.isFinite(range[1] - range[0]) ? range[1] - range[0] : 1;
		// One step of an 8-bit channel (1/255) apart is the same colour written twice.
		return Math.abs(part - other) <= span * 0.004;
	});
}

/** A number, or a dimension in `px` or `rem`, out of a `calc()` of them: null where it is more. */
type Quantity = { value: number; unit: string };

function quantity(text: string): Quantity | null {
	const match = WITH_UNIT.exec(text.trim());
	if (!match) return null;
	return { value: Number(match[1]), unit: (match[2] ?? "").toLowerCase() };
}

/**
 * Evaluates `calc()` over numbers and one unit: `+ - * /`, brackets, `*`
 * and `/` first. Null where it holds a variable, mixes units, or divides by
 * a dimension or by zero.
 */
export function evaluateCalc(input: string): Quantity | null {
	const text = input.trim();
	const inner = /^calc\((.*)\)$/su.exec(text)?.[1] ?? text;
	const tokens = inner.match(new RegExp(`${NUMBER}[a-z%]*|[-+*/()]`, "giu"));
	if (!tokens || tokens.join("").length !== inner.replace(/\s+/gu, "").length) return null;
	let at = 0;
	const peek = () => tokens[at];
	const expression = (): Quantity | null => {
		let left = term();
		while (left && (peek() === "+" || peek() === "-")) {
			const op = tokens[at++];
			const right = term();
			if (!right || (left.unit !== right.unit && left.value !== 0 && right.value !== 0))
				return null;
			const unit = left.unit || right.unit;
			left = { value: op === "+" ? left.value + right.value : left.value - right.value, unit };
		}
		return left;
	};
	const term = (): Quantity | null => {
		let left = factor();
		while (left && (peek() === "*" || peek() === "/")) {
			const op = tokens[at++];
			const right = factor();
			if (!right) return null;
			if (op === "*") {
				if (left.unit && right.unit) return null;
				left = { value: left.value * right.value, unit: left.unit || right.unit };
			} else {
				if (right.unit || right.value === 0) return null;
				left = { value: left.value / right.value, unit: left.unit };
			}
		}
		return left;
	};
	const factor = (): Quantity | null => {
		const token = tokens[at++];
		if (token === undefined) return null;
		if (token === "(") {
			const inside = expression();
			return tokens[at++] === ")" ? inside : null;
		}
		if (token === "-") {
			const next = factor();
			return next ? { value: -next.value, unit: next.unit } : null;
		}
		return quantity(token);
	};
	const result = expression();
	return at === tokens.length ? result : null;
}

/** A CSS length as a DTCG dimension: `px` or `rem`, a calc of them, or `0`. Null for `em`, `%`, `vw` and the rest, which DTCG has no unit for. */
export function parseCssDimension(text: string): DtcgDimension | null {
	const q = evaluateCalc(text);
	if (!q) return null;
	if (q.unit === "" && q.value === 0) return { value: 0, unit: "px" };
	if (q.unit !== "px" && q.unit !== "rem") return null;
	return { value: round4(q.value), unit: q.unit };
}

/** A unitless number, or a calc of them: a line height. */
export function parseCssNumber(text: string): number | null {
	if (NUMBER_ONLY.test(text.trim())) return round4(Number(text));
	const q = evaluateCalc(text);
	return q && q.unit === "" ? round4(q.value) : null;
}

/** A `font-family` list: each family, unquoted; null where one is a variable or empty. */
export function parseCssFontFamily(text: string): string | string[] | null {
	const families: string[] = [];
	let current = "";
	let quote: string | null = null;
	for (const ch of `${text},`) {
		if (quote) {
			if (ch === quote) quote = null;
			else current += ch;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (ch === ",") {
			const family = current.trim().replace(/\s+/gu, " ");
			if (family === "" || family.includes("(")) return null;
			families.push(family);
			current = "";
			continue;
		}
		current += ch;
	}
	if (quote || families.length === 0) return null;
	return families.length === 1 ? (families[0] as string) : families;
}

/** A `font-weight`: a number from 1 to 1000, or `normal` or `bold`, as DTCG writes them. */
export function parseCssFontWeight(text: string): number | string | null {
	const value = text.trim().toLowerCase();
	if (value === "normal" || value === "bold") return value;
	const n = parseCssNumber(value);
	return n !== null && n >= 1 && n <= 1000 ? n : null;
}

/** An easing as a DTCG cubic Bézier: `cubic-bezier()`, `linear` and CSS's named curves. */
export function parseCssEasing(text: string): [number, number, number, number] | null {
	const named: Record<string, [number, number, number, number]> = {
		linear: [0, 0, 1, 1],
		ease: [0.25, 0.1, 0.25, 1],
		"ease-in": [0.42, 0, 1, 1],
		"ease-out": [0, 0, 0.58, 1],
		"ease-in-out": [0.42, 0, 0.58, 1],
	};
	const value = text.trim().toLowerCase();
	if (named[value]) return named[value];
	const call = /^cubic-bezier\((.*)\)$/u.exec(value);
	if (!call) return null;
	const parts = (call[1] as string).split(",").map((part) => Number(part.trim()));
	if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
	const [x1, , x2] = parts as [number, number, number, number];
	if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) return null;
	return parts.map(round4) as [number, number, number, number];
}
