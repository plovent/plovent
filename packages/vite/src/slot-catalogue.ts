/**
 * The build's slot catalogue (Generative Slots, the internal plan's
 * B1): every `defineSlot` of the site's own modules, with its JSON Schema,
 * the schema's hash, its locked props, whether it migrates older variants,
 * where it is written, and the routes that render it, as `plovent/slots.json`
 * in the server's build output. The deployment checks slot variants against
 * the catalogue it was last sent, and refuses one that would leave live
 * variants a schema they no longer fit.
 *
 * - **Found** by reading each module's source as the build transforms it:
 *   a call to `defineSlot` whose first argument is an object with a string
 *   literal `key`. An `.astro` file's frontmatter is not read: a slot is
 *   defined in a module of its own.
 * - **Schemas** are read by loading those modules once the build is done,
 *   with Vite's module runner (`runnerImport`), in Node, the site's own
 *   aliases kept and nothing else of its configuration: a module that only
 *   loads under the site's plugins is left out, with a warning, and its
 *   slots with it.
 * - **Routes**, best effort, from each environment's module graph: the
 *   modules importing a slot's, followed up to a TanStack Start route
 *   (a module calling `createFileRoute("<path>")`, or `createRootRoute`,
 *   which is every route: `*`) or an Astro page (`src/pages/…`, its path
 *   from its name). A slot reached only through a module the graph does not
 *   name (a dynamic import of a variable, a glob) has no route.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { hashOf, jsonSchemaOf, SLOT_COLLECTOR, type SlotDefinition } from "./slots.ts";

/** A `defineSlot` call found in a module's source. */
export interface FoundSlot {
	key: string;
	/** The module, absolute. */
	file: string;
	/** Its line, from 1. */
	line: number;
}

/** A slot as the catalogue holds it. */
export interface CatalogueSlot {
	key: string;
	version: number;
	schema: Record<string, unknown>;
	schema_hash: string;
	locked: string[];
	migrate: boolean;
	/** Its image's options, where it holds the page's largest paint (`lcp`, B5). */
	lcp?: { widths?: readonly number[] | undefined; sizes?: string | undefined };
	/** The module, from the Vite root, with `/`. */
	file: string;
	line: number;
	routes: string[];
}

/** `plovent/slots.json`. */
export interface SlotCatalogue {
	format: 1;
	build_id: string;
	release: { name: string; version: string; commit?: string } | null;
	slots: CatalogueSlot[];
	/** Each route's slots, by route: `*` is every route (a root layout's). */
	routes: Record<string, string[]>;
}

/** Modules whose source may define a slot. */
export const SLOT_SOURCE = /\.(?:[cm]?[jt]sx?)$/u;

const langOf = (file: string): "js" | "jsx" | "ts" | "tsx" =>
	/\.[cm]?tsx$/u.test(file)
		? "tsx"
		: /\.[cm]?ts$/u.test(file)
			? "ts"
			: /\.[cm]?jsx$/u.test(file)
				? "jsx"
				: "js";

interface Node {
	type: string;
	start: number;
	[field: string]: unknown;
}

const isNode = (value: unknown): value is Node =>
	typeof value === "object" &&
	value !== null &&
	typeof (value as { type?: unknown }).type === "string";

/** Every node of an AST, depth first. */
function* walk(node: unknown): Generator<Node> {
	if (Array.isArray(node)) {
		for (const item of node) yield* walk(item);
		return;
	}
	if (!isNode(node)) return;
	yield node;
	for (const [field, value] of Object.entries(node)) {
		if (field === "type" || typeof value !== "object" || value === null) continue;
		yield* walk(value);
	}
}

const calleeName = (callee: unknown): string | undefined => {
	if (!isNode(callee)) return undefined;
	if (callee.type === "Identifier") return callee.name as string;
	if (callee.type === "MemberExpression" && isNode(callee.property))
		return (callee.property as { name?: string }).name;
	return undefined;
};

