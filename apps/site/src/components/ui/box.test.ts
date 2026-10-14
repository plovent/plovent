import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { SPACE, SPACING_PROPS } from "./box.tsx";

/** Expands an `@source inline()` pattern's braces, as Tailwind does: `{a,b}-{c}` is a-c and b-c. */
const expand = (pattern: string): string[] => {
	const braces = /\{([^{}]*)\}/.exec(pattern);
	if (!braces) return [pattern];
	return (braces[1] ?? "")
		.split(",")
		.flatMap((option) => expand(pattern.replace(braces[0], option)));
};

const css = readFileSync(new URL("../../styles/primitives.css", import.meta.url), "utf8");
const generated = [...css.matchAll(/@source inline\("([^"]+)"\)/g)].flatMap(([, pattern]) =>
	expand(pattern ?? ""),
);

describe("Box's spacing classes", () => {
	it("are the ones styles/primitives.css generates, no more and no fewer", () => {
		const written = Object.values(SPACING_PROPS).flatMap((prefix) =>
			Object.values(SPACE).map((suffix) => `${prefix}-${suffix}`),
		);
		expect(new Set(generated)).toEqual(new Set(written));
	});
});
