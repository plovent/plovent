/**
 * `extractTokens` over the stylesheets sites have: Tailwind 4's own
 * `@theme`, shadcn/ui's Tailwind 4 and Tailwind 3 themes, a plain CSS site,
 * and this repository's two-tier theme (`packages/ui/styles/theme.css`). Each
 * result is held to the DTCG reader too: what the extractor writes, the
 * brand pack takes.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readTokens } from "./dtcg.ts";
import { extractTokens } from "./extract.ts";

/** Extracted tokens that DTCG takes whole. */
function extracted(...css: string[]) {
	const out = extractTokens(css);
	const read = readTokens(out.tokens);
	expect(read.problems).toEqual([]);
	expect(read.tokens.size).toBe(out.count);
	return { ...out, read: read.tokens };
}

const TAILWIND_4 = `
@import "tailwindcss";

@theme {
  --color-*: initial;
  --color-brand-500: oklch(63.7% 0.237 25.331);
  --color-brand-600: #e5481a;
  --color-ink: rgb(17 24 39 / 90%);
  --color-accent: var(--color-brand-500);
  --font-sans: "Inter Variable", ui-sans-serif, system-ui, sans-serif;
  --font-sans--font-feature-settings: "cv02", "cv03";
  --font-weight-semibold: 600;
  --text-xs: 0.75rem;
  --text-xs--line-height: calc(1 / 0.75);
  --text-hero: clamp(2rem, 1rem + 4vw, 4rem);
  --leading-tight: 1.25;
  --tracking-tight: -0.025em;
  --tracking-hairline: 0.5px;
  --spacing: 0.25rem;
  --spacing-18: 4.5rem;
  --radius-lg: 0.5rem;
  --breakpoint-3xl: 120rem;
  --shadow-card: 0 1px 2px rgb(0 0 0 / 5%);
  --ease-snappy: cubic-bezier(0.2, 0, 0, 1);
}
`;

