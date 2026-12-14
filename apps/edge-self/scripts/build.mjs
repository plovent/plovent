/*
 * Builds the Worker's modules, dist/: src/index.ts bundled as wrangler
 * bundles a Worker (the same esbuild, conditions, target, loaders, defines
 * and names), but split, so that what `import()` reaches is a module of its
 * own, compiled and run only when a request first needs it. Cloudflare
 * refuses an upload whose startup takes too long (error 10021), and its
 * startup is the main module and what that module imports, never what it
 * imports by `import()`: what capture and flags answer stays in the main
 * module (src/index.ts, src/capture.ts), and the rest is loaded where it is
 * used: the API and every other route, queue and the cron (src/app.ts), the
 * Workflows (src/workflows.ts), and most Durable Objects (src/objects.ts,
 * through src/lazy.ts).
 *
 *   node scripts/build.mjs [--outdir <dir>] [--metafile <file>]
 *
 * wrangler runs it before `wrangler dev`, `deploy`, `versions upload`,
 * `check startup` and every dry run (the config's `build`), and uploads
 * dist/ as it is (`no_bundle`, its `rules`): the main module, its chunks,
 * the SQL parser's WebAssembly, and axe's script as text. It says how big
 * the main module is with everything it imports, which is what starts.
 */

import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";
import { parseSync } from "oxc-parser";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** A flag's value: `--metafile <file>`, `--outdir <dir>`. */
const flag = (name) => {
	const at = process.argv.indexOf(name);
	return at === -1 ? undefined : path.resolve(process.argv[at + 1] ?? "");
};
const OUT = flag("--outdir") ?? path.join(ROOT, "dist");
const metafileAt = flag("--metafile");

/** Node's own modules, which workerd has under `node:` (nodejs_compat, on by the compatibility date). */
const NODE_BUILTINS = new Set(builtinModules.filter((name) => !name.startsWith("_")));

/**
 * The runtime's modules stay imports: `cloudflare:*`, and Node's under
 * `node:`, a bare name made `node:` as wrangler's nodejs_compat does.
 */
const runtimeModules = {
	name: "runtime-modules",
	setup(build) {
		build.onResolve({ filter: /^cloudflare:/ }, (args) => ({ path: args.path, external: true }));
		build.onResolve({ filter: /^[a-z_/]+$|^node:/ }, (args) => {
			const name = args.path.replace(/^node:/, "");
			if (!NODE_BUILTINS.has(name)) return undefined;
			return { path: `node:${name}`, external: true };
		});
	},
};

