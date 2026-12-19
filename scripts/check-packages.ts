/**
 * Holds each published package's built `dist/` to what a site that installs
 * it has: the package itself, its declared dependencies and peers, Node's
 * and the Workers runtime's modules, and the virtual modules its Vite plugin
 * makes. Never the deployment's own packages (`@plovent/flags`,
 * `@plovent/schema`, …), which are not published: a module that needs them
 * is built into one with them, its declarations too
 * (`scripts/build-package.mjs`), and one that imports them as a package
 * works in this repository, where pnpm links them, and nowhere else.
 *
 * Two checks, each over the packages `scripts/release-site-packages.ts`
 * publishes:
 * - **imports** (`importProblems`): every module and declaration file in
 *   `dist/`, and each other declaration file the package ships, read by
 *   Rolldown's parser, every specifier it names (`import`, `export … from`,
 *   `import()`, `import("…").T`, `require()`, `import x = require()`,
 *   `/// <reference types|path>`) a file the package ships or a package the
 *   site has;
 * - **types** (`typeProblems`): every export's declarations, as a published
 *   install resolves them (`publishConfig.exports`), checked by the
 *   workspace's tsc with the declarations read (`skipLibCheck: false`) and
 *   no ambient types: a site needs nothing of the Workers' own types, which
 *   one on Cloudflare may or may not have (`wrangler types` writes them), to
 *   use them. Only Plovent's own files' errors count: other libraries' are
 *   theirs.
 *
 *   node --experimental-strip-types --no-warnings scripts/check-packages.ts [--build]
 *
 * `--build` builds each package's `dist/` first, in the order they are
 * published (the native module's package has none: the app builds it); otherwise they are read as they are, which `scripts/verify.sh`
 * has just built. `examples/builds.test.ts` builds them where stale and
 * runs both, and typechecks the example sites against them.
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "rolldown/utils";
import { BUILT, ORDER } from "./release-site-packages.ts";

// From the module's path, not a URL: under the Workers' types, which examples/builds.test.ts
// reads this with, their `URL` is not Node's.
const ROOT = join(fileURLToPath(import.meta.url), "..", "..");

/** A published package's directory. */
export const packageDir = (name: (typeof ORDER)[number]): string => join(ROOT, "packages", name);

/** The files a module or declaration file names, by specifier, as Rolldown's parser reads it. */
export function specifiersOf(file: string, text: string): string[] {
	const found: string[] = [];
	const lang = /\.d\.[cm]?ts$/u.test(file) ? "dts" : /\.[cm]?ts$/u.test(file) ? "ts" : "js";
	const parsed = parseSync(file, text, { lang, sourceType: "module" });
	if (parsed.errors.length > 0) {
		throw new Error(`${file}: ${parsed.errors.map((error) => error.message).join("; ")}`);
	}
	const literal = (node: unknown): string | undefined => {
		const value = (node as { type?: string; value?: unknown } | null | undefined)?.value;
		return (node as { type?: string } | null)?.type === "Literal" && typeof value === "string"
			? value
			: undefined;
	};
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) visit(item);
			return;
		}
		if (node === null || typeof node !== "object") return;
		const each = node as Record<string, unknown>;
		switch (each.type) {
			case "ImportDeclaration":
			case "ExportAllDeclaration":
			case "ExportNamedDeclaration":
			case "ImportExpression":
			case "TSImportType": {
				const named = literal(each.source);
				if (named !== undefined) found.push(named);
				break;
			}
			case "TSExternalModuleReference": {
				const named = literal(each.expression);
				if (named !== undefined) found.push(named);
				break;
			}
			case "CallExpression": {
				const callee = each.callee as { type?: string; name?: string } | undefined;
				const [first] = (each.arguments as unknown[] | undefined) ?? [];
				const named = literal(first);
				if (callee?.type === "Identifier" && callee.name === "require" && named !== undefined) {
					found.push(named);
				}
				break;
			}
			case "TSModuleDeclaration":
				// `declare module "x" { … }` declares x, or adds to it: what it imports inside counts,
				// its own name is what it gives.
				visit(each.body);
				return;
		}
		for (const [key, value] of Object.entries(each)) {
			if (key !== "type" && value !== null && typeof value === "object") visit(value);
		}
	};
	visit(parsed.program);
	for (const comment of parsed.comments) {
		const reference = /^\/\s*<reference\s+(types|path)\s*=\s*["']([^"']+)["']/u.exec(comment.value);
		if (reference) {
			const [, kind, named = ""] = reference;
			found.push(kind === "path" ? `./${named.replace(/^\.\//u, "")}` : named);
		}
	}
	return found;
}

/** A bare specifier's package: `@scope/name` or `name`. */
const packageOf = (specifier: string): string =>
	specifier
		.split("/")
		.slice(0, specifier.startsWith("@") ? 2 : 1)
		.join("/");

