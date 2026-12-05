/*
 * Builds a site-facing package's `dist/` from its TypeScript, for a tarball or
 * the registry: run in the package's directory (its `build` and `prepack`
 * scripts). `tsc -p tsconfig.build.json` writes one ES module and one
 * declaration file per source file, its relative `.ts` imports rewritten to
 * `.js`; the package's `publishConfig.exports` point at them. In the
 * repository the package's own `exports` give the declarations as its types,
 * so its dependents typecheck as a site does, and its source otherwise,
 * which the workspace runs and its tests read. A module built into one with
 * the deployment's unpublished packages (`ploventBundle`) has its
 * declarations built into one with theirs, below.
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const root = process.cwd();
rmSync(path.join(root, "dist"), { recursive: true, force: true });
// A build that fails leaves no `dist/`: what it wrote before failing would be read as built.
process.on("exit", (code) => {
	if (code !== 0) rmSync(path.join(root, "dist"), { recursive: true, force: true });
});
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

// Its declarations likewise, as a site that installs the package has none
// of those packages: what tsc wrote for such a module imports them, and they
// are sources that need the Workers' types and the repository's settings.
// tsc writes the declarations again into a folder of their own, with those
// packages' exports mapped to their sources (`paths`) so it writes theirs
// too; then Rolldown's declaration plugin (rolldown-plugin-dts) builds each
// such module's into one over tsc's, taking in only the types of those
// packages it reaches. The package's own modules, and every other package,
// stay imports. `scripts/check-packages.ts` holds each published package's
// built files to importing only what it ships or declares.
if (bundles.length > 0) {
	const inlined = [...new Set(bundles.flatMap(([, inline]) => inline))];
	const repository = path.resolve(root, "../..");
	// Its real path, as Rolldown names the modules it reads (macOS's /var is a link).
	const temp = realpathSync(mkdtempSync(path.join(tmpdir(), "plovent-dts-")));
	const config = path.join(root, ".tsconfig.dts.json");
	// Each inlined package's every export, by specifier: its source, and where tsc writes its declaration.
	const sources = new Map();
	for (const name of inlined) {
		// The workspace's own: `@plovent/flags` is `packages/flags`.
		const manifestPath = path.join(
			repository,
			"packages",
			name.replace(/^@plovent\//u, ""),
			"package.json",
		);
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		const exported =
			typeof manifest.exports === "string" ? { ".": manifest.exports } : (manifest.exports ?? {});
		for (const [subpath, target] of Object.entries(exported)) {
			const file =
				typeof target === "string" ? target : (target["@plovent/source"] ?? target.default);
			if (typeof file !== "string" || !file.endsWith(".ts")) continue;
			const specifier = subpath === "." ? name : `${name}/${subpath.slice(2)}`;
			const source = realpathSync(path.resolve(path.dirname(manifestPath), file));
			sources.set(specifier, source);
		}
	}
	const declarationOf = (source) =>
		path.join(temp, path.relative(repository, source)).replace(/\.ts$/u, ".d.ts");
	try {
		writeFileSync(
			config,
			JSON.stringify({
				extends: "./tsconfig.build.json",
				compilerOptions: {
					emitDeclarationOnly: true,
					noCheck: true,
					rootDir: repository,
					outDir: temp,
					paths: Object.fromEntries(
						[...sources].map(([specifier, source]) => [specifier, [source]]),
					),
				},
			}),
		);
		// On one thread: tsc 7.0.2 reads a program's files on several, and a file imported both
		// by a package taken in and by one that is not (found through `node_modules`, so its
		// files are a library's, which tsc writes nothing for) is written or not by which reached
		// it first. `@plovent/wire-posthog`'s, which `@plovent/ingest` imports too, were left out
		// of one build in 25 or so, tsc exiting 0 (2026-12-05).
		execFileSync(
			process.execPath,
			[path.join(typescript, "bin", "tsc"), "-p", config, "--singleThreaded"],
			{ cwd: root, stdio: "inherit" },
		);
	} finally {
		rmSync(config, { force: true });
	}
	try {
		const { rolldown } = await import("rolldown");
		const { dts } = await import("rolldown-plugin-dts");
		const taken = (name) => inlined.some((own) => name === own || name.startsWith(`${own}/`));
		const own = path.join(temp, path.relative(repository, path.join(root, "src")));
		/** Where an import in a declaration file goes: a declaration tsc wrote, or left an import. */
		const resolveDeclaration = (id, importer) => {
			if (!importer) return null;
			if (/^[./]/u.test(id)) {
				// The package's own modules have their own declarations beside it, as their own
				// modules are beside its JavaScript: one type each, never a copy of it.
				if (!path.relative(own, importer).startsWith("..")) return { id, external: true };
				// tsc keeps a relative import's `.ts` in a declaration file.
				const file = path.resolve(path.dirname(importer), id).replace(/\.ts$/u, ".d.ts");
				if (existsSync(file)) return file;
				// Said here, as Rolldown would only say it could not resolve the import.
				throw new Error(
					`tsc wrote no declaration for ${path.relative(temp, file)}, which ${path.relative(temp, importer)} imports`,
				);
			}
			if (!taken(id)) return { id, external: true };
			const source = sources.get(id);
			if (!source) throw new Error(`${id} is no export of its package`);
			return declarationOf(source);
		};
		for (const [entry] of bundles) {
			const name = path.relative("src", entry).replace(/\.ts$/u, "");
			const bundle = await rolldown({
				input: { [`${name}.d`]: declarationOf(path.join(root, entry)) },
				logLevel: "warn",
				plugins: [
					{
						name: "plovent-dts-externals",
						// Before the declaration plugin's own resolver, which would find those packages'
						// sources wherever Node would (`NODE_PATH` among them) and ask for theirs written.
						resolveId: { order: "pre", handler: resolveDeclaration },
					},
					// Only declaration files, tsc's: nothing is left for the plugin to write.
					dts({
						dtsOnly: true,
						tsconfig: false,
						generator: { emit: (_code, file) => ({ error: `${file} has no declaration` }) },
					}),
				],
			});
			const { output } = await bundle.write({
				dir: path.join(root, "dist"),
				format: "es",
				entryFileNames: "[name].ts",
			});
			await bundle.close();
			// Rolldown marks each module's part by its path, which here is the temporary folder's.
			for (const chunk of output) {
				const file = path.join(root, "dist", chunk.fileName);
				const text = readFileSync(file, "utf8").replaceAll(/^\/\/#(?:end)?region.*(?:\n|$)/gmu, "");
				writeFileSync(file, text);
			}
		}
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}
