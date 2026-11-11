/**
 * The names `build.mjs` shortens: each class's `private` and `protected`
 * `_name`s, which nothing outside the class reads; never one the source or
 * its tests also write as a string (a test reaching a member by its name), nor
 * one a bundled dependency uses, as rrweb's recordings carry `_cssText`, so
 * no name that may cross into stored or sent data changes. A site's bundler shortens a variable's name but never a
 * property's, so only the build here can. `vitest.mangled.config.ts` runs the
 * tests with them shortened, as the build ships them.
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
	const read = (dir) => sourceFiles(path.join(root, dir)).map((file) => readFileSync(file, "utf8"));
	const sources = read("src");
	const named = (texts, pattern) =>
		new Set(texts.flatMap((text) => [...text.matchAll(pattern)].map((match) => match[1])));
	const declared = named(
		sources,
		/\b(?:private|protected)\s+(?:(?:readonly|static|async|get|set|override)\s+)*(_[A-Za-z]\w*)/g,
	);
	const quoted = named([...sources, ...read("tests")], /["'`](_[A-Za-z]\w*)["'`]/g);
	const { metafile } = await esbuild.build({ ...bundle, write: false, metafile: true });
	const dependencies = Object.keys(metafile.inputs)
		.filter((input) => input.includes("node_modules"))
		.map((input) => readFileSync(path.resolve(root, input), "utf8"))
		.join("\n");
	return [...declared]
		.filter((name) => !quoted.has(name) && !new RegExp(`\\b${name}\\b`).test(dependencies))
		.sort();
}

/** Source and test files, for a complete cache of the shortened names. */
export const packageFiles = (root) => [
	...sourceFiles(path.join(root, "src")),
	...sourceFiles(path.join(root, "tests")),
];