/** Whether a bare specifier is the runtime's, not a package's: Node's, the Workers', Vite's virtual ones. */
const runtimeModule = (specifier: string): boolean =>
	specifier.startsWith("node:") ||
	specifier.startsWith("cloudflare:") ||
	specifier.startsWith("virtual:") ||
	builtinModules.includes(specifier);

/** The files of a directory, from it, recursively. */
const filesUnder = (dir: string): string[] =>
	existsSync(dir)
		? readdirSync(dir).flatMap((entry) => {
				const path = join(dir, entry);
				return statSync(path).isDirectory()
					? filesUnder(path).map((file) => `${entry}/${file}`)
					: [entry];
			})
		: [];

/** The files a package ships, from its directory: what its manifest's `files` names. */
export function shippedFiles(dir: string, manifest: { files?: string[] }): string[] {
	return (manifest.files ?? ["dist"]).flatMap((entry) => {
		const path = join(dir, entry);
		if (!existsSync(path)) return [];
		return statSync(path).isDirectory()
			? filesUnder(path).map((file) => `${entry}/${file}`)
			: [entry];
	});
}

/** Of those, the ones that name others: its built modules and every declaration file, its skills' examples aside. */
const checked = (file: string): boolean =>
	!file.startsWith("skills/") &&
	(/\.d\.[cm]?ts$/u.test(file) || (file.startsWith("dist/") && /\.[cm]?js$/u.test(file)));

/**
 * Why a package's built files would fail in a site that installs it, if
 * they would: each import of a package it does not declare, or of a file it
 * does not ship. None where they would not.
 */
export function importProblems(
	dir: string,
	manifest: {
		name: string;
		files?: string[];
		dependencies?: Record<string, string>;
		peerDependencies?: Record<string, string>;
		optionalDependencies?: Record<string, string>;
		/** Optional peers its tarball declares, written in when it is packed (`scripts/package-peers.mjs`). */
		ploventOptionalPeers?: Record<string, string>;
	},
	read: (file: string) => string = (file) => readFileSync(join(dir, file), "utf8"),
): string[] {
	const declared = new Set([
		manifest.name,
		...Object.keys(manifest.dependencies ?? {}),
		...Object.keys(manifest.peerDependencies ?? {}),
		...Object.keys(manifest.optionalDependencies ?? {}),
		...Object.keys(manifest.ploventOptionalPeers ?? {}),
	]);
	const shipped = new Set(shippedFiles(dir, manifest));
	const problems: string[] = [];
	for (const file of [...shipped].filter(checked)) {
		for (const specifier of specifiersOf(file, read(file))) {
			if (specifier.startsWith(".") || specifier.startsWith("/")) {
				const target = relative(dir, resolve(dir, dirname(file), specifier));
				// A declaration file's `./x.ts`, `./x.tsx` or `./x.js` is `./x.d.ts`; a module's `./x` may be `./x.js`.
				const candidates = [
					target,
					target.replace(/\.([cm]?)[jt]s$/u, ".d.$1ts"),
					target.replace(/\.[jt]sx$/u, ".d.ts"),
					`${target}.js`,
					`${target}.d.ts`,
				];
				if (!candidates.some((candidate) => shipped.has(candidate))) {
					problems.push(`${file} imports ${specifier}, which the package does not ship`);
				}
				continue;
			}
			if (runtimeModule(specifier)) continue;
			if (!declared.has(packageOf(specifier))) {
				problems.push(
					`${file} imports ${specifier}, which is not among ${manifest.name}'s dependencies or peers`,
				);
			}
		}
	}
	return [...new Set(problems)].sort();
}

/** A package's manifest as it is published: `publishConfig`'s fields over its own. */
export function publishedManifest(dir: string): Record<string, unknown> & {
	name: string;
	exports?: Record<string, unknown>;
} {
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<
		string,
		unknown
	> & { name: string; publishConfig?: Record<string, unknown> };
	return { ...manifest, ...manifest.publishConfig };
}

/** The workspace's tsc. */
const TSC = join(
	dirname(createRequire(join(ROOT, "package.json")).resolve("typescript/package.json")),
	"bin",
	"tsc",
);

/** tsc's errors in a project, each `file(line,col): error TS…`, its files from the repository. */
export function tscErrors(project: string): string[] {
	let output = "";
	try {
		execFileSync(process.execPath, [TSC, "-p", "."], {
			cwd: project,
			encoding: "utf8",
			stdio: "pipe",
		});
	} catch (error) {
		const failed = error as { stdout?: string; stderr?: string };
		output = `${failed.stdout ?? ""}${failed.stderr ?? ""}`;
	}
	return output
		.split("\n")
		.filter((line) => line.includes("error TS"))
		.map((line) => {
			const at = /^(.*?)\((\d+,\d+)\): (.*)$/u.exec(line);
			if (!at) return line;
			const file = resolve(project, at[1] as string);
			return `${relative(ROOT, file)}(${at[2]}): ${at[3]}`;
		});
}

