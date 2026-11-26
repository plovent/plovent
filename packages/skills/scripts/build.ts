/**
 * Builds Plovent's own skills into `src/catalog.generated.ts`: PostHog's
 * `hogli build:skills` (`products/posthog_ai/scripts/build_skills/` at
 * `019dfc5109`) reduced to what a deployment serves. Each directory of
 * `skills/` is a skill: its `SKILL.md` first, then every file under its
 * `references/` and `scripts/`, then any of the repository's own directories
 * it ships (`LINKED`), as far as git tracks them, text only, and no env
 * file (`.env`, `.dev.vars`) from anywhere. Its frontmatter is parsed as YAML
 * and held to the Agent Skills spec, and to the form Plovent writes a
 * project's in, so that every parser reads it alike; every file's digest and
 * size are taken over its exact bytes.
 *
 * `pnpm --filter @plovent/skills build` writes the module; `--check` says
 * whether it is current without writing. The catalog's test builds it again
 * and compares.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import type { ShippedFile, ShippedSkill } from "../src/catalog.ts";
import {
	allowedToolProblem,
	charCount,
	descriptionProblems,
	digestOf,
	filePathProblems,
	lineCount,
	markdownOutline,
	MAX_SKILL_BYTES,
	MAX_SKILL_RESOURCES,
	metadataProblem,
	renderFrontmatter,
	SKILL_MD,
	type SkillFrontmatter,
	skillNameProblem,
} from "../src/format.ts";

/** PostHog's `_FRONTMATTER_RE` (`build_skills/frontmatter.py`). */
const FRONTMATTER = /^---\s*\n([\s\S]*?)\n---\s*\n/;

/** PostHog's `_MAX_SKILL_DESCRIPTION_LENGTH`. */
const MAX_DESCRIPTION = 1024;

/** PostHog's `_ALLOWED_SUBDIRS`: what a skill ships besides its entry point. */
const ALLOWED_SUBDIRS = ["references", "scripts"];

/** PostHog's `_BINARY_CHECK_SIZE`: how much of a file is read for a NUL. */
const BINARY_CHECK_SIZE = 8192;

/** The fields the Agent Skills spec defines: a shipped skill's frontmatter holds these only. */
const SPEC_FIELDS = [
	"name",
	"description",
	"license",
	"compatibility",
	"metadata",
	"allowed-tools",
];

/** A file's type, by its extension, as `resources/read` reports it. */
const CONTENT_TYPES: Record<string, string> = {
	".md": "text/markdown",
	".sql": "application/sql",
	".json": "application/json",
	".yaml": "application/yaml",
	".yml": "application/yaml",
	".txt": "text/plain",
	".sh": "text/x-shellscript",
	".py": "text/x-python",
	".ts": "text/plain",
	".tsx": "text/plain",
	".js": "text/javascript",
	".mjs": "text/javascript",
};

export const contentTypeOf = (path: string): string =>
	CONTENT_TYPES[posix.extname(path).toLowerCase()] ?? "text/plain";

/** Python's `str()` of a YAML scalar, as PostHog's `parse_frontmatter` makes every value one. */
function pyStr(value: unknown): string {
	if (value === null || value === undefined) return "None";
	if (value === true) return "True";
	if (value === false) return "False";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "bigint") return String(value);
	return JSON.stringify(value) ?? "";
}

/**
 * PostHog's `parse_frontmatter`: the block's fields, each a string, and the
 * body after it; no block, none, and the whole text the body.
 */
export function parseFrontmatter(text: string): { metadata: Record<string, string>; body: string } {
	const match = FRONTMATTER.exec(text);
	if (!match) return { metadata: {}, body: text };
	const parsed: unknown = parseYaml(match[1] as string);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
		return { metadata: {}, body: text };
	return {
		metadata: Object.fromEntries(
			Object.entries(parsed as Record<string, unknown>).map(([key, value]) => [key, pyStr(value)]),
		),
		body: text.slice(match[0].length),
	};
}

/**
 * PostHog's `validate_frontmatter`, in its words: a block, of YAML, a
 * mapping, holding a `name` and a `description` of at most 1,024
 * characters. Its fields, as parsed.
 */
