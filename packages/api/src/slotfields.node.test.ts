// A slot's props as the props editor's form (API.md §5.67): each field kind
// read from the JSON Schema a build declares (as Zod 4 and Valibot write
// them), the brand pack's colour tokens, the slot's locked props, and what
// the editor does not draw said as such.

import { describe, expect, it } from "vitest";
import { editableProps, labelOf, type SlotField, slotFields } from "./slotfields.ts";

const ASSET_ID = { type: "string", pattern: "^[0-9a-f]{64}\\.(?:png|jpg|webp|avif)$" };
const ENUMS = { color: ["color.brand", "color.ink"] };

const byName = (fields: SlotField[]) => Object.fromEntries(fields.map((one) => [one.name, one]));

const SCHEMA = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	$defs: { Cta: { type: "object", properties: { label: { type: "string", maxLength: 24 } } } },
	properties: {
		headline: { type: "string", minLength: 3, maxLength: 60, title: "Headline", default: "Hi" },
		body: { type: "string", maxLength: 400, description: "Under the headline" },
		note: { type: "string", "x-plovent-multiline": true },
		tone: { type: "string", enum: ["default", "bold"] },
		size: {
			anyOf: [
				{ const: "sm", title: "Small" },
				{ const: "lg", title: "Large" },
			],
		},
		accent: { type: "string" },
		textColor: { type: "string", format: "color" },
		image: {
			type: "object",
			"x-plovent": "image",
			"x-plovent-generated": "allowed",
			properties: { id: ASSET_ID },
		},
		photo: { type: "object", properties: { id: ASSET_ID, alt: { type: "string" } } },
		href: { type: "string" },
		docs: { type: "string", format: "uri" },
		stars: { type: "number", minimum: 0, maximum: 5 },
		count: { type: "integer", exclusiveMinimum: 0 },
		banner: { type: "boolean" },
		cta: { $ref: "#/$defs/Cta" },
		bullets: { type: "array", items: { type: "string", maxLength: 40 }, minItems: 1, maxItems: 4 },
		cards: {
			type: "array",
			items: { type: "object", properties: { title: { type: "string" } } },
		},
		subtitle: { type: ["string", "null"], maxLength: 80 },
		badge: { anyOf: [{ type: "string", maxLength: 12 }, { type: "null" }] },
		layout: {
			oneOf: [
				{ type: "object", properties: { a: { type: "string" } } },
				{ type: "object", properties: { b: { type: "number" } } },
			],
		},
		pair: { type: "array", prefixItems: [{ type: "string" }, { type: "number" }] },
		anything: true,
		missing: { $ref: "#/$defs/Nope" },
		price: { type: "string" },
	},
	required: ["headline", "cta"],
};

describe("a slot's form", () => {
	const fields = slotFields(SCHEMA, { locked: ["price"], enums: ENUMS });
	const f = byName(fields);

	it("keeps the schema's order, one field a prop", () => {
		expect(fields.map((one) => one.name)).toEqual(Object.keys(SCHEMA.properties));
		expect(fields.map((one) => one.path)[0]).toBe("/headline");
	});

	it("draws text with its limits, a long one as a text area", () => {
		expect(f.headline).toMatchObject({
			kind: "text",
			label: "Headline",
			required: true,
			min_length: 3,
			max_length: 60,
			default: "Hi",
		});
		expect(f.body).toMatchObject({
			kind: "textarea",
			max_length: 400,
			description: "Under the headline",
			required: false,
		});
		expect(f.note?.kind).toBe("textarea");
	});

	it("draws choices from an enum, and from consts with their titles", () => {
		expect(f.tone?.options).toEqual([
			{ value: "default", label: "default" },
			{ value: "bold", label: "bold" },
		]);
		expect(f.size).toMatchObject({
			kind: "enum",
			options: [
				{ value: "sm", label: "Small" },
				{ value: "lg", label: "Large" },
			],
		});
	});

	it("draws a colour prop as the brand pack's tokens, and as text without one", () => {
		expect(f.accent).toMatchObject({ kind: "token", token_type: "color" });
		expect(f.accent?.options?.map((one) => one.value)).toEqual(ENUMS.color);
		expect(f.textColor?.kind).toBe("token");
		const bare = byName(slotFields(SCHEMA, { enums: null }));
		expect(bare.accent?.kind).toBe("text");
		expect(bare.textColor?.kind).toBe("text");
	});

	it("draws an image by its marker or its asset id, saying whether a generated one may stand", () => {
		expect(f.image).toMatchObject({ kind: "image", generated_allowed: true });
		expect(f.photo).toMatchObject({ kind: "image", generated_allowed: false });
	});

	it("draws links, numbers with their bounds, and switches", () => {
		expect(f.href?.kind).toBe("url");
		expect(f.docs?.kind).toBe("url");
		expect(f.stars).toMatchObject({ kind: "number", minimum: 0, maximum: 5 });
		expect(f.count).toMatchObject({ kind: "integer", minimum: 0, exclusive_minimum: true });
		expect(f.banner?.kind).toBe("boolean");
	});

	it("draws an object's props as a group, a `$ref` resolved, and an array's items as a list", () => {
		expect(f.cta).toMatchObject({ kind: "group", required: true });
		expect(f.cta?.fields?.[0]).toMatchObject({
			name: "label",
			path: "/cta/label",
			kind: "text",
			max_length: 24,
		});
		expect(f.bullets).toMatchObject({ kind: "list", min_items: 1, max_items: 4 });
		expect(f.bullets?.item).toMatchObject({ kind: "text", max_length: 40, path: "/bullets/-" });
		expect(f.cards?.item?.kind).toBe("group");
	});

	it("reads a null beside a type as a nullable field", () => {
		expect(f.subtitle).toMatchObject({ kind: "text", nullable: true, max_length: 80 });
		expect(f.badge).toMatchObject({ kind: "text", nullable: true, max_length: 12 });
	});

	it("says what it does not draw, for the agent to change", () => {
		for (const name of ["layout", "pair", "anything", "missing"]) {
			expect(f[name]?.kind, name).toBe("unsupported");
			expect(f[name]?.why, name).toMatch(/\w/u);
		}
		const deep = { type: "object", properties: { a: { type: "object", properties: {} } } };
		let nested: Record<string, unknown> = { type: "string" };
		for (let i = 0; i < 6; i++) nested = { type: "object", properties: { x: nested } };
		const tooDeep = slotFields({ type: "object", properties: { root: nested } })[0];
		let at: SlotField | undefined = tooDeep;
		while (at?.kind === "group") at = at.fields?.[0];
		expect(at?.kind).toBe("unsupported");
		expect(slotFields(deep)[0]?.kind).toBe("group");
		expect(slotFields({ type: "string" })).toEqual([
			expect.objectContaining({ kind: "unsupported" }),
		]);
	});

	it("shows a locked prop, and never sends it", () => {
		expect(f.price).toMatchObject({ kind: "text", locked: true });
		expect(f.headline?.locked).toBe(false);
		expect(editableProps({ headline: "Hi", price: "$1" }, fields)).toEqual({ headline: "Hi" });
	});

	it("labels a prop as a person reads it", () => {
		expect(labelOf("ctaLabel")).toBe("Cta label");
		expect(labelOf("hero_image")).toBe("Hero image");
	});
});