/** A literal string key's value, `key: "hero"` or `"key": "hero"`. */
function literalKey(object: Node): string | null | undefined {
	for (const property of (object.properties as unknown[]) ?? []) {
		if (!isNode(property) || property.type !== "Property") continue;
		const name = property.key as { name?: string; value?: unknown };
		if ((name.name ?? name.value) !== "key") continue;
		const value = property.value as { type?: string; value?: unknown; quasis?: unknown[] };
		if (value.type === "Literal" && typeof value.value === "string") return value.value;
		return null;
	}
	return undefined;
}

/**
 * The `defineSlot` calls of a module's source: each with a literal `key`.
 * One whose key is not a string literal is `key: null`, which the build
 * refuses, as the catalogue could not name it.
 */
export async function scanSlots(
	code: string,
	file: string,
): Promise<Array<{ key: string | null; line: number }>> {
	if (!code.includes("defineSlot")) return [];
	const { parseSync } = await import("vite");
	let program: unknown;
	try {
		const parsed = parseSync(file, code, { lang: langOf(file), sourceType: "module" });
		if (parsed.errors.length > 0) return [];
		program = parsed.program;
	} catch {
		return [];
	}
	const found: Array<{ key: string | null; line: number }> = [];
	for (const node of walk(program)) {
		if (node.type !== "CallExpression" || calleeName(node.callee) !== "defineSlot") continue;
		const [first] = (node.arguments as unknown[]) ?? [];
		if (!isNode(first) || first.type !== "ObjectExpression") continue;
		const key = literalKey(first);
		if (key === undefined) continue;
		found.push({ key, line: code.slice(0, node.start).split("\n").length });
	}
	return found;
}

/** A module's id as a file: its query and Vite's `\0` and `/@fs` left off. */
export const fileOf = (id: string): string =>
	id
		.replace(/^\0/u, "")
		.replace(/\?.*$/su, "")
		.replace(/^\/@fs(?=\/)/u, "");

const sources = new Map<string, string | null>();

function sourceOf(file: string): string | null {
	if (!sources.has(file)) {
		try {
			sources.set(file, readFileSync(file, "utf8"));
		} catch {
			sources.set(file, null);
		}
	}
	return sources.get(file) ?? null;
}

/** An Astro page's route, from its path under `src/pages`: `index` is `/`, `[slug]` kept. */
export function astroRoute(path: string): string {
	const parts = path
		.replace(/\.[^./]+$/u, "")
		.split("/")
		.filter((part) => part !== "");
	if (parts.at(-1) === "index") parts.pop();
	return `/${parts.join("/")}`;
}

/**
 * A TanStack Start route's id, from its file name, where it names none, as
 * its router writes it: `posts.$id` and `posts/$id` are `/posts/$id`, an
 * index route ends in `/` (`index` is `/`, `posts.index` is `/posts/`), a
 * directory's `route` is the directory's (`/posts`), and a pathless
 * layout's `_auth`, a group's `(app)` and an un-nested `posts_` are kept,
 * which `@plovent/worker` reads as the paths they are.
 */
function fileRoute(path: string): string {
	const parts = path
		.replace(/\.[^./]+$/u, "")
		.replace(/\.lazy$/u, "")
		.split(/[/.]/u)
		.filter((part) => part !== "");
	if (parts.at(-1) === "route") parts.pop();
	if (parts.at(-1) === "index") {
		parts.pop();
		return parts.length === 0 ? "/" : `/${parts.join("/")}/`;
	}
	return `/${parts.join("/")}`;
}

/**
 * The route a module is, where it is one: an Astro page's, a TanStack Start
 * route's (`createFileRoute`'s path), or `*` for a root route, every
 * route's. Undefined for any other module.
 */
