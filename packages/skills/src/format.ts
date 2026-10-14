/**
 * Skills (API.md §5.44): Agent Skills directories — a `SKILL.md` of YAML
 * frontmatter and a Markdown body, and the files beside it — as plovent ships
 * its own and as a project keeps its people's. What both share: PostHog's
 * rules for names, paths, fields and sizes, and its rendering of `SKILL.md`
 * (`products/skills/backend/api/skill_services.py`, `skill_serializers.py`
 * and `marketplace/packaging.py` at `019dfc5109`), each scalar written so that
 * a YAML 1.1 or 1.2 parser reads back exactly the frontmatter a listing
 * carries: what a host speaking MCP's Skills extension (SEP-2640) checks
 * before it loads a skill.
 */

import { createHash } from "node:crypto";

/** PostHog's `MAX_SKILL_NAME_LENGTH`, the Agent Skills spec's. */
export const MAX_SKILL_NAME_LENGTH = 64;

/** PostHog's `SKILL_NAME_PATTERN`, whole: `--` is refused apart. */
export const SKILL_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/** PostHog's `RESERVED_SKILL_NAMES`: routes of its skills UI, kept so that a name moves between the two. */
export const RESERVED_SKILL_NAMES: ReadonlySet<string> = new Set([
	"new",
	"scouts",
	"review-hog",
	"community",
]);

/** The Agent Skills spec's, PostHog's `SPEC_DESCRIPTION_MAX_LENGTH`. */
export const MAX_DESCRIPTION_LENGTH = 1024;
/** PostHog's `MAX_SKILL_BODY_BYTES` and `MAX_SKILL_FILE_BYTES`, in UTF-8. */
export const MAX_BODY_BYTES = 1_000_000;
export const MAX_FILE_BYTES = 1_000_000;
/** PostHog's `MAX_SKILL_FILE_COUNT` and `MAX_SKILL_VERSION`. */
export const MAX_FILE_COUNT = 200;
export const MAX_VERSION = 2000;
/** PostHog's column limits. */
export const MAX_LICENSE_LENGTH = 255;
export const MAX_COMPATIBILITY_LENGTH = 500;
export const MAX_PATH_LENGTH = 500;
export const MAX_CONTENT_TYPE_LENGTH = 100;
export const MAX_VERSION_DESCRIPTION_LENGTH = 400;
/** A metadata key, at most: a YAML implicit key holds 1,024 characters, and a key is a label. */
export const MAX_METADATA_KEY_LENGTH = 256;
/** PostHog's `DEFAULT_BODY_PAGE_LENGTH`: a read's first page of body, unless asked. */
export const DEFAULT_BODY_PAGE_LENGTH = 8000;
/** SEP-2640's limits: what every host loads of one skill, `SKILL.md` and every file together. */
export const MAX_SKILL_BYTES = 16 * 1024 * 1024;
export const MAX_SKILL_RESOURCES = 512;
/** Frontmatter `metadata` keys reserved for MCP's extensions (SEP-2640). */
export const RESERVED_METADATA_PREFIX = "io.modelcontextprotocol/";

/** Every skill's own file: generated from its fields, never one of its files. */
export const SKILL_MD = "SKILL.md";

// ---------------------------------------------------------------------------
// Python's text, where PostHog's rules count or trim it.

/** Python's `str.isspace()`: what `strip()` takes off either end. */
const PY_SPACE =
	"\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "g");
const PY_RSTRIP = new RegExp(`[${PY_SPACE}]+$`);

/** Python's `str.strip()` and `str.rstrip()`. */
export const pyStrip = (text: string): string => text.replace(PY_STRIP, "");
const pyRstrip = (text: string): string => text.replace(PY_RSTRIP, "");

/** A length as Python counts it, and PostHog's API reports it: code points. */
export function charCount(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i++) {
		const unit = text.charCodeAt(i);
		if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) i++;
		}
		count++;
	}
	return count;
}

/** The code points from `start` up to `end`, as Python slices a string. */
export function codePointSlice(text: string, start: number, end?: number): string {
	let point = 0;
	let from = text.length;
	let to = text.length;
	for (let i = 0; i <= text.length; i++) {
		if (point === start && from === text.length) from = i;
		if (end !== undefined && point === end) {
			to = i;
			break;
		}
		if (i === text.length) break;
		const unit = text.charCodeAt(i);
		if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) i++;
		}
		point++;
	}
	return from >= to ? "" : text.slice(from, to);
}

/** Lines as PostHog counts them: its newlines, and one. */
export const lineCount = (text: string): number => text.split("\n").length;

