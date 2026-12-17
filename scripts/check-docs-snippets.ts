/**
 * The docs' install snippets against the code they name, and against the
 * example sites (`examples/`), which are built and are the truth the
 * snippets copy. Run by `check-docs.ts`, beside its own checks:
 *
 * - **Imports**: every `import` of `@plovent/*` or `virtual:plovent/*` in a
 *   snippet names a module the package exports (its package.json `exports`,
 *   or `@plovent/vite`'s client.d.ts for the virtual modules), and each name
 *   it imports is exported there.
 * - **Options**: every option of the plugin a snippet or the prose names,
 *   `plovent({ server: { binding } })` or `capture.consent.banner`, is a
 *   field of `PloventOptions` and the interfaces under it.
 * - **The script tag**: every `plovent.x(…)` an HTML snippet calls is one
 *   the browser script exports.
 * - **The examples**: a snippet that names its file (`title="src/start.ts"`,
 *   or a first line `// src/start.ts`) imports nothing the example's own
 *   file of that name does not, by the same names.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type FencedBlock, fencedBlocks } from "../packages/skills/src/examples.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** Where the docs show a site how to install Plovent and use it from code. */
export const SNIPPET_DOCS = [
	"packages/skills/skills/installing-plovent/SKILL.md",
	"packages/skills/skills/running-measured-changes/SKILL.md",
	"apps/site/content/docs/install.mdx",
	"apps/site/content/docs/platforms.mdx",
	// The site builders' guides and the framework recipes.
	...readdirSync(join(ROOT, "apps/site/content/docs/guides"))
		.filter((name) => name.endsWith(".mdx"))
		.sort()
		.map((name) => `apps/site/content/docs/guides/${name}`),
	"packages/vite/README.md",
	"packages/astro/README.md",
	"packages/browser/README.md",
	"packages/worker/README.md",
	"packages/openfeature/README.md",
	"packages/react-native/README.md",
	"README.md",
];

const CODE = new Set(["ts", "tsx", "js", "jsx", "mjs", "astro"]);

// ---------------------------------------------------------------------------
// Imports, and what modules export
// ---------------------------------------------------------------------------

export interface Import {
	spec: string;
	/** What it imports by name, `default` for a default import; none for a side effect or a namespace. */
	names: string[];
}

/** Every import of a snippet's text: its module and the names it takes. */
export function importsOf(code: string): Import[] {
	const out: Import[] = [];
	const pattern =
		/\bimport\s+(?:type\s+)?([^'";]*?)\s*from\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']/gsu;
	for (const match of code.matchAll(pattern)) {
		if (match[3]) {
			out.push({ spec: match[3], names: [] });
			continue;
		}
		const clause = match[1] ?? "";
		const names: string[] = [];
		const braces = /\{([^}]*)\}/su.exec(clause);
		const before = (braces ? clause.slice(0, braces.index) : clause).replace(/,\s*$/u, "").trim();
		if (before && !before.startsWith("*")) names.push("default");
		for (const item of braces?.[1]?.split(",") ?? []) {
			const name = item
				.trim()
				.replace(/^type\s+/u, "")
				.split(/\s+as\s+/u)[0]
				?.trim();
			if (name) names.push(name);
		}
		out.push({ spec: match[2] as string, names });
	}
	return out;
}

/** The names a module's text exports, at the top level; `star` lists what it re-exports whole. */
export function exportsIn(text: string): { names: Set<string>; star: string[] } {
	const names = new Set<string>();
	const star: string[] = [];
	const declared =
		/^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|const|let|var|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/gmu;
	for (const match of text.matchAll(declared)) names.add(match[1] as string);
	if (/^\s*export\s+default\b/mu.test(text)) names.add("default");
	for (const match of text.matchAll(/^\s*export\s+(?:type\s+)?\{([^}]*)\}/gmu)) {
		for (const item of (match[1] as string).split(",")) {
			const parts = item
				.trim()
				.replace(/^type\s+/u, "")
				.split(/\s+as\s+/u);
			const name = (parts[1] ?? parts[0])?.trim();
			if (name) names.add(name);
		}
	}
	for (const match of text.matchAll(/^\s*export\s+\*\s+as\s+([\w$]+)/gmu))
		names.add(match[1] as string);
	for (const match of text.matchAll(/^\s*export\s+\*\s+from\s+["']([^"']+)["']/gmu)) {
		star.push(match[1] as string);
	}
	return { names, star };
}

