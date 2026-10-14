/**
 * What a skill's text asks of the API and of the MCP server, read out of it
 * so that tests can hold the text to both: every request it shows, and every
 * tool it names.
 *
 * The conventions plovent's own skills write in:
 * - a fenced block whose info string is `json METHOD /path` is a request and
 *   its body; `http`, a request line, `METHOD /path?query`, and no body;
 * - a fenced `sql` block is a query, to post to `POST /v0/sql`;
 * - `{id}` in a path is the id of what the request before it made;
 * - a tool is named in backticks before the word "tool" or "tools": "the
 *   `trend` tool", "the `views` and `view_lineage` tools".
 * Any other fenced block, a bare `json` one among them, is an illustration.
 */

import { type ShippedSkill, shippedSkillMd } from "./catalog.ts";
import { closeMatches, SKILL_MD } from "./format.ts";

/** A fenced block of a file: where it opens (1-based), its info string's words, and its text. */
export interface FencedBlock {
	line: number;
	info: string[];
	text: string;
}

const FENCE = /^(`{3,}|~{3,})(.*)$/;

/** Every fenced block of Markdown text, in order: CommonMark's backtick and tilde fences. */
export function fencedBlocks(text: string): FencedBlock[] {
	const blocks: FencedBlock[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const open = FENCE.exec(lines[i] as string);
		if (!open) continue;
		const fence = open[1] as string;
		const mark = fence[0] as string;
		// A closing fence is the opening's character alone, at least as many of it.
		const closes = (line: string) => {
			const trimmed = line.trim();
			return trimmed.length >= fence.length && trimmed === mark.repeat(trimmed.length);
		};
		const body: string[] = [];
		let j = i + 1;
		for (; j < lines.length && !closes(lines[j] as string); j++) body.push(lines[j] as string);
		blocks.push({
			line: i + 1,
			info: (open[2] as string).trim().split(/\s+/).filter(Boolean),
			text: body.join("\n"),
		});
		i = j;
	}
	return blocks;
}

/** A request or a query a skill shows, and where. */
export type SkillExample =
	| { kind: "request"; file: string; line: number; method: string; path: string; body?: unknown }
	| { kind: "sql"; file: string; line: number; query: string };

const METHODS = new Set(["GET", "POST", "PATCH", "PUT", "DELETE"]);

/** The examples of one file's text, in order. */
export function examplesIn(file: string, text: string): SkillExample[] {
	const examples: SkillExample[] = [];
	for (const block of fencedBlocks(text)) {
		const [lang, method, path] = block.info;
		const where = `${file}:${block.line}`;
		if (lang === "json" && method !== undefined) {
			if (!METHODS.has(method) || path === undefined || !path.startsWith("/"))
				throw new Error(
					`${where}: a request block is \`json METHOD /path\`, not \`${block.info.join(" ")}\``,
				);
			let body: unknown;
			try {
				body = JSON.parse(block.text);
			} catch (error) {
				throw new Error(`${where}: its body is not JSON: ${(error as Error).message}`, {
					cause: error,
				});
			}
			examples.push({ kind: "request", file, line: block.line, method, path, body });
		} else if (lang === "http") {
			const request = block.text.trim().split("\n");
			const [verb, target, ...rest] = (request[0] ?? "").trim().split(/\s+/);
			if (
				request.length !== 1 ||
				verb === undefined ||
				!METHODS.has(verb) ||
				!target?.startsWith("/") ||
				rest.length > 0
			)
				throw new Error(`${where}: an \`http\` block is one request line, \`METHOD /path\``);
			examples.push({ kind: "request", file, line: block.line, method: verb, path: target });
		} else if (lang === "sql") {
			examples.push({ kind: "sql", file, line: block.line, query: block.text.trim() });
		}
	}
	return examples;
}

/** Every example of a skill: its `SKILL.md`'s, then each file's, in the order a reader meets them. */
export function skillExamples(skill: ShippedSkill): SkillExample[] {
	return [
		...examplesIn(SKILL_MD, shippedSkillMd(skill)),
		...skill.files
			.filter((file) => file.path.endsWith(".md"))
			.flatMap((file) => examplesIn(file.path, file.content)),
	];
}