/** Whether text is whole Unicode: no half of a surrogate pair, which UTF-8 cannot hold. */
export const isWellFormed = (text: string): boolean =>
	!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);

/** Strings in Python's order, by code point, which differs from UTF-16's above the surrogates. */
export function byCodePoint(a: string, b: string): number {
	const left = [...a];
	const right = [...b];
	for (let i = 0; i < Math.min(left.length, right.length); i++) {
		const diff =
			((left[i] as string).codePointAt(0) ?? 0) - ((right[i] as string).codePointAt(0) ?? 0);
		if (diff !== 0) return diff;
	}
	return left.length - right.length;
}

// ---------------------------------------------------------------------------
// Names.

/**
 * Why `value` cannot name a skill, in PostHog's words and order
 * (`validate_skill_name_value`), or null when it can. A name already
 * shipped is the caller's to check: it depends on the catalog.
 */
export function skillNameProblem(value: string): string | null {
	if (RESERVED_SKILL_NAMES.has(value.toLowerCase()))
		return `'${value}' is a reserved name and cannot be used.`;
	if (charCount(value) > MAX_SKILL_NAME_LENGTH)
		return `Skill name must be ${MAX_SKILL_NAME_LENGTH} characters or fewer.`;
	if (!SKILL_NAME.test(value))
		return "Only lowercase letters, numbers, and hyphens are allowed. Must not start or end with a hyphen or contain consecutive hyphens.";
	if (value.includes("--")) return "Consecutive hyphens are not allowed.";
	return null;
}

/** The shape half of a name, PostHog's `skill_name_is_well_formed`: the Agent Skills spec's rule. */
export const skillNameIsWellFormed = (value: string): boolean =>
	charCount(value) <= MAX_SKILL_NAME_LENGTH && SKILL_NAME.test(value) && !value.includes("--");

// ---------------------------------------------------------------------------
// Paths.

/** A file path refused, in PostHog's words. */
export class SkillPathError extends Error {}

/**
 * A file's path as kept, PostHog's `normalize_skill_file_path`: `\` read as
 * `/`; refused if empty or untrimmed, absolute, ending in `/`, holding an
 * empty, `.` or `..` segment or a control character, or `SKILL.md` itself,
 * in any case. `scripts/skill.md` is a file like any other.
 */
export function normalizeSkillFilePath(value: string): string {
	const normalized = value.replaceAll("\\", "/");
	if (!normalized || normalized !== pyStrip(normalized))
		throw new SkillPathError("File path must be a non-empty, trimmed relative path.");
	if (normalized.startsWith("/"))
		throw new SkillPathError("File paths must be relative, not absolute.");
	if (normalized.endsWith("/")) throw new SkillPathError("File paths must not end with a slash.");
	if (normalized.split("/").some((part) => part === "" || part === "." || part === ".."))
		throw new SkillPathError("File paths must not contain empty, '.', or '..' segments.");
	for (const char of normalized) {
		const point = char.codePointAt(0) as number;
		if (point < 0x20 || point === 0x7f)
			throw new SkillPathError("File paths must not contain control characters.");
	}
	if (normalized.toLowerCase() === SKILL_MD.toLowerCase())
		throw new SkillPathError(`'${value}' is a reserved file path and cannot be used.`);
	return normalized;
}

/** What a skill's files cannot be together: a reason, PostHog's stable code, and the file at fault. */
export interface SkillPathProblem {
	code: "file_path_invalid" | "file_path_collides" | "file_path_shadows_directory";
	message: string;
	file_path: string;
}

/**
 * Why a skill's files cannot unpack into a directory, PostHog's
 * `compute_file_path_problems` over the generated `SKILL.md`: an invalid
 * path; two that differ only in case, which one file on a case-insensitive
 * disk; and a file where a directory must be. PostHog reports these, as
 * `spec_problems`; here a write is refused for the first, so none is ever
 * kept.
 */
