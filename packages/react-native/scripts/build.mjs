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
 * one with the browser's own declarations (its dist/, built first) that it
 * reaches, by Rolldown's declaration plugin, as scripts/build-package.mjs
 * builds a module's that takes in the deployment's packages.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const browserDeclarations = path.join(root, "../browser/dist");
const { rolldown } = await import("rolldown");
const { dts } = await import("rolldown-plugin-dts");
const declarations = await rolldown({
	input: { "core.d": path.join(root, "dist/core.d.ts") },
	logLevel: "warn",
	plugins: [
		{
			name: "plovent-react-native-declarations",
			resolveId: {
				order: "pre",
				handler(id, importer) {
					if (!importer) return null;
					// The browser's declaration of a module of its source, as tsc wrote it.
					if (id.startsWith("@plovent/browser/src/")) {
						return path
							.join(browserDeclarations, id.slice("@plovent/browser/src/".length))
							.replace(/\.ts$/u, ".d.ts");
					}
					// Within the browser's declarations: the one beside it, `.ts` or `.js` as tsc kept it.
					if (id.startsWith(".") && importer.startsWith(browserDeclarations)) {
						const file = path.resolve(path.dirname(importer), id).replace(/\.[jt]s$/u, ".d.ts");
						if (existsSync(file)) return file;
						throw new Error(`no declaration for ${id}, which ${importer} imports`);
					}
					return { id, external: true };
				},
			},
		},
		dts({
			dtsOnly: true,
			tsconfig: false,
			generator: { emit: (_code, file) => ({ error: `${file} has no declaration` }) },
		}),
	],
});
const { output } = await declarations.write({
	dir: path.join(root, "dist"),
	format: "es",
	entryFileNames: "[name].ts",
});
await declarations.close();
// Rolldown marks each module's part by its path, which names the repository's folders.
for (const chunk of output) {
	const file = path.join(root, "dist", chunk.fileName);
	writeFileSync(
		file,
		readFileSync(file, "utf8").replaceAll(/^\/\/#(?:end)?region.*(?:\n|$)/gmu, ""),
	);
}
