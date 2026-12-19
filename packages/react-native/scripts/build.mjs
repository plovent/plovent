/*
 * Builds @plovent/react-native's dist/: the repository's package build (one
 * ES module and declaration file per source file, scripts/build-package.mjs),
 * then src/core.ts bundled over what tsc wrote for it, with
 * `@plovent/browser`'s core taken in from its source:
 *
 * - this package's src/version.ts in place of the browser's, so events say
 *   `$lib: "plovent-react-native"` and this package's version;
 * - src/sized-blob.ts in place of the global `Blob`, which the core measures
 *   each event with and React Native's would hand to native code.
 *
 * Every other module stays a module of its own, so each optional `require`
 * stays where Metro reads it.
 *
 * Its declarations likewise: what tsc wrote for src/core.ts names the
 * browser's sources (`@plovent/browser/src/*`), which an install of
 * `@plovent/browser` does not export, so dist/core.d.ts is built again into
 * one with the browser's own declarations (scripts/browser-declarations.mjs).
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundleBrowserDeclarations } from "../../../scripts/browser-declarations.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
// `@plovent/browser/src/*` resolves in this repository alone, under the `@plovent/source` condition.
const browserSource = path.join(root, "../browser/src");

execFileSync(process.execPath, [path.join(root, "../../scripts/build-package.mjs")], {
	cwd: root,
	stdio: "inherit",
});

const { build } = createRequire(path.join(root, "package.json"))("esbuild");
await build({
	entryPoints: [path.join(root, "src/core.ts")],
	outfile: path.join(root, "dist/core.js"),
	bundle: true,
	format: "esm",
	platform: "neutral",
	target: "es2022",
	legalComments: "none",
	allowOverwrite: true,
	conditions: ["@plovent/source"],
	inject: [path.join(root, "src/sized-blob.ts")],
	define: { __PLOVENT_REACT_NATIVE_VERSION__: JSON.stringify(version) },
	plugins: [
		{
			name: "plovent-react-native-version",
			setup(on) {
				on.onResolve({ filter: /(^|\/)version\.ts$/ }, (args) => {
					const target = path.resolve(args.resolveDir, args.path);
					if (args.path.startsWith("@plovent/browser/") || path.dirname(target) === browserSource) {
						return { path: path.join(root, "src/version.ts") };
					}
					return undefined;
				});
			},
		},
	],
});

await bundleBrowserDeclarations(root, "core");