/** A source file's exports, following its `export * from "./…"`. */
function sourceExports(file: string, seen = new Set<string>()): Set<string> {
	if (seen.has(file)) return new Set();
	seen.add(file);
	const { names, star } = exportsIn(readFileSync(file, "utf8"));
	for (const spec of star) {
		if (!spec.startsWith(".")) continue;
		const base = resolve(dirname(file), spec);
		const found = [base, `${base}.ts`, join(base, "index.ts")].find(
			(path) => existsSync(path) && !path.endsWith("/"),
		);
		if (found) for (const name of sourceExports(found, seen)) names.add(name);
	}
	return names;
}

/** Each `declare module "virtual:plovent/…"` of `@plovent/vite`'s client.d.ts, and what it exports. */
export function virtualModules(declarations: string): Map<string, Set<string>> {
	const out = new Map<string, Set<string>>();
	const pattern = /^declare module "(virtual:plovent\/[^"]+)" \{\n([\s\S]*?)^\}/gmu;
	for (const match of declarations.matchAll(pattern)) {
		out.set(match[1] as string, exportsIn(match[2] as string).names);
	}
	return out;
}

export interface Workspace {
	/** Each `@plovent/*` package's directory and its package.json's `exports`. */
	packages: Map<string, { dir: string; exports: Record<string, unknown> }>;
	virtual: Map<string, Set<string>>;
}

export function workspace(): Workspace {
	const packages: Workspace["packages"] = new Map();
	for (const name of readdirSync(join(ROOT, "packages"))) {
		const manifest = join(ROOT, "packages", name, "package.json");
		if (!existsSync(manifest)) continue;
		const json = JSON.parse(readFileSync(manifest, "utf8")) as {
			name: string;
			exports?: Record<string, unknown>;
		};
		packages.set(json.name, { dir: join(ROOT, "packages", name), exports: json.exports ?? {} });
	}
	return { packages, virtual: virtualModules(read("packages/vite/client.d.ts")) };
}

/**
 * What one import is refused for, if anything: a module the package does not
 * export, or a name the module does not. Imports of anything but Plovent's
 * own are not checked.
 */
export function importProblem(found: Import, world: Workspace): string | null {
	const { spec, names } = found;
	let exported: Set<string> | undefined;
	if (spec.startsWith("virtual:plovent/")) {
		exported = world.virtual.get(spec);
		if (!exported) return `\`${spec}\` is no module the plugin serves (packages/vite/client.d.ts)`;
	} else if (spec.startsWith("@plovent/")) {
		const [scope, name, ...rest] = spec.split("/");
		const pkg = world.packages.get(`${scope}/${name}`);
		if (!pkg) return `\`${scope}/${name}\` is no package of the repository`;
		const subpath = rest.length > 0 ? `./${rest.join("/")}` : ".";
		const entry = pkg.exports[subpath];
		if (entry === undefined)
			return `\`${spec}\`: \`${subpath}\` is not in ${scope}/${name}'s exports`;
		const conditions = entry as Record<string, unknown>;
		// Its source, which may itself be by condition (`react-native`, `browser`): the default one.
		const source = conditions["@plovent/source"];
		const target =
			typeof entry === "string"
				? entry
				: typeof source === "string"
					? source
					: typeof source === "object" && source !== null
						? (source as Record<string, string>).default
						: (conditions.types as string | undefined)
								?.replace(/^\.\/dist\//u, "./src/")
								.replace(/\.d\.ts$/u, ".ts");
		if (!target) return null;
		const file = join(pkg.dir, target);
		if (!existsSync(file)) return `\`${spec}\`: its source, ${target}, is missing`;
		// A component, or a file of types alone: there is nothing named to check.
		if (!file.endsWith(".ts") || target.endsWith(".d.ts")) return null;
		exported = sourceExports(file);
	} else {
		return null;
	}
	const missing = names.filter((one) => !exported.has(one));
	return missing.length > 0
		? `\`${spec}\` exports no ${missing.map((one) => `\`${one}\``).join(", ")}`
		: null;
}

// ---------------------------------------------------------------------------
// The plugin's options
// ---------------------------------------------------------------------------

/** An interface's fields, by name, from a source's text: `field?: Type` lines at one tab. */
export function interfaceFields(text: string, name: string): Map<string, string> {
	const fields = new Map<string, string>();
	const body = new RegExp(`^export interface ${name} \\{\\n([\\s\\S]*?)^\\}`, "mu").exec(text)?.[1];
	for (const match of body?.matchAll(/^\t(\w+)\??:\s*([^;]+);/gmu) ?? []) {
		fields.set(match[1] as string, match[2] as string);
	}
	return fields;
}

/** Each options interface's fields, and the interface a field's type names, where it names one. */
export type OptionSchema = Map<string, Map<string, string>>;

export function optionSchema(): OptionSchema {
	const sources = [
		read("packages/vite/src/plugin.ts"),
		read("packages/vite/src/client-module.ts"),
		read("packages/cli/src/release.ts"),
	].join("\n");
	const schema: OptionSchema = new Map();
	for (const name of [
		"PloventOptions",
		"CaptureOptions",
		"ConsentOptions",
		"BannerOptions",
		"ServerOptions",
		"SourcemapOptions",
		"ReleaseOptions",
	]) {
		schema.set(name, interfaceFields(sources, name));
	}
	return schema;
}

/** Whether an option's path, `["capture", "consent", "banner"]`, is fields of the options. */
export function optionProblem(path: string[], schema: OptionSchema): string | null {
	let at = "PloventOptions";
	for (const key of path) {
		const type = schema.get(at)?.get(key);
		if (type === undefined) return `\`${path.join(".")}\`: ${at} has no \`${key}\``;
		const next = [...schema.keys()].find((name) => new RegExp(`\\b${name}\\b`, "u").test(type));
		// A field whose type is no options interface, such as `bootstrap`'s: nothing past it is checked.
		if (!next) return null;
		at = next;
	}
	return null;
}