export function validateFrontmatter(text: string, label = "<unknown>"): Record<string, unknown> {
	const match = FRONTMATTER.exec(text);
	if (!match) throw new Error(`Missing YAML frontmatter in ${label}`);
	let parsed: unknown;
	try {
		parsed = parseYaml(match[1] as string);
	} catch (error) {
		throw new Error(`Invalid YAML frontmatter in ${label}: ${(error as Error).message}`, {
			cause: error,
		});
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error(`Frontmatter must be a YAML mapping in ${label}`);
	const fields = parsed as Record<string, unknown>;
	const wrong: string[] = [];
	for (const field of ["name", "description"]) {
		if (!(field in fields)) wrong.push(`${field}: Field required`);
		else if (typeof fields[field] !== "string")
			wrong.push(`${field}: Input should be a valid string`);
	}
	if (typeof fields.description === "string" && charCount(fields.description) > MAX_DESCRIPTION)
		wrong.push(`description: String should have at most ${MAX_DESCRIPTION} characters`);
	if (wrong.length > 0) throw new Error(`Invalid frontmatter in ${label}: ${wrong.join("; ")}`);
	return fields;
}

/** PostHog's `_assert_text_file`: a NUL in its first 8 KB is a binary file. Then, here, UTF-8 throughout. */
function readText(path: string): string {
	const bytes = readFileSync(path);
	if (bytes.subarray(0, BINARY_CHECK_SIZE).includes(0))
		throw new Error(
			`Binary file not supported in skill directory: ${posix.basename(path)}. Only text-based files are allowed.`,
		);
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new Error(
			`${posix.basename(path)} is not UTF-8 text. Only text-based files are allowed.`,
		);
	}
}

/**
 * Whether a file is one of a site's environment, by its name: `.env`,
 * `.env.*` and `.dev.vars*`, whose values may be secrets. No skill ships
 * one, whatever git tracks; `.env.example`, which names the variables beside
 * placeholders, is none.
 */
export function envLike(name: string): boolean {
	const lower = name.toLowerCase();
	if (lower === ".env.example") return false;
	return lower === ".env" || lower.startsWith(".env.") || lower.startsWith(".dev.vars");
}

/**
 * Every file under a directory, sorted at each level, but those of a name in
 * `skip` and the env files.
 */
function walkFiles(root: string, skip: ReadonlySet<string> = new Set()): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		const entries = readdirSync(dir, { withFileTypes: true })
			.filter((entry) => !skip.has(entry.name) && !(entry.isFile() && envLike(entry.name)))
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries.filter((one) => one.isFile())) out.push(join(dir, entry.name));
		for (const entry of entries.filter((one) => one.isDirectory())) walk(join(dir, entry.name));
	};
	walk(root);
	return out;
}

/** PostHog's `_bundle_files`: every file under `references/` and `scripts/`, sorted at each level. */
function bundleFiles(skillDir: string): string[] {
	return [...ALLOWED_SUBDIRS].sort().flatMap((subdir) => {
		const path = join(skillDir, subdir);
		return existsSync(path) && statSync(path).isDirectory() ? walkFiles(path) : [];
	});
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..", "..");

/**
 * The repository's own directories a skill ships, by the path each is
 * published under: the example sites, which `examples/builds.test.ts` builds
 * and checks on every change, so what an agent copies is a site that works.
 * Read where they are, never copied into `skills/`, so the two cannot drift.
 */
export const LINKED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	"installing-plovent": {
		"references/examples/astro": join(REPO, "examples", "astro"),
		"references/examples/tanstack-start": join(REPO, "examples", "tanstack-start"),
	},
};

/**
 * What a linked directory's walk leaves out before git is asked: its
 * installs and build output, which are large, and the router's generated
 * tree, which git tracks and its plugin writes again on the first `vite dev`
 * or build.
 */
const LINKED_SKIP = new Set([
	"node_modules",
	"dist",
	".astro",
	".tanstack",
	".wrangler",
	"routeTree.gen.ts",
]);

/**
 * The files of a linked directory that git tracks, as paths from it. What a
 * person left beside an example while trying it, a Worker's local secrets
 * (`.dev.vars`) among it, is no part of the example, ignored by git or not;
 * so a directory git does not know is refused, never walked whole.
 */
function trackedFiles(dir: string): Set<string> {
	const listed = spawnSync("git", ["ls-files", "-z", "--", "."], {
		cwd: dir,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (listed.status !== 0)
		throw new Error(
			`${dir}: a linked directory ships only what git tracks, and git could not list it: ${(listed.stderr ?? "").trim() || listed.error?.message || "git ls-files failed"}`,
		);
	return new Set(listed.stdout.split("\0").filter((path) => path !== ""));
}

/** A linked directory's files as a skill ships them: tracked, in the walk's order, no env file among them. */
function linkedFiles(dir: string): string[] {
	const tracked = trackedFiles(dir);
	return walkFiles(dir, LINKED_SKIP).filter((path) =>
		tracked.has(relative(dir, path).split(sep).join("/")),
	);
}

/** PostHog's `_MARKDOWN_LINK_RE`. */
const MARKDOWN_LINK = /\]\(([^)\s]+)\)/g;

