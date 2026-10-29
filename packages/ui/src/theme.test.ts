import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { __unstable__loadDesignSystem, compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const tailwind = dirname(require.resolve("tailwindcss/package.json"));
const STYLES = join(import.meta.dirname, "..", "styles");
const loadStylesheet = async (id: string) =>
	id === "./theme.css"
		? {
				path: id,
				base: STYLES,
				content: readFileSync(join(STYLES, id), "utf8"),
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
		const options = { base: STYLES, loadStylesheet };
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
