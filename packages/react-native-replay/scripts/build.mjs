/*
 * Builds @plovent/react-native-replay's dist/: the repository's package build
 * (one ES module and declaration file per source file,
 * scripts/build-package.mjs), then src/core.ts bundled over what tsc wrote
 * for it, with `@plovent/browser`'s session replay taken in from its source,
 * so the package installs nothing of the browser's.
 *
 * Its declarations likewise: what tsc wrote for src/core.ts names the
 * browser's sources (`@plovent/browser/src/*`), which an install does not
 * have, so dist/core.d.ts is built again into one with the browser's own
 * declarations (scripts/browser-declarations.mjs).
 */

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundleBrowserDeclarations } from "../../../scripts/browser-declarations.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
});

await bundleBrowserDeclarations(root, "core");
