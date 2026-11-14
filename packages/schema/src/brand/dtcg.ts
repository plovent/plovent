/**
 * Design tokens as the Design Tokens Community Group writes them: the Format
 * Module 2025.10 and its Color Module 2025.10, the first stable revisions
 * (Final Community Group Reports, 28 October 2025, designtokens.org/TR/2025.10).
 * A brand pack's `tokens` is one such document (`format.ts`).
 *
 * What is read, as the Format Module says:
 * - an object with `$value` is a token, any other a group; a token has no
 *   children, and `$type`, `$description`, `$extensions` and `$deprecated`
 *   beside its value; a group has those and `$extends`, and `$root` is the
 *   name of its own base token;
 * - a name never starts with `$` nor holds `{`, `}` or `.`;
 * - a token's type is its own `$type`, else its alias's type, else the
 *   nearest group's (after `$extends`); with none it is refused, never
 *   guessed from the value;
 * - a reference is a curly-brace alias, `"{group.token}"`, to a whole token,
 *   or `{"$ref": "#/json/pointer"}` anywhere in a value, the pointer read
 *   from the document's root (here, the brand pack's `tokens`); a chain is
 *   followed, a cycle refused;
 * - `$extends` names a group whose tokens the group takes, its own winning
 *   whole where a path is in both;
 * - each type's value: `color` (`colorSpace` one of the 14, `components`,
 *   `alpha` 0–1, `hex` six digits), `dimension` (`px` or `rem`), `duration`
 *   (`ms` or `s`), `fontFamily`, `fontWeight` (1–1000 or its names),
 *   `cubicBezier`, `number`, `typography` (its five fields); `shadow`,
 *   `border`, `transition`, `strokeStyle` and `gradient` are taken as
 *   objects or arrays and their references followed, their shape unchecked.
 *
 * The Resolver Module (sets and modes) is not read: a token's other modes
 * ride in its `$extensions` (`com.plovent`'s `dark`, as the extractor writes).
 */

export const DTCG_TYPES = [
	"color",
	"dimension",
	"fontFamily",
	"fontWeight",
	"duration",
	"cubicBezier",
	"number",
	"strokeStyle",
	"border",
	"transition",
	"shadow",
	"gradient",
	"typography",
] as const;

export type DtcgType = (typeof DTCG_TYPES)[number];

/** The Color Module's 14 spaces. */
export const COLOUR_SPACES = [
	"srgb",
	"srgb-linear",
	"hsl",
	"hwb",
	"lab",
	"lch",
	"oklab",
	"oklch",
	"display-p3",
	"a98-rgb",
	"prophoto-rgb",
	"rec2020",
	"xyz-d65",
	"xyz-d50",
] as const;

export type ColourSpace = (typeof COLOUR_SPACES)[number];

export interface DtcgColour {
	colorSpace: ColourSpace;
	components: Array<number | "none">;
	alpha?: number;
	hex?: string;
}

export interface DtcgDimension {
	value: number;
	unit: "px" | "rem";
}

/** The Format Module's font weight names, each the number it stands for. */
export const FONT_WEIGHT_NAMES: Readonly<Record<string, number>> = {
	thin: 100,
	hairline: 100,
	"extra-light": 200,
	"ultra-light": 200,
	light: 300,
	normal: 400,
	regular: 400,
	book: 400,
	medium: 500,
	"semi-bold": 600,
	"demi-bold": 600,
	bold: 700,
	"extra-bold": 800,
	"ultra-bold": 800,
	black: 900,
	heavy: 900,
	"extra-black": 950,
	"ultra-black": 950,
};

/** A problem with a document, at a JSON Pointer into the brand pack. */
export interface Problem {
	path: string;
	message: string;
}

/** One token, its references followed. */
export interface FlatToken {
	/** Its name path, dotted: `color.brand.500`, `spacing.$root`. */
	path: string;
	type: DtcgType;
	/** Its value with every reference followed. */
	value: unknown;
	/** The alias it is, where its whole value is one: `color.brand.500`. */
	aliasOf?: string;
	description?: string;
	deprecated: boolean;
	/** Where it is written, a JSON Pointer into the brand pack. */
	pointer: string;
	extensions?: Record<string, unknown>;
}

