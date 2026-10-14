/*
 * Builds a site-facing package's `dist/` from its TypeScript, for a tarball or
 * the registry: run in the package's directory (its `build` and `prepack`
 * scripts). `tsc -p tsconfig.build.json` writes one ES module and one
 * declaration file per source file, its relative `.ts` imports rewritten to
 * `.js`; the package's `publishConfig.exports` point at them. In the
 * repository the package's own `exports` give the declarations as its types,
 * so its dependents typecheck as a site does, and its source otherwise,
 * which the workspace runs and its tests read.
 */

import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const root = process.cwd();
rmSync(path.join(root, "dist"), { recursive: true, force: true });
// The workspace's TypeScript, wherever pnpm put it, run by its own bin: `pnpm exec`
// would check the install first, and may rewrite the lockfile doing so.
const typescript = path.dirname(
	createRequire(path.join(root, "package.json")).resolve("typescript/package.json"),
);
execFileSync(process.execPath, [path.join(typescript, "bin", "tsc"), "-p", "tsconfig.build.json"], {
	cwd: root,
	stdio: "inherit",
});
