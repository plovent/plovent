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
import { readFileSync, rmSync } from "node:fs";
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

// A module that imports the deployment's own packages, which are not
// published, is built into one with them (`ploventBundle` in package.json:
// each source file, and the packages it takes in), over what tsc wrote for
// it. Everything else it imports stays an import: the package's own
// dependencies, and the runtime's (`cloudflare:`).
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const bundles = Object.entries(pkg.ploventBundle ?? {});
if (bundles.length > 0) {
	const { build } = createRequire(path.join(root, "package.json"))("esbuild");
	for (const [entry, inline] of bundles) {
		const taken = (name) => inline.some((own) => name === own || name.startsWith(`${own}/`));
		await build({
			entryPoints: [path.join(root, entry)],
			outfile: path.join(root, "dist", path.relative("src", entry).replace(/\.ts$/u, ".js")),
			bundle: true,
			format: "esm",
			platform: "neutral",
			target: "es2022",
			mainFields: ["module", "main"],
			legalComments: "none",
			allowOverwrite: true,
			plugins: [
				{
					name: "plovent-externals",
					setup(on) {
						// The deployment's own modules are taken as pure, so what the module does not
						// use of them is left out: they are written to be, and are not published.
						on.onResolve({ filter: /.*/ }, async (args) => {
							if (args.pluginData === "plovent") return undefined;
							if (/^[^./]/.test(args.path) && !taken(args.path)) {
								return { path: args.path, external: true };
							}
							const found = await on.resolve(args.path, {
								kind: args.kind,
								importer: args.importer,
								resolveDir: args.resolveDir,
								pluginData: "plovent",
							});
							return found.errors.length > 0
								? { errors: found.errors }
								: { ...found, sideEffects: false };
						});
					},
				},
			],
		});
	}
}
