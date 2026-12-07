import { describe, expect, it } from "vitest";

import { mapWithoutComments, withoutComments } from "./strip-comments.ts";

describe("a source without its comments", () => {
	const source = [
		"// measured on the test deployment, 2026-11-10",
		"const url: string = 'https://example.com/a//b'; // a URL is not a comment",
		"/**",
		" * A note of ours.",
		" */",
		"export const pattern = /https?:\\/\\//u; /* nor is this */",
		"export const said = `// ${url} /* still text */`;",
		"export const café = 'ünïcödé'; // after non-ASCII",
		"export const after = 1; // an astral character, 🌧, is two units wide",
		"export const last = 2;",
		"",
	].join("\n");
	const stripped = withoutComments("a.ts", source);

	it("blanks every comment and nothing else", () => {
		expect(stripped).not.toMatch(
			/measured|not a comment|A note of ours|nor is this|after non-ASCII/u,
		);
		expect(stripped).toContain("'https://example.com/a//b'");
		expect(stripped).toContain("/https?:\\/\\//u");
		expect(stripped).toContain("`// ${url} /* still text */`");
		expect(stripped).toContain("export const café = 'ünïcödé';");
	});

	it("keeps every line and column where it was", () => {
		expect(stripped.length).toBe(source.length);
		const before = source.split("\n");
		const after = stripped.split("\n");
		expect(after.length).toBe(before.length);
		for (const [i, line] of after.entries()) expect(line.length).toBe(before[i]?.length);
		expect(stripped.indexOf("export const pattern")).toBe(source.indexOf("export const pattern"));
		expect(stripped.indexOf("export const last")).toBe(source.indexOf("export const last"));
	});

	it("returns what it cannot parse as it is", () => {
		const broken = "const = ; // not a module";
		expect(withoutComments("b.ts", broken)).toBe(broken);
	});

	it("blanks a map's own sources and leaves a dependency's alone", () => {
		const map = {
			version: 3,
			mappings: "AAAA",
			sources: ["../../packages/api/src/a.ts", "../../node_modules/dep/index.js", "x.json"],
			sourcesContent: ["const a = 1; // ours", "const b = 2; // theirs", null],
		};
		const out = JSON.parse(mapWithoutComments(JSON.stringify(map))) as typeof map;
		expect(out.sourcesContent[0]).toBe("const a = 1;        ");
		expect(out.sourcesContent[1]).toBe("const b = 2; // theirs");
		expect(out.sourcesContent[2]).toBeNull();
		expect(out.mappings).toBe("AAAA");
		expect(out.sources).toEqual(map.sources);
	});
});