/**
 * Why the packages' exports would not typecheck in a site with none of the
 * Workers' types, if they would not: each error tsc reports in a file of a
 * published package, every export imported as an install resolves it.
 */
export function typeProblems(names: readonly (typeof ORDER)[number][] = ORDER): string[] {
	const lines: string[] = [];
	const paths: Record<string, string[]> = {};
	for (const name of names) {
		const dir = packageDir(name);
		const manifest = publishedManifest(dir);
		for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
			const types =
				typeof target === "string" ? target : (target as { types?: unknown } | null)?.types;
			if (typeof types !== "string" || !types.endsWith(".d.ts")) continue;
			const specifier = subpath === "." ? manifest.name : `${manifest.name}/${subpath.slice(2)}`;
			const file = join(dir, types);
			paths[specifier] = [file];
			// A declaration file of ambient modules alone (`./client`) is referenced, as a site's
			// tsconfig `types` names it; any other is imported.
			lines.push(
				/^\s*(?:import|export)\s/mu.test(readFileSync(file, "utf8"))
					? `export * as e${lines.length} from "${specifier}";`
					: `/// <reference types="${specifier}" />`,
			);
		}
	}
	// Its real path: tsc names files from it, and the temporary folder's may be a link (macOS's /var).
	const project = realpathSync(mkdtempSync(join(tmpdir(), "plovent-package-types-")));
	try {
		writeFileSync(join(project, "index.ts"), `${lines.join("\n")}\n`);
		writeFileSync(
			join(project, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					strict: true,
					noEmit: true,
					module: "preserve",
					moduleResolution: "bundler",
					target: "es2023",
					lib: ["es2023", "dom", "dom.iterable"],
					skipLibCheck: false,
					types: [],
					paths,
				},
				files: ["index.ts"],
			}),
		);
		const own = names.map((name) => `${relative(ROOT, packageDir(name))}/`);
		return tscErrors(project).filter(
			(line) => own.some((prefix) => line.startsWith(prefix)) && !line.includes("/node_modules/"),
		);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
}

/** The script that builds a package's `dist/`: its own (the browser's bundles, React Native's core), else the repository's. */
const buildScriptOf = (dir: string): string =>
	existsSync(join(dir, "scripts", "build.mjs"))
		? join(dir, "scripts", "build.mjs")
		: join(ROOT, "scripts", "build-package.mjs");

/** Builds each package's `dist/`, in the order they are published: each needs the declarations of those before it. */
export function buildPackages(names: readonly (typeof ORDER)[number][] = BUILT): void {
	for (const name of names) {
		const dir = packageDir(name);
		execFileSync(process.execPath, [buildScriptOf(dir)], {
			cwd: dir,
			stdio: ["ignore", "ignore", "inherit"],
		});
	}
}

/** The newest change under a directory, epoch ms: 0 where it has nothing. */
function newestUnder(dir: string): number {
	return filesUnder(dir).reduce(
		(newest, file) => Math.max(newest, statSync(join(dir, file)).mtimeMs),
		0,
	);
}

/**
 * Builds the packages whose `dist/` is older than what it is built from (its
 * sources and manifest, the packages it takes in, the build script), and
 * every one published after the first of them, which reads its declarations.
 */
export function ensurePackagesBuilt(): void {
	const stale = BUILT.findIndex((name) => {
		const dir = packageDir(name);
		const built = newestUnder(join(dir, "dist"));
		if (built === 0) return true;
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
			ploventBundle?: Record<string, string[]>;
		};
		const inlined = [...new Set(Object.values(manifest.ploventBundle ?? {}).flat())];
		const sources = [
			join(dir, "src"),
			...inlined.map((own) => join(ROOT, "packages", own.replace(/^@plovent\//u, ""), "src")),
		];
		const newest = Math.max(
			...sources.map(newestUnder),
			statSync(join(dir, "package.json")).mtimeMs,
			statSync(buildScriptOf(dir)).mtimeMs,
		);
		return newest > built;
	});
	if (stale >= 0) buildPackages(BUILT.slice(stale));
}

if (import.meta.url === `file://${process.argv[1]}`) {
	if (process.argv.includes("--build")) buildPackages();
	const problems = [
		...ORDER.flatMap((name) => {
			const dir = packageDir(name);
			return importProblems(dir, publishedManifest(dir)).map(
				(problem) => `${publishedManifest(dir).name}: ${problem}`,
			);
		}),
		...typeProblems(),
	];
	for (const problem of problems) console.error(`check-packages: ${problem}`);
	if (problems.length > 0) process.exit(1);
	console.log(`check-packages: ${ORDER.length} packages import only what a site has.`);
}
