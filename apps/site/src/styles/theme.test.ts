import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { __unstable__loadDesignSystem, compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

import { CORNER } from "../components/glass-layer.tsx";

const require = createRequire(import.meta.url);
const tailwind = dirname(require.resolve("tailwindcss/package.json"));
const loadStylesheet = async (id: string) =>
	id === "./theme.css"
		? {
				path: id,
				base: import.meta.dirname,
				content: readFileSync(join(import.meta.dirname, id), "utf8"),
			}
		: {
				path: id,
				base: tailwind,
				content: readFileSync(join(tailwind, id.replace("tailwindcss/", "")), "utf8"),
			};
const entry = (theme: string) =>
	`@import "tailwindcss/theme.css";${theme}@import "tailwindcss/utilities.css";`;

/** Each class's declarations, from a build of every class. */
const rules = (css: string) =>
	new Map(
		[...css.matchAll(/\n\s*\.((?:\\.|[^\s{\\])+) \{([^}]*)\}/g)].map(([, name = "", body = ""]) => [
			name.replaceAll("\\", ""),
			body,
		]),
	);
const variables = (body: string) => [...body.matchAll(/var\((--[\w-]+)/g)].map(([, name]) => name);

describe("the theme", () => {
	// Tailwind looks a class's value up in more than one namespace: max-w-xs reads
	// --spacing-xs before --container-xs, and leading-none takes --spacing-none
	// over its own 1. A token named like a built-in silently redefines the
	// built-in, in our classes and Kumo's alike.
	it("changes no Tailwind class into reading another token", async () => {
		const options = { base: import.meta.dirname, loadStylesheet };
		const all = (await __unstable__loadDesignSystem(entry(""), options))
			.getClassList()
			.map(([name]) => name);
		const stock = rules((await compile(entry(""), options)).build(all));
		const ours = rules((await compile(entry('@import "./theme.css";'), options)).build(all));
		const redefined = [...stock].flatMap(([name, body]) => {
			const now = ours.get(name);
			// Gone (the palette we reset) or reading the same token as stock: as meant.
			if (now === undefined || variables(now).join() === variables(body).join()) return [];
			return [`${name}: ${body.trim()} → ${now.trim()}`];
		});
		expect(redefined).toEqual([]);
	});
});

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
		const others = css(src).flatMap((file) =>
			[
				...readFileSync(file, "utf8").matchAll(
					/(border-radius|--plovent-consent-radius):\s*([^;]+);/g,
				),
			]
				.map(([, , value]) => value?.trim())
				.filter((value) => value !== "var(--radius-corner)" && value !== "50%")
				.map((value) => `${file.slice(src.length)}: ${value}`),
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
		const theme = readFileSync(join(import.meta.dirname, "theme.css"), "utf8");
		expect(/--radius-corner:\s*([^;]+);/.exec(theme)?.[1]).toBe(`${CORNER}px`);
	});
});