export function filePathProblems(paths: readonly string[]): SkillPathProblem[] {
	const problems: SkillPathProblem[] = [];
	const claimed = new Map<string, string>([[SKILL_MD.toLowerCase(), SKILL_MD]]);
	for (const path of paths) {
		try {
			normalizeSkillFilePath(path);
		} catch (error) {
			problems.push({
				code: "file_path_invalid",
				message: (error as Error).message,
				file_path: path,
			});
			continue;
		}
		const lowered = path.toLowerCase();
		const claimant = claimed.get(lowered);
		if (claimant !== undefined) {
			problems.push({
				code: "file_path_collides",
				message:
					path === claimant
						? `Remove this duplicate. Another file already uses the path '${claimant}'.`
						: `Rename this file. It differs from '${claimant}' only in letter case, so the two become one file on a case-insensitive filesystem.`,
				file_path: path,
			});
			continue;
		}
		claimed.set(lowered, path);
	}
	for (const path of claimed.values()) {
		const parts = path.toLowerCase().split("/");
		let parent: string | undefined;
		for (let depth = 1; depth < parts.length && parent === undefined; depth++)
			parent = claimed.get(parts.slice(0, depth).join("/"));
		if (parent === undefined) continue;
		problems.push(
			parent === SKILL_MD
				? {
						code: "file_path_shadows_directory",
						message: `Move this file out of '${parent}/'. Every skill generates '${parent}', so it cannot also be a directory.`,
						file_path: path,
					}
				: {
						code: "file_path_shadows_directory",
						message: `Rename '${parent}'. It is a file, so this skill cannot also hold '${path}' under it.`,
						file_path: parent,
					},
		);
	}
	return problems;
}

/** A reason a skill cannot be packaged, PostHog's `SkillSpecProblem`: a stable code, its words, the file at fault. */
export interface SkillSpecProblem {
	code: "name_malformed" | "description_empty" | "description_too_long" | SkillPathProblem["code"];
	message: string;
	file_path?: string;
}

/**
 * Why a description cannot be packaged, PostHog's `_description_problems`:
 * over the spec's 1,024 characters, or blank.
 */
function descriptionSpecProblems(description: string): SkillSpecProblem[] {
	const problems: SkillSpecProblem[] = [];
	const length = charCount(description);
	if (length > MAX_DESCRIPTION_LENGTH)
		problems.push({
			code: "description_too_long",
			message: `The description is ${length} characters. Shorten it to ${MAX_DESCRIPTION_LENGTH} characters or fewer.`,
		});
	if (!pyStrip(description))
		problems.push({
			code: "description_empty",
			message: "Add a description. It tells an agent what the skill does and when to use it.",
		});
	return problems;
}

/** Why a description cannot be packaged, in PostHog's words. */
export const descriptionProblems = (description: string): string[] =>
	descriptionSpecProblems(description).map((problem) => problem.message);

/**
 * Every reason a skill cannot be packaged, PostHog's `compute_spec_problems`:
 * its name as a directory's, its description, its files' paths. PostHog
 * reports them beside a skill it keeps; here each refuses: a project's
 * write, at the first, and a shipped skill's build.
 */
export function specProblems(
	name: string,
	description: string,
	paths: readonly string[],
): SkillSpecProblem[] {
	const named: SkillSpecProblem[] = skillNameIsWellFormed(name)
		? []
		: [
				{
					code: "name_malformed",
					message: `'${name}' cannot be a skill directory name. Use up to ${MAX_SKILL_NAME_LENGTH} lowercase letters, numbers and hyphens, with no leading, trailing or consecutive hyphens.`,
				},
			];
	return [...named, ...descriptionSpecProblems(description), ...filePathProblems(paths)];
}

/** Control characters, and what YAML reads as a line break: none belongs in a metadata key. */
// oxlint-disable-next-line no-control-regex -- the controls are what a key may not hold
const KEY_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * Why a `metadata` entry cannot be kept: the Agent Skills spec's map of
 * strings to strings; `version`, the platform's, as PostHog writes it last
 * so a stored one never wins; and SEP-2640's reserved prefix.
 */
export function metadataProblem(key: string, value: unknown): string | null {
	if (key === "version")
		return "`version` is the skill's own: each published version writes it, so it cannot be set";
	if (key.startsWith(RESERVED_METADATA_PREFIX))
		return `keys starting \`${RESERVED_METADATA_PREFIX}\` are reserved for MCP's extensions (SEP-2640)`;
	if (key === "" || charCount(key) > MAX_METADATA_KEY_LENGTH)
		return `a key is 1 to ${MAX_METADATA_KEY_LENGTH} characters`;
	if (KEY_CONTROL.test(key)) return "a key cannot hold a control character or a line break";
	if (typeof value !== "string")
		return "values are strings: the Agent Skills spec's metadata maps strings to strings";
	return null;
}

const PY_WHITESPACE = new RegExp(`[${PY_SPACE}]`);

/** PostHog's `check_allowed_tool_name`: the spec writes them space-separated, so a space would split one. */
export function allowedToolProblem(value: string): string | null {
	return PY_WHITESPACE.test(value) ? "Tool names cannot contain whitespace." : null;
}

// ---------------------------------------------------------------------------
// Frontmatter, and SKILL.md.

