import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { CORNER } from "../components/glass-layer.tsx";

const require = createRequire(import.meta.url);
const tailwind = dirname(require.resolve("tailwindcss/package.json"));
/** The theme, with the primitives' CSS, lives in the design system's package. */
const ui = dirname(require.resolve("@plovent/ui/theme.css"));

describe("the site's one corner", () => {
	const css = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) return entry.name === "dashboard-demo" ? [] : css(path);
			return entry.name.endsWith(".css") ? [path] : [];
		});
	const src = join(import.meta.dirname, "..");

	// Classes are held to it by design.mjs's one-corner; this holds the CSS.
	it("is every radius the site's CSS sets, but a circle's", () => {
		const others = [...css(src), ...css(ui)].flatMap((file) =>
			[
				...readFileSync(file, "utf8").matchAll(
					/(border-radius|--plovent-consent-radius):\s*([^;]+);/g,
				),
			]
				.map(([, , value]) => value?.trim())
				.filter((value) => value !== "var(--radius-corner)" && value !== "50%")
				.map((value) => `${file}: ${value}`),
		);
		expect(others).toEqual([]);
	});

	// Fumadocs draws its corners with Tailwind's radius steps: in the docs each is ours.
	it("is every radius step Tailwind has, in the docs", () => {
		const steps = [
			...readFileSync(join(tailwind, "theme.css"), "utf8").matchAll(/(--radius-[\w-]+):/g),
		].map(([, name]) => name);
		const docs = readFileSync(join(src, "features", "docs", "docs.css"), "utf8");
		const mapped = new Set(
			[...docs.matchAll(/(--radius-[\w-]+):\s*var\(--radius-corner\);/g)].map(([, name]) => name),
		);
		expect(steps.length).toBeGreaterThan(0);
		expect(steps.filter((step) => !mapped.has(step))).toEqual([]);
	});

	it("is the radius liquid glass is drawn with", () => {
		const theme = readFileSync(join(ui, "theme.css"), "utf8");
		expect(/--radius-corner:\s*([^;]+);/.exec(theme)?.[1]).toBe(`${CORNER}px`);
	});
});