const TOKEN_KEYS = new Set(["$value", "$type", "$description", "$extensions", "$deprecated"]);
const GROUP_KEYS = new Set(["$type", "$description", "$extensions", "$deprecated", "$extends"]);

/** The most tokens one document holds, and how deep its groups go. */
export const MAX_TOKENS = 5_000;
export const MAX_DEPTH = 16;
const MAX_HOPS = 32;

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const pointerPart = (name: string) => name.replaceAll("~", "~0").replaceAll("/", "~1");

/** What is wrong with a token or group name, or null. */
export function nameProblem(name: string): string | null {
	if (name === "") return "a name is empty";
	if (name.startsWith("$")) return `\`${name}\` starts with \`$\`, which DTCG keeps for its own`;
	if (/[{}.]/u.test(name))
		return `\`${name}\` holds \`{\`, \`}\` or \`.\`, which DTCG forbids in a name`;
	return null;
}

/** A whole-string alias's path, or null: `"{color.brand}"` → `color.brand`. */
export function aliasPath(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const match = /^\{([^{}]+)\}$/u.exec(value);
	return match ? (match[1] as string) : null;
}

interface Raw {
	path: string;
	pointer: string;
	node: Record<string, unknown>;
	/** The nearest group's type, `$extends` followed. */
	inherited?: DtcgType;
}

/** Every token of a DTCG document, flattened, and what is wrong with it. */
export interface ReadTokens {
	tokens: Map<string, FlatToken>;
	problems: Problem[];
}

/**
 * Reads a DTCG document (`at` is where it sits in the brand pack, for the
 * problems' pointers): its tokens by path, their types worked out and their
 * references followed, and every problem, in document order.
 */