/** The text of the object literal opening at `start` (a `{`), braces matched outside strings. */
function objectAt(text: string, start: number): string | null {
	let depth = 0;
	let quote: string | null = null;
	for (let i = start; i < text.length; i++) {
		const char = text[i] as string;
		if (quote) {
			if (char === "\\") i++;
			else if (char === quote) quote = null;
			continue;
		}
		if (char === '"' || char === "'" || char === "`") quote = char;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) return text.slice(start, i + 1);
	}
	return null;
}

/** Every key path of an object literal's text: `{ a: { b: 1 }, c }` gives `a`, `a.b` and `c`. */
export function keyPaths(object: string, prefix: string[] = []): string[][] {
	const out: string[][] = [];
	let depth = 0;
	let quote: string | null = null;
	let entryStart = true;
	for (let i = 0; i < object.length; i++) {
		const char = object[i] as string;
		if (quote) {
			if (char === "\\") i++;
			else if (char === quote) quote = null;
			continue;
		}
		if (char === '"' || char === "'" || char === "`") {
			quote = char;
			entryStart = false;
			continue;
		}
		if (char === "{" || char === "[" || char === "(") {
			depth++;
			if (depth === 1) entryStart = true;
			continue;
		}
		if (char === "}" || char === "]" || char === ")") {
			depth--;
			continue;
		}
		if (depth === 1 && char === ",") {
			entryStart = true;
			continue;
		}
		if (depth === 1 && entryStart && /[A-Za-z_$]/u.test(char)) {
			entryStart = false;
			const key = /^[\w$]+/u.exec(object.slice(i))?.[0] as string;
			const after = object.slice(i + key.length);
			const colon = /^\s*:\s*/u.exec(after);
			if (!colon) {
				// Shorthand, `{ timeoutMs, flagKeys }`: a key with its own name as value.
				out.push([...prefix, key]);
				i += key.length - 1;
				continue;
			}
			out.push([...prefix, key]);
			const valueAt = i + key.length + colon[0].length;
			if (object[valueAt] === "{") {
				const inner = objectAt(object, valueAt);
				if (inner) {
					out.push(...keyPaths(inner, [...prefix, key]));
					i = valueAt + inner.length - 1;
					continue;
				}
			}
			i = valueAt - 1;
		}
	}
	return out;
}

