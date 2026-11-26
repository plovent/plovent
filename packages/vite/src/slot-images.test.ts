/**
 * A slot's image props as a site writes them (API.md §5.52): Zod 4's `.meta()` and
 * Valibot's `v.metadata()` carry `SLOT_IMAGE` into the JSON Schema the
 * catalogue holds, the id held to `SLOT_IMAGE_ID` writes the pattern the
 * deployment reads; and a slot defined with `lcp` says so in the catalogue
 * and in the Worker's slot data.
 */

import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildCatalogue } from "./slot-catalogue.ts";
import {
	defineSlot,
	jsonSchemaOf,
	resolveSlot,
	SLOT_IMAGE,
	SLOT_IMAGE_ALT_MAX,
	SLOT_IMAGE_GENERATED,
	SLOT_IMAGE_ID,
	slotImage,
} from "./slots.ts";

/** The pattern the deployment reads an image prop's id by (`@plovent/flags`' `isImageSchema`). */
const PATTERN = "^[0-9a-f]{64}\\.(?:png|jpg|webp|avif)$";
const ID = `${"a".repeat(64)}.webp`;

const zodImage = z
	.object({
		id: z.string().regex(SLOT_IMAGE_ID).optional(),
		src: z.string().optional(),
		w: z.int().positive(),
		h: z.int().positive(),
		alt: z.string().min(1).max(SLOT_IMAGE_ALT_MAX),
	})
	.meta(SLOT_IMAGE);

const hero = defineSlot({
	key: "hero",
	version: 1,
	schema: z.object({
		headline: z.string().max(80),
		image: zodImage,
		art: zodImage.meta(SLOT_IMAGE_GENERATED).optional(),
	}),
	lcp: { widths: [640, 1280] },
});

describe("a slot's image prop", () => {
	it("carries its marker and the id's pattern into Zod 4's JSON Schema", () => {
		const schema = jsonSchemaOf(hero) as {
			properties: Record<string, Record<string, unknown> & { properties: Record<string, Json> }>;
		};
		expect(schema.properties.image).toMatchObject({ "x-plovent": "image" });
		expect(schema.properties.image?.properties.id).toMatchObject({ pattern: PATTERN });
		expect(schema.properties.art).toMatchObject({
			"x-plovent": "image",
			"x-plovent-generated": "allowed",
		});
	});

	it("carries them into Valibot's, through toStandardJsonSchema", () => {
		const image = v.pipe(
			v.object({
				id: v.optional(v.pipe(v.string(), v.regex(SLOT_IMAGE_ID))),
				w: v.pipe(v.number(), v.integer(), v.minValue(1)),
				h: v.pipe(v.number(), v.integer(), v.minValue(1)),
				alt: v.pipe(v.string(), v.minLength(1), v.maxLength(SLOT_IMAGE_ALT_MAX)),
			}),
			v.metadata(SLOT_IMAGE),
		);
		const slot = defineSlot({
			key: "card",
			version: 1,
			schema: toStandardJsonSchema(v.object({ image })),
		});
		const schema = jsonSchemaOf(slot) as {
			properties: { image: Record<string, unknown> & { properties: Record<string, Json> } };
		};
		expect(schema.properties.image).toMatchObject({ "x-plovent": "image" });
		expect(schema.properties.image.properties.id).toMatchObject({ pattern: PATTERN });
	});

	it("renders a variant's uploaded image with its box, and the code's own by its src", () => {
		const own = {
			headline: "Ship",
			image: { src: "/hero.jpg", w: 1200, h: 630, alt: "A desk" },
			art: { src: "/wave.png", w: 10, h: 10, alt: "A wave" },
		};
		const shown = resolveSlot(hero, undefined, own);
		expect(slotImage(shown.props.image)?.src).toBe("/hero.jpg");
		expect(
			slotImage({ id: ID, w: 1200, h: 630, alt: "A team" }, { ...hero.lcp, priority: true }),
		).toMatchObject({
			src: `/_p/a/${ID}`,
			width: 1200,
			height: 630,
			fetchpriority: "high",
			sizes: "100vw",
		});
	});
});

describe("a slot defined with lcp", () => {
	it("says so in the catalogue, with its image's options", () => {
		const plain = defineSlot({ key: "cta", version: 1, schema: z.object({ label: z.string() }) });
		const { catalogue } = buildCatalogue({
			root: "/site",
			buildId: "b",
			release: null,
			found: [
				{ key: "hero", file: "/site/src/hero.tsx", line: 1 },
				{ key: "cta", file: "/site/src/cta.tsx", line: 1 },
			],
			definitions: [hero, plain],
			routes: new Map(),
		});
		expect(catalogue.slots.map((slot) => [slot.key, slot.lcp])).toEqual([
			["cta", undefined],
			["hero", { widths: [640, 1280] }],
		]);
		expect(defineSlot({ key: "x", version: 1, schema: z.object({}), lcp: true }).lcp).toEqual({});
	});
});

type Json = Record<string, unknown>;
