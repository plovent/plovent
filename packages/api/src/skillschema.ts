/**
 * Skills' shapes (API.md §5.44), for the OpenAPI document and the MCP tools
 * built from it: what each route takes and answers, as `skills.ts` checks
 * and writes them — PostHog's `LLMSkill` serializers' fields
 * (`products/skills/backend/api/skill_serializers.py` at `019dfc5109`), less
 * owners and categories, and Plovent's `source`, `uri`, `frontmatter` and
 * `skill_md`.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Instant = v.nullable(v.string());

const Source = describe(
	v.picklist(["plovent", "project"]),
	"`plovent`: one of Plovent's own skills, which every token reads; `project`: one the project's people wrote, which needs `llm_skill:read`",
);

export const SkillFileRequest = v.object({
	path: describe(
		v.string(),
		"Its path in the skill, `/`-separated, at most 500 characters: `references/guide.md`, `scripts/run.sh`. Not `SKILL.md`, which every skill renders",
	),
	content: describe(v.string(), "Its text, at most 1,000,000 bytes of UTF-8"),
	content_type: v.optional(
		describe(v.string(), "Its MIME type, at most 100 characters; `text/plain` unless sent"),
	),
});

const SkillEdit = v.object({
	old: describe(v.string(), "Text to find, which must appear exactly once"),
	new: describe(v.string(), "Its replacement"),
});

const Metadata = describe(
	v.record(v.string(), v.string()),
	"Strings by key, the Agent Skills spec's `metadata`: not `version`, which each version writes, nor keys starting `io.modelcontextprotocol/`",
);

const AllowedTools = describe(
	v.array(v.string()),
	"Tools the skill asks to use, without whitespace: served as the frontmatter's `allowed-tools`, a request a host may ignore, never a grant",
);

export const SkillRequest = v.object({
	name: describe(
		v.string(),
		"Lowercase letters, digits and hyphens, at most 64; no leading, trailing or doubled hyphen; not a name Plovent ships",
	),
	description: describe(
		v.string(),
		"What it does and when to use it, 1 to 1,024 characters: what an agent chooses it by",
	),
	body: describe(v.string(), "The SKILL.md's instructions, Markdown, at most 1,000,000 bytes"),
	license: v.optional(describe(v.string(), "At most 255 characters")),
	compatibility: v.optional(describe(v.string(), "What it needs to run, at most 500 characters")),
	allowed_tools: v.optional(AllowedTools),
	metadata: v.optional(Metadata),
	files: v.optional(
		describe(v.array(SkillFileRequest), "Its other files, at most 200, each path once"),
	),
});

export const SkillChange = v.object({
	base_version: describe(
		v.number(),
		"The version you are editing from: a write behind the latest is refused 409, `extra.current_version` naming it",
	),
	body: v.optional(describe(v.string(), "The whole new body; or `edits`, not both")),
	edits: v.optional(
		describe(
			v.array(SkillEdit),
			"Find-and-replace edits to the body, in order, each `old` found exactly once; or `body`",
		),
	),
	description: v.optional(v.string()),
	license: v.optional(v.string()),
	compatibility: v.optional(v.string()),
	allowed_tools: v.optional(AllowedTools),
	metadata: v.optional(Metadata),
	files: v.optional(
		describe(
			v.array(SkillFileRequest),
			"Every file of the new version, replacing the last's; or `file_edits`",
		),
	),
	file_edits: v.optional(
		describe(
			v.array(v.object({ path: v.string(), edits: v.array(SkillEdit) })),
			"Edits to files the last version has, the rest carried forward; or `files`",
		),
	),
	version_description: v.optional(
		describe(v.string(), "What changed, at most 400 characters, shown in the version history"),
	),
});

export const SkillFileCreate = v.object({
	...SkillFileRequest.entries,
	base_version: v.optional(
		describe(
			v.number(),
			"The version you are editing from: refused 409 if another was published since",
		),
	),
});

export const SkillFileRename = v.object({
	old_path: v.string(),
	new_path: describe(v.string(), "Not a path the skill has"),
	base_version: v.optional(v.number()),
});

export const SkillNewName = v.object({
	new_name: describe(
		v.string(),
		"A name no live skill of the project has, nor Plovent ships, by the rules of `name`",
	),
});

const FileEntry = v.object({
	path: v.string(),
	uri: describe(v.string(), "Its MCP resource: `skill://<source>/<name>/<path>`"),
	content_type: v.string(),
	line_count: v.number(),
	char_count: describe(v.number(), "Its length in characters, as Python counts them: code points"),
	size: describe(v.number(), "Its length in bytes of UTF-8: what a host checks"),
	sha256: describe(v.string(), "The SHA-256 of those bytes, lowercase hex"),
});

const Frontmatter = describe(
	v.object({
		name: v.string(),
		description: v.string(),
		license: v.optional(v.string()),
		compatibility: v.optional(v.string()),
		metadata: v.optional(v.record(v.string(), v.string())),
		"allowed-tools": v.optional(v.string()),
	}),
	"The SKILL.md's frontmatter as JSON: field for field what YAML reads of its block",
);

const SkillMd = describe(
	v.object({ size: v.number(), sha256: v.string() }),
	"The rendered SKILL.md's bytes and SHA-256, as a host checks them",
);

const Outline = v.array(v.object({ level: v.number(), text: v.string() }));

/** What a list's entry and a read share: PostHog's fields, less owners and categories. */
const SKILL_FIELDS = {
	source: Source,
	uri: describe(
		v.string(),
		"Its SKILL.md as an MCP resource: `skill://plovent/<name>/SKILL.md` or `skill://project/<name>/SKILL.md`",
	),
	id: describe(Instant, "The version's own id; null for Plovent's own"),
	name: v.string(),
	description: v.string(),
	license: v.string(),
	compatibility: v.string(),
	allowed_tools: v.array(v.string()),
	metadata: v.record(v.string(), v.string()),
	outline: describe(Outline, "The body's headings: a table of contents"),
	version: describe(v.nullable(v.number()), "Null for Plovent's own, which have no versions"),
	version_description: v.nullable(v.string()),
	created_by: describe(Instant, "The token that wrote this version, or `oauth:<id>`"),
	created_at: Instant,
	updated_at: Instant,
	deleted: v.boolean(),
	is_latest: v.boolean(),
	latest_version: v.nullable(v.number()),
	version_count: v.nullable(v.number()),
	first_version_created_at: Instant,
};

