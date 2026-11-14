/** CSS values read as DTCG values: the colour syntaxes stylesheets write, `calc()`, fonts and easings. */

import { describe, expect, it } from "vitest";
import {
	evaluateCalc,
	parseCssColour,
	parseCssDimension,
	parseCssEasing,
	parseCssFontFamily,
	parseCssFontWeight,
	sameColour,
} from "./css.ts";

describe("parseCssColour", () => {
	it("reads hex in its four lengths, keeping a six-digit hex", () => {
		expect(parseCssColour("#F50")).toEqual({
			colorSpace: "srgb",
			components: [1, 0.3333, 0],
			hex: "#ff5500",
		});
		expect(parseCssColour("#ff550080")).toEqual({
			colorSpace: "srgb",
			components: [1, 0.3333, 0],
			alpha: 0.502,
			hex: "#ff5500",
		});
		expect(parseCssColour("#ff55")?.alpha).toBe(0.3333);
		expect(parseCssColour("#ff55g0")).toBeNull();
	});

	it("reads rgb() and hsl() in their legacy and modern forms", () => {
		const orange = { colorSpace: "srgb", components: [1, 0.3686, 0.1216], hex: "#ff5e1f" };
		expect(parseCssColour("rgb(255, 94, 31)")).toEqual(orange);
		expect(parseCssColour("rgba(255, 94, 31, 0.5)")).toEqual({ ...orange, alpha: 0.5 });
		expect(parseCssColour("rgb(255 94 31 / 50%)")).toEqual({ ...orange, alpha: 0.5 });
		expect(parseCssColour("rgb(100% 0% 0%)")).toMatchObject({ components: [1, 0, 0] });
		expect(parseCssColour("hsl(210deg 10% 20%)")).toEqual({
			colorSpace: "hsl",
			components: [210, 10, 20],
		});
		expect(parseCssColour("hsla(0.5turn, 10%, 20%, .3)")).toEqual({
			colorSpace: "hsl",
			components: [180, 10, 20],
			alpha: 0.3,
		});
		expect(parseCssColour("hsl(-30 50% 50%)")?.components[0]).toBe(330);
	});

	it("reads Tailwind 4's oklch(), lab, lch, oklab and color() spaces, `none` too", () => {
		expect(parseCssColour("oklch(63.7% 0.237 25.331)")).toEqual({
			colorSpace: "oklch",
			components: [0.637, 0.237, 25.331],
		});
		expect(parseCssColour("oklch(0.5 none 120 / 0.8)")).toEqual({
			colorSpace: "oklch",
			components: [0.5, "none", 120],
			alpha: 0.8,
		});
		expect(parseCssColour("oklab(50% 100% -0.1)")).toEqual({
			colorSpace: "oklab",
			components: [0.5, 0.4, -0.1],
		});
		expect(parseCssColour("lab(52% 40 -20)")).toEqual({
			colorSpace: "lab",
			components: [52, 40, -20],
		});
		expect(parseCssColour("lch(52 40 380)")).toEqual({
			colorSpace: "lch",
			components: [52, 40, 20],
		});
		expect(parseCssColour("color(display-p3 1 0.5 0)")).toEqual({
			colorSpace: "display-p3",
			components: [1, 0.5, 0],
		});
		expect(parseCssColour("color(xyz 0.1 0.2 0.3)")).toMatchObject({ colorSpace: "xyz-d65" });
	});

	it("reads black, white and transparent, a bare H S% L% only when asked, and nothing else", () => {
		expect(parseCssColour("white")).toMatchObject({ hex: "#ffffff" });
		expect(parseCssColour("transparent")).toMatchObject({ alpha: 0 });
		expect(parseCssColour("222.2 47.4% 11.2%")).toBeNull();
		expect(parseCssColour("222.2 47.4% 11.2%", { bareHsl: true })).toEqual({
			colorSpace: "hsl",
			components: [222.2, 47.4, 11.2],
		});
		for (const other of [
			"red",
			"currentColor",
			"var(--x)",
			"color-mix(in oklab, red, blue)",
			"oklch(from red l c h)",
			"1rem",
		]) {
			expect(parseCssColour(other), other).toBeNull();
		}
	});

	it("says two colours are the same to a stylesheet's rounding, and never across spaces", () => {
		const a = parseCssColour("#ff5e1f");
		const b = parseCssColour("rgb(255 94 31)");
		const c = parseCssColour("#ff5e20");
		const d = parseCssColour("#ff6e1f");
		expect(a && b && sameColour(a, b)).toBe(true);
		expect(a && c && sameColour(a, c)).toBe(true);
		expect(a && d && sameColour(a, d)).toBe(false);
		const e = parseCssColour("hsl(17 100% 56%)");
		expect(a && e && sameColour(a, e)).toBe(false);
	});
});

describe("the other values", () => {
	it("evaluates calc() over one unit, and refuses what mixes them", () => {
		expect(evaluateCalc("calc(1 / 0.75)")?.value).toBeCloseTo(1.3333, 4);
		expect(evaluateCalc("calc((0.25rem * 4) + 2rem)")).toEqual({ value: 3, unit: "rem" });
		expect(evaluateCalc("calc(-1 * 2px)")).toEqual({ value: -2, unit: "px" });
		expect(evaluateCalc("calc(1rem - 4px)")).toBeNull();
		expect(evaluateCalc("calc(1rem / 0)")).toBeNull();
		expect(evaluateCalc("calc(var(--x) * 2)")).toBeNull();
	});

	it("reads dimensions in px and rem only", () => {
		expect(parseCssDimension("0")).toEqual({ value: 0, unit: "px" });
		expect(parseCssDimension("0.625rem")).toEqual({ value: 0.625, unit: "rem" });
		expect(parseCssDimension("-0.025em")).toBeNull();
		expect(parseCssDimension("clamp(1rem, 2vw, 2rem)")).toBeNull();
	});

	it("reads font families, weights and easings", () => {
		expect(parseCssFontFamily(`"Inter Tight Variable", 'Fallback', ui-sans-serif`)).toEqual([
			"Inter Tight Variable",
			"Fallback",
			"ui-sans-serif",
		]);
		expect(parseCssFontFamily("Georgia")).toBe("Georgia");
		expect(parseCssFontFamily("var(--font-geist), sans-serif")).toBeNull();
		expect(parseCssFontWeight("600")).toBe(600);
		expect(parseCssFontWeight("bold")).toBe("bold");
		expect(parseCssFontWeight("bolder")).toBeNull();
		expect(parseCssEasing("cubic-bezier(0.4, 0, 0.2, 1)")).toEqual([0.4, 0, 0.2, 1]);
		expect(parseCssEasing("ease-out")).toEqual([0, 0, 0.58, 1]);
		expect(parseCssEasing("cubic-bezier(1.4, 0, 0.2, 1)")).toBeNull();
	});
});