/** A skill's frontmatter, the Agent Skills spec's fields: what a listing carries as JSON. */
export interface SkillFrontmatter {
	name: string;
	description: string;
	license?: string;
	compatibility?: string;
	metadata?: Record<string, string>;
	/** The spec's own name and form: tool names, space-separated. */
	"allowed-tools"?: string;
}

/** What a skill's frontmatter is made from: the fields a project keeps. */
export interface SkillFields {
	name: string;
	description: string;
	license: string;
	compatibility: string;
	allowed_tools: readonly string[];
	metadata: Readonly<Record<string, string>>;
	/** A project skill's version, PostHog's `metadata.version`; none for plovent's own. */
	version?: number;
}

/** Metadata's keys in PostHog's order: sorted, then its `version`, written last so that one stored never wins. */
function metadataKeys(metadata: Readonly<Record<string, string>>): string[] {
	const keys = Object.keys(metadata).filter((key) => key !== "version");
	keys.sort(byCodePoint);
	return Object.hasOwn(metadata, "version") ? [...keys, "version"] : keys;
}

/**
 * The frontmatter of a project's skill, PostHog's `frontmatter_document`:
 * `name` and `description`; `license` and `compatibility` where set;
 * `metadata`, its keys sorted, the version last; `allowed-tools`, joined
 * with spaces, where there are any.
 */
export function frontmatterDocument(skill: SkillFields): SkillFrontmatter {
	const document: SkillFrontmatter = { name: skill.name, description: skill.description };
	if (skill.license) document.license = skill.license;
	if (skill.compatibility) document.compatibility = skill.compatibility;
	const entries: Array<[string, string]> = metadataKeys(skill.metadata)
		.filter((key) => key !== "version")
		.map((key) => [key, skill.metadata[key] as string]);
	if (skill.version !== undefined) entries.push(["version", String(skill.version)]);
	if (entries.length > 0) document.metadata = Object.fromEntries(entries);
	if (skill.allowed_tools.length > 0) document["allowed-tools"] = skill.allowed_tools.join(" ");
	return document;
}

/** Characters a YAML parser reads as a line break or refuses unescaped, past what JSON escapes. */
const YAML_UNSAFE = /[\u007f-\u009f\u2028\u2029\ufeff]/g;

/**
 * A scalar as YAML double-quotes it: JSON's string, which YAML 1.2 is a
 * superset of and YAML 1.1 reads alike, with what either would take for a
 * line break or refuse escaped too. Read back, it is the same string, and
 * never a number, a boolean or a date.
 */
export const yamlString = (text: string): string =>
	JSON.stringify(text).replace(
		YAML_UNSAFE,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

/**
 * The frontmatter block, PostHog's `render_frontmatter` in its order of
 * fields — `---`, each field a line, `---` — each scalar a JSON string
 * (`yamlString`), so no YAML library is needed to write it, nor any
 * difference between parsers to read it.
 */
export function renderFrontmatter(document: SkillFrontmatter): string {
	const lines = [
		"---",
		`name: ${yamlString(document.name)}`,
		`description: ${yamlString(document.description)}`,
	];
	if (document.license !== undefined) lines.push(`license: ${yamlString(document.license)}`);
	if (document.compatibility !== undefined)
		lines.push(`compatibility: ${yamlString(document.compatibility)}`);
	if (document.metadata !== undefined) {
		const keys = metadataKeys(document.metadata);
		if (keys.length === 0) lines.push("metadata: {}");
		else {
			lines.push("metadata:");
			for (const key of keys)
				lines.push(`  ${yamlString(key)}: ${yamlString(document.metadata[key] as string)}`);
		}
	}
	if (document["allowed-tools"] !== undefined)
		lines.push(`allowed-tools: ${yamlString(document["allowed-tools"])}`);
	lines.push("---");
	return `${lines.join("\n")}\n`;
}

/** `SKILL.md`, PostHog's `render_skill_md`: the frontmatter block, a blank line, the body. */
export const renderSkillMd = (frontmatter: string, body: string): string =>
	`${frontmatter}\n${body}`;

/** A file's digest and size, as SEP-2640's manifests carry them: SHA-256 of its UTF-8 bytes, and their count. */
export interface Digest {
	/** Lowercase hex, without SEP-2640's `sha256:`. */
	sha256: string;
	size: number;
}

/** PostHog's `utf8_digest`: bytes, not characters, as a host counts them. */
export function digestOf(text: string): Digest {
	const bytes = new TextEncoder().encode(text);
	return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.byteLength };
}

