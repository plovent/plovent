/**
 * A slot's images (API.md §5.52): an upload's type and size read from its own bytes,
 * by real encoders' output; what is refused; image props found by their
 * schema's marker or their id's pattern, as Zod 4 and Valibot write them;
 * and what a variant's image props must be.
 */

import { describe, expect, it } from "vitest";
import {
	ASSET_BYTES,
	assetKey,
	imagesIn,
	isImageSchema,
	namedImages,
	slotImageProblems,
	sniffImage,
} from "./slotassets.ts";
import {
	AVIF,
	bytesOf,
	JPEG,
	JPEG_ROTATED,
	PNG,
	WEBP_EXTENDED,
	WEBP_LOSSLESS,
	WEBP_LOSSY,
} from "./slotassets.fixture.ts";
import { slotValueProblems, type SlotEntry, schemaHash } from "./slots.ts";

const SHA = "a".repeat(64);
const ID = `${SHA}.webp`;

/** An image prop's schema as Zod 4 writes `z.object({...}).meta(SLOT_IMAGE)`. */
const ZOD_IMAGE = {
	type: "object",
	properties: {
		id: { type: "string", pattern: "^[0-9a-f]{64}\\.(?:png|jpg|webp|avif)$" },
		src: { type: "string" },
		w: { type: "integer", exclusiveMinimum: 0, maximum: 9007199254740991 },
		h: { type: "integer", exclusiveMinimum: 0, maximum: 9007199254740991 },
		alt: { type: "string", minLength: 1, maxLength: 300 },
	},
	required: ["w", "h", "alt"],
	additionalProperties: false,
	"x-plovent": "image",
};

const HERO = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: {
		headline: { type: "string", maxLength: 80 },
		image: ZOD_IMAGE,
		art: { ...ZOD_IMAGE, "x-plovent-generated": "allowed" },
		cards: {
			type: "array",
			items: {
				type: "object",
				properties: { title: { type: "string" }, picture: { $ref: "#/$defs/picture" } },
			},
		},
	},
	required: ["headline"],
	$defs: {
		// As Valibot writes `v.metadata(SLOT_IMAGE)` beside the same shape, by reference.
		picture: {
			type: "object",
			properties: {
				id: { type: "string", pattern: "^[0-9a-f]{64}\\.(?:png|jpg|webp|avif)$" },
				w: { type: "integer", minimum: 1 },
				h: { type: "integer", minimum: 1 },
				alt: { type: "string", minLength: 1 },
			},
			required: ["w", "h", "alt"],
			"x-plovent": "image",
		},
	},
};

describe("an upload read from its own bytes", () => {
	it("reads each type and its width and height, as each encoder wrote it", () => {
		for (const [name, data, ext, type] of [
			["PNG", PNG, "png", "image/png"],
			["JPEG", JPEG, "jpg", "image/jpeg"],
			["WebP VP8", WEBP_LOSSY, "webp", "image/webp"],
			["WebP VP8L", WEBP_LOSSLESS, "webp", "image/webp"],
			["WebP VP8X", WEBP_EXTENDED, "webp", "image/webp"],
			["AVIF", AVIF, "avif", "image/avif"],
		] as const) {
			expect(sniffImage(bytesOf(data)), name).toEqual({ ext, type, w: 37, h: 21 });
		}
	});

	it("turns a JPEG on its side where its EXIF orientation does, as a browser shows it", () => {
		expect(sniffImage(bytesOf(JPEG_ROTATED))).toMatchObject({ ext: "jpg", w: 21, h: 37 });
	});

	it("refuses SVG, GIF, anything else, an empty file and one past the cap, in words", () => {
		const text = (s: string) => new TextEncoder().encode(s);
		expect(sniffImage(text('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'))).toEqual({
			problem: expect.stringMatching(/SVG is refused/),
		});
		expect(sniffImage(text('<?xml version="1.0"?>\n<svg/>'))).toEqual({
			problem: expect.stringMatching(/SVG/),
		});
		expect(sniffImage(text("GIF89a\u0001\u0000\u0001\u0000"))).toEqual({
			problem: expect.stringMatching(/no SVG, GIF/),
		});
		expect(sniffImage(new Uint8Array())).toEqual({ problem: "The image is empty." });
		const huge = new Uint8Array(ASSET_BYTES + 1);
		huge.set(bytesOf(PNG));
		expect(sniffImage(huge)).toEqual({ problem: expect.stringMatching(/at most 2097152 bytes/) });
		// A PNG's header claiming a side past 16,384 pixels: a bomb a browser would decode whole.
		const wide = bytesOf(PNG);
		new DataView(wide.buffer).setUint32(16, 20_000);
		expect(sniffImage(wide)).toEqual({ problem: expect.stringMatching(/16384 pixels a side/) });
		// Truncated: no header to read.
		expect(sniffImage(bytesOf(PNG).subarray(0, 20))).toEqual({
			problem: expect.stringMatching(/Not an image taken here/),
		});
	});

	it("keeps each image under its project", () => {
		expect(assetKey("site", ID)).toBe(`assets/site/${ID}`);
	});
});