export function readTokens(document: unknown, at = "/tokens"): ReadTokens {
	const problems: Problem[] = [];
	const raws = new Map<string, Raw>();
	if (!isObject(document)) {
		return { tokens: new Map(), problems: [{ path: at, message: "tokens is not an object" }] };
	}
	const groupAt = (path: string): Record<string, unknown> | null => {
		let node: unknown = document;
		for (const name of path.split(".")) {
			if (!isObject(node) || !Object.hasOwn(node, name)) return null;
			node = node[name];
		}
		return isObject(node) && !Object.hasOwn(node, "$value") ? node : null;
	};
	const typeOf = (node: Record<string, unknown>, pointer: string): DtcgType | undefined => {
		const type = node.$type;
		if (type === undefined) return undefined;
		if (typeof type !== "string" || !(DTCG_TYPES as readonly string[]).includes(type)) {
			problems.push({
				path: `${pointer}/$type`,
				message: `\`${typeof type === "string" ? type : JSON.stringify(type)}\` is not a DTCG type (${DTCG_TYPES.join(", ")})`,
			});
			return undefined;
		}
		return type as DtcgType;
	};

	const walk = (
		node: Record<string, unknown>,
		path: string[],
		pointer: string,
		inherited: DtcgType | undefined,
		extending: readonly string[],
	): void => {
		if (path.length > MAX_DEPTH) {
			problems.push({ path: pointer, message: `groups nest deeper than ${MAX_DEPTH}` });
			return;
		}
		for (const key of Object.keys(node)) {
			if (key.startsWith("$") && key !== "$root" && !GROUP_KEYS.has(key)) {
				problems.push({
					path: `${pointer}/${pointerPart(key)}`,
					message: `\`${key}\` is not a group property`,
				});
			}
		}
		if (
			node.$deprecated !== undefined &&
			typeof node.$deprecated !== "boolean" &&
			typeof node.$deprecated !== "string"
		) {
			problems.push({
				path: `${pointer}/$deprecated`,
				message: "$deprecated is a boolean or a string",
			});
		}
		if (node.$description !== undefined && typeof node.$description !== "string") {
			problems.push({ path: `${pointer}/$description`, message: "$description is a string" });
		}
		if (node.$extensions !== undefined && !isObject(node.$extensions)) {
			problems.push({ path: `${pointer}/$extensions`, message: "$extensions is an object" });
		}
		const own = typeOf(node, pointer);
		let type = own ?? inherited;
		// `$extends`: the named group's tokens first, this group's own over them whole.
		const children = new Map<string, { node: unknown; pointer: string }>();
		if (node.$extends !== undefined) {
			const target = aliasPath(node.$extends);
			const base = target === null ? null : groupAt(target);
			if (target === null || base === null) {
				problems.push({
					path: `${pointer}/$extends`,
					message: `$extends names no group: \`${typeof node.$extends === "string" ? node.$extends : JSON.stringify(node.$extends)}\``,
				});
			} else if (
				extending.includes(target) ||
				path.join(".") === target ||
				target.startsWith(`${path.join(".")}.`) ||
				path.join(".").startsWith(`${target}.`)
			) {
				problems.push({
					path: `${pointer}/$extends`,
					message: `$extends \`${target}\` makes a cycle`,
				});
			} else {
				const baseType = base.$type;
				type =
					own ??
					((DTCG_TYPES as readonly unknown[]).includes(baseType)
						? (baseType as DtcgType)
						: undefined) ??
					inherited;
				collectExtended(base, target, children, [...extending, target]);
			}
		}
		for (const [key, child] of Object.entries(node)) {
			if (key.startsWith("$") && key !== "$root") continue;
			children.set(key, { node: child, pointer: `${pointer}/${pointerPart(key)}` });
		}
		for (const [key, child] of children) {
			if (key !== "$root") {
				const problem = nameProblem(key);
				if (problem) {
					problems.push({ path: child.pointer, message: problem });
					continue;
				}
			}
			const childPath = [...path, key];
			if (!isObject(child.node)) {
				problems.push({
					path: child.pointer,
					message: `\`${key}\` is neither a token nor a group`,
				});
				continue;
			}
			if (Object.hasOwn(child.node, "$value")) {
				token(child.node, childPath, child.pointer, type);
			} else if (key === "$root") {
				problems.push({ path: child.pointer, message: "$root is a token: it needs a $value" });
			} else {
				walk(child.node, childPath, child.pointer, type, extending);
			}
		}
	};

	// A group's tokens as `$extends` takes them: its own `$extends` first, nested groups whole.
	const collectExtended = (
		base: Record<string, unknown>,
		basePath: string,
		into: Map<string, { node: unknown; pointer: string }>,
		extending: readonly string[],
	) => {
		const pointer = `/tokens/${basePath.split(".").map(pointerPart).join("/")}`;
		if (base.$extends !== undefined) {
			const next = aliasPath(base.$extends);
			const group = next === null ? null : groupAt(next);
			if (next !== null && group && !extending.includes(next)) {
				collectExtended(group, next, into, [...extending, next]);
			}
		}
		for (const [key, child] of Object.entries(base)) {
			if (key.startsWith("$") && key !== "$root") continue;
			into.set(key, { node: child, pointer: `${pointer}/${pointerPart(key)}` });
		}
	};

	const token = (
		node: Record<string, unknown>,
		path: string[],
		pointer: string,
		inherited: DtcgType | undefined,
	) => {
		if (raws.size >= MAX_TOKENS) {
			if (raws.size === MAX_TOKENS)
				problems.push({ path: pointer, message: `more than ${MAX_TOKENS} tokens` });
			return;
		}
		for (const key of Object.keys(node)) {
			if (!TOKEN_KEYS.has(key)) {
				problems.push({
					path: `${pointer}/${pointerPart(key)}`,
					message: key.startsWith("$")
						? `\`${key}\` is not a token property`
						: "a token has no children: an object with $value and other names is invalid",
				});
			}
		}
		if (node.$description !== undefined && typeof node.$description !== "string") {
			problems.push({ path: `${pointer}/$description`, message: "$description is a string" });
		}
		if (
			node.$deprecated !== undefined &&
			typeof node.$deprecated !== "boolean" &&
			typeof node.$deprecated !== "string"
		) {
			problems.push({
				path: `${pointer}/$deprecated`,
				message: "$deprecated is a boolean or a string",
			});
		}
		if (node.$extensions !== undefined && !isObject(node.$extensions)) {
			problems.push({ path: `${pointer}/$extensions`, message: "$extensions is an object" });
		}
		typeOf(node, pointer);
		const name = path.join(".");
		raws.set(name, { path: name, pointer, node, ...(inherited ? { inherited } : {}) });
	};

	walk(document, [], at, undefined, []);

	// Types: its own, else its alias's, else the group's.
	const types = new Map<string, DtcgType | null>();
	const resolveType = (name: string, seen: readonly string[]): DtcgType | null => {
		const known = types.get(name);
		if (known !== undefined) return known;
		const raw = raws.get(name);
		if (!raw) return null;
		const own = raw.node.$type;
		let type: DtcgType | null = null;
		if (typeof own === "string" && (DTCG_TYPES as readonly string[]).includes(own)) {
			type = own as DtcgType;
		} else if (own === undefined) {
			const target = aliasPath(raw.node.$value);
			if (target !== null && raws.has(target) && !seen.includes(target)) {
				type = resolveType(target, [...seen, name]);
			}
			type ??= raw.inherited ?? null;
		}
		types.set(name, type);
		return type;
	};

	const tokens = new Map<string, FlatToken>();
	for (const raw of raws.values()) {
		const type = resolveType(raw.path, []);
		if (type === null) {
			if (raw.node.$type === undefined) {
				problems.push({
					path: raw.pointer,
					message: `\`${raw.path}\` has no $type: give it one, or its group, as DTCG never guesses it from the value`,
				});
			}
			continue;
		}
		const followed = follow(raw.node.$value, `${raw.pointer}/$value`, [raw.path], 0);
		if (followed.problem) {
			problems.push(followed.problem);
			continue;
		}
		const target = aliasPath(raw.node.$value);
		if (target !== null) {
			const targetType = resolveType(target, []);
			if (targetType !== null && targetType !== type) {
				problems.push({
					path: `${raw.pointer}/$value`,
					message: `\`${raw.path}\` is a ${type} but its alias \`${target}\` is a ${targetType}`,
				});
				continue;
			}
		}
		const problem = valueProblem(type, followed.value);
		if (problem) {
			problems.push({ path: `${raw.pointer}/$value`, message: `\`${raw.path}\`: ${problem}` });
			continue;
		}
		const flat: FlatToken = {
			path: raw.path,
			type,
			value: followed.value,
			deprecated: raw.node.$deprecated !== undefined && raw.node.$deprecated !== false,
			pointer: raw.pointer,
		};
		if (target !== null) flat.aliasOf = target;
		if (typeof raw.node.$description === "string") flat.description = raw.node.$description;
		if (isObject(raw.node.$extensions)) flat.extensions = raw.node.$extensions;
		tokens.set(raw.path, flat);
	}
	return { tokens, problems };

	/** A value with its aliases and `$ref`s followed: a cycle, or a reference to nothing, a problem. */
	function follow(
		value: unknown,
		pointer: string,
		seen: readonly string[],
		hops: number,
	): { value: unknown; problem?: Problem } {
		if (hops > MAX_HOPS)
			return { value, problem: { path: pointer, message: "references go deeper than 32" } };
		const target = aliasPath(value);
		if (target !== null) {
			if (seen.includes(target)) {
				return {
					value,
					problem: {
						path: pointer,
						message: `references make a cycle: ${[...seen, target].join(" → ")}`,
					},
				};
			}
			const raw = raws.get(target);
			if (!raw) {
				return { value, problem: { path: pointer, message: `\`{${target}}\` names no token` } };
			}
			return follow(raw.node.$value, pointer, [...seen, target], hops + 1);
		}
		if (isObject(value) && Object.keys(value).length === 1 && typeof value.$ref === "string") {
			const found = atPointer(document as Record<string, unknown>, value.$ref);
			if (found === undefined) {
				return {
					value,
					problem: { path: pointer, message: `\`${value.$ref}\` points at nothing` },
				};
			}
			const key = `$ref:${value.$ref}`;
			if (seen.includes(key)) {
				return { value, problem: { path: pointer, message: `\`${value.$ref}\` makes a cycle` } };
			}
			const landed = isObject(found) && Object.hasOwn(found, "$value") ? found.$value : found;
			return follow(landed, pointer, [...seen, key], hops + 1);
		}
		if (Array.isArray(value)) {
			const out: unknown[] = [];
			for (const [i, item] of value.entries()) {
				const inner = follow(item, `${pointer}/${i}`, seen, hops + 1);
				if (inner.problem) return inner;
				out.push(inner.value);
			}
			return { value: out };
		}
		if (isObject(value)) {
			const out: Record<string, unknown> = {};
			for (const [key, item] of Object.entries(value)) {
				const inner = follow(item, `${pointer}/${pointerPart(key)}`, seen, hops + 1);
				if (inner.problem) return inner;
				out[key] = inner.value;
			}
			return { value: out };
		}
		return { value };
	}
}