describe("extractTokens", () => {
	it("reads Tailwind 4's @theme by namespace, as the utilities a site writes", () => {
		const { tokens, read, skipped } = extracted(TAILWIND_4);
		expect(tokens.color).toEqual({
			$type: "color",
			accent: { $value: "{color.brand-500}" },
			"brand-500": { $value: { colorSpace: "oklch", components: [0.637, 0.237, 25.331] } },
			"brand-600": {
				$value: { colorSpace: "srgb", components: [0.898, 0.2824, 0.102], hex: "#e5481a" },
			},
			ink: {
				$value: {
					colorSpace: "srgb",
					components: [0.0667, 0.0941, 0.1529],
					alpha: 0.9,
					hex: "#111827",
				},
			},
		});
		expect(tokens.font).toEqual({
			$type: "fontFamily",
			sans: { $value: ["Inter Variable", "ui-sans-serif", "system-ui", "sans-serif"] },
		});
		expect(tokens["font-weight"]).toEqual({ $type: "fontWeight", semibold: { $value: 600 } });
		expect(tokens.text).toEqual({
			$type: "dimension",
			xs: { $value: { value: 0.75, unit: "rem" } },
		});
		expect(tokens["text-line-height"]).toEqual({ $type: "number", xs: { $value: 1.3333 } });
		expect(tokens.leading).toEqual({ $type: "number", tight: { $value: 1.25 } });
		expect(tokens.tracking).toEqual({
			$type: "dimension",
			hairline: { $value: { value: 0.5, unit: "px" } },
		});
		expect(tokens.spacing).toEqual({
			$type: "dimension",
			$root: { $value: { value: 0.25, unit: "rem" } },
			"18": { $value: { value: 4.5, unit: "rem" } },
		});
		expect(tokens.radius).toEqual({
			$type: "dimension",
			lg: { $value: { value: 0.5, unit: "rem" } },
		});
		expect(tokens.ease).toEqual({ $type: "cubicBezier", snappy: { $value: [0.2, 0, 0, 1] } });
		// The alias is followed by the reader.
		expect(read.get("color.accent")?.value).toEqual(read.get("color.brand-500")?.value);
		expect(skipped.map((s) => [s.name, s.reason.split(",")[0]])).toEqual([
			["--breakpoint-3xl", "a namespace DTCG has no type for here (shadows"],
			["--color-*", "resets Tailwind's namespace"],
			["--font-sans--font-feature-settings", "no Tailwind namespace this reads"],
			["--shadow-card", "a namespace DTCG has no type for here (shadows"],
			["--text-hero", "not px or rem"],
			["--tracking-tight", "not px or rem"],
		]);
	});

	it("reads shadcn/ui's Tailwind 4 theme: :root's values through @theme inline, .dark's beside them", () => {
		const { tokens, skipped } = extracted(`
@import "tailwindcss";
@custom-variant dark (&:is(.dark *));
:root {
  --radius: 0.625rem;
  --background: oklch(1 0 0);
  --foreground: oklch(0.145 0 0);
  --primary: oklch(0.205 0 0);
  --primary-foreground: oklch(0.985 0 0);
  --chart-1: oklch(0.646 0.222 41.116);
}
.dark {
  --background: oklch(0.145 0 0);
  --foreground: oklch(0.985 0 0);
  --primary: oklch(0.922 0 0);
}
@theme inline {
  --radius-sm: calc(var(--radius) - 4px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);
  --color-background: var(--background);
  --color-foreground: var(--foreground);
  --color-primary: var(--primary);
  --color-primary-foreground: var(--primary-foreground);
  --font-sans: var(--font-geist-sans);
}
@layer base {
  * { @apply border-border outline-ring/50; }
}`);
		expect(tokens.color?.background).toEqual({
			$value: { colorSpace: "oklch", components: [1, 0, 0] },
			$extensions: { "com.plovent": { dark: { colorSpace: "oklch", components: [0.145, 0, 0] } } },
		});
		expect(tokens.color?.["primary-foreground"]).toEqual({
			$value: { colorSpace: "oklch", components: [0.985, 0, 0] },
		});
		// `--chart-1` no @theme variable reads: a token of its own, by its value.
		expect(tokens.color?.["chart-1"]).toEqual({
			$value: { colorSpace: "oklch", components: [0.646, 0.222, 41.116] },
		});
		expect(tokens.radius).toEqual({
			$type: "dimension",
			lg: { $value: { value: 0.625, unit: "rem" } },
		});
		expect(Object.keys(tokens)).toEqual(["color", "radius"]);
		expect(skipped.map((s) => [s.name, s.reason])).toEqual([
			["--font-sans", "reads a variable that is not defined"],
			["--radius-sm", "not px or rem, the only units DTCG has for a dimension"],
			["--radius-xl", "not px or rem, the only units DTCG has for a dimension"],
		]);
	});

	it("reads shadcn/ui's Tailwind 3 theme: bare H S% L% colours in @layer base", () => {
		const { tokens } = extracted(`
@tailwind base;
@layer base {
  :root {
    --background: 0 0% 100%;
    --primary: 222.2 47.4% 11.2%;
    --radius: 0.5rem;
  }
  .dark {
    --background: 222.2 84% 4.9%;
  }
}`);
		expect(tokens).toEqual({
			color: {
				$type: "color",
				background: {
					$value: { colorSpace: "hsl", components: [0, 0, 100] },
					$extensions: {
						"com.plovent": { dark: { colorSpace: "hsl", components: [222.2, 84, 4.9] } },
					},
				},
				primary: { $value: { colorSpace: "hsl", components: [222.2, 47.4, 11.2] } },
			},
			radius: { $type: "dimension", $root: { $value: { value: 0.5, unit: "rem" } } },
		});
	});

	it("reads a plain CSS site's :root by value and name, and skips what is neither", () => {
		const { tokens, skipped } = extracted(`
/* brand { colours } */
:root {
  --brand-blue: #0055FF;
  --text-color: hsl(210deg 10% 20%);
  --space-4: 1rem;
  --font-body: "Söhne {Buch}", system-ui, sans-serif;
  --font-size-base: 16px;
  --max-width: 72ch;
}
body { color: var(--text-color); }
`);
		expect(tokens.color).toEqual({
			$type: "color",
			"brand-blue": { $value: { colorSpace: "srgb", components: [0, 0.3333, 1], hex: "#0055ff" } },
			"text-color": { $value: { colorSpace: "hsl", components: [210, 10, 20] } },
		});
		expect(tokens.spacing).toEqual({
			$type: "dimension",
			"space-4": { $value: { value: 1, unit: "rem" } },
		});
		expect(tokens.font).toEqual({
			$type: "fontFamily",
			body: { $value: ["Söhne {Buch}", "system-ui", "sans-serif"] },
		});
		expect(skipped.map((s) => s.name)).toEqual(["--font-size-base", "--max-width"]);
	});

	it("reads this repository's two-tier theme, its dark mode from @media and [data-theme]", () => {
		const css = readFileSync(new URL("../../../ui/styles/theme.css", import.meta.url), "utf8");
		const { tokens, read, skipped } = extracted(css);
		const page = tokens.color?.page as {
			$value: unknown;
			$extensions: Record<string, { dark: unknown }>;
		};
		expect(page.$value).toEqual({ colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" });
		expect(page.$extensions["com.plovent"]?.dark).toEqual({
			colorSpace: "srgb",
			components: [0.0824, 0.0784, 0.0784],
			hex: "#151414",
		});
		expect(read.get("color.white")?.value).toMatchObject({ hex: "#ffffff" });
		expect(read.get("font.display")?.value).toEqual([
			"Inter Tight Variable",
			"Inter Tight Fallback",
			"ui-sans-serif",
			"system-ui",
			"sans-serif",
		]);
		expect(read.get("text.body")?.value).toEqual({ value: 1, unit: "rem" });
		// Every semantic colour Tailwind is given is a token; the palette under it is no utility's.
		const semantic = [...css.matchAll(/^\s*--color-([a-z0-9-]+):\s*var\(/gmu)].map(
			(m) => `color.${m[1]}`,
		);
		expect(semantic.length).toBeGreaterThan(30);
		const mixed = skipped.filter((s) => /^--color-[a-z]/u.test(s.name)).map((s) => s.name);
		for (const name of semantic) {
			expect(read.has(name) || mixed.includes(`--${name.replace(".", "-")}`), name).toBe(true);
		}
		// Those not taken are color-mix()es, which DTCG cannot hold as a value.
		expect(mixed.length).toBeLessThan(semantic.length / 3);
		for (const name of mixed)
			expect(css).toMatch(new RegExp(`${name.slice(8)}:\\s*color-mix\\(`, "u"));
	});

	it("is the same for the same CSS, whatever order a block declares in", () => {
		const a = extractTokens([":root { --b: #000; --a: #fff; --radius: 4px; }"]);
		const b = extractTokens([":root { --radius: 4px; --a: #fff; --b: #000; }"]);
		expect(JSON.stringify(a)).toBe(JSON.stringify(b));
		expect(Object.keys(a.tokens.color ?? {})).toEqual(["$type", "a", "b"]);
	});

	it("lets a later stylesheet's value win, and writes a skipped alias's value instead", () => {
		const { tokens } = extracted(
			"@theme { --color-brand: #111; --color-link: var(--color-brand); --color-odd: var(--color-gone); }",
			"@theme { --color-brand: #222; }",
		);
		expect(tokens.color?.brand).toEqual({
			$value: { colorSpace: "srgb", components: [0.1333, 0.1333, 0.1333], hex: "#222222" },
		});
		expect(tokens.color?.link).toEqual({ $value: "{color.brand}" });
		expect(tokens.color?.odd).toBeUndefined();
		// An alias of a token that was itself skipped is no alias: it is its value, here skipped too.
		const mixed = extracted(
			"@theme { --color-wash: color-mix(in oklab, red 10%, white); --color-tint: var(--color-wash); --color-ok: #fff; }",
		);
		expect(Object.keys(mixed.tokens.color ?? {})).toEqual(["$type", "ok"]);
		expect(mixed.skipped.map((s) => s.name)).toEqual(["--color-tint", "--color-wash"]);
	});
});