/** The workspace's own source: its packages' and this Worker's. */
const escaped = (dir) => dir.replaceAll(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const PACKAGES = escaped(`${path.resolve(ROOT, "../../packages")}${path.sep}`);
const SOURCE = new RegExp(
	`^(?:${PACKAGES}[^/\\\\]+[/\\\\]src|${escaped(path.join(ROOT, "src"))})[/\\\\]`,
);

/**
 * The workspace's source taken as having no side effects, here alone: none
 * imports a module for what importing it does (a bare `import "…"`), and none
 * registers anything as it is evaluated. So a package's barrel brings only the
 * modules whose exports are used, rather than every module it names and
 * whatever their top-level statements reach, which would put most of every
 * package back in the main module.
 */
const pureWorkspace = {
	name: "pure-workspace",
	setup(build) {
		build.onResolve({ filter: /^(\.|@plovent\/|\/)/ }, async (args) => {
			if (args.pluginData?.pure) return undefined;
			if (!args.path.startsWith("@plovent/") && !SOURCE.test(args.importer)) return undefined;
			const resolved = await build.resolve(args.path, {
				kind: args.kind,
				resolveDir: args.resolveDir,
				importer: args.importer,
				pluginData: { pure: true },
			});
			if (resolved.errors.length > 0 || resolved.external || !SOURCE.test(resolved.path))
				return undefined;
			return { ...resolved, sideEffects: false };
		});
	},
};

/**
 * Each import of the workspace's own source taken straight from the module
 * that declares what it names, past the barrels that pass it on (a package's
 * index.ts, `export … from`). esbuild splits by file: whatever a file imports,
 * transitively and used or not, lands in a chunk of every entry that reaches
 * that file. So one name the main module takes from `@plovent/api` would put
 * every module that package's barrel names, and all they import, in the main
 * module, even though no call there ever reaches them. A name whose module
 * can't be told (a namespace, a default) is left to come through the barrel.
 * Line numbers are kept, so the source maps still point at the source.
 */
const directImports = {
	name: "direct-imports",
	setup(build) {
		/** Each file's module record, parsed once a build. */
		const records = new Map();
		const recordOf = (file) => {
			let record = records.get(file);
			if (!record) {
				record = parseSync(file, readFileSync(file, "utf8"), {
					sourceType: "module",
					lang: "ts",
				}).module;
				records.set(file, record);
			}
			return record;
		};
		/** Where a specifier in `importer` leads, where that is workspace TypeScript; else undefined. */
		const targets = new Map();
		const targetOf = async (specifier, importer) => {
			const key = `${importer}\0${specifier}`;
			if (!targets.has(key)) {
				const resolved = await build.resolve(specifier, {
					kind: "import-statement",
					resolveDir: path.dirname(importer),
					importer,
					pluginData: { pure: true, direct: true },
				});
				const ok =
					resolved.errors.length === 0 &&
					!resolved.external &&
					resolved.path.endsWith(".ts") &&
					SOURCE.test(resolved.path);
				targets.set(key, ok ? resolved.path : undefined);
			}
			return targets.get(key);
		};
		/** The names a module exports, each to where it comes from: `{ file, name }`, `{ star: [files] }`. */
		const exportsOf = new Map();
		const tableOf = async (file) => {
			if (exportsOf.has(file)) return exportsOf.get(file);
			const record = recordOf(file);
			const imported = new Map();
			for (const statement of record.staticImports) {
				for (const entry of statement.entries) {
					if (entry.importName.kind === "Name")
						imported.set(entry.localName.value, {
							specifier: statement.moduleRequest.value,
							name: entry.importName.name,
						});
				}
			}
			const named = new Map();
			const stars = [];
			for (const statement of record.staticExports) {
				for (const entry of statement.entries) {
					if (entry.isType) continue;
					const exported = entry.exportName.kind === "Name" ? entry.exportName.name : undefined;
					if (entry.moduleRequest) {
						if (entry.importName.kind === "AllButDefault") stars.push(entry.moduleRequest.value);
						else if (exported && entry.importName.kind === "Name")
							named.set(exported, {
								specifier: entry.moduleRequest.value,
								name: entry.importName.name,
							});
						else if (exported) named.set(exported, { here: true });
					} else if (exported) {
						const via = entry.localName.kind === "Name" && imported.get(entry.localName.name);
						named.set(exported, via || { here: true });
					}
				}
			}
			const table = { named, stars };
			exportsOf.set(file, table);
			return table;
		};
		/** The file that declares `name` as `file` exports it, and its name there; undefined if unknown. */
		const originOf = async (file, name, seen = new Set()) => {
			const visit = `${file}\0${name}`;
			if (seen.has(visit)) return undefined;
			seen.add(visit);
			const { named, stars } = await tableOf(file);
			const found = named.get(name);
			if (found?.here) return { file, name };
			if (found) {
				const target = await targetOf(found.specifier, file);
				return target ? ((await originOf(target, found.name, seen)) ?? undefined) : undefined;
			}
			for (const specifier of stars) {
				const target = await targetOf(specifier, file);
				if (!target) continue;
				const origin = await originOf(target, name, seen);
				if (origin) return origin;
			}
			return undefined;
		};

		build.onLoad({ filter: /\.ts$/ }, async (args) => {
			if (!SOURCE.test(args.path)) return undefined;
			const source = readFileSync(args.path, "utf8");
			const record = recordOf(args.path);
			const edits = [];
			const rewrite = async (statement, entries, keyword, specifierOf) => {
				const target = await targetOf(specifierOf(statement), args.path);
				if (!target) return;
				const moved = new Map();
				const kept = [];
				for (const entry of entries) {
					const origin =
						entry.importName.kind === "Name" && !entry.isType
							? await originOf(target, entry.importName.name)
							: undefined;
					if (!origin || origin.file === target) {
						kept.push(entry);
						continue;
					}
					const list = moved.get(origin.file) ?? [];
					list.push(
						`${origin.name} as ${keyword === "import" ? entry.localName.value : entry.exportName.name}`,
					);
					moved.set(origin.file, list);
				}
				if (moved.size === 0) return;
				const original = source.slice(statement.start, statement.end);
				const parts = [...moved].map(
					([file, names]) => `${keyword} { ${names.join(", ")} } from ${JSON.stringify(file)};`,
				);
				if (kept.length > 0) {
					const names = kept.map((entry) => {
						if (keyword === "export") return `${entry.importName.name} as ${entry.exportName.name}`;
						if (entry.importName.kind === "Default") return `default as ${entry.localName.value}`;
						if (entry.importName.kind === "NamespaceObject") return undefined;
						return `${entry.isType ? "type " : ""}${entry.importName.name} as ${entry.localName.value}`;
					});
					if (names.includes(undefined)) return; // `* as`, alongside names: left whole
					parts.push(
						`${keyword} { ${names.join(", ")} } from ${JSON.stringify(specifierOf(statement))};`,
					);
				}
				const lines = original.split("\n").length - 1;
				edits.push({
					start: statement.start,
					end: statement.end,
					text: parts.join(" ") + "\n".repeat(lines),
				});
			};
			for (const statement of record.staticImports) {
				if (statement.entries.length === 0) continue;
				if (source.slice(statement.start, statement.end).startsWith("import type")) continue;
				await rewrite(statement, statement.entries, "import", (s) => s.moduleRequest.value);
			}
			for (const statement of record.staticExports) {
				const entries = statement.entries.filter((entry) => entry.moduleRequest);
				if (entries.length === 0 || entries.length !== statement.entries.length) continue;
				if (
					entries.some(
						(entry) => entry.importName.kind !== "Name" || entry.exportName.kind !== "Name",
					)
				)
					continue;
				if (source.slice(statement.start, statement.end).startsWith("export type")) continue;
				await rewrite(statement, entries, "export", (s) => s.entries[0].moduleRequest.value);
			}
			if (edits.length === 0) return { contents: source, loader: "ts" };
			let contents = "";
			let at = 0;
			for (const edit of edits.sort((a, b) => a.start - b.start)) {
				contents += source.slice(at, edit.start) + edit.text;
				at = edit.end;
			}
			return { contents: contents + source.slice(at), loader: "ts" };
		});
	},
};

/**
 * What wrangler's module rules would make modules of their own: the SQL
 * parser's WebAssembly (CompiledWasm, by its `.wasm`) and axe's script, read
 * as text where a slot's accessibility check injects it (slot-browser.ts),
 * named `.txt` so wrangler's default rule takes it as Text. Each is copied
 * beside the chunks under its content's hash, as wrangler names them, and
 * imported by that name.
 */
const separateModules = {
	name: "separate-modules",
	setup(build) {
		// Found as esbuild finds any import, by the importer's package's exports.
		const found = async (args, specifier) => {
			const resolved = await build.resolve(specifier, {
				kind: args.kind,
				resolveDir: args.resolveDir,
				importer: args.importer,
				pluginData: { separate: true },
			});
			if (resolved.errors.length > 0) throw new Error(resolved.errors[0].text);
			return resolved.path;
		};
		const copied = (file, name) => {
			const hash = createHash("sha1").update(readFileSync(file)).digest("hex");
			const as = `${hash}-${name}`;
			copyFileSync(file, path.join(OUT, as));
			return { path: `./${as}`, external: true };
		};
		build.onResolve({ filter: /\.wasm(\?module)?$/ }, async (args) => {
			if (args.pluginData?.separate) return undefined;
			const file = await found(args, args.path.replace(/\?module$/, ""));
			return copied(file, path.basename(file));
		});
		build.onResolve({ filter: /^axe-core\/axe\.min\.js$/ }, async (args) => {
			if (args.pluginData?.separate) return undefined;
			return copied(await found(args, args.path), "axe.min.txt");
		});
	},
};

/** wrangler's `getBuildConditions`: its default, or `WRANGLER_BUILD_CONDITIONS`. */
const conditions = process.env.WRANGLER_BUILD_CONDITIONS?.split(",") ?? [
	"workerd",
	"worker",
	"browser",
];
/** wrangler's `getBuildPlatform`: esbuild's own default unless `WRANGLER_BUILD_PLATFORM` says. */
const platform = process.env.WRANGLER_BUILD_PLATFORM;
/** wrangler's: `NODE_ENV` where set, else production, as a deploy has it. */
const nodeEnv = JSON.stringify(process.env.NODE_ENV || "production");

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const result = await esbuild.build({
	entryPoints: { index: path.join(ROOT, "src/index.ts") },
	absWorkingDir: ROOT,
	bundle: true,
	splitting: true,
	format: "esm",
	outdir: OUT,
	// Flat: an external module's path (`./<hash>-….wasm`) is written as it is into whichever chunk imports it.
	chunkNames: "[name]-[hash]",
	// As wrangler bundles a Worker (`bundleWorker`, COMMON_ESBUILD_OPTIONS).
	target: "es2024",
	supported: { "import-source": true, using: true },
	loader: { ".js": "jsx", ".mjs": "jsx", ".cjs": "jsx" },
	conditions,
	...(platform ? { platform } : {}),
	keepNames: true,
	minify: false,
	sourcemap: true,
	external: ["__STATIC_CONTENT_MANIFEST"],
	define: {
		// The compatibility date is past 2022-03-21: `navigator` is defined (`isNavigatorDefined`).
		"navigator.userAgent": '"Cloudflare-Workers"',
		"process.env.NODE_ENV": nodeEnv,
		"global.process.env.NODE_ENV": nodeEnv,
		"globalThis.process.env.NODE_ENV": nodeEnv,
	},
	plugins: [runtimeModules, separateModules, pureWorkspace, directImports],
	metafile: true,
	logLevel: "warning",
	// Silent where wrangler is silent: @plovent/browser's `sideEffects: false` drops imports of its own chunks.
	logOverride: { "ignored-bare-import": "silent" },
});

if (metafileAt) writeFileSync(metafileAt, JSON.stringify(result.metafile));

// What starts: the main module and every chunk it imports statically, transitively.
const outputs = result.metafile.outputs;
const named = (file) => path.relative(ROOT, path.resolve(ROOT, file));
const main = Object.keys(outputs).find((file) => outputs[file].entryPoint === "src/index.ts");
const starting = new Set();
const visit = (file) => {
	if (starting.has(file)) return;
	starting.add(file);
	for (const imported of outputs[file].imports) {
		if (imported.kind === "import-statement" && !imported.external) visit(imported.path);
	}
};
visit(main);
const kib = (bytes) => `${(bytes / 1024).toFixed(0)} KiB`;
const js = Object.keys(outputs).filter((file) => file.endsWith(".js"));
const size = (files) =>
	files.reduce((sum, file) => sum + statSync(path.resolve(ROOT, file)).size, 0);
console.log(
	`edge-self built: ${named(main)} starts with ${kib(size([...starting]))} of JavaScript (${starting.size} modules); ${js.length - starting.size} more, ${kib(size(js) - size([...starting]))}, load when first used`,
);
