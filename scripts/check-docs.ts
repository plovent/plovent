/**
 * The docs against the code they describe: part of `pnpm check`.
 *
 * Docs drift when the code moves and nothing points at the prose that named
 * it. With no CI to ask a reviewer, these are the checks that can be exact,
 * read from the source's text, offline, in well under a second:
 *
 * - **MCP tools**: every tool `packages/mcp` registers is in API.md's table
 *   of them, and that table names none it does not. Wherever the docs, the
 *   skills or the code's own text say "the `x` tool", `x` is registered.
 * - **Routes**: every operation in `packages/api/src/operations.ts`, by
 *   method and path, is in API.md's table of endpoints (§2), and every row
 *   there is an operation. The table abbreviates (`…/{id}`, `/launch`, `/end`);
 *   each abbreviation is read every way it could mean, and must mean a route.
 * - **Skills**: every skill named (`skill://plovent/x/`, "the `x` skill", a
 *   name of Plovent's own shape) is one `packages/skills` ships; the docs'
 *   table of skills and API.md §5.44 list every one.
 * - **Scopes**: every `x:read` or `x:write` the docs name is a scope.
 * - **Sections**: every `§n.m` that points into API.md is a heading there.
 *
 * Code snippets in the docs are checked against the example apps by
 * `check-docs-snippets.ts`, run here too.
 *
 * Usage: node --experimental-strip-types scripts/check-docs.ts (`pnpm check:docs`)
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OPERATIONS } from "../packages/api/src/operations.ts";
import { SCOPES } from "../packages/api/src/scopes.ts";
import { snippetChecks } from "./check-docs-snippets.ts";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

export interface DocCheck {
	name: string;
	run: () => string[] | Promise<string[]>;
}

// ---------------------------------------------------------------------------
// Reading Markdown
// ---------------------------------------------------------------------------

/** From the heading that starts with `heading` to the next of its level or above; "" where none. */
export function section(text: string, heading: string): string {
	const lines = text.split("\n");
	const start = lines.findIndex((line) => line.startsWith(heading));
	if (start < 0) return "";
	const level = /^#+/u.exec(heading)?.[0].length ?? 1;
	const end = lines.findIndex(
		(line, at) => at > start && /^#+ /u.test(line) && (/^#+/u.exec(line)?.[0].length ?? 0) <= level,
	);
	return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

/** The cells of each body row of the first table whose header starts with `header`. */
export function tableRows(text: string, header: string): string[][] {
	const lines = text.split("\n");
	const start = lines.findIndex((line) => line.startsWith(header));
	if (start < 0) return [];
	const rows: string[][] = [];
	for (const line of lines.slice(start + 2)) {
		if (!line.startsWith("|")) break;
		rows.push(
			line
				.slice(1, line.trimEnd().endsWith("|") ? line.trimEnd().length - 1 : undefined)
				.split("|")
				.map((cell) => cell.trim()),
		);
	}
	return rows;
}

/** What is in backticks in a piece of text, in order. */
const backticked = (text: string) =>
	[...text.matchAll(/`([^`]+)`/gu)].map((match) => match[1] ?? "");

/** Each file's text, by its path from the root: Markdown, MDX, or source with `\`` unescaped. */
function files(paths: readonly string[]): Array<{ path: string; text: string }> {
	return paths.map((path) => ({ path, text: read(path).replaceAll("\\`", "`") }));
}

/** Files under a directory, by path from the root, whose names pass `keep`. */
function under(dir: string, keep: (name: string) => boolean): string[] {
	const out: string[] = [];
	const walk = (at: string) => {
		for (const name of readdirSync(join(ROOT, at)).sort()) {
			const path = `${at}/${name}`;
			if (name === "node_modules" || name === "dist") continue;
			if (statSync(join(ROOT, path)).isDirectory()) walk(path);
			else if (keep(name)) out.push(path);
		}
	};
	if (existsSync(join(ROOT, dir))) walk(dir);
	return out;
}

const markdown = (name: string) => name.endsWith(".md") || name.endsWith(".mdx");
const shippedTs = (name: string) =>
	name.endsWith(".ts") &&
	!name.endsWith(".test.ts") &&
	!name.endsWith(".fixture.ts") &&
	!name.endsWith(".generated.ts");

/** The prose agents and people read: the root's docs, the site's, the skills, the packages' READMEs. */
export function proseFiles(): string[] {
	return [
		...[
			"README.md",
			"API.md",
			"FLAGS.md",
			"REPLAY.md",
			"ARCHITECTURE.md",
			"COMPATIBILITY.md",
			"docs/deploy.md",
			"docs/repo-layout.md",
		].filter((path) => existsSync(join(ROOT, path))),
		...under("apps/site/content/docs", markdown),
		...under("packages/skills/skills", markdown),
		...readdirSync(join(ROOT, "packages"))
			.map((name) => `packages/${name}/README.md`)
			.filter((path) => existsSync(join(ROOT, path))),
	];
}

/** The code whose own text tells an agent what to call: tool descriptions, server instructions, verdicts. */
export function agentFacingSource(): string[] {
	return ["packages/mcp/src", "packages/query/src", "packages/api/src"].flatMap((dir) =>
		readdirSync(join(ROOT, dir))
			.filter(shippedTs)
			.map((name) => `${dir}/${name}`),
	);
}

// ---------------------------------------------------------------------------
// MCP tools
// ---------------------------------------------------------------------------

/** The files whose tool arrays make `tools()`. */
export const TOOL_FILES = ["packages/mcp/src/tools.ts", "packages/mcp/src/agenttools.ts"];

/**
 * The tools a file of `TOOL_FILES` registers: each element of its tool
 * arrays, written as an object (`{ name: "x", … }`, its `name` at the
 * element's indent) or made by a function (`experimentAction("x", …)`). The
 * test holds this to the imported `tools()`.
 */
export function registeredTools(source: string): string[] {
	const from = source.indexOf("const toolsAll");
	const text = from < 0 ? source : source.slice(from);
	const names = [
		...text.matchAll(/^\t\tname: "([a-z][a-z0-9_]*)",$/gmu),
		...text.matchAll(/^\t[a-zA-Z]+\(\n\t\t"([a-z][a-z0-9_]*)",$/gmu),
	].map((match) => match[1] as string);
	return [...new Set(names)].sort();
}

/** The tools API.md's MCP section lists, from its table's first column. */
export function documentedTools(api: string): string[] {
	const rows = tableRows(section(api, "### The MCP server"), "| Tool |");
	return [...new Set(rows.flatMap((row) => backticked(row[0] ?? "")))].sort();
}

/** Tools named as tools in a text: "the `x` tool", "the `x`, `y` and `z` tools". */
export function toolMentions(text: string): string[] {
	const names: string[] = [];
	const list =
		/((?:`[a-z][a-z0-9_]*`(?:,\s+and\s+|,\s+or\s+|,\s+|\s+and\s+|\s+or\s+))*`[a-z][a-z0-9_]*`)\s+tools?\b/gu;
	for (const match of text.matchAll(list)) {
		// Another server's tools, named as theirs, are not ours to check.
		const before = text.slice(Math.max(0, (match.index ?? 0) - 40), match.index);
		if (/(PostHog|Cloudflare)'s(\s+MCP)?(\s+server's)?\s*$/u.test(before)) continue;
		names.push(...backticked(match[1] ?? ""));
	}
	return names;
}

export function toolProblems(
	registered: readonly string[],
	documented: readonly string[],
): string[] {
	const known = new Set(registered);
	const listed = new Set(documented);
	return [
		...registered
			.filter((name) => !listed.has(name))
			.map((name) => `tool \`${name}\` is registered, but API.md's MCP table does not list it`),
		...documented
			.filter((name) => !known.has(name))
			.map((name) => `API.md's MCP table lists \`${name}\`, which no tool is registered as`),
	];
}

export function toolMentionProblems(
	registered: readonly string[],
	texts: ReadonlyArray<{ path: string; text: string }>,
): string[] {
	const known = new Set(registered);
	return texts.flatMap(({ path, text }) =>
		[...new Set(toolMentions(text))]
			.filter((name) => !known.has(name))
			.map((name) => `${path} names the \`${name}\` tool, which is not registered`),
	);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
type Method = (typeof METHODS)[number];

export interface DocumentedRoute {
	/** The row's first words, to say where it is. */
	row: string;
	/** As written. */
	written: string;
	/** Empty where the row gives none. */
	methods: Method[];
	/** Every path it could mean. */
	paths: string[];
}

/** A path's segments, its params all `{}`. */
const segments = (path: string) =>
	path
		.replace(/\?.*$/u, "")
		.replace(/\/+$/u, "")
		.split("/")
		.slice(1)
		.map((segment) => segment.replace(/^\{[^}]+\}$/u, "{}"));

/** Every prefix of a path with at least one segment after `/v0`, longest last. */
function prefixes(path: string): string[] {
	const parts = path.split("/").slice(1);
	const out: string[] = [];
	for (let length = 2; length <= parts.length; length++)
		out.push(`/${parts.slice(0, length).join("/")}`);
	return out;
}

/**
 * The routes API.md's table of endpoints (§2) names, as written: methods in
 * their own backticks or before a path (`GET`, `POST /v0/flags`), shared by
 * what follows until a `;`; a path starting `…` continues the row's last full
 * path, or a prefix of it; one starting `/` that is not `/v0` continues the
 * one before it, or a prefix of it. Paths not under `/v0` are PostHog's own.
 */
export function documentedRoutes(api: string): DocumentedRoute[] {
	const routes: DocumentedRoute[] = [];
	// The full paths a `…` continues: the row's own, else the last row's.
	let fulls: string[] = [];
	for (const row of tableRows(section(api, "## 2. Endpoints"), "| | Method and path |")) {
		const cell = row[1] ?? "";
		const where = `${row[0] || "…"}: ${cell.slice(0, 60)}`;
		const rowFulls: string[] = [];
		let pending: Method[] = [];
		let methods: Method[] = [];
		let previous: DocumentedRoute | undefined;
		// What a path starting `/` continues: the last written whole or with `…`.
		let anchor: string[] = [];
		let at = 0;
		// Methods with no path after them (`GET /v0/events/{name}`; `PATCH`, `DELETE`) are the last path's.
		const flush = () => {
			if (pending.length > 0 && previous)
				routes.push({ ...previous, written: pending.join(", "), methods: pending });
			pending = [];
		};
		for (const match of cell.matchAll(/`([^`]+)`/gu)) {
			const between = cell.slice(at, match.index);
			at = (match.index ?? 0) + match[0].length;
			if (between.includes(";")) {
				flush();
				methods = [];
			}
			const span = (match[1] ?? "").trim();
			const words = span.split(/\s+/u);
			const own = words.filter((word): word is Method =>
				(METHODS as readonly string[]).includes(word),
			);
			const path = words.filter((word) => !own.includes(word as Method)).join(" ");
			if (!path) {
				pending.push(...own);
				continue;
			}
			if (own.length > 0 || pending.length > 0) {
				methods = [...pending, ...own];
				pending = [];
			}
			const clean = path.replace(/\?.*$/u, "");
			const under = (bases: string[], rest: string) => [
				...new Set([...new Set(bases.flatMap(prefixes))].map((prefix) => `${prefix}${rest}`)),
			];
			let paths: string[];
			if (clean.startsWith("/v0")) {
				paths = [clean];
				rowFulls.push(clean);
				fulls = rowFulls;
				anchor = paths;
			} else if (clean.startsWith("…")) {
				paths = under([...fulls, ...anchor], clean.slice(1));
				anchor = paths;
			} else if (clean.startsWith("/") && !clean.startsWith("/posthog")) {
				// A sibling of the last path written whole or with `…`, or a path under it.
				paths = under(anchor, clean);
			} else {
				// PostHog's own paths, and anything not a path.
				if (clean.startsWith("/")) {
					rowFulls.push(clean);
					fulls = rowFulls;
				}
				anchor = [];
				previous = undefined;
				continue;
			}
			paths = paths.filter((one) => one.startsWith("/v0"));
			if (paths.length === 0) {
				previous = undefined;
				continue;
			}
			previous = { row: where, written: span, methods: [...methods], paths };
			routes.push(previous);
		}
		flush();
	}
	return routes;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const matchers = new Map<string, RegExp>();

/**
 * Whether a documented path is this route's: a param for a param, and `{x}`
 * within a segment (`{kind}_rules`) for any written one.
 */
function samePath(documented: string, route: string): boolean {
	let matcher = matchers.get(documented);
	if (!matcher) {
		const pattern = segments(documented)
			.map((segment) =>
				segment === "{}" || !segment.includes("{")
					? escape(segment)
					: `(?!\\{\\})${segment
							.split(/\{[^}]+\}/u)
							.map(escape)
							.join("[^/]+")}`,
			)
			.join("/");
		matcher = new RegExp(`^${pattern}$`, "u");
		matchers.set(documented, matcher);
	}
	return matcher.test(route);
}

/** A route's path as `samePath` reads it: its params all `{}`. */
const routeKey = (path: string) => segments(path).join("/");

/**
 * The paths `handleApi` answers before the operations' router, by literal
 * (`path === "/v0/flags/local"`): any method, as the table gives it.
 */
export function routesBeforeOperations(api: string): Array<{ method: "*"; path: string }> {
	return [...api.matchAll(/path === "(\/v0\/[^"]+)"/gu)].map((match) => ({
		method: "*",
		path: match[1] as string,
	}));
}

export function routeProblems(
	operations: ReadonlyArray<{ method: string; path: string }>,
	documented: readonly DocumentedRoute[],
): string[] {
	const problems: string[] = [];
	const keyed = operations.map((operation) => ({ ...operation, key: routeKey(operation.path) }));
	for (const route of documented) {
		const methods = route.methods.length > 0 ? route.methods : [undefined];
		for (const method of methods) {
			const found = keyed.some(
				(operation) =>
					(method === undefined || operation.method === "*" || operation.method === method) &&
					route.paths.some((path) => samePath(path, operation.key)),
			);
			if (!found)
				problems.push(
					`API.md §2 (${route.row}) names \`${route.written}\`${method && !route.written.startsWith(method) ? ` for ${method}` : ""}, which no operation is (${route.paths.join(" or ")})`,
				);
		}
	}
	for (const operation of keyed) {
		const found = documented.some(
			(route) =>
				(route.methods.length === 0 ||
					operation.method === "*" ||
					route.methods.includes(operation.method as Method)) &&
				route.paths.some((path) => samePath(path, operation.key)),
		);
		if (!found)
			problems.push(
				`\`${operation.method} ${operation.path}\` is an operation, but API.md's table of endpoints (§2) does not name it`,
			);
	}
	return problems;
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