/** A position in text, PostHog's `_line_col`. */
export function lineCol(text: string, offset: number): { line: number; col: number } {
	const before = text.slice(0, offset);
	return { line: before.split("\n").length, col: offset - before.lastIndexOf("\n") };
}

/**
 * Links in a `SKILL.md` that name no file of the skill, PostHog's
 * `_check_reference_links`: relative ones only, resolved against the
 * skill's root, as SEP-2640 resolves them. A link outside the skill, which
 * PostHog passes over, is broken here: an MCP host cannot follow it.
 */
export function brokenLinks(text: string, files: ReadonlySet<string>, label: string): string[] {
	const errors: string[] = [];
	for (const match of text.matchAll(MARKDOWN_LINK)) {
		const raw = match[1] as string;
		const target = raw.split("#", 1)[0]?.split("?", 1)[0] ?? "";
		if (!target || raw.includes("://") || raw.startsWith("mailto:")) continue;
		const resolved = posix.normalize(target.replace(/^\.\//, ""));
		if (files.has(resolved)) continue;
		const { line } = lineCol(text, (match.index ?? 0) + 2);
		const hint = target.endsWith(".j2")
			? "Link to the built '.md' path, not the '.md.j2' template."
			: "No file of that name ships in the skill.";
		errors.push(
			`Broken reference link in ${label}:${line}: '${target}' does not resolve to a bundled file. ${hint}`,
		);
	}
	return errors;
}

/** The frontmatter as YAML reads it, held to the spec's fields and types. */
function frontmatterOf(fields: Record<string, unknown>, label: string): SkillFrontmatter {
	for (const key of Object.keys(fields)) {
		if (!SPEC_FIELDS.includes(key))
			throw new Error(
				`${label}: \`${key}\` is not an Agent Skills field; the frontmatter holds ${SPEC_FIELDS.join(", ")}`,
			);
	}
	const text = (key: string) => {
		const value = fields[key];
		if (value === undefined) return undefined;
		if (typeof value !== "string") throw new Error(`${label}: \`${key}\` must be a string`);
		return value;
	};
	const document: SkillFrontmatter = {
		name: text("name") as string,
		description: text("description") as string,
	};
	const license = text("license");
	if (license !== undefined) document.license = license;
	const compatibility = text("compatibility");
	if (compatibility !== undefined) document.compatibility = compatibility;
	if (fields.metadata !== undefined) {
		const metadata = fields.metadata;
		if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))
			throw new Error(`${label}: \`metadata\` maps strings to strings`);
		for (const [key, value] of Object.entries(metadata)) {
			const problem = metadataProblem(key, value);
			if (problem) throw new Error(`${label}: metadata \`${key}\`: ${problem}`);
		}
		document.metadata = Object.fromEntries(Object.entries(metadata as Record<string, string>));
	}
	const tools = text("allowed-tools");
	if (tools !== undefined) {
		for (const tool of tools.split(" ")) {
			const problem = tool === "" ? "a tool name cannot be empty" : allowedToolProblem(tool);
			if (problem) throw new Error(`${label}: \`allowed-tools\`: ${problem}`);
		}
		document["allowed-tools"] = tools;
	}
	return document;
}

/**
 * One skill, PostHog's `SkillBuilder.build_skill` and its lint: its entry
 * point and files; its frontmatter valid, named for its directory, in the
 * form Plovent writes; its links resolving; within SEP-2640's limits.
 */
