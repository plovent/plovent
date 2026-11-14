/**
 * Generative Slots' images (API.md §5.52, the internal plan's B5):
 * what an uploaded image is, read from its own bytes, and what a slot
 * variant's image props must be.
 *
 * - **An upload** is a PNG, JPEG, WebP or AVIF of at most `ASSET_BYTES`,
 *   its type and its width and height read from its own header
 *   (`sniffImage`), never the sender's word: a JPEG's EXIF orientation
 *   turning it on its side swaps them, as a browser shows it. SVG is
 *   refused, not sanitised: it is a document that may carry scripts and
 *   fetch other files, and no slot needs a vector a raster cannot be.
 *   Kept immutable under `assets/<project>/<sha256>.<ext>`, its id
 *   `<sha256>.<ext>`.
 * - **An image prop** is one whose JSON Schema carries
 *   `"x-plovent": "image"` (`@plovent/vite/slots`' `SLOT_IMAGE`), or whose
 *   `id` is held to the asset id's pattern, as a library keeping no
 *   metadata writes it. A variant's names an uploaded image by `id`, never
 *   a `src`, which is the code's own, with its alt text, and its `w` and
 *   `h` the image's own; the value's `assets` lists each one, as `put_asset`
 *   answered it (`slotImageProblems`). Whether the image is the project's is
 *   the API's to check, which holds the bucket.
 * - **Generated images** stand only where the prop's schema says
 *   `"x-plovent-generated": "allowed"`: a generated picture of the product
 *   would be a claim about it, so by default only an image a person
 *   uploaded may. Text in an image cannot be read reliably here: it is the
 *   brand's policy, said in the gate, and a vision check's later.
 */

import type { ConfigProblem } from "./config.ts";

type Json = Record<string, unknown>;

/** An upload at most, in bytes. */
export const ASSET_BYTES = 2 * 1024 * 1024;
/** An image's side at most, in pixels, and its area: a browser decodes it whole. */
export const ASSET_SIDE = 16_384;
export const ASSET_PIXELS = 40_000_000;
/** An image's alt text at most, in characters. */
export const ASSET_ALT = 300;

/** The types taken, by extension. */
export const ASSET_TYPES = {
	png: "image/png",
	jpg: "image/jpeg",
	webp: "image/webp",
	avif: "image/avif",
} as const;

export type AssetExt = keyof typeof ASSET_TYPES;

/** An uploaded image's id: its bytes' SHA-256, lowercase hex, and its extension. */
export const ASSET_ID = /^([0-9a-f]{64})\.(png|jpg|webp|avif)$/u;

/** The marker an image prop's schema carries, and the one that lets a generated image stand there. */
export const IMAGE_MARKER = "x-plovent";
export const GENERATED_MARKER = "x-plovent-generated";

/** Where an image is kept in the deployment's bucket. */
export const assetKey = (project: string, id: string): string => `assets/${project}/${id}`;

/** What an image's own bytes say it is. */
export interface SniffedImage {
	ext: AssetExt;
	type: (typeof ASSET_TYPES)[AssetExt];
	w: number;
	h: number;
}

const ascii = (bytes: Uint8Array, at: number, length: number): string =>
	String.fromCharCode(...bytes.subarray(at, at + length));

const u16be = (b: Uint8Array, at: number) => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
const u16le = (b: Uint8Array, at: number) => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
const u24le = (b: Uint8Array, at: number) => u16le(b, at) | ((b[at + 2] ?? 0) << 16);
const u32be = (b: Uint8Array, at: number) => ((u16be(b, at) << 16) >>> 0) + u16be(b, at + 2);
const u32le = (b: Uint8Array, at: number) => (u16le(b, at) + u16le(b, at + 2) * 65536) >>> 0;

function png(b: Uint8Array): [number, number] | null {
	// The signature, then the first chunk, which must be IHDR: width, height.
	const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	if (!signature.every((byte, i) => b[i] === byte)) return null;
	if (b.length < 24 || ascii(b, 12, 4) !== "IHDR") return null;
	return [u32be(b, 16), u32be(b, 20)];
}

