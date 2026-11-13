/**
 * The names `build.mjs` shortens: each class's `private` and `protected`
 * `_name`s, which nothing outside the class reads; never one the source's code
 * also writes as a string, nor one a bundled dependency uses, as rrweb's
 * recordings carry `_cssText`, so no name that may cross into stored or sent
 * data changes. A site's bundler shortens a variable's name but never a
 * property's, so only the build here can. `vitest.mangled.config.ts` runs the
 * tests with them shortened, as the build ships them: a test reaching a
 * member by its name in brackets (`client["_state"]`) reaches it shortened
 * there too (esbuild's `mangleQuoted`), and only a name a test passes as a
 * string otherwise (`vi.spyOn(client, "_flush")`) is kept whole. Comments
 * name members freely: what they say is not read.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const sourceFiles = (dir) =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const file = path.join(dir, entry.name);
		return entry.isDirectory() ? sourceFiles(file) : file.endsWith(".ts") ? [file] : [];
	});

/**
 * The private names to shorten, given the package's root, esbuild, and how
 * the build bundles its entries (to find what its dependencies use).
 */
export async function privateNames(root, esbuild, bundle) {
	// Code alone: a comment's `//`, but not a URL's, to the line's end, and each `/* … */`.
	const read = (dir) =>
		sourceFiles(path.join(root, dir)).map((file) =>
			readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|(^|[^:"'`])\/\/[^\n]*/g, "$1"),
		);
	const sources = read("src");
	const named = (texts, pattern) =>
		new Set(texts.flatMap((text) => [...text.matchAll(pattern)].map((match) => match[1])));
	const declared = named(
		sources,
		/\b(?:private|protected)\s+(?:(?:readonly|static|async|get|set|override)\s+)*(_[A-Za-z]\w*)/g,
	);
	// Any string in the source; in the tests, any but a member's name in brackets.
	const strings = /["'`](_[A-Za-z]\w*)["'`]/g;
	const bracketed = (text, { index, 0: match }) =>
		/\[\s*$/.test(text.slice(Math.max(0, index - 8), index)) &&
		/^\s*\]/.test(text.slice(index + match.length, index + match.length + 8));
	const quoted = new Set([
		...named(sources, strings),
		...read("tests").flatMap((text) =>
			[...text.matchAll(strings)]
				.filter((match) => !bracketed(text, match))
				.map((match) => match[1]),
		),
	]);
	const { metafile } = await esbuild.build({ ...bundle, write: false, metafile: true });
	const dependencies = Object.keys(metafile.inputs)
		.filter((input) => input.includes("node_modules"))
		.map((input) => readFileSync(path.resolve(root, input), "utf8"))
		.join("\n");
	return [...declared]
		.filter((name) => !quoted.has(name) && !new RegExp(`\\b${name}\\b`).test(dependencies))
		.sort((one, other) => (one < other ? -1 : one > other ? 1 : 0));
}

/** Source and test files, for a complete cache of the shortened names. */
export const packageFiles = (root) => [
	...sourceFiles(path.join(root, "src")),
	...sourceFiles(path.join(root, "tests")),
];