/** The skills `packages/skills` ships: each directory with a SKILL.md. */
export function shippedSkills(): string[] {
	const dir = join(ROOT, "packages/skills/skills");
	return readdirSync(dir)
		.filter((name) => existsSync(join(dir, name, "SKILL.md")))
		.sort();
}

/** Skills named in a text: by URI, as "the `x` skill", to `skill`, or by Plovent's own shape. */
export function skillMentions(text: string): string[] {
	const patterns = [
		/skill:\/\/plovent\/([a-z0-9-]+)\//gu,
		/(?:the|plovent's)\s+`([a-z0-9-]+)`\s+skill\b/gu,
		/`skill`\s+with\s+`([a-z0-9-]+)`/gu,
		/`([a-z]+ing-plovent(?:-[a-z]+)*)`/gu,
	];
	return [
		...new Set(
			patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((m) => m[1] as string)),
		),
	];
}

export function skillProblems(
	shipped: readonly string[],
	texts: ReadonlyArray<{ path: string; text: string }>,
): string[] {
	const known = new Set(shipped);
	return texts.flatMap(({ path, text }) =>
		skillMentions(text)
			.filter((name) => !known.has(name))
			.map((name) => `${path} names the skill \`${name}\`, which packages/skills does not ship`),
	);
}