/** Every option path a text names: `plovent({ … })` calls' keys, and backticked `capture.consent…`. */
export function optionPathsIn(text: string): string[][] {
	const out: string[][] = [];
	for (const match of text.matchAll(/\bplovent\(\s*\{/gu)) {
		const object = objectAt(text, (match.index as number) + match[0].length - 1);
		if (object) out.push(...keyPaths(object));
	}
	for (const match of text.matchAll(/`((?:capture|server|sourcemaps|release)(?:\.\w+)+)/gu)) {
		out.push((match[1] as string).split("."));
	}
	return out;
}

// ---------------------------------------------------------------------------
// Snippets and the example sites
// ---------------------------------------------------------------------------

/** The file a snippet names: an MDX `title="…"`, or a first line `// path`. */
export function snippetFile(block: FencedBlock): string | null {
	const title = block.info.join(" ").match(/title="([^"]+)"/u)?.[1];
	if (title) return title;
	return /^\/\/ ([\w./-]+\.(?:ts|tsx|js|mjs))\b/u.exec(block.text)?.[1] ?? null;
}

/** The example site whose file a snippet's file is: Astro's config is Astro's, the rest TanStack Start's. */
export function exampleFor(file: string): string {
	return join("examples", file === "astro.config.mjs" ? "astro" : "tanstack-start", file);
}

/** What a snippet imports that its example's file does not, by module and name. */
export function exampleProblems(snippet: Import[], example: Import[]): string[] {
	const problems: string[] = [];
	for (const { spec, names } of snippet) {
		const there = example.filter((one) => one.spec === spec);
		if (there.length === 0) {
			problems.push(`imports \`${spec}\`, which the example does not`);
			continue;
		}
		const has = new Set(there.flatMap((one) => one.names));
		for (const name of names) {
			if (!has.has(name))
				problems.push(`imports \`${name}\` from \`${spec}\`; the example does not`);
		}
	}
	return problems;
}

interface Snippet {
	where: string;
	block: FencedBlock;
}

function snippets(lang: (lang: string) => boolean): Snippet[] {
	const out: Snippet[] = [];
	for (const path of SNIPPET_DOCS) {
		// A fence indented under a list item is a snippet too.
		const text = read(path).replace(/^[ \t]+(?=`{3,}|~{3,})/gmu, "");
		for (const block of fencedBlocks(text)) {
			if (lang(block.info[0] ?? "")) out.push({ where: `${path}:${block.line}`, block });
		}
	}
	return out;
}

export const snippetChecks: Array<{ name: string; run: () => string[] | Promise<string[]> }> = [
	{
		name: "snippet imports",
		run: () => {
			const world = workspace();
			const problems: string[] = [];
			for (const { where, block } of snippets((lang) => CODE.has(lang))) {
				for (const found of importsOf(block.text)) {
					const problem = importProblem(found, world);
					if (problem) problems.push(`${where}: ${problem}`);
				}
			}
			return problems;
		},
	},
	{
		name: "plugin options",
		run: () => {
			const schema = optionSchema();
			const problems: string[] = [];
			for (const path of SNIPPET_DOCS) {
				for (const option of optionPathsIn(read(path))) {
					const problem = optionProblem(option, schema);
					if (problem) problems.push(`${path}: ${problem}`);
				}
			}
			return problems;
		},
	},
	{
		name: "script tag",
		run: () => {
			const exported = sourceExports(join(ROOT, "packages/browser/src/script.ts"));
			// The beacon's tag (src/beacon-tag.ts) sets `window.plovent` to `{ capture }` alone.
			const beacon = new Set(["capture"]);
			const problems: string[] = [];
			for (const { where, block } of snippets((lang) => lang === "html")) {
				const ofBeacon = /beacon\.js|\/v\.js\b/u.test(block.text);
				for (const match of block.text.matchAll(/(?<![\w./-])plovent\s*\.\s*(\w+)\s*\(/gu)) {
					const name = match[1] as string;
					if (ofBeacon ? !beacon.has(name) : !exported.has(name)) {
						problems.push(
							`${where}: \`plovent.${name}\` is not in the ${ofBeacon ? "beacon's" : "browser script's"} exports`,
						);
					}
				}
			}
			return problems;
		},
	},
	{
		name: "examples",
		run: () => {
			const problems: string[] = [];
			for (const { where, block } of snippets((lang) => CODE.has(lang))) {
				const file = snippetFile(block);
				if (!file) continue;
				const example = exampleFor(file);
				if (!existsSync(join(ROOT, example))) continue;
				for (const problem of exampleProblems(importsOf(block.text), importsOf(read(example)))) {
					problems.push(`${where}: ${problem} (${example})`);
				}
			}
			return problems;
		},
	},
];