/** A tool a skill names, and where: 1-based line and column, as an editor counts them. */
export interface ToolMention {
	name: string;
	line: number;
	col: number;
}

/** A run of backticked names, `a`, `b` and `c`, before "tool" or "tools", lines wrapped anywhere. */
const TOOL_RUN = /((?:`[a-z][a-z0-9_]*`(?:,?\s+(?:and|or)\s+|,\s+)?)+)\s+tools?\b/g;
const TOOL_NAME = /`([a-z][a-z0-9_]*)`/g;
/** A table's header cell over a column of tools. */
const TOOL_HEADER = /^(?:mcp\s+)?tools?$/i;

/** Where an offset of text is: its 1-based line and column. */
function position(text: string, offset: number): { line: number; col: number } {
	const before = text.slice(0, offset);
	return { line: before.split("\n").length, col: offset - before.lastIndexOf("\n") };
}

/**
 * Every tool a text names, by plovent's convention: backticked, before
 * "tool" or "tools"; or backticked in a table's column headed "MCP tool" or
 * "Tool".
 */
export function toolMentions(text: string): ToolMention[] {
	const found: Array<{ name: string; offset: number }> = [];
	for (const run of text.matchAll(TOOL_RUN)) {
		const start = run.index ?? 0;
		for (const name of (run[1] as string).matchAll(TOOL_NAME))
			found.push({ name: name[1] as string, offset: start + (name.index ?? 0) + 1 });
	}
	// Tables: a header row, its separator, then rows, each a line of `|`-separated cells.
	const lines = text.split("\n");
	let offset = 0;
	const starts = lines.map((line) => {
		const at = offset;
		offset += line.length + 1;
		return at;
	});
	const cells = (line: string) =>
		line
			.trim()
			.replace(/^\||\|$/g, "")
			.split("|");
	for (let i = 0; i + 1 < lines.length; i++) {
		const header = lines[i] as string;
		if (!header.trim().startsWith("|") || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] as string))
			continue;
		const column = cells(header).findIndex((cell) => TOOL_HEADER.test(cell.trim()));
		if (column < 0) continue;
		for (let j = i + 2; j < lines.length && (lines[j] as string).trim().startsWith("|"); j++) {
			const line = lines[j] as string;
			// The cell's place in the line: past the pipes before it.
			let at = line.indexOf("|");
			for (let k = 0; k < column; k++) at = line.indexOf("|", at + 1);
			const end = line.indexOf("|", at + 1);
			const cell = line.slice(at + 1, end < 0 ? undefined : end);
			for (const name of cell.matchAll(TOOL_NAME))
				found.push({
					name: name[1] as string,
					offset: (starts[j] as number) + at + 1 + (name.index ?? 0) + 1,
				});
		}
	}
	return found
		.sort((a, b) => a.offset - b.offset)
		.map(({ name, offset: at }) => ({ name, ...position(text, at) }));
}

/** A tool a text names that the server does not have: where, and PostHog's words with a suggestion. */
export interface ToolProblem extends ToolMention {
	message: string;
}

/**
 * The tools a text names that are not among `tools`, PostHog's
 * `_check_tool_references` (`products/posthog_ai/scripts/build_skills/`)
 * made strict: PostHog guesses at names in prose and only warns; here a name
 * is a tool by the convention above, so one the server lacks is an error.
 * Each says what it may have meant, the nearest of the real names.
 */
export function toolProblems(
	text: string,
	label: string,
	tools: ReadonlySet<string>,
): ToolProblem[] {
	return toolMentions(text)
		.filter((mention) => !tools.has(mention.name))
		.map((mention) => {
			const near = closeMatches(mention.name, [...tools]);
			const hint = near.length > 0 ? ` — did you mean ${near.join(" or ")}?` : "";
			return {
				...mention,
				message: `${label}:${mention.line}:${mention.col}: '${mention.name}' looks like a tool but none exists${hint}`,
			};
		});
}