describe("a slot's image props", () => {
	it("are found by the marker or the id's pattern, through objects, arrays and references, in the schema's order", () => {
		expect(isImageSchema(ZOD_IMAGE)).toBe(true);
		const { "x-plovent": _marker, ...unmarked } = ZOD_IMAGE;
		expect(isImageSchema(unmarked)).toBe(true);
		expect(isImageSchema({ type: "object", properties: { id: { type: "string" } } })).toBe(false);
		expect(isImageSchema({ "x-plovent": "image" })).toBe(true);
		const props = {
			headline: "Ship",
			cards: [{ title: "a" }, { title: "b", picture: { id: ID, w: 1, h: 1, alt: "b" } }],
			image: { id: ID, w: 1, h: 1, alt: "x" },
			art: { id: ID, w: 1, h: 1, alt: "y" },
		};
		expect(imagesIn(HERO, props).map((one) => [one.path, one.generated])).toEqual([
			[".image", false],
			[".art", true],
			[".cards[1].picture", false],
		]);
		expect(imagesIn(HERO, { headline: "no images" })).toEqual([]);
	});

	it("must each name an uploaded image by id, with alt text, listed in assets at its own size", () => {
		const entry: SlotEntry = {
			key: "hero",
			version: 1,
			schema: HERO,
			schema_hash: schemaHash(HERO),
			locked: [],
			migrate: false,
			file: null,
			line: null,
			routes: [],
		};
		const value = (props: Record<string, unknown>, assets: unknown[] = []) => ({
			slot: "hero",
			v: 1,
			schema: entry.schema_hash,
			props: { headline: "Ship", ...props },
			assets,
			brand: null,
			checks: null,
		});
		const asset = { id: ID, sha256: SHA, w: 1200, h: 630 };
		const image = { id: ID, w: 1200, h: 630, alt: "A team at a desk" };
		expect(slotValueProblems(value({ image }, [asset]), "hero", entry, "v", false)).toEqual([]);
		const attrs = (props: Record<string, unknown>, assets: unknown[] = [asset]) =>
			slotValueProblems(value(props, assets), "hero", entry, "v", false).map((one) => one.attr);
		// The code's own `src`, never a variant's.
		expect(attrs({ image: { ...image, src: "https://evil.example/x.png" } })).toEqual([
			"v.props.image.src",
		]);
		// No id: the code's own image, which a variant may not be.
		const { id: _id, ...noId } = image;
		expect(attrs({ image: { ...noId, src: "/hero.png" } })).toEqual([
			"v.props.image.src",
			"v.props.image.id",
		]);
		expect(attrs({ image: { ...image, alt: "   " } })).toEqual(["v.props.image.alt"]);
		expect(attrs({ image }, [])).toEqual(["v.props.image.id"]);
		expect(attrs({ image: { ...image, w: 1199 } })).toEqual(["v.props.image"]);
		expect(attrs({ image }, [{ ...asset, sha256: "b".repeat(64) }])).toEqual([
			"v.assets[0].sha256",
		]);
		// What a problem says is never what the props hold.
		const said = JSON.stringify(
			slotImageProblems(
				value({ image: { ...image, src: "https://evil.example/x.png" } }),
				HERO,
				"v",
			),
		);
		expect(said).not.toContain("evil.example");
	});

	it("are named schema-free, each once with its alt text, for a graduation to copy", () => {
		expect(
			namedImages({
				a: { id: ID, alt: "first" },
				b: [{ id: ID, alt: "again" }, { id: `${"c".repeat(64)}.png` }],
				c: { id: "not-an-asset" },
			}),
		).toEqual([
			{ id: ID, alt: "first" },
			{ id: `${"c".repeat(64)}.png`, alt: null },
		]);
	});
});