export function routeOf(file: string, root: string): string | undefined {
	const path = relative(root, file).split(sep).join("/");
	const pages = /^src\/pages\/(.+)$/u.exec(path);
	if (pages && /\.(?:astro|md|mdx|html|[jt]sx?)$/u.test(path))
		return astroRoute(pages[1] as string);
	if (!SLOT_SOURCE.test(path)) return undefined;
	const code = sourceOf(file);
	if (code === null) return undefined;
	if (/\bcreateRootRoute(?:WithContext\s*<[^>]*>\s*\(\s*\))?\s*\(/u.test(code)) return "*";
	const named = /\bcreate(?:Lazy)?FileRoute\s*\(\s*(["'`])([^"'`]*)\1/u.exec(code);
	if (named) return named[2] as string;
	if (/\bcreate(?:Lazy)?FileRoute\s*\(/u.test(code)) {
		const routes = /^src\/routes\/(.+)$/u.exec(path);
		return routes ? fileRoute(routes[1] as string) : undefined;
	}
	return undefined;
}

/** What a build's module graph says of a module: what imports it. */
export interface ModuleGraph {
	getModuleIds(): IterableIterator<string>;
	getModuleInfo(
		id: string,
	): { importers: readonly string[]; dynamicImporters: readonly string[] } | null;
}

/**
 * The routes that render each module of `files`, from a build's module
 * graph: its importers, followed up to the routes they are (`routeOf`).
 */
export function routesFrom(
	graph: ModuleGraph,
	files: ReadonlySet<string>,
	root: string,
): Map<string, Set<string>> {
	const byFile = new Map<string, string[]>();
	for (const id of graph.getModuleIds()) {
		const file = fileOf(id);
		if (!byFile.has(file)) byFile.set(file, []);
		byFile.get(file)?.push(id);
	}
	const routes = new Map<string, Set<string>>();
	for (const start of files) {
		const found = new Set<string>();
		const seen = new Set<string>();
		const queue = [...(byFile.get(start) ?? [])];
		while (queue.length > 0) {
			const id = queue.shift() as string;
			if (seen.has(id)) continue;
			seen.add(id);
			const file = fileOf(id);
			const route = file === start ? undefined : routeOf(file, root);
			if (route !== undefined) {
				found.add(route);
				continue;
			}
			// A slot defined in the route's own module renders on it.
			if (file === start) {
				const own = routeOf(file, root);
				if (own !== undefined) found.add(own);
			}
			const info = graph.getModuleInfo(id);
			if (info) queue.push(...info.importers, ...info.dynamicImporters);
		}
		routes.set(start, found);
	}
	return routes;
}

/**
 * Every route a build's module graph holds (`routeOf`), the root's `*`
 * left out: the route tree a layout's pages are read from
 * (`exactRoutes`).
 */
export function routeTree(graph: Pick<ModuleGraph, "getModuleIds">, root: string): Set<string> {
	const tree = new Set<string>();
	const seen = new Set<string>();
	for (const id of graph.getModuleIds()) {
		const file = fileOf(id);
		if (seen.has(file)) continue;
		seen.add(file);
		// The site's own modules: a route is never a dependency's.
		const path = relative(root, file);
		if (path.startsWith("..") || isAbsolute(path) || path.split(sep).includes("node_modules"))
			continue;
		const route = routeOf(file, root);
		if (route !== undefined && route !== "*") tree.add(route);
	}
	return tree;
}

/** What loading the site's modules gave: the definitions, and what could not be loaded. */
export interface Loaded {
	definitions: SlotDefinition[];
	failed: Array<{ file: string; error: string }>;
}

/**
 * The slots the site's modules define, loaded in Node by Vite's module
 * runner: each module once, the site's aliases kept. `defineSlot` adds each
 * definition it makes to the collector this sets (`SLOT_COLLECTOR`), which
 * the runner's copy of this package finds too.
 */
export async function loadSlots(
	files: readonly string[],
	root: string,
	alias: unknown,
): Promise<Loaded> {
	const { runnerImport } = await import("vite");
	const holder = globalThis as Record<symbol, unknown>;
	const before = holder[SLOT_COLLECTOR];
	const definitions: SlotDefinition[] = [];
	const failed: Loaded["failed"] = [];
	try {
		for (const file of files) {
			const collected: SlotDefinition[] = [];
			holder[SLOT_COLLECTOR] = collected;
			try {
				await runnerImport(file, {
					root,
					logLevel: "silent",
					clearScreen: false,
					resolve: { alias: alias as never },
					oxc: { jsx: { runtime: "automatic" } },
					server: { preTransformRequests: false, watch: null },
				} as never);
				definitions.push(...collected);
			} catch (error) {
				failed.push({ file, error: (error as Error).message.split("\n")[0] ?? String(error) });
			}
		}
	} finally {
		if (before === undefined) delete holder[SLOT_COLLECTOR];
		else holder[SLOT_COLLECTOR] = before;
	}
	return { definitions, failed };
}

/** The catalogue's parts: what was found, loaded and routed. */
export interface CatalogueInput {
	root: string;
	buildId: string;
	release: SlotCatalogue["release"];
	found: readonly FoundSlot[];
	definitions: readonly SlotDefinition[];
	routes: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The catalogue, and what the build is told of: slots left out, and the errors that fail it. */
export function buildCatalogue(input: CatalogueInput): {
	catalogue: SlotCatalogue;
	warnings: string[];
	errors: string[];
} {
	const warnings: string[] = [];
	const errors: string[] = [];
	const where = (slot: FoundSlot) =>
		`${relative(input.root, slot.file).split(sep).join("/")}:${slot.line}`;
	const byKey = new Map<string, FoundSlot[]>();
	for (const slot of input.found) {
		const list = byKey.get(slot.key) ?? [];
		if (!list.some((one) => one.file === slot.file && one.line === slot.line)) list.push(slot);
		byKey.set(slot.key, list);
	}
	const slots: CatalogueSlot[] = [];
	for (const [key, found] of [...byKey].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
		if (found.length > 1) {
			errors.push(
				`Plovent: two slots have the key ${JSON.stringify(key)} (${found.map(where).join(", ")}): each slot's key is its own.`,
			);
			continue;
		}
		const [at] = found as [FoundSlot];
		const definition = input.definitions.find((one) => one.key === key);
		if (!definition) {
			warnings.push(
				`Plovent: the slot ${JSON.stringify(key)} (${where(at)}) could not be read, so it is left out of the catalogue.`,
			);
			continue;
		}
		let schema: Record<string, unknown>;
		try {
			schema = jsonSchemaOf(definition);
		} catch (error) {
			warnings.push(
				`Plovent: the slot ${JSON.stringify(key)} (${where(at)}) exports no JSON Schema (${(error as Error).message}), so it is left out of the catalogue: use Zod 4.2 or later, Valibot through toStandardJsonSchema(), or ArkType 2.1.28 or later.`,
			);
			continue;
		}
		slots.push({
			key,
			version: definition.version,
			schema,
			schema_hash: hashOf(schema),
			locked: [...definition.locked].sort(),
			migrate: typeof definition.migrate === "function",
			...(definition.lcp ? { lcp: { ...definition.lcp } } : {}),
			file: relative(input.root, at.file).split(sep).join("/"),
			line: at.line,
			routes: [...(input.routes.get(at.file) ?? [])].sort(),
		});
	}
	const routes: Record<string, string[]> = {};
	for (const slot of slots) {
		for (const route of slot.routes) (routes[route] ??= []).push(slot.key);
	}
	const sortedRoutes = Object.fromEntries(
		Object.keys(routes)
			.sort()
			.map((route) => [route, (routes[route] as string[]).sort()]),
	);
	return {
		catalogue: {
			format: 1,
			build_id: input.buildId,
			release: input.release,
			slots,
			routes: sortedRoutes,
		},
		warnings,
		errors,
	};
}

/** Where the catalogue is written: `plovent/slots.json` under the server's output, never the client's. */
export const catalogueFile = (dir: string): string => resolve(dir, "plovent", "slots.json");