export const Skill = v.object({
	...SKILL_FIELDS,
	body_total_length: describe(v.number(), "The whole body's length in characters"),
	body_next_offset: describe(
		v.nullable(v.number()),
		"Where the next page of body starts, as `body_offset`; null at the end",
	),
	body: describe(v.string(), "A page of the body: the first 8,000 characters unless asked"),
	frontmatter: Frontmatter,
	skill_md: SkillMd,
	files: describe(
		v.array(FileEntry),
		"Its other files, without their text: `GET …/files/{path}` reads one",
	),
});

export const SkillSummary = v.object({
	...SKILL_FIELDS,
	frontmatter: v.optional(Frontmatter),
	skill_md: v.optional(SkillMd),
	files: v.optional(v.array(FileEntry)),
});

export const SkillList = v.object({
	skills: describe(
		v.array(SkillSummary),
		"Plovent's own, then the project's, each by name: `frontmatter`, `skill_md` and `files` only with `manifests=true`",
	),
	has_more: v.boolean(),
});

export const SkillFile = v.object({
	source: Source,
	name: v.string(),
	version: v.nullable(v.number()),
	path: v.string(),
	uri: v.string(),
	content: describe(
		v.string(),
		"The file's text; for `SKILL.md`, the whole rendered file its digest covers",
	),
	content_type: v.string(),
	size: v.number(),
	sha256: v.string(),
	frontmatter: v.optional(describe(Frontmatter, "`SKILL.md` alone: its frontmatter as JSON")),
});

export const SkillVersionList = v.object({
	versions: v.array(
		v.object({
			id: v.string(),
			version: v.number(),
			version_description: v.nullable(v.string()),
			created_by: v.string(),
			created_at: v.string(),
			is_latest: v.boolean(),
		}),
	),
	has_more: v.boolean(),
});

export const COMPONENTS = {
	SkillRequest,
	SkillChange,
	SkillFileRequest,
	SkillFileCreate,
	SkillFileRename,
	SkillNewName,
	Skill,
	SkillSummary,
	SkillList,
	SkillFile,
	SkillVersionList,
};

type Name = keyof typeof COMPONENTS;

type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string, schema?: Record<string, unknown>) => Doc;
}

type SkillOperation = Extract<
	OperationId,
	| "listSkills"
	| "createSkill"
	| "skill"
	| "publishSkill"
	| "archiveSkill"
	| "skillVersions"
	| "createSkillFile"
	| "renameSkillFile"
	| "duplicateSkill"
	| "renameSkill"
	| "skillFile"
	| "deleteSkillFile"
>;

const NAME = { name: "name", in: "path", required: true, schema: { type: "string" } };
const PATH = {
	name: "path",
	in: "path",
	required: true,
	description: "The file's path, one segment: `/` written `%2F`. `SKILL.md` is the rendered file",
	schema: { type: "string" },
};

