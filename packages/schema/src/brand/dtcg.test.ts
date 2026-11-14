/**
 * `readTokens` against the DTCG Format and Color Modules 2025.10: names,
 * tokens and groups, type inheritance, both reference forms, `$extends`,
 * and each type's value.
 */

import { describe, expect, it } from "vitest";
import { readTokens } from "./dtcg.ts";

const SRGB = { colorSpace: "srgb", components: [1, 0.3686, 0.1216], hex: "#ff5e1f" };

const messages = (document: unknown) =>
	readTokens(document).problems.map((p) => `${p.path}: ${p.message}`);

describe("readTokens", () => {
	it("flattens groups to dotted paths, types inherited from the nearest group", () => {
		const { tokens, problems } = readTokens({
			color: {
				$type: "color",
				brand: { $value: SRGB, $description: "Flaming orange" },
				surface: { raised: { $value: { colorSpace: "oklch", components: [0.98, 0.003, 60] } } },
			},
			space: {
				$type: "dimension",
				$root: { $value: { value: 4, unit: "px" } },
				lg: { $value: { value: 1.5, unit: "rem" } },
			},
			weight: {
				bold: { $type: "fontWeight", $value: "bold" },
				old: { $type: "fontWeight", $value: 300, $deprecated: "use bold" },
			},
		});
		expect(problems).toEqual([]);
		expect([...tokens.keys()]).toEqual([
			"color.brand",
			"color.surface.raised",
			"space.$root",
			"space.lg",
			"weight.bold",
			"weight.old",
		]);
		expect(tokens.get("color.brand")).toMatchObject({
			type: "color",
			description: "Flaming orange",
			deprecated: false,
			pointer: "/tokens/color/brand",
		});
		expect(tokens.get("weight.old")?.deprecated).toBe(true);
	});

	it("refuses names DTCG forbids, a token with children, unknown $ properties and a missing type", () => {
		expect(
			messages({
				"a.b": { $type: "number", $value: 1 },
				"{x}": { $type: "number", $value: 1 },
				t: { $type: "number", $value: 1, child: { $value: 2 } },
				g: { $colour: "red", x: { $value: 3 } },
				u: { $type: "colour", $value: 1 },
			}),
		).toEqual([
			"/tokens/a.b: `a.b` holds `{`, `}` or `.`, which DTCG forbids in a name",
			"/tokens/{x}: `{x}` holds `{`, `}` or `.`, which DTCG forbids in a name",
			"/tokens/t/child: a token has no children: an object with $value and other names is invalid",
			"/tokens/g/$colour: `$colour` is not a group property",
			"/tokens/u/$type: `colour` is not a DTCG type (color, dimension, fontFamily, fontWeight, duration, cubicBezier, number, strokeStyle, border, transition, shadow, gradient, typography)",
			"/tokens/g/x: `g.x` has no $type: give it one, or its group, as DTCG never guesses it from the value",
		]);
	});

	it("follows curly-brace aliases and JSON Pointer $refs, a chain to its end, its type from its target", () => {
		const { tokens, problems } = readTokens({
			base: { $type: "color", orange: { $value: SRGB } },
			semantic: { accent: { $value: "{base.orange}" }, cta: { $value: "{semantic.accent}" } },
			pointed: { $type: "number", red: { $value: { $ref: "#/base/orange/$value/components/0" } } },
			border: {
				$type: "border",
				focus: {
					$value: { color: "{base.orange}", width: { value: 2, unit: "px" }, style: "solid" },
				},
			},
		});
		expect(problems).toEqual([]);
		expect(tokens.get("semantic.cta")).toMatchObject({
			type: "color",
			value: SRGB,
			aliasOf: "semantic.accent",
		});
		expect(tokens.get("pointed.red")?.value).toBe(1);
		expect(tokens.get("border.focus")?.value).toMatchObject({ color: SRGB });
	});

	it("refuses an alias to nothing, a cycle, a pointer to nothing and an alias of another type", () => {
		expect(
			messages({
				a: { $type: "number", $value: "{b}" },
				b: { $type: "number", $value: "{a}" },
				c: { $type: "number", $value: "{nope}" },
				d: { $type: "number", $value: { $ref: "#/nowhere" } },
				e: { $type: "color", $value: SRGB },
				f: { $type: "number", $value: "{e}" },
			}),
		).toEqual([
			"/tokens/a/$value: references make a cycle: a → b → a",
			"/tokens/b/$value: references make a cycle: b → a → b",
			"/tokens/c/$value: `{nope}` names no token",
			"/tokens/d/$value: `#/nowhere` points at nothing",
			"/tokens/f/$value: `f` is a number but its alias `e` is a color",
		]);
	});

	it("takes an $extends group's tokens, its own winning whole, and refuses one that names no group", () => {
		const { tokens, problems } = readTokens({
			button: {
				$type: "dimension",
				pad: { $value: { value: 8, unit: "px" } },
				radius: { $value: { value: 4, unit: "px" } },
			},
			cta: { $extends: "{button}", radius: { $value: { value: 999, unit: "px" } } },
		});
		expect(problems).toEqual([]);
		expect(tokens.get("cta.pad")?.value).toEqual({ value: 8, unit: "px" });
		expect(tokens.get("cta.radius")?.value).toEqual({ value: 999, unit: "px" });
		expect(messages({ g: { $extends: "{missing}" } })).toEqual([
			"/tokens/g/$extends: $extends names no group: `{missing}`",
		]);
		expect(messages({ g: { $extends: "{g}", x: { $type: "number", $value: 1 } } })).toEqual([
			"/tokens/g/$extends: $extends `g` makes a cycle",
		]);
	});

	it("holds each type's value to the Format and Color Modules", () => {
		const bad = (type: string, value: unknown) =>
			messages({ t: { $type: type, $value: value } })[0] ?? null;
		expect(bad("color", { colorSpace: "srgb", components: [1, 0, 0] })).toBeNull();
		expect(bad("color", { colorSpace: "hsl", components: ["none", 0, 100] })).toBeNull();
		expect(bad("color", { colorSpace: "cmyk", components: [1, 0, 0] })).toMatch(
			/not a DTCG colour space/u,
		);
		expect(bad("color", { colorSpace: "srgb", components: [1, 0] })).toMatch(/three `components`/u);
		expect(bad("color", { colorSpace: "srgb", components: [2, 0, 0] })).toMatch(/outside 0 to 1/u);
		expect(bad("color", { colorSpace: "oklch", components: [0.5, 0.1, 360] })).toMatch(
			/outside 0 to 360 \(excluded\)/u,
		);
		expect(bad("color", { colorSpace: "srgb", components: [1, 0, 0], hex: "#f00" })).toMatch(
			/six hex digits/u,
		);
		expect(bad("color", { colorSpace: "srgb", components: [1, 0, 0], alpha: 1.5 })).toMatch(
			/alpha/u,
		);
		expect(bad("color", "#ff0000")).toMatch(/a color is an object/u);
		expect(bad("dimension", { value: 1, unit: "em" })).toMatch(/px or rem, not `em`/u);
		expect(bad("dimension", { value: 0, unit: "px" })).toBeNull();
		expect(bad("duration", { value: 150, unit: "ms" })).toBeNull();
		expect(bad("duration", { value: 1, unit: "min" })).toMatch(/ms or s/u);
		expect(bad("fontWeight", "semi-bold")).toBeNull();
		expect(bad("fontWeight", "semibold")).toMatch(/one of thin/u);
		expect(bad("fontWeight", 1001)).toMatch(/1 to 1000/u);
		expect(bad("fontFamily", ["Inter", "sans-serif"])).toBeNull();
		expect(bad("fontFamily", [])).toMatch(/a fontFamily is a name/u);
		expect(bad("cubicBezier", [0.4, 0, 0.2, 1])).toBeNull();
		expect(bad("cubicBezier", [1.2, 0, 0.2, 1])).toMatch(/x values/u);
		expect(bad("number", "1")).toMatch(/a JSON number/u);
		const type = {
			fontFamily: "Inter",
			fontSize: { value: 1, unit: "rem" },
			fontWeight: 500,
			letterSpacing: { value: 0, unit: "px" },
			lineHeight: 1.5,
		};
		expect(bad("typography", type)).toBeNull();
		expect(bad("typography", { ...type, lineHeight: undefined })).toMatch(/lineHeight/u);
	});

	it("refuses what is no document", () => {
		expect(messages([])).toEqual(["/tokens: tokens is not an object"]);
	});
});