/** A JPEG's EXIF orientation (1 to 8), read from its APP1 segment; 1 where it says none. */
function exifOrientation(b: Uint8Array, start: number, end: number): number {
	if (ascii(b, start, 6) !== "Exif\u0000\u0000") return 1;
	const tiff = start + 6;
	const little = ascii(b, tiff, 2) === "II";
	if (!little && ascii(b, tiff, 2) !== "MM") return 1;
	const u16 = (at: number) => (little ? u16le(b, at) : u16be(b, at));
	const u32 = (at: number) => (little ? u32le(b, at) : u32be(b, at));
	const ifd = tiff + u32(tiff + 4);
	if (ifd + 2 > end) return 1;
	const count = u16(ifd);
	for (let i = 0; i < count; i++) {
		const entry = ifd + 2 + i * 12;
		if (entry + 12 > end) break;
		if (u16(entry) === 0x0112) {
			const value = u16(entry + 8);
			return value >= 1 && value <= 8 ? value : 1;
		}
	}
	return 1;
}

function jpeg(b: Uint8Array): [number, number] | null {
	if (b[0] !== 0xff || b[1] !== 0xd8) return null;
	let at = 2;
	let orientation = 1;
	while (at + 4 <= b.length) {
		if (b[at] !== 0xff) return null;
		const marker = b[at + 1] as number;
		// Fill bytes, and markers with no length.
		if (marker === 0xff) {
			at += 1;
			continue;
		}
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
			at += 2;
			continue;
		}
		const length = u16be(b, at + 2);
		if (length < 2) return null;
		if (marker === 0xe1) orientation = exifOrientation(b, at + 4, at + 2 + length);
		// A start of frame, of any coding but the arithmetic table's (C4, C8, CC are no frames).
		if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
			if (at + 9 > b.length) return null;
			const h = u16be(b, at + 5);
			const w = u16be(b, at + 7);
			// 5 to 8 turn it on its side, as a browser shows it.
			return orientation >= 5 ? [h, w] : [w, h];
		}
		at += 2 + length;
	}
	return null;
}