/** RFC 6901: the value at `#/a/b` in a document, or undefined. */
function atPointer(document: Record<string, unknown>, pointer: string): unknown {
	if (!pointer.startsWith("#")) return undefined;
	const path = pointer.slice(1);
	if (path === "") return document;
	if (!path.startsWith("/")) return undefined;
	let node: unknown = document;
	for (const raw of path.slice(1).split("/")) {
		const part = raw.replaceAll("~1", "/").replaceAll("~0", "~");
		if (Array.isArray(node)) {
			if (!/^(0|[1-9]\d*)$/u.test(part)) return undefined;
			node = node[Number(part)];
		} else if (isObject(node) && Object.hasOwn(node, part)) {
			node = node[part];
		} else {
			return undefined;
		}
	}
	return node;
}

/** The ranges each space's components take (DTCG Color module 2025.10), as [min, max], max excluded for a hue. */
export const COLOUR_RANGES: Partial<
	Record<ColourSpace, ReadonlyArray<readonly [number, number, "hue"?]>>
> = {
	srgb: [
		[0, 1],
		[0, 1],
		[0, 1],
	],
	hsl: [
		[0, 360, "hue"],
		[0, 100],
		[0, 100],
	],
	hwb: [
		[0, 360, "hue"],
		[0, 100],
		[0, 100],
	],
	lab: [
		[0, 100],
		[-Infinity, Infinity],
		[-Infinity, Infinity],
	],
	lch: [
		[0, 100],
		[0, Infinity],
		[0, 360, "hue"],
	],
	oklab: [
		[0, 1],
		[-Infinity, Infinity],
		[-Infinity, Infinity],
	],
	oklch: [
		[0, 1],
		[0, Infinity],
		[0, 360, "hue"],
	],
};
for (const space of ["srgb-linear", "display-p3", "a98-rgb", "prophoto-rgb", "rec2020"] as const) {
	COLOUR_RANGES[space] = COLOUR_RANGES.srgb;
}