/** Every shipped skill in the site's table of them and in API.md §5.44, and nothing else in the table. */
export function skillListProblems(
	shipped: readonly string[],
	agents: string,
	api: string,
): string[] {
	const table = tableRows(agents, "| Skill").flatMap((row) => backticked(row[0] ?? ""));
	const ours = section(api, "### 5.44 Skills");
	return [
		...shipped
			.filter((name) => !table.includes(name))
			.map((name) => `apps/site/content/docs/agents.mdx's table of skills leaves out \`${name}\``),
		...table
			.filter((name) => !shipped.includes(name))
			.map(
				(name) =>
					`apps/site/content/docs/agents.mdx's table of skills lists \`${name}\`, not shipped`,
			),
		...shipped
			.filter((name) => !ours.includes(`\`${name}\``))
			.map((name) => `API.md §5.44 does not name Plovent's skill \`${name}\``),
	];
}

// ---------------------------------------------------------------------------
// Scopes and sections
// ---------------------------------------------------------------------------

/**
 * `x:read` and `x:write` in backticks, alone or in a JSON list: not on a line
 * that names PostHog, whose own scopes are compared there, nor `object:`, the
 * pattern's placeholder.
 */
export function scopeMentions(text: string): string[] {
	const found = text
		.split("\n")
		.filter((line) => !line.includes("PostHog"))
		.flatMap((line) =>
			[...line.matchAll(/[`"]([a-z][a-z_]*:(?:read|write))[`"]/gu)].map(
				(match) => match[1] as string,
			),
		)
		.filter((scope) => !scope.startsWith("object:"));
	return [...new Set(found)];
}

export function scopeProblems(
	scopes: readonly string[],
	texts: ReadonlyArray<{ path: string; text: string }>,
): string[] {
	const known = new Set(scopes);
	return texts.flatMap(({ path, text }) =>
		scopeMentions(text)
			.filter((scope) => !known.has(scope))
			.map((scope) => `${path} names the scope \`${scope}\`, which is not one`),
	);
}

/** API.md's numbered headings: `2`, `5.44`, … */
export function apiSections(api: string): Set<string> {
	return new Set(
		[...api.matchAll(/^#{2,4} (\d+(?:\.\d+)*)\.? /gmu)].map((match) => match[1] as string),
	);
}

/**
 * The `§n.m` in a text that point into API.md: in API.md itself, any not
 * after another file's name; elsewhere, those after `API.md`.
 */
export function apiSectionRefs(text: string, isApi: boolean): string[] {
	const refs: string[] = [];
	for (const match of text.matchAll(/(?:([\w-]+\.md)\s+)?§(\d+(?:\.\d+)*)/gu)) {
		const file = match[1];
		if (file ? file === "API.md" : isApi) refs.push((match[2] as string).replace(/\.$/u, ""));
	}
	return [...new Set(refs)];
}

export function sectionProblems(
	sections: ReadonlySet<string>,
	texts: ReadonlyArray<{ path: string; text: string }>,
): string[] {
	return texts.flatMap(({ path, text }) =>
		apiSectionRefs(text, path === "API.md")
			.filter((ref) => !sections.has(ref))
			.map((ref) => `${path} points at API.md §${ref}, which has no such heading`),
	);
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

export const checks: DocCheck[] = [
	{
		name: "mcp tools",
		run: () => {
			const registered = TOOL_FILES.flatMap((path) => registeredTools(read(path))).sort();
			return [
				...toolProblems(registered, documentedTools(read("API.md"))),
				...toolMentionProblems(registered, files([...proseFiles(), ...agentFacingSource()])),
			];
		},
	},
	{
		name: "routes",
		run: () =>
			routeProblems(
				[...OPERATIONS, ...routesBeforeOperations(read("packages/api/src/api.ts"))],
				documentedRoutes(read("API.md")),
			),
	},
	{
		name: "skills",
		run: () => {
			const shipped = shippedSkills();
			return [
				...skillProblems(shipped, files([...proseFiles(), ...agentFacingSource()])),
				...skillListProblems(shipped, read("apps/site/content/docs/agents.mdx"), read("API.md")),
			];
		},
	},
	{
		name: "scopes",
		run: () =>
			scopeProblems(
				SCOPES,
				// API.md §11 maps PostHog's scopes to Plovent's.
				files(proseFiles()).map(({ path, text }) => ({
					path,
					text:
						path === "API.md"
							? text.replace(section(text, "## 11. From PostHog's queries"), "")
							: text,
				})),
			),
	},
	{
		name: "sections",
		run: () => sectionProblems(apiSections(read("API.md")), files(proseFiles())),
	},
	...snippetChecks,
];

/** Every check's problems, each named by its check. */
export async function problems(): Promise<string[]> {
	const out: string[] = [];
	for (const check of checks) {
		for (const problem of await check.run()) out.push(`${check.name}: ${problem}`);
	}
	return out;
}

if (import.meta.main) {
	const found = await problems();
	for (const problem of found) console.error(problem);
	if (found.length > 0) {
		console.error(`check:docs: ${found.length} problem${found.length === 1 ? "" : "s"}`);
		process.exit(1);
	}
	console.log(`check:docs: ${checks.length} checks, the docs match the code`);
}
