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
 * text, its frontmatter and template alike.
 */

import { call, type Deployment, DeploymentError } from "./api.ts";

/** How the source reads a flag: the deployment's `REFERENCE_KINDS`. */
export type ReferenceKind = "useVariant" | "getVariant" | "Experiment" | "variant" | "defineSlot";

/** A place the source reads a flag; `key` null where it is not a literal. */
export interface FoundReference {
	key: string | null;
	kind: ReferenceKind;
	line: number;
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
	references: CodeReference[];
}

/** Modules whose source may read a flag. */
export const REFERENCE_SOURCE = /\.(?:[cm]?[jt]sx?|astro)$/u;

/** Words one of the reads has: a module with none is not parsed. */
const MAY_READ = /useVariant|getVariant|Experiment|\.variant\s*\(|defineSlot/u;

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

/** Which argument of a call is a flag's key, and how it reads it: as the lint reads them. */
function keyArgument(call: Node): { at: number; kind: ReferenceKind } | undefined {
	const callee = call.callee as Node | undefined;
	if (callee?.type === "Identifier") {
		if (callee.name === "useVariant") return { at: 0, kind: "useVariant" };
		if (callee.name === "getVariant") return { at: 1, kind: "getVariant" };
		if (callee.name === "defineSlot") return { at: 0, kind: "defineSlot" };
		return undefined;
	}
	if (callee?.type === "MemberExpression") {
		const name = nameOf(callee.property);
		if (name === "variant" && nameOf(callee.object) === "plovent")
			return { at: 0, kind: "variant" };
		if (name === "defineSlot") return { at: 0, kind: "defineSlot" };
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
	try {
		const parsed = parseSync(file, code, { lang: langOf(file), sourceType: "module" });
		if (parsed.errors.length > 0) return [];
		program = parsed.program;
	} catch {
		return [];
	}
	const found: FoundReference[] = [];
	for (const node of walk(program)) {
		if (node.type === "CallExpression") {
			const read = keyArgument(node);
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
		} else if (node.type === "JSXOpeningElement" && nameOf(node.name) === "Experiment") {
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

/** The manifest of a build's references, by module: sorted by file and line, so the same source makes the same manifest. */
export function buildManifest(input: {
	root: string;
	buildId: string;
	release: CodeManifest["release"];
	found: ReadonlyMap<string, readonly FoundReference[]>;
}): { manifest: CodeManifest; problems: string[] } {
	const references: CodeReference[] = [];
	const problems: string[] = [];
	for (const [file, found] of input.found) {
		const relative = file.startsWith(`${input.root}/`) ? file.slice(input.root.length + 1) : file;
		for (const one of found) {
			if (one.key === null) {
				problems.push(
					`Plovent: ${relative}:${one.line} reads a flag (${one.kind}) by a key that is not a string literal, so the code-reference manifest cannot name it: write the key as a literal (the \`literal-flag-key\` lint finds each).`,
				);
				continue;
			}
			references.push({ key: one.key, kind: one.kind, file: relative, line: one.line });
		}
	}
	references.sort(
		(a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.key.localeCompare(b.key),
	);
	return {
		manifest: { format: 1, build_id: input.buildId, release: input.release, references },
		problems,
	};
}

/** Where the manifest is written: beside the slot catalogue. */
export const REFERENCES_FILE = "plovent/code-references.json";

/** The deployment's answer to a manifest: what it kept, and the flags the build before read that this one does not. */
export interface ReferencesAccepted {
	references: number;
	flags: number;
	extinct: string[];
}

/**
 * The build's manifest to the deployment (`POST /v0/code_references`,
 * `experiment:write`, as the slot catalogue's), kept as the latest.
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
				? " (does the token hold experiment:write, for this project?)"
				: "";
	throw new DeploymentError(
		`POST ${path} answered ${answer.status}${code ? ` ${code}` : ""}${detail}${hint}`,
		answer.status,
		code,
	);
}