/** What is wrong with a colour's components for its space, or null. */
export function colourRangeProblem(value: DtcgColour): string | null {
	const ranges = COLOUR_RANGES[value.colorSpace];
	if (!ranges) return null;
	for (const [i, part] of value.components.entries()) {
		if (part === "none") continue;
		const [min, max, hue] = ranges[i] as readonly [number, number, "hue"?];
		if (part < min || (hue ? part >= max : part > max)) {
			return `component ${i} of a ${value.colorSpace} colour is ${part}, outside ${min} to ${max}${hue ? " (excluded)" : ""}`;
		}
	}
	return null;
}

const isNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value);

function unitValueProblem(value: unknown, units: readonly string[], what: string): string | null {
	if (!isObject(value) || !isNumber(value.value) || typeof value.unit !== "string") {
		return `a ${what} is \`{"value": <number>, "unit": ${units.map((u) => `"${u}"`).join(" | ")}}\``;
	}
	if (!units.includes(value.unit))
		return `a ${what}'s unit is ${units.join(" or ")}, not \`${value.unit}\``;
	const extra = Object.keys(value).filter((key) => key !== "value" && key !== "unit");
	return extra.length > 0 ? `a ${what} has only \`value\` and \`unit\`, not \`${extra[0]}\`` : null;
}

