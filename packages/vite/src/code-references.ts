/**
 * The build's code references (API.md §5.54, the internal plan's B8):
 * every flag key the site's own source reads where it reads one, with its
 * file and line, as `plovent/code-references.json`, uploaded with each
 * production build (`POST /v0/code_references`). The deployment keeps the
 * last 20, so a flag one build read and the next does not is seen gone: the
 * deploy that graduated it is out.
 *
 * Read, as the `literal-flag-key` lint reads them (`lint.ts`), from each
 * module's own source as the build transforms it: `useVariant(key)`,
 * `getVariant(ctx, key)`, `<Experiment flag={key}>`, `plovent.variant(key)`
 * (`Astro.locals.plovent.variant`), and each `defineSlot({ key })`, whose key
 * is its slot's. A key that is not a literal cannot be named: the lint
 * refuses it, and the build says where. An `.astro` file is read by its
 * text, its frontmatter and template alike. A read through an alias
 * (`import { useVariant as useFlag }`) or a namespace (`flags.useVariant`)
 * is read as the name it imports.
 *
 * Each manifest names its site and its environment, and how many reads it
 * could not name (`unresolved`: a key not a literal, a module that would not
 * parse or could not be read, a Vue, Svelte or MDX module that reads one,
 * which this does not parse): the deployment counts a production build's
 * alone, each site's against its own, and judges no flag extinct while a
 * site's latest could not name every read.
 */

import { readFileSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { call, type Deployment, DeploymentError } from "./api.ts";

/** How the source reads a flag: the deployment's `REFERENCE_KINDS`. */
export type ReferenceKind = "useVariant" | "getVariant" | "Experiment" | "variant" | "defineSlot";

/** A place the source reads a flag; `key` null where it is not a literal, or the module would not parse. */
export interface FoundReference {
	key: string | null;
	kind: ReferenceKind;
	line: number;
	/** The module would not parse, though its text names a read: none of its reads is known. */
	unparsed?: true;
}

/** A reference as the manifest holds it. */
export interface CodeReference {
	key: string;
	kind: ReferenceKind;
	/** The module, from the Vite root, with `/`. */
	file: string;
	line: number;
}

/** `plovent/code-references.json`. */
export interface CodeManifest {
	format: 1;
	build_id: string;
	release: { name: string; version: string; commit?: string } | null;
	/** The site the build is of: its builds are compared with each other alone. */
	site: string;
	/** `production` alone counts toward a graduation (`environmentOf`). */
	environment: string;
	/** Whether every read was named: `unresolved` is 0. */
	complete: boolean;
	/** Reads the build could not name. */
	unresolved: number;
	references: CodeReference[];
}

/** Modules whose source may read a flag. */
export const REFERENCE_SOURCE = /\.(?:[cm]?[jt]sx?|astro)$/u;

/** Words one of the reads has: a module with none is not parsed. */
const MAY_READ = /useVariant|getVariant|Experiment|\.variant\s*\(|defineSlot/u;

/** Modules Vite compiles that this does not parse: one whose text reads a flag is a read unnamed. */
export const UNSCANNED_SOURCE = /\.(?:vue|svelte|mdx)$/u;

/** A read in a module this does not parse, by its text: a call or an element, not a word in prose. */
export const READS_BY_TEXT =
	/\b(?:useVariant|getVariant|defineSlot)\s*\(|<Experiment\b|\bplovent\s*\.\s*variant\s*\(/u;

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

/** The name a callee or a JSX element is called by: its identifier, or a member's property. */
function nameOf(node: unknown): string | undefined {
	if (!isNode(node)) return undefined;
	if (node.type === "Identifier" || node.type === "JSXIdentifier")
		return typeof node.name === "string" ? node.name : undefined;
	if (node.type === "MemberExpression" || node.type === "JSXMemberExpression")
		return nameOf(node.property);
	return undefined;
}

/** A string literal's value, or a template's with nothing in it; null for anything else. */
function literalOf(node: unknown): string | null {
	if (!isNode(node)) return null;
	if (node.type === "Literal" || node.type === "StringLiteral")
		return typeof node.value === "string" ? node.value : null;
	if (node.type === "TemplateLiteral") {
		const quasis = node.quasis as Array<{ value?: { cooked?: string } }> | undefined;
		if (Array.isArray(node.expressions) && node.expressions.length === 0 && quasis?.length === 1)
			return quasis[0]?.value?.cooked ?? null;
		return null;
	}
	if (node.type === "JSXExpressionContainer") return literalOf(node.expression);
	return null;
}

/** The names a module reads flags by: its own, and those it imports under another name. */
const READ_NAMES = new Set(["useVariant", "getVariant", "defineSlot", "Experiment"]);

/** A module's imports of the reads under other names (`as`), and its namespace imports. */
interface Imports {
	aliases: Map<string, string>;
	namespaces: Set<string>;
}

function importsOf(program: unknown): Imports {
	const aliases = new Map<string, string>();
	const namespaces = new Set<string>();
	const body = isNode(program) && Array.isArray(program.body) ? (program.body as unknown[]) : [];
	for (const statement of body) {
		if (!isNode(statement) || statement.type !== "ImportDeclaration") continue;
		for (const specifier of (statement.specifiers as unknown[]) ?? []) {
			if (!isNode(specifier)) continue;
			const local = nameOf(specifier.local);
			if (!local) continue;
			if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(local);
			else if (specifier.type === "ImportSpecifier") {
				const imported = nameOf(specifier.imported) ?? literalOf(specifier.imported);
				if (imported && READ_NAMES.has(imported) && imported !== local)
					aliases.set(local, imported);
			}
		}
	}
	return { aliases, namespaces };
}

/** Which argument of a call is a flag's key, and how it reads it: as the lint reads them. */
function keyArgument(
	call: Node,
	imports: Imports,
): { at: number; kind: ReferenceKind } | undefined {
	const callee = call.callee as Node | undefined;
	const read = (name: string | undefined) => {
		if (name === "useVariant") return { at: 0, kind: "useVariant" as const };
		if (name === "getVariant") return { at: 1, kind: "getVariant" as const };
		if (name === "defineSlot") return { at: 0, kind: "defineSlot" as const };
		return undefined;
	};
	if (callee?.type === "Identifier") {
		const name = nameOf(callee);
		return read(name === undefined ? undefined : (imports.aliases.get(name) ?? name));
	}
	if (callee?.type === "MemberExpression") {
		const name = nameOf(callee.property);
		if (name === "variant" && nameOf(callee.object) === "plovent")
			return { at: 0, kind: "variant" };
		if (name === "defineSlot") return { at: 0, kind: "defineSlot" };
		// `flags.useVariant(…)` through `import * as flags`.
		const object = nameOf(callee.object);
		if (object !== undefined && imports.namespaces.has(object)) return read(name);
	}
	return undefined;
}

/** A `defineSlot` call's literal `key`; undefined where its argument is no object with a `key`. */
function slotKey(argument: unknown): { key: string | null; node: Node } | undefined {
	if (!isNode(argument) || argument.type !== "ObjectExpression") return undefined;
	for (const property of (argument.properties as unknown[]) ?? []) {
		if (!isNode(property) || property.type !== "Property") continue;
		const name = property.key as { name?: string; value?: unknown };
		if ((name.name ?? name.value) !== "key") continue;
		return { key: literalOf(property.value), node: property.value as Node };
	}
	return undefined;
}

const lineAt = (code: string, at: number) => code.slice(0, at).split("\n").length;

/** The reads of a JavaScript or TypeScript module's source, each at its key's line. */
async function scanScript(code: string, file: string): Promise<FoundReference[]> {
	const { parseSync } = await import("vite");
	let program: unknown;
	// A module that will not parse names none of its reads: one, unnamed, where its text has any.
	const unparsed: FoundReference[] = READS_BY_TEXT.test(code)
		? [{ key: null, kind: "useVariant", line: 1, unparsed: true }]
		: [];
	try {
		const parsed = parseSync(file, code, { lang: langOf(file), sourceType: "module" });
		if (parsed.errors.length > 0) return unparsed;
		program = parsed.program;
	} catch {
		return unparsed;
	}
	const imports = importsOf(program);
	const isExperiment = (name: string | undefined) =>
		name !== undefined && (imports.aliases.get(name) ?? name) === "Experiment";
	const found: FoundReference[] = [];
	for (const node of walk(program)) {
		if (node.type === "CallExpression") {
			const read = keyArgument(node, imports);
			if (!read) continue;
			const argument = (node.arguments as unknown[] | undefined)?.[read.at];
			if (read.kind === "defineSlot") {
				const slot = slotKey(argument);
				if (slot)
					found.push({ key: slot.key, kind: "defineSlot", line: lineAt(code, slot.node.start) });
				continue;
			}
			const at = isNode(argument) ? argument.start : node.start;
			found.push({ key: literalOf(argument), kind: read.kind, line: lineAt(code, at) });
		} else if (node.type === "JSXOpeningElement" && isExperiment(nameOf(node.name))) {
			const attributes = (node.attributes as Node[] | undefined) ?? [];
			const flag = attributes.find(
				(attribute) => attribute.type === "JSXAttribute" && nameOf(attribute.name) === "flag",
			);
			if (flag) {
				found.push({
					key: literalOf(flag.value),
					kind: "Experiment",
					line: lineAt(code, flag.start),
				});
			} else if (attributes.some((attribute) => attribute.type === "JSXSpreadAttribute")) {
				found.push({ key: null, kind: "Experiment", line: lineAt(code, node.start) });
			}
		}
	}
	return found;
}

/** A quoted key: double, single, or a backtick with nothing in it to fill. */
const QUOTED = String.raw`(?:"([^"\\\n]*)"|'([^'\\\n]*)'|\x60([^\x60\\$\n]*)\x60)`;
/** `plovent.variant(…)` in an `.astro` file's text, frontmatter or template. */
const ASTRO_VARIANT = new RegExp(String.raw`\bplovent\s*\.\s*variant\s*\(\s*(${QUOTED})?`, "gu");
/** `<Experiment … flag=…>` in an `.astro` file's template. */
const ASTRO_EXPERIMENT = new RegExp(
	String.raw`<Experiment\b[^>]*?\bflag\s*=\s*(?:${QUOTED}|\{\s*${QUOTED}\s*\}|(\{))`,
	"gsu",
);

/** The reads of an `.astro` file, by its text. */
function scanAstro(code: string): FoundReference[] {
	const found: FoundReference[] = [];
	for (const match of code.matchAll(ASTRO_VARIANT)) {
		const key = match[2] ?? match[3] ?? match[4] ?? null;
		found.push({ key, kind: "variant", line: lineAt(code, match.index) });
	}
	for (const match of code.matchAll(ASTRO_EXPERIMENT)) {
		const key = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? null;
		const at = match.index + match[0].search(/\bflag\s*=/u);
		found.push({ key, kind: "Experiment", line: lineAt(code, at) });
	}
	return found.sort((a, b) => a.line - b.line);
}

/** Every place a module's source reads a flag, or declares a slot. */
export async function scanReferences(code: string, file: string): Promise<FoundReference[]> {
	if (!MAY_READ.test(code)) return [];
	return file.endsWith(".astro") ? scanAstro(code) : scanScript(code, file);
}

/** A module's path from the Vite root, with `/`: `../` where it is outside it, as a workspace package is. */
export const fromRoot = (root: string, file: string) => relative(root, file).split(sep).join("/");

/** The manifest of a build's references, by module: sorted by file and line, so the same source makes the same manifest. */
export function buildManifest(input: {
	root: string;
	buildId: string;
	release: CodeManifest["release"];
	site: string;
	environment: string;
	found: ReadonlyMap<string, readonly FoundReference[]>;
	/** Modules that may read a flag and were not read: a Vue, Svelte or MDX one whose text reads one. */
	unscanned?: readonly string[];
}): { manifest: CodeManifest; problems: string[] } {
	const references: CodeReference[] = [];
	const problems: string[] = [];
	let unresolved = 0;
	for (const [file, found] of input.found) {
		const path = fromRoot(input.root, file);
		for (const one of found) {
			if (one.key === null) {
				unresolved++;
				problems.push(
					one.unparsed
						? `Plovent: ${path} would not parse, so the code-reference manifest cannot name the flags it reads: no flag is seen gone while it cannot.`
						: `Plovent: ${path}:${one.line} reads a flag (${one.kind}) by a key that is not a string literal, so the code-reference manifest cannot name it, and no flag is seen gone while it cannot: write the key as a literal (the \`literal-flag-key\` lint finds each).`,
				);
				continue;
			}
			references.push({ key: one.key, kind: one.kind, file: path, line: one.line });
		}
	}
	for (const file of input.unscanned ?? []) {
		unresolved++;
		problems.push(
			`Plovent: ${fromRoot(input.root, file)} reads a flag, and a Vue, Svelte or MDX module is not read for the code-reference manifest: no flag is seen gone while it is not. Read flags in a .ts, .tsx, .js, .jsx or .astro module.`,
		);
	}
	references.sort(
		(a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.key.localeCompare(b.key),
	);
	return {
		manifest: {
			format: 1,
			build_id: input.buildId,
			release: input.release,
			site: input.site,
			environment: input.environment,
			complete: unresolved === 0,
			unresolved,
			references,
		},
		problems,
	};
}

type Env = Record<string, string | undefined>;

/** What a build is told of its code references (`codeReferences` in the plugin's options). */
export interface CodeReferencesOptions {
	/** The site the build is of. Default: `PLOVENT_SITE`, else the Vite root's package name, else the release's, else the root's folder. */
	site?: string;
	/**
	 * The build's environment: `production` alone counts toward a graduation.
	 * Default: `PLOVENT_ENVIRONMENT`, else as the CI says (`environmentOf`).
	 */
	environment?: string;
	/** The branches whose builds in CI are production. Default: `main` and `master`. */
	productionBranches?: string[];
}

const set = (value: string | undefined) =>
	value !== undefined && value.trim() !== "" && value !== "0" && value.toLowerCase() !== "false";

/**
 * A build's environment, as its CI says: told (`environment`,
 * `PLOVENT_ENVIRONMENT`), else Storybook's build `storybook`; Vercel's
 * `VERCEL_ENV`; Netlify's `CONTEXT` (`production`, else `preview`); GitLab's
 * branch against its default; a pull request's build on GitHub `preview`;
 * and in any other CI, the branch built (`GITHUB_REF_NAME`,
 * `WORKERS_CI_BRANCH`, `CF_PAGES_BRANCH`, else git's) is `production` where
 * it is one of `productionBranches`, else `preview`. Outside CI,
 * `development`: a build on someone's machine is no deploy.
 */
export function environmentOf(
	env: Env,
	options: CodeReferencesOptions = {},
	gitBranch?: string,
): string {
	const told = options.environment ?? env.PLOVENT_ENVIRONMENT;
	if (told !== undefined && told.trim() !== "") return told.trim();
	if (set(env.STORYBOOK)) return "storybook";
	if (env.VERCEL_ENV) return env.VERCEL_ENV;
	if (set(env.NETLIFY) && env.CONTEXT)
		return env.CONTEXT === "production" ? "production" : "preview";
	if (set(env.GITLAB_CI)) {
		if (env.CI_PIPELINE_SOURCE === "merge_request_event") return "preview";
		if (env.CI_COMMIT_BRANCH && env.CI_DEFAULT_BRANCH)
			return env.CI_COMMIT_BRANCH === env.CI_DEFAULT_BRANCH ? "production" : "preview";
	}
	if (set(env.GITHUB_ACTIONS) && env.GITHUB_EVENT_NAME?.startsWith("pull_request"))
		return "preview";
	const inCi =
		set(env.CI) ||
		set(env.GITHUB_ACTIONS) ||
		set(env.WORKERS_CI) ||
		set(env.CF_PAGES) ||
		set(env.GITLAB_CI);
	if (!inCi) return "development";
	const branch =
		(set(env.GITHUB_ACTIONS) ? env.GITHUB_REF_NAME : undefined) ??
		env.WORKERS_CI_BRANCH ??
		env.CF_PAGES_BRANCH ??
		env.CI_COMMIT_BRANCH ??
		gitBranch;
	const production = options.productionBranches ?? ["main", "master"];
	return branch !== undefined && production.includes(branch) ? "production" : "preview";
}

/** The site a build is of: told, else the Vite root's package name, else the release's, else the root's folder. */
export function siteOf(
	root: string,
	env: Env,
	options: CodeReferencesOptions = {},
	releaseName?: string,
): string {
	const told = options.site ?? env.PLOVENT_SITE;
	if (told !== undefined && told.trim() !== "") return told.trim();
	try {
		const name = (
			JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown }
		).name;
		if (typeof name === "string" && name.trim() !== "") return name.trim();
	} catch {
		// No package.json at the root, or none readable: the release's name, else the folder's.
	}
	return releaseName ?? basename(root);
}

/** Where the manifest is written: beside the slot catalogue. */
export const REFERENCES_FILE = "plovent/code-references.json";

/** The deployment's answer to a manifest: what it kept, and the flags its site's latest production build read that this one does not. */
export interface ReferencesAccepted {
	/** Kept as its site's latest: a production build's alone. */
	kept: boolean;
	references: number;
	flags: number;
	extinct: string[];
}

/**
 * The build's manifest to the deployment (`POST /v0/code_references`,
 * `release:write`, as the slot catalogue's: a build's, never an agent's), kept as the latest.
 */
export async function uploadCodeReferences(
	deployment: Deployment,
	manifest: CodeManifest,
): Promise<ReferencesAccepted> {
	const path = "/v0/code_references";
	const answer = await call(deployment, "POST", path, manifest);
	if (answer.status === 200 || answer.status === 201) {
		const kept = answer.json.manifest as { references?: unknown; flags?: unknown } | undefined;
		return {
			kept: answer.json.kept !== false,
			references:
				typeof kept?.references === "number" ? kept.references : manifest.references.length,
			flags: typeof kept?.flags === "number" ? kept.flags : 0,
			extinct: Array.isArray(answer.json.extinct)
				? answer.json.extinct.filter((key): key is string => typeof key === "string")
				: [],
		};
	}
	const code = typeof answer.json.code === "string" ? answer.json.code : undefined;
	const detail = typeof answer.json.detail === "string" ? `: ${answer.json.detail}` : "";
	const hint =
		answer.status === 401
			? " (is the token right, and still valid?)"
			: answer.status === 403
				? " (does the token hold release:write, the `build` template's, for this project?)"
				: "";
	throw new DeploymentError(
		`POST ${path} answered ${answer.status}${code ? ` ${code}` : ""}${detail}${hint}`,
		answer.status,
		code,
	);
}