function webp(b: Uint8Array): [number, number] | null {
	if (b.length < 30 || ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") return null;
	const chunk = ascii(b, 12, 4);
	const data = 20;
	if (chunk === "VP8X") return [u24le(b, data + 4) + 1, u24le(b, data + 7) + 1];
	if (chunk === "VP8 ") {
		// A key frame's start code, then 14 bits each of width and height.
		if (b[data + 3] !== 0x9d || b[data + 4] !== 0x01 || b[data + 5] !== 0x2a) return null;
		return [u16le(b, data + 6) & 0x3fff, u16le(b, data + 8) & 0x3fff];
	}
	if (chunk === "VP8L") {
		if (b[data] !== 0x2f) return null;
		const bits = u32le(b, data + 1);
		return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
	}
	return null;
}

/** ISO BMFF's boxes within `[start, end)`: each one's type, and where its content is. */
function* boxes(b: Uint8Array, start: number, end: number) {
	let at = start;
	while (at + 8 <= end) {
		let size = u32be(b, at);
		const type = ascii(b, at + 4, 4);
		let header = 8;
		if (size === 1) {
			// A 64-bit size: only its low 32 bits can be within an upload.
			if (at + 16 > end || u32be(b, at + 8) !== 0) return;
			size = u32be(b, at + 12);
			header = 16;
		} else if (size === 0) size = end - at;
		if (size < header || at + size > end) return;
		yield { type, from: at + header, to: at + size };
		at += size;
	}
}

function avif(b: Uint8Array): [number, number] | null {
	const [ftyp] = boxes(b, 0, Math.min(b.length, 4096));
	if (ftyp?.type !== "ftyp") return null;
	const brands = new Set<string>();
	for (let at = ftyp.from; at + 4 <= ftyp.to; at += 4)
		if (at !== ftyp.from + 4) brands.add(ascii(b, at, 4));
	if (!brands.has("avif") && !brands.has("avis")) return null;
	// meta (a full box) → iprp → ipco → each ispe: the largest is the image's, its others thumbnails or alpha.
	let best: [number, number] | null = null;
	let rotated = false;
	for (const meta of boxes(b, ftyp.to, b.length)) {
		if (meta.type !== "meta") continue;
		for (const iprp of boxes(b, meta.from + 4, meta.to)) {
			if (iprp.type !== "iprp") continue;
			for (const ipco of boxes(b, iprp.from, iprp.to)) {
				if (ipco.type !== "ipco") continue;
				for (const property of boxes(b, ipco.from, ipco.to)) {
					if (property.type === "ispe" && property.to - property.from >= 12) {
						const size: [number, number] = [
							u32be(b, property.from + 4),
							u32be(b, property.from + 8),
						];
						if (!best || size[0] * size[1] > best[0] * best[1]) best = size;
					}
					// A quarter or three quarters turn shows it on its side.
					if (property.type === "irot" && property.to > property.from) {
						rotated = ((b[property.from] ?? 0) & 0x03) % 2 === 1;
					}
				}
			}
		}
	}
	return best && rotated ? [best[1], best[0]] : best;
}

/**
 * What an upload is, from its own bytes: its type and its width and height
 * in pixels; or why it is refused, in words. SVG, GIF and anything else are
 * refused by what they are.
 */
export function sniffImage(bytes: Uint8Array): SniffedImage | { problem: string } {
	if (bytes.length === 0) return { problem: "The image is empty." };
	if (bytes.length > ASSET_BYTES) {
		return { problem: `An image is at most ${ASSET_BYTES} bytes; this one is ${bytes.length}.` };
	}
	const head = new TextDecoder().decode(bytes.subarray(0, 512)).trimStart().toLowerCase();
	if (head.startsWith("<svg") || head.startsWith("<?xml") || head.includes("<svg")) {
		return {
			problem:
				"SVG is refused: it is a document that may run scripts and load other files. Send a PNG, JPEG, WebP or AVIF.",
		};
	}
	const found: Array<[AssetExt, (b: Uint8Array) => [number, number] | null]> = [
		["png", png],
		["jpg", jpeg],
		["webp", webp],
		["avif", avif],
	];
	for (const [ext, read] of found) {
		let size: [number, number] | null;
		try {
			size = read(bytes);
		} catch {
			size = null;
		}
		if (size === null) continue;
		const [w, h] = size;
		if (!(w > 0 && h > 0)) return { problem: `The ${ext.toUpperCase()} says no width or height.` };
		if (w > ASSET_SIDE || h > ASSET_SIDE || w * h > ASSET_PIXELS) {
			return {
				problem: `An image is at most ${ASSET_SIDE} pixels a side and ${ASSET_PIXELS / 1_000_000} megapixels; this one is ${w}×${h}.`,
			};
		}
		return { ext, type: ASSET_TYPES[ext], w, h };
	}
	return {
		problem:
			"Not an image taken here, by its own bytes: send a PNG, JPEG, WebP or AVIF (no SVG, GIF or other).",
	};
}

// ---------------------------------------------------------------------------
// A slot's image props.

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The asset id's own pattern, as a schema holding `id` to it writes it. */
const ID_PATTERN = "^[0-9a-f]{64}\\.(?:png|jpg|webp|avif)$";

/** Whether a JSON Schema is an image prop's: its marker, or an `id` held to the asset id's pattern. */
export function isImageSchema(schema: unknown): boolean {
	if (!isObject(schema)) return false;
	if (schema[IMAGE_MARKER] === "image") return true;
	const id = isObject(schema.properties) ? schema.properties.id : undefined;
	return isObject(id) && id.pattern === ID_PATTERN;
}

/** An image prop in a variant's props: where it is, what it holds, and whether a generated image may stand there. */
export interface ImageProp {
	/** Its path below the props: `.hero`, `.cards[1].image`. */
	path: string;
	value: unknown;
	generated: boolean;
}

/** A local `$ref` (`#/$defs/x`) followed in `root`; undefined for any other. */
function resolveRef(root: Json, schema: Json, depth: number): Json | undefined {
	if (typeof schema.$ref !== "string" || depth > 20) return schema;
	if (!schema.$ref.startsWith("#/")) return undefined;
	let at: unknown = root;
	for (const part of schema.$ref.slice(2).split("/")) {
		const key = part.replace(/~1/gu, "/").replace(/~0/gu, "~");
		at = isObject(at) ? at[key] : undefined;
	}
	return isObject(at) ? resolveRef(root, at, depth + 1) : undefined;
}

/**
 * The image props in `props` by `schema`, in the schema's order: through
 * objects' `properties`, arrays' `items` and `prefixItems`, `$ref`s within
 * the schema, and each branch of `allOf`, `anyOf` and `oneOf` whose shape
 * the value has. A prop is listed once, at its first image schema.
 */
export function imagesIn(schema: unknown, props: unknown): ImageProp[] {
	const found: ImageProp[] = [];
	const seen = new Set<string>();
	if (!isObject(schema)) return found;
	const root = schema;
	const walk = (at: unknown, value: unknown, path: string, depth: number) => {
		if (!isObject(at) || depth > 32 || value === undefined) return;
		const here = resolveRef(root, at, 0);
		if (!here) return;
		if (isImageSchema(here)) {
			if (!seen.has(path)) {
				seen.add(path);
				found.push({ path, value, generated: here[GENERATED_MARKER] === "allowed" });
			}
			return;
		}
		for (const key of ["allOf", "anyOf", "oneOf"] as const) {
			const list = here[key];
			if (Array.isArray(list)) for (const branch of list) walk(branch, value, path, depth + 1);
		}
		if (isObject(value) && isObject(here.properties)) {
			for (const [name, sub] of Object.entries(here.properties)) {
				if (Object.hasOwn(value, name)) walk(sub, value[name], `${path}.${name}`, depth + 1);
			}
		}
		if (Array.isArray(value)) {
			const prefix = Array.isArray(here.prefixItems) ? here.prefixItems : [];
			for (const [i, item] of value.entries()) {
				const sub = i < prefix.length ? prefix[i] : here.items;
				walk(sub, item, `${path}[${i}]`, depth + 1);
			}
		}
	};
	walk(schema, props, "", 0);
	return found;
}

/** An asset as a slot variant's value lists it. */
export interface ValueAsset {
	id: string;
	sha256: string;
	w: number;
	h: number;
}

/**
 * What is wrong with a variant's image props, at `attr`: each must name an
 * uploaded image by its `id` and no `src`, say what it shows (`alt`), and
 * be listed in the value's `assets` with the same width and height; an
 * asset's `sha256` is its id's. Problems never repeat what the props hold.
 */
export function slotImageProblems(
	value: { props?: unknown; assets?: unknown },
	schema: unknown,
	attr: string,
): ConfigProblem[] {
	const problems: ConfigProblem[] = [];
	const problem = (at: string, detail: string) =>
		problems.push({ code: "invalid", attr: at, detail });
	const assets = Array.isArray(value.assets) ? value.assets.filter(isObject) : [];
	for (const [i, asset] of assets.entries()) {
		const id = typeof asset.id === "string" ? ASSET_ID.exec(asset.id) : null;
		if (id && asset.sha256 !== id[1]) {
			problem(`${attr}.assets[${i}].sha256`, "Must be the SHA-256 its id names.");
		}
	}
	for (const image of imagesIn(schema, value.props)) {
		const at = `${attr}.props${image.path}`;
		if (!isObject(image.value)) continue; // the schema's own check says so
		if (image.value.src !== undefined) {
			problem(
				`${at}.src`,
				"A variant's image is an uploaded one, named by `id` (`put_asset`, `POST /v0/slots/assets`): `src` is the code's own.",
			);
		}
		const id = image.value.id;
		if (typeof id !== "string" || !ASSET_ID.test(id)) {
			problem(
				`${at}.id`,
				"An uploaded image's id, `<sha256>.<ext>`, as `put_asset` (`POST /v0/slots/assets`) answered it.",
			);
			continue;
		}
		const alt = image.value.alt;
		if (typeof alt !== "string" || alt.trim() === "" || alt.length > ASSET_ALT) {
			problem(
				`${at}.alt`,
				`What the image shows, in words, for those who cannot see it: 1 to ${ASSET_ALT} characters.`,
			);
		}
		const listed = assets.find((asset) => asset.id === id);
		if (!listed) {
			problem(
				`${at}.id`,
				"Not in the value's `assets`: list it there as `put_asset` answered it, `{id, sha256, w, h}` (a proposal fills them in).",
			);
		} else if (listed.w !== image.value.w || listed.h !== image.value.h) {
			problem(
				at,
				`Its \`w\` and \`h\` must be the image's own, ${String(listed.w)}×${String(listed.h)}, so the page reserves its box and nothing shifts as it loads.`,
			);
		}
	}
	return problems;
}

/**
 * The images a value's props name, schema-free: each object below them
 * whose `id` is an uploaded image's, with its alt text. What a graduation
 * copies into the repository.
 */
export function namedImages(props: unknown): Array<{ id: string; alt: string | null }> {
	const found = new Map<string, string | null>();
	const walk = (value: unknown, depth: number) => {
		if (depth > 32) return;
		if (Array.isArray(value)) for (const item of value) walk(item, depth + 1);
		else if (isObject(value)) {
			if (typeof value.id === "string" && ASSET_ID.test(value.id) && !found.has(value.id)) {
				found.set(value.id, typeof value.alt === "string" ? value.alt : null);
			}
			for (const item of Object.values(value)) walk(item, depth + 1);
		}
	};
	walk(props, 0);
	return [...found].map(([id, alt]) => ({ id, alt }));
}