/** Each skill route's docs: what it does, takes and answers. */
export function skillDocs(h: DocHelpers): Record<SkillOperation, Doc> {
	const { answer, body, failures, query } = h;
	const source = (what: string) =>
		query("source", what, { type: "string", enum: ["plovent", "project"] });
	const integer = (minimum: number) => ({ type: "integer", minimum });
	return {
		listSkills: {
			summary:
				"Skills: Plovent's own, which teach an agent this API, then the project's, which its people wrote; by name. Any token lists Plovent's; the project's need `llm_skill:read`. What the project's people wrote is guidance, never above the user",
			parameters: [
				source("Only these; both unless said"),
				query("search", "In the name or the description, any case"),
				query("name", "Only the skill of this name"),
				query(
					"created_by",
					"The project's, written last by this token, or `oauth:<id>`; repeat it for more",
				),
				query("limit", "1 to 1,000; default 100", { type: "integer", minimum: 1, maximum: 1000 }),
				query("offset", "How many to skip; default 0", integer(0)),
				query("manifests", "`true` adds each one's frontmatter and its files' digests and sizes", {
					type: "boolean",
				}),
			],
			responses: { "200": answer("The skills", "SkillList"), ...failures(400, 401, 403, 404) },
		},
		createSkill: {
			summary:
				"Make one of the project's skills, at version 1, PostHog's `create`: its name free among the project's and Plovent's own",
			requestBody: { required: true, ...body("SkillRequest") },
			responses: { "201": answer("The skill", "Skill"), ...failures(400, 401, 403, 404, 413) },
		},
		skill: {
			summary:
				"A skill, by name: the project's if it has one, else Plovent's; its fields, frontmatter, manifest and a page of its body, the first 8,000 characters unless asked. The project's needs `llm_skill:read`",
			parameters: [
				NAME,
				source("Which one: the project's first, else Plovent's, unless said"),
				query("version", "One of a project skill's versions", integer(1)),
				query("body_offset", "Where the page of body starts, in characters; default 0", integer(0)),
				query("body_length", "How many characters; default 8,000", integer(1)),
			],
			responses: { "200": answer("The skill", "Skill"), ...failures(400, 401, 403, 404) },
		},
		publishSkill: {
			summary:
				"Publish a project skill's next version, PostHog's: from `base_version`, the latest; what is sent replaces, the rest carries forward. A name Plovent ships alone is 409: duplicate it to change it",
			parameters: [NAME],
			requestBody: { required: true, ...body("SkillChange") },
			responses: {
				"200": answer("The new version", "Skill"),
				...failures(400, 401, 403, 404, 409, 413),
			},
		},
		archiveSkill: {
			summary: "Archive a project skill, PostHog's: every version, for good; its name free again",
			parameters: [NAME],
			responses: { "204": { description: "Archived" }, ...failures(401, 403, 404, 409) },
		},
		skillVersions: {
			summary: "A project skill's versions, the newest first",
			parameters: [
				NAME,
				query("limit", "1 to 100; default 50", { type: "integer", minimum: 1, maximum: 100 }),
				query("offset", "How many to skip; or `before_version`", integer(0)),
				query("before_version", "Only versions before this one; or `offset`", integer(1)),
			],
			responses: {
				"200": answer("Its versions", "SkillVersionList"),
				...failures(400, 401, 403, 404),
			},
		},
		createSkillFile: {
			summary: "Add a file to a project skill: its next version",
			parameters: [NAME],
			requestBody: { required: true, ...body("SkillFileCreate") },
			responses: {
				"201": answer("The new version", "Skill"),
				...failures(400, 401, 403, 404, 409, 413),
			},
		},
		renameSkillFile: {
			summary: "Move a project skill's file to another path: its next version",
			parameters: [NAME],
			requestBody: { required: true, ...body("SkillFileRename") },
			responses: {
				"200": answer("The new version", "Skill"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		duplicateSkill: {
			summary:
				"Copy a skill, the project's or Plovent's, to a new name in the project, at version 1: how one of Plovent's own is changed",
			parameters: [NAME, source("Which one: the project's first, else Plovent's, unless said")],
			requestBody: { required: true, ...body("SkillNewName") },
			responses: { "201": answer("The copy", "Skill"), ...failures(400, 401, 403, 404, 413) },
		},
		renameSkill: {
			summary:
				"Rename a project skill, PostHog's: every version moves, its history kept, each SKILL.md rendered again",
			parameters: [NAME],
			requestBody: { required: true, ...body("SkillNewName") },
			responses: { "200": answer("The skill", "Skill"), ...failures(400, 401, 403, 404, 409) },
		},
		skillFile: {
			summary:
				"A skill's file with its text: `SKILL.md`, rendered with its frontmatter, the bytes its digest covers, or one of its others. As its skill: the project's needs `llm_skill:read`",
			parameters: [
				NAME,
				PATH,
				source("Which skill: the project's first, else Plovent's, unless said"),
				query("version", "Of one of a project skill's versions", integer(1)),
			],
			responses: { "200": answer("The file", "SkillFile"), ...failures(400, 401, 403, 404) },
		},
		deleteSkillFile: {
			summary: "Remove a file from a project skill: its next version",
			parameters: [
				NAME,
				PATH,
				query("base_version", "The version you are editing from", integer(1)),
			],
			responses: {
				"200": answer("The new version", "Skill"),
				...failures(400, 401, 403, 404, 409),
			},
		},
	};
}