export function buildSkill(
	skillDir: string,
	root: string,
	linked: Readonly<Record<string, string>> = {},
): ShippedSkill {
	const dirName = posix.basename(skillDir.split(sep).join("/"));
	const entry = join(skillDir, SKILL_MD);
	if (!existsSync(entry)) throw new Error(`Missing SKILL.md entry point in ${dirName}`);
	const label = relative(root, entry).split(sep).join("/");
	const text = readText(entry);
	if (text.includes("\r")) throw new Error(`${label}: write it with \\n line endings, not \\r\\n`);
	const fields = validateFrontmatter(text, label);
	const frontmatter = frontmatterOf(fields, label);
	const nameProblem = skillNameProblem(frontmatter.name);
	if (nameProblem) throw new Error(`${label}: ${nameProblem}`);
	if (frontmatter.name !== dirName)
		throw new Error(
			`${label}: its name, '${frontmatter.name}', is not its directory's, '${dirName}': the Agent Skills spec has them match`,
		);
	const described = descriptionProblems(frontmatter.description);
	if (described.length > 0) throw new Error(`${label}: ${described.join(" ")}`);
	// One form, the one a project's skill is written in, so that every YAML parser reads it alike.
	const head = renderFrontmatter(frontmatter);
	if (!text.startsWith(`${head}\n`))
		throw new Error(
			`${label}: write the frontmatter as Plovent renders it, each value a JSON string, metadata's keys sorted, then a blank line:\n${head}`,
		);
	const body = text.slice(head.length + 1);
	const sources: [path: string, rel: string][] = [
		...bundleFiles(skillDir).map((path): [string, string] => [
			path,
			relative(skillDir, path).split(sep).join("/"),
		]),
		...Object.entries(linked)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.flatMap(([under, dir]) =>
				linkedFiles(dir).map((path): [string, string] => [
					path,
					`${under}/${relative(dir, path).split(sep).join("/")}`,
				]),
			),
	];
	const files: ShippedFile[] = sources.map(([path, rel]) => {
		const content = readText(path);
		return {
			path: rel,
			content,
			content_type: contentTypeOf(rel),
			line_count: lineCount(content),
			char_count: charCount(content),
			...digestOf(content),
		};
	});
	// Paths a case-insensitive disk would make one, or a file where a directory must be.
	const unpackable = filePathProblems(files.map((file) => file.path));
	if (unpackable.length > 0)
		throw new Error(
			unpackable.map((problem) => `${label}: ${problem.file_path}: ${problem.message}`).join("\n"),
		);
	const paths = new Set(files.map((file) => file.path));
	const broken = brokenLinks(text, paths, label);
	if (broken.length > 0) throw new Error(broken.join("\n"));
	const skillMd = digestOf(text);
	if (files.length + 1 > MAX_SKILL_RESOURCES)
		throw new Error(`${label}: ${files.length + 1} files, over SEP-2640's ${MAX_SKILL_RESOURCES}`);
	const total = files.reduce((sum, file) => sum + file.size, skillMd.size);
	if (total > MAX_SKILL_BYTES)
		throw new Error(`${label}: ${total} bytes, over SEP-2640's ${MAX_SKILL_BYTES}`);
	return {
		name: frontmatter.name,
		frontmatter,
		head,
		body,
		skill_md: skillMd,
		outline: markdownOutline(body),
		files,
	};
}

/** What a build found: the skills, and why any could not be built. */
export interface BuildResult {
	skills: ShippedSkill[];
	errors: string[];
}

/**
 * Every skill under `root`, by name, PostHog's discovery of
 * `products/*\/skills/` and `lint_all`: each directory a skill, each error
 * collected rather than the first thrown, and no name twice.
 */
export function buildCatalog(
	root: string,
	linked: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
): BuildResult {
	const skills: ShippedSkill[] = [];
	const errors: string[] = [];
	const dirs = existsSync(root)
		? readdirSync(root, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name)
				.sort()
		: [];
	const seen = new Map<string, string>();
	for (const dir of dirs) {
		try {
			const skill = buildSkill(join(root, dir), root, linked[dir]);
			const before = seen.get(skill.name);
			if (before !== undefined) {
				errors.push(`Duplicate skill name '${skill.name}': ${before} and ${dir}`);
				continue;
			}
			seen.set(skill.name, dir);
			skills.push(skill);
		} catch (error) {
			errors.push((error as Error).message);
		}
	}
	return { skills, errors };
}

/** The generated module's text, for these skills. */
export function renderModule(skills: readonly ShippedSkill[]): string {
	return `// Generated by \`pnpm --filter @plovent/skills build\` from \`skills/\`: edit those, never this.
// \`src/catalog.test.ts\` builds it again and fails while it differs.

import type { ShippedSkill } from "./catalog.ts";

export const SHIPPED: readonly ShippedSkill[] = ${JSON.stringify(skills, null, "\t")};
`;
}

export const SKILLS_DIR = resolve(HERE, "..", "skills");
export const MODULE_PATH = resolve(HERE, "..", "src", "catalog.generated.ts");

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const { skills, errors } = buildCatalog(SKILLS_DIR, LINKED);
	if (errors.length > 0) {
		for (const error of errors) console.error(`ERROR: ${error}`);
		process.exit(1);
	}
	const text = renderModule(skills);
	if (process.argv.includes("--check")) {
		const current = existsSync(MODULE_PATH) ? readFileSync(MODULE_PATH, "utf8") : "";
		if (current !== text) {
			console.error("src/catalog.generated.ts is stale: run `pnpm --filter @plovent/skills build`");
			process.exit(1);
		}
		console.log(`OK: ${skills.length} skill(s), current.`);
	} else {
		writeFileSync(MODULE_PATH, text);
		console.log(`Wrote ${skills.length} skill(s) to src/catalog.generated.ts.`);
	}
}