function colourProblem(value: unknown): string | null {
	if (!isObject(value))
		return "a color is an object: `colorSpace`, `components`, and `alpha` and `hex` where wanted";
	if (!(COLOUR_SPACES as readonly unknown[]).includes(value.colorSpace)) {
		return `\`${String(value.colorSpace)}\` is not a DTCG colour space (${COLOUR_SPACES.join(", ")})`;
	}
	const components = value.components;
	if (!Array.isArray(components) || components.length !== 3)
		return "a color has three `components`";
	if (!components.every((part) => isNumber(part) || part === "none")) {
		return "each component is a number or `none`";
	}
	if (value.alpha !== undefined && (!isNumber(value.alpha) || value.alpha < 0 || value.alpha > 1)) {
		return "`alpha` is a number from 0 to 1";
	}
	if (
		value.hex !== undefined &&
		(typeof value.hex !== "string" || !/^#[0-9a-fA-F]{6}$/u.test(value.hex))
	) {
		return "`hex` is six hex digits after `#`, as `#ff00ff`";
	}
	const extra = Object.keys(value).filter(
		(key) => !["colorSpace", "components", "alpha", "hex"].includes(key),
	);
	if (extra.length > 0) return `a color has no \`${extra[0]}\``;
	return colourRangeProblem(value as unknown as DtcgColour);
}

function fontFamilyProblem(value: unknown): string | null {
	if (typeof value === "string" && value.trim() !== "") return null;
	if (
		Array.isArray(value) &&
		value.length > 0 &&
		value.every((f) => typeof f === "string" && f.trim() !== "")
	)
		return null;
	return "a fontFamily is a name, or a list of names in order of preference";
}

function fontWeightProblem(value: unknown): string | null {
	if (isNumber(value))
		return value >= 1 && value <= 1000 ? null : "a numeric fontWeight is from 1 to 1000";
	if (typeof value === "string" && Object.hasOwn(FONT_WEIGHT_NAMES, value)) return null;
	return `a fontWeight is 1–1000 or one of ${Object.keys(FONT_WEIGHT_NAMES).join(", ")}`;
}

/** What is wrong with a value, references followed, for its type; null where nothing is. */
export function valueProblem(type: DtcgType, value: unknown): string | null {
	switch (type) {
		case "color":
			return colourProblem(value);
		case "dimension":
			return unitValueProblem(value, ["px", "rem"], "dimension");
		case "duration":
			return unitValueProblem(value, ["ms", "s"], "duration");
		case "fontFamily":
			return fontFamilyProblem(value);
		case "fontWeight":
			return fontWeightProblem(value);
		case "number":
			return isNumber(value) ? null : "a number is a JSON number";
		case "cubicBezier": {
			if (!Array.isArray(value) || value.length !== 4 || !value.every(isNumber)) {
				return "a cubicBezier is four numbers, [P1x, P1y, P2x, P2y]";
			}
			const [x1, , x2] = value as number[];
			return (x1 as number) < 0 || (x1 as number) > 1 || (x2 as number) < 0 || (x2 as number) > 1
				? "a cubicBezier's x values are from 0 to 1"
				: null;
		}
		case "typography": {
			if (!isObject(value)) return "a typography is an object of its five fields";
			for (const field of ["fontFamily", "fontSize", "fontWeight", "letterSpacing", "lineHeight"]) {
				if (!Object.hasOwn(value, field)) return `a typography needs \`${field}\``;
			}
			return (
				fontFamilyProblem(value.fontFamily) ??
				unitValueProblem(value.fontSize, ["px", "rem"], "fontSize") ??
				fontWeightProblem(value.fontWeight) ??
				unitValueProblem(value.letterSpacing, ["px", "rem"], "letterSpacing") ??
				(isNumber(value.lineHeight)
					? null
					: "a typography's lineHeight is a number, a multiple of its fontSize")
			);
		}
		default:
			return isObject(value) || Array.isArray(value) || typeof value === "string"
				? null
				: `a ${type} is an object, an array or a keyword`;
	}
}