/** Bytes text takes in UTF-8, without encoding it. */
export function utf8Size(text: string): number {
	let size = 0;
	for (let i = 0; i < text.length; i++) {
		const unit = text.charCodeAt(i);
		if (unit < 0x80) size += 1;
		else if (unit < 0x800) size += 2;
		else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				size += 4;
				i++;
			} else size += 3;
		} else size += 3;
	}
	return size;
}

// ---------------------------------------------------------------------------
// Reading a body.

/** A heading of a body, PostHog's outline entry. */
export interface OutlineEntry {
	level: number;
	text: string;
}

const HEADING = /^(#{1,6})[ \t]+([^\n]*)$/;
const ATX_CLOSE = /[ \t]+#+[ \t]*$/;

/**
 * A body's headings, PostHog's `get_markdown_outline`
 * (`products/ai_observability/backend/markdown_outline.py`): each line
 * trimmed and read as an ATX heading, its closing `#`s dropped.
 */
export function markdownOutline(text: string): OutlineEntry[] {
	if (!text) return [];
	const outline: OutlineEntry[] = [];
	for (const line of text.split("\n")) {
		const match = HEADING.exec(pyStrip(line));
		if (!match) continue;
		const heading = pyRstrip((match[2] as string).replace(ATX_CLOSE, ""));
		if (heading) outline.push({ level: (match[1] as string).length, text: heading });
	}
	return outline;
}

/** The body PostHog's read answers: a page of code points, and where the next starts, or null at the end. */
export function bodyPage(
	body: string,
	offset = 0,
	length = DEFAULT_BODY_PAGE_LENGTH,
): { body: string; body_total_length: number; body_next_offset: number | null } {
	const total = charCount(body);
	const end = offset + length;
	return {
		body: offset === 0 && end >= total ? body : codePointSlice(body, offset, end),
		body_total_length: total,
		body_next_offset: end < total ? end : null,
	};
}

// ---------------------------------------------------------------------------
// Near names: Python's `difflib.get_close_matches`, which PostHog's 404 offers.

/** Python's `SequenceMatcher(None, a, b).ratio()`, for short strings: no junk, no autojunk. */
export function sequenceRatio(a: string, b: string): number {
	const left = [...a];
	const right = [...b];
	const total = left.length + right.length;
	if (total === 0) return 1;
	const b2j = new Map<string, number[]>();
	right.forEach((char, j) => {
		const list = b2j.get(char);
		if (list) list.push(j);
		else b2j.set(char, [j]);
	});
	const longest = (alo: number, ahi: number, blo: number, bhi: number) => {
		let besti = alo;
		let bestj = blo;
		let bestsize = 0;
		let j2len = new Map<number, number>();
		for (let i = alo; i < ahi; i++) {
			const next = new Map<number, number>();
			for (const j of b2j.get(left[i] as string) ?? []) {
				if (j < blo) continue;
				if (j >= bhi) break;
				const k = (j2len.get(j - 1) ?? 0) + 1;
				next.set(j, k);
				if (k > bestsize) {
					besti = i - k + 1;
					bestj = j - k + 1;
					bestsize = k;
				}
			}
			j2len = next;
		}
		while (besti > alo && bestj > blo && left[besti - 1] === right[bestj - 1]) {
			besti--;
			bestj--;
			bestsize++;
		}
		while (
			besti + bestsize < ahi &&
			bestj + bestsize < bhi &&
			left[besti + bestsize] === right[bestj + bestsize]
		)
			bestsize++;
		return [besti, bestj, bestsize] as const;
	};
	let matches = 0;
	const queue: Array<[number, number, number, number]> = [[0, left.length, 0, right.length]];
	while (queue.length > 0) {
		const [alo, ahi, blo, bhi] = queue.pop() as [number, number, number, number];
		const [i, j, k] = longest(alo, ahi, blo, bhi);
		if (k === 0) continue;
		matches += k;
		if (alo < i && blo < j) queue.push([alo, i, blo, j]);
		if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
	}
	return (2 * matches) / total;
}

/**
 * Python's `difflib.get_close_matches(word, possibilities, n, cutoff)`: the
 * `n` best whose ratio is at least `cutoff`, best first, a tie the greater
 * string first, as `heapq.nlargest` orders the pairs.
 */
export function closeMatches(
	word: string,
	possibilities: readonly string[],
	n = 3,
	cutoff = 0.6,
): string[] {
	const scored: Array<[number, string]> = [];
	for (const candidate of possibilities) {
		const score = sequenceRatio(candidate, word);
		if (score >= cutoff) scored.push([score, candidate]);
	}
	scored.sort((x, y) => y[0] - x[0] || byCodePoint(y[1], x[1]));
	return scored.slice(0, n).map(([, candidate]) => candidate);
}
