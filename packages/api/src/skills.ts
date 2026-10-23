/**
 * Skills (API.md §5.44): Plovent's own, compiled in (`@plovent/skills`),
 * which any token reads, and the project's, kept in its library object,
 * which need `llm_skill:read` to read and `llm_skill:write` to write.
 * PostHog's `LLMSkillViewSet` (`products/skills/backend/api/skills.py`,
 * `skill_serializers.py` at `019dfc5109`) under `/v0/skills`, by name: its
 * fields, its checks in their order and words, its misses, which answer
 * from what the caller can list, and its conflicts.
 *
 * One name space, two sources: a name resolves to the project's skill, else
 * to Plovent's; `?source=` says which. A new or renamed project skill may
 * not take a name Plovent ships, as PostHog's may not take one it bundles;
 * one that a later release starts shipping keeps working.
 *
 * What a skill holds is what every later agent reads as guidance, so a write
 * is refused where its text hides characters from the person reviewing it,
 * and a limited credential's write is made only when a person with full
 * access approves it (`review`; §5.45's change requests).
 */

import {
	isRefused,
	type LibraryClient,
	type SkillFileInput,
	type SkillVersionView,
	type StoredSkill,
} from "@plovent/library";
import {
	allowedToolProblem,
	bodyPage,
	closeMatches,
	DEFAULT_BODY_PAGE_LENGTH,
	frontmatterDocument,
	isShippedName,
	isWellFormed,
	MAX_BODY_BYTES,
	MAX_COMPATIBILITY_LENGTH,
	MAX_CONTENT_TYPE_LENGTH,
	MAX_DESCRIPTION_LENGTH,
	MAX_FILE_BYTES,
	MAX_FILE_COUNT,
	MAX_LICENSE_LENGTH,
	MAX_PATH_LENGTH,
	MAX_SKILL_NAME_LENGTH,
	MAX_VERSION_DESCRIPTION_LENGTH,
	metadataProblem,
	normalizeSkillFilePath,
	renderSkillMd,
	SHIPPED_SKILLS,
	type ShippedSkill,
	SKILL_MD,
	type SkillFrontmatter,
	shippedSkill,
	shippedSkillMd,
	skillNameProblem,
	SkillPathError,
	utf8Size,
} from "@plovent/skills";
import { visibleText } from "@plovent/schema";
import {
	charField,
	DRF,
	objectBody,
	onlyFields,
	pyStrip,
	pythonType,
	refusalError,
} from "./drf.ts";
import { ApiError, invalid, missingScope, notConfigured } from "./errors.ts";
import { one, readParams } from "./params.ts";
import { wholeParam } from "./savedinsights.ts";
import type { Scope } from "./scopes.ts";
import { iso } from "./time.ts";

type Json = Record<string, unknown>;
type Source = "plovent" | "project";

/** `SKILLS_MAX_BYTES` unless set: what a project's distinct skill bodies and files hold, at most. */
export const DEFAULT_SKILLS_MAX_BYTES = 1_073_741_824;

/** PostHog's `MAX_SKILL_NAME_SUGGESTIONS`, `SKILL_NAME_SUGGESTION_CUTOFF` and `MAX_SKILL_NAME_MATCH_CANDIDATES`. */
const SUGGESTIONS = 3;
const SUGGESTION_CUTOFF = 0.6;
const SUGGESTION_CANDIDATES = 500;

/** PostHog's `DEFAULT_VERSION_PAGE_SIZE`, and a list's page. */
const VERSIONS_DEFAULT = 50;
const VERSIONS_MOST = 100;
const LIST_DEFAULT = 100;
const LIST_MOST = 1000;

/** What a request about skills is answered with. */
export interface SkillsContext {
	/** The project's library object; without it, only Plovent's own skills answer. */
	library: LibraryClient | undefined;
	/** Who writes, and when. */
	by: string;
	now: number;
	/** `SKILLS_MAX_BYTES`, as the project's vars set it. */
	storeMaxBytes: number;
	/** Whether the caller holds a scope its operation lists: the router answers it. */
	holds: (scope: Scope) => boolean;
	/**
	 * Called before a write reaches the library, once what it sends is
	 * checked: a limited credential's write throws there, and is asked of a
	 * person instead (§5.44, §5.45). Absent, every write is made.
	 */
	review?: () => void;
}

/** `SKILLS_MAX_BYTES` read: a positive whole number of bytes, else the default. */
export function skillsMaxBytes(value: string | number | undefined): number {
	const n = Number(value ?? DEFAULT_SKILLS_MAX_BYTES);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SKILLS_MAX_BYTES;
}

// ---------------------------------------------------------------------------
// URIs, as MCP's Skills extension addresses a skill's files (SEP-2640).

/** A path in a URI: each segment percent-encoded, `/` between them. */
export const encodeSkillPath = (path: string): string =>
	path.split("/").map(encodeURIComponent).join("/");

/** A file's MCP resource: `skill://plovent/<name>/<path>` or `skill://project/<name>/<path>`. */
export const skillUri = (source: Source, name: string, path: string = SKILL_MD): string =>
	`skill://${source}/${name}/${encodeSkillPath(path)}`;

// ---------------------------------------------------------------------------
// Answers.

function libraryOf(ctx: SkillsContext): LibraryClient {
	if (!ctx.library)
		throw notConfigured(
			"the project's skills need the LIBRARY Durable Object, which this deployment has not bound; Plovent's own skills answer without it",
		);
	return ctx.library;
}

/** A project skill's fields, PostHog's order, less what a list leaves out. */
function projectFields(skill: SkillVersionView): Json {
	return {
		source: "project",
		uri: skillUri("project", skill.name),
		id: skill.id,
		name: skill.name,
		description: skill.description,
		license: skill.license,
		compatibility: skill.compatibility,
		allowed_tools: skill.allowed_tools,
		metadata: skill.metadata,
		outline: skill.outline,
		version: skill.version,
		version_description: skill.version_description,
		created_by: skill.created_by,
		created_at: iso(skill.created_at),
		updated_at: iso(skill.updated_at),
		deleted: skill.deleted,
		is_latest: skill.is_latest,
		latest_version: skill.latest_version,
		version_count: skill.version_count,
		first_version_created_at: iso(skill.first_version_created_at),
	};
}

/** A project skill's frontmatter, as its SKILL.md's block reads: its version written in. */
function projectFrontmatter(skill: SkillVersionView): SkillFrontmatter {
	return frontmatterDocument({
		name: skill.name,
		description: skill.description,
		license: skill.license,
		compatibility: skill.compatibility,
		allowed_tools: skill.allowed_tools,
		metadata: skill.metadata,
		version: skill.version,
	});
}

function projectManifest(skill: SkillVersionView): Json {
	return {
		frontmatter: projectFrontmatter(skill),
		skill_md: { size: skill.skill_md.size, sha256: skill.skill_md.sha256 },
		files: skill.files.map((file) => ({
			path: file.path,
			uri: skillUri("project", skill.name, file.path),
			content_type: file.content_type,
			line_count: file.line_count,
			char_count: file.char_count,
			size: file.size,
			sha256: file.sha256,
		})),
	};
}

/** A shipped skill's fields, as a project's are shown: no version, no writer. */
function shippedFields(skill: ShippedSkill): Json {
	const { frontmatter } = skill;
	const tools = frontmatter["allowed-tools"];
	return {
		source: "plovent",
		uri: skillUri("plovent", skill.name),
		id: null,
		name: skill.name,
		description: frontmatter.description,
		license: frontmatter.license ?? "",
		compatibility: frontmatter.compatibility ?? "",
		allowed_tools: tools ? tools.split(" ") : [],
		metadata: frontmatter.metadata ?? {},
		outline: skill.outline,
		version: null,
		version_description: null,
		created_by: null,
		created_at: null,
		updated_at: null,
		deleted: false,
		is_latest: true,
		latest_version: null,
		version_count: null,
		first_version_created_at: null,
	};
}

function shippedManifest(skill: ShippedSkill): Json {
	return {
		frontmatter: skill.frontmatter,
		skill_md: { size: skill.skill_md.size, sha256: skill.skill_md.sha256 },
		files: skill.files.map((file) => ({
			path: file.path,
			uri: skillUri("plovent", skill.name, file.path),
			content_type: file.content_type,
			line_count: file.line_count,
			char_count: file.char_count,
			size: file.size,
			sha256: file.sha256,
		})),
	};
}

/** A skill read whole, its body paged where asked: PostHog's `LLMSkillSerializer`. */
function skillJson(
	fields: Json,
	manifest: Json,
	body: string,
	page: { offset: number; length: number } | null,
): Json {
	const paged = page
		? bodyPage(body, page.offset, page.length)
		: { body, body_total_length: bodyPage(body).body_total_length, body_next_offset: null };
	const { source, uri, id, name, description, ...rest } = fields;
	return {
		source,
		uri,
		id,
		name,
		description,
		body_total_length: paged.body_total_length,
		body_next_offset: paged.body_next_offset,
		body: paged.body,
		...rest,
		...manifest,
	};
}

/** A project skill as a write answers it: its whole body, as PostHog's serializer answers one unpaged. */
export const writtenSkillJson = (skill: StoredSkill): Json =>
	skillJson(projectFields(skill), projectManifest(skill), skill.body, null);

// ---------------------------------------------------------------------------
// Misses: from what the caller can list (PostHog's `_skill_not_found_response`).

async function namesListed(
	ctx: SkillsContext,
	project: boolean,
	shipped: boolean,
): Promise<string[]> {
	const names = shipped ? SHIPPED_SKILLS.map((skill) => skill.name) : [];
	if (project && ctx.library && ctx.holds("llm_skill:read"))
		names.push(...(await ctx.library.skillNames(SUGGESTION_CANDIDATES)));
	return [...new Set(names)].slice(0, SUGGESTION_CANDIDATES);
}

/** PostHog's 404 for a name: near-misses the caller can read, at most three. */
async function noSkill(
	ctx: SkillsContext,
	name: string,
	among: { project: boolean; shipped: boolean },
): Promise<ApiError> {
	const suggestions = closeMatches(
		name,
		await namesListed(ctx, among.project, among.shipped),
		SUGGESTIONS,
		SUGGESTION_CUTOFF,
	);
	let detail = `Skill with name '${name}' not found.`;
	if (suggestions.length > 0)
		detail += ` Did you mean ${suggestions.map((one) => `'${one}'`).join(", ")}?`;
	return new ApiError(404, {
		type: "invalid_request",
		code: "not_found",
		detail,
		extra: { skill_name: name, suggestions },
	});
}

/** PostHog's 404 for a version: the versions the skill has. */
const noVersion = (name: string, version: number, versions: readonly number[]): ApiError =>
	new ApiError(404, {
		type: "invalid_request",
		code: "not_found",
		detail: `Skill with name '${name}' has no version ${version}. Available versions: ${versions.join(", ")}.`,
		extra: { skill_name: name, available_versions: versions },
	});

/** A write to a name Plovent ships, which the project has no skill of. */
const shippedOnly = (name: string): ApiError =>
	new ApiError(409, {
		type: "invalid_request",
		code: "conflict",
		detail: `Plovent ships '${name}': duplicate it (\`POST /v0/skills/${name}/duplicate\`) to change it`,
	});

/** A write the project has no skill for: Plovent's own is 409, anything else PostHog's 404. */
async function noProjectSkill(ctx: SkillsContext, name: string): Promise<ApiError> {
	if (isShippedName(name)) return shippedOnly(name);
	return noSkill(ctx, name, { project: true, shipped: false });
}

// ---------------------------------------------------------------------------
// Parameters and fields, in DRF's words.

/** DRF's `IntegerField(min_value=…)`, of a query parameter. */
function intParam(params: URLSearchParams, name: string, min: number): number | undefined {
	const value = one(params, name, 16);
	if (value === undefined) return undefined;
	if (!/^-?\d+$/.test(value)) throw invalid("invalid", DRF.integer, name);
	const n = Number(value);
	if (n < min)
		throw invalid("min_value", `Ensure this value is greater than or equal to ${min}.`, name);
	return n;
}

function sourceParam(params: URLSearchParams): Source | undefined {
	const value = one(params, "source", 16);
	if (value === undefined) return undefined;
	if (value !== "plovent" && value !== "project")
		throw invalid("invalid_choice", DRF.choice(value), "source");
	return value;
}

function boolParam(params: URLSearchParams, name: string): boolean | undefined {
	const value = one(params, name, 8);
	if (value === undefined) return undefined;
	if (value !== "true" && value !== "false")
		throw invalid("invalid", `\`${name}\` must be \`true\` or \`false\``, name);
	return value === "true";
}

/** A nested field's name: `files[0].path`, or `path` at the top. */
const sub = (attr: string, key: string): string => (attr ? `${attr}.${key}` : key);

/** A field a body must hold, DRF's "This field is required." otherwise. */
function present(body: Json, key: string, attr = key): unknown {
	if (!Object.hasOwn(body, key) || body[key] === undefined)
		throw invalid("required", DRF.required, attr);
	return body[key];
}

/** Every string in a body whole: a half of a surrogate pair cannot be written as UTF-8. */
function checkWellFormed(value: unknown, attr: string): void {
	if (typeof value === "string") {
		if (!isWellFormed(value))
			throw invalid(
				"invalid",
				"This text holds half of a surrogate pair, which is not Unicode.",
				attr || undefined,
			);
		const hidden = hiddenCharacter(value);
		if (hidden)
			throw invalid(
				"hidden_characters",
				`This text holds ${hidden}, which a person reading it cannot see and a model still reads: a skill is guidance every later agent follows, so it holds only what its reviewer sees. Take it out.`,
				attr || undefined,
			);
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((item, index) => checkWellFormed(item, `${attr}[${index}]`));
		return;
	}
	if (value !== null && typeof value === "object")
		for (const [key, item] of Object.entries(value)) {
			checkWellFormed(key, attr);
			checkWellFormed(item, attr ? `${attr}.${key}` : key);
		}
}

/**
 * The first character of a text a person cannot see and a model still
 * reads, as `visibleText` (`@plovent/schema`) finds them — tag characters,
 * bidirectional controls, zero-width and other format characters, controls
 * but tab and line breaks, stray variation selectors, line and paragraph
 * separators — named with where it is; null where there is none. An emoji's
 * joiner and a joiner between letters are text, and kept.
 */
function hiddenCharacter(text: string): string | null {
	const seen = visibleText(text);
	if (seen.removed === 0) return null;
	let at = 0;
	while (at < text.length && text[at] === seen.text[at]) at++;
	const code = (text.codePointAt(at) ?? 0).toString(16).toUpperCase().padStart(4, "0");
	const before = Array.from(text.slice(0, at)).length;
	return `U+${code} at character ${before + 1}`;
}

/**
 * A name a skill is to take, PostHog's `validate_new_skill_name_value`:
 * DRF's length first, then the reserved names, the pattern, and none Plovent
 * ships.
 */
function newName(value: unknown, attr: string): string {
	const name = charField(value, attr, { max: MAX_SKILL_NAME_LENGTH }) as string;
	const problem = skillNameProblem(name);
	if (problem) {
		const code = problem.includes("reserved")
			? "reserved_name"
			: problem.includes("characters or fewer")
				? "max_length"
				: "invalid_name";
		throw invalid(code, problem, attr);
	}
	if (isShippedName(name))
		throw invalid(
			"bundled_skill_name",
			`Plovent already ships a skill named '${name}'. Pick a different name.`,
			attr,
		);
	return name;
}

/** PostHog's `validate_skill_body_size`. */
function bodyField(value: unknown, attr: string): string {
	const body = charField(value, attr) as string;
	if (utf8Size(body) > MAX_BODY_BYTES)
		throw invalid("max_size", `Skill body must be ${MAX_BODY_BYTES} bytes or fewer.`, attr);
	return body;
}

/** DRF's `ListField(child=CharField(validators=[validate_allowed_tool]))`. */
function toolsField(value: unknown, attr: string): string[] {
	if (!Array.isArray(value))
		throw invalid(
			"not_a_list",
			`Expected a list of items but got type "${pythonType(value)}".`,
			attr,
		);
	return value.map((item, index) => {
		const tool = charField(item, `${attr}[${index}]`) as string;
		const problem = allowedToolProblem(tool);
		if (problem) throw invalid("invalid", problem, `${attr}[${index}]`);
		return tool;
	});
}

/** DRF's `DictField`, here strings to strings: the Agent Skills spec's `metadata`. */
function metadataField(value: unknown, attr: string): Record<string, string> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw invalid(
			"not_a_dict",
			`Expected a dictionary of items but got type "${pythonType(value)}".`,
			attr,
		);
	const entries = Object.entries(value);
	for (const [key, item] of entries) {
		const problem = metadataProblem(key, item);
		if (problem) throw invalid("invalid", problem, `${attr}.${key}`);
	}
	return Object.fromEntries(entries) as Record<string, string>;
}

/** PostHog's `validate_skill_file_path`, as DRF reports it: the field's own error. */
function pathField(value: unknown, attr: string): string {
	const path = charField(value, attr, { max: MAX_PATH_LENGTH }) as string;
	try {
		return normalizeSkillFilePath(path);
	} catch (error) {
		if (error instanceof SkillPathError) throw invalid("invalid", error.message, attr);
		throw error;
	}
}

/** PostHog's `LLMSkillFileInputSerializer`: a path, its text, and its type. */
function fileField(value: unknown, attr: string): SkillFileInput {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw invalid("invalid", DRF.notObject(value), attr);
	const file = value as Json;
	onlyFields(file, ["path", "content", "content_type"], "a skill's file");
	const path = pathField(present(file, "path", sub(attr, "path")), sub(attr, "path"));
	const content = charField(
		present(file, "content", sub(attr, "content")),
		sub(attr, "content"),
	) as string;
	if (utf8Size(content) > MAX_FILE_BYTES)
		throw invalid(
			"max_size",
			`File content must be ${MAX_FILE_BYTES} bytes or fewer.`,
			sub(attr, "content"),
		);
	const type =
		file.content_type === undefined
			? "text/plain"
			: (charField(file.content_type, sub(attr, "content_type"), {
					max: MAX_CONTENT_TYPE_LENGTH,
				}) as string);
	return { path, content, content_type: type };
}

/** PostHog's `_validate_files`: at most 200, each path once. */
function filesField(value: unknown, attr: string): SkillFileInput[] {
	if (!Array.isArray(value))
		throw invalid(
			"not_a_list",
			`Expected a list of items but got type "${pythonType(value)}".`,
			attr,
		);
	const files = value.map((item, index) => fileField(item, `${attr}[${index}]`));
	if (files.length > MAX_FILE_COUNT)
		throw invalid("max_count", `A skill may contain at most ${MAX_FILE_COUNT} files.`, attr);
	if (new Set(files.map((file) => file.path)).size !== files.length)
		throw invalid("invalid", "Duplicate file paths are not allowed.", attr);
	return files;
}

/** PostHog's `LLMSkillEditOperationSerializer`, a list of them, at least one. */
function editsField(value: unknown, attr: string): Array<{ old: string; new: string }> {
	if (!Array.isArray(value))
		throw invalid(
			"not_a_list",
			`Expected a list of items but got type "${pythonType(value)}".`,
			attr,
		);
	if (value.length === 0)
		throw invalid("invalid", "At least one edit operation is required.", attr);
	return value.map((item, index) => {
		const at = `${attr}[${index}]`;
		if (item === null || typeof item !== "object" || Array.isArray(item))
			throw invalid("invalid", DRF.notObject(item), at);
		const edit = item as Json;
		onlyFields(edit, ["old", "new"], "an edit");
		return {
			old: charField(present(edit, "old", `${at}.old`), `${at}.old`) as string,
			new: charField(present(edit, "new", `${at}.new`), `${at}.new`, {
				allowBlank: true,
			}) as string,
		};
	});
}

/** DRF's `IntegerField(min_value=1)`, of a body. */
function versionField(value: unknown, attr: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value))
		throw invalid("invalid", DRF.integer, attr);
	if (value < 1)
		throw invalid("min_value", "Ensure this value is greater than or equal to 1.", attr);
	return value;
}

function optionalChar(body: Json, key: string, max: number): string | undefined {
	if (body[key] === undefined) return undefined;
	return charField(body[key], key, { max, allowBlank: true }) as string;
}

// ---------------------------------------------------------------------------
// Reads.

type Resolved =
	| { source: "project"; skill: StoredSkill }
	| { source: "plovent"; skill: ShippedSkill };

/**
 * The skill a name means: the project's if it has one — which then needs
 * `llm_skill:read` — else Plovent's, unless `source` says. A miss answers
 * from what the caller can list.
 */
async function resolve(
	ctx: SkillsContext,
	name: string,
	source: Source | undefined,
	version: number | undefined,
): Promise<Resolved> {
	if (source !== "plovent" && ctx.library) {
		if (source === "project" && !ctx.holds("llm_skill:read")) throw missingScope("llm_skill:read");
		const found = await ctx.library.skill(name, version);
		if (found !== null) {
			if (!ctx.holds("llm_skill:read")) throw missingScope("llm_skill:read");
			if ("versions" in found) throw noVersion(name, version as number, found.versions);
			return { source: "project", skill: found.skill };
		}
	}
	return { source: "plovent", skill: await shippedOf(ctx, name, source, version) };
}

/** Once the project has no skill of the name: Plovent's, unless `source` asked for the project's. */
async function shippedOf(
	ctx: SkillsContext,
	name: string,
	source: Source | undefined,
	version: number | undefined,
): Promise<ShippedSkill> {
	if (source === "project") {
		if (!ctx.holds("llm_skill:read")) throw missingScope("llm_skill:read");
		libraryOf(ctx);
		throw await noSkill(ctx, name, { project: true, shipped: false });
	}
	const shipped = shippedSkill(name);
	if (!shipped) throw await noSkill(ctx, name, { project: source !== "plovent", shipped: true });
	if (version !== undefined)
		throw invalid(
			"invalid_value",
			"Plovent's own skills have no versions: leave `version` out",
			"version",
		);
	return shipped;
}

/** `GET /v0/skills/{name}`: PostHog's `get_by_name`, its first page of body 8,000 characters unless asked. */
export async function skillAt(ctx: SkillsContext, name: string, url: URL): Promise<Json> {
	const params = readParams(url, ["source", "version", "body_offset", "body_length"]);
	const source = sourceParam(params);
	const version = intParam(params, "version", 1);
	const page = {
		offset: intParam(params, "body_offset", 0) ?? 0,
		length: intParam(params, "body_length", 1) ?? DEFAULT_BODY_PAGE_LENGTH,
	};
	const found = await resolve(ctx, name, source, version);
	return found.source === "project"
		? skillJson(projectFields(found.skill), projectManifest(found.skill), found.skill.body, page)
		: skillJson(shippedFields(found.skill), shippedManifest(found.skill), found.skill.body, page);
}

/**
 * `GET /v0/skills`: Plovent's own, then the project's, each by name, a page;
 * the project's only with `llm_skill:read`. PostHog's list: no bodies;
 * `search` in the name or the description; with `manifests=true`, each
 * one's frontmatter and its files' digests, which MCP's `skills/list` asks.
 */
export async function listSkills(ctx: SkillsContext, url: URL): Promise<Json> {
	const params = readParams(url, [
		"source",
		"search",
		"name",
		"created_by",
		"limit",
		"offset",
		"manifests",
	]);
	const source = sourceParam(params);
	const searches = params.getAll("search");
	if (searches.length > 1)
		throw invalid("invalid_value", "`search` is given more than once", "search");
	const search = pyStrip(searches[0] ?? "").toLowerCase();
	const name = one(params, "name", 64);
	const createdBy = params.getAll("created_by");
	const limit = wholeParam(params, "limit", 1, LIST_MOST) ?? LIST_DEFAULT;
	const offset = wholeParam(params, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
	const manifests = boolParam(params, "manifests") ?? false;
	if (source === "project") {
		if (!ctx.holds("llm_skill:read")) throw missingScope("llm_skill:read");
		libraryOf(ctx);
	}
	const matches = (skillName: string, description: string) =>
		(name === undefined || skillName === name) &&
		(!search ||
			skillName.toLowerCase().includes(search) ||
			description.toLowerCase().includes(search));
	// Plovent's own have no writer, so naming one leaves them out.
	const shipped =
		source === "project" || createdBy.length > 0
			? []
			: SHIPPED_SKILLS.filter((skill) => matches(skill.name, skill.frontmatter.description));
	const own = shipped.slice(offset, offset + limit).map((skill) => ({
		...shippedFields(skill),
		...(manifests ? shippedManifest(skill) : {}),
	}));
	const reading = source !== "plovent" && ctx.library !== undefined && ctx.holds("llm_skill:read");
	if (!reading) return { skills: own, has_more: offset + limit < shipped.length };
	const page = await (ctx.library as LibraryClient).listSkills({
		...(search ? { search } : {}),
		...(name === undefined ? {} : { names: [name] }),
		...(createdBy.length > 0 ? { created_by: createdBy } : {}),
		limit: limit - own.length,
		offset: Math.max(0, offset - shipped.length),
	});
	return {
		skills: [
			...own,
			...page.skills.map((skill) => ({
				...projectFields(skill),
				...(manifests ? projectManifest(skill) : {}),
			})),
		],
		has_more: offset + limit < shipped.length || page.has_more,
	};
}

/** `GET /v0/skills/{name}/versions`: PostHog's `resolve_versions_page`, newest first. */
export async function skillVersions(ctx: SkillsContext, name: string, url: URL): Promise<Json> {
	const params = readParams(url, ["limit", "offset", "before_version"]);
	const limit = wholeParam(params, "limit", 1, VERSIONS_MOST) ?? VERSIONS_DEFAULT;
	const offset = intParam(params, "offset", 0);
	const before = intParam(params, "before_version", 1);
	if (offset !== undefined && before !== undefined)
		throw invalid("invalid", "Use either offset or before_version, not both.");
	const page = await libraryOf(ctx).skillVersions(name, {
		limit,
		...(offset === undefined ? {} : { offset }),
		...(before === undefined ? {} : { before_version: before }),
	});
	if (!page) {
		if (isShippedName(name))
			throw new ApiError(404, {
				type: "invalid_request",
				code: "not_found",
				detail: `'${name}' is one of Plovent's own skills, which have no versions; the project has no skill of that name`,
			});
		throw await noSkill(ctx, name, { project: true, shipped: false });
	}
	return {
		versions: page.versions.map((one) => ({ ...one, created_at: iso(one.created_at) })),
		has_more: page.has_more,
	};
}

/** PostHog's `get_file` path check: `..` or a leading `/` is no path. */
function filePathOf(raw: string): string {
	const path = raw.replace(/\/+$/, "");
	const normalized = path.replaceAll("\\", "/");
	if (normalized.split("/").includes("..") || normalized.startsWith("/"))
		throw invalid("invalid", "Invalid file path.");
	return path;
}

const noFile = (path: string, name: string): ApiError =>
	new ApiError(404, {
		type: "invalid_request",
		code: "not_found",
		detail: `File '${path}' not found in skill '${name}'.`,
	});

/**
 * `GET /v0/skills/{name}/files/{path}`: one file with its text, PostHog's
 * `get_file`; `SKILL.md`, the rendered file and its frontmatter, PostHog's
 * `skill-md` — the bytes a host checks against the digest.
 */
export async function skillFile(
	ctx: SkillsContext,
	name: string,
	raw: string,
	url: URL,
): Promise<Json> {
	const params = readParams(url, ["source", "version"]);
	const source = sourceParam(params);
	const version = intParam(params, "version", 1);
	const path = filePathOf(raw);
	if (path === SKILL_MD) {
		const found = await resolve(ctx, name, source, version);
		if (found.source === "project") {
			const skill = found.skill;
			const content = renderSkillMd(skill.frontmatter, skill.body);
			return {
				source: "project",
				name: skill.name,
				version: skill.version,
				path: SKILL_MD,
				uri: skillUri("project", skill.name),
				content,
				content_type: "text/markdown",
				size: skill.skill_md.size,
				sha256: skill.skill_md.sha256,
				frontmatter: projectFrontmatter(skill),
			};
		}
		const skill = found.skill;
		return {
			source: "plovent",
			name: skill.name,
			version: null,
			path: SKILL_MD,
			uri: skillUri("plovent", skill.name),
			content: shippedSkillMd(skill),
			content_type: "text/markdown",
			size: skill.skill_md.size,
			sha256: skill.skill_md.sha256,
			frontmatter: skill.frontmatter,
		};
	}
	if (source !== "plovent" && ctx.library) {
		if (source === "project" && !ctx.holds("llm_skill:read")) throw missingScope("llm_skill:read");
		const found = await ctx.library.skillFile(name, path, version);
		if (found !== null) {
			if (!ctx.holds("llm_skill:read")) throw missingScope("llm_skill:read");
			if ("versions" in found) throw noVersion(name, version as number, found.versions);
			if (!found.file) throw noFile(path, name);
			const { content, ...file } = found.file;
			return {
				source: "project",
				name,
				version: found.version,
				path: file.path,
				uri: skillUri("project", name, file.path),
				content,
				content_type: file.content_type,
				size: file.size,
				sha256: file.sha256,
			};
		}
	}
	const skill = await shippedOf(ctx, name, source, version);
	const file = skill.files.find((one) => one.path === path);
	if (!file) throw noFile(path, name);
	return {
		source: "plovent",
		name,
		version: null,
		path: file.path,
		uri: skillUri("plovent", name, file.path),
		content: file.content,
		content_type: file.content_type,
		size: file.size,
		sha256: file.sha256,
	};
}

// ---------------------------------------------------------------------------
// Writes: the project's alone.

const CREATE_FIELDS = [
	"name",
	"description",
	"body",
	"license",
	"compatibility",
	"allowed_tools",
	"metadata",
	"files",
];

/** PostHog's fields Plovent leaves out, said so by name. */
const NOT_HERE: Record<string, string> = {
	owners:
		"`owners` is PostHog's: Plovent has no people to own a skill; `created_by` says which token wrote each version",
	category: "`category` is PostHog's, set by its Signals and ReviewHog: Plovent has neither",
};

/** `POST /v0/skills`: PostHog's `create`, its fields in its serializer's order; 201 at version 1. */
export async function createSkill(ctx: SkillsContext, raw: unknown): Promise<Json> {
	const body = objectBody(raw);
	onlyFields(body, CREATE_FIELDS, "a skill", NOT_HERE);
	checkWellFormed(body, "");
	const name = newName(present(body, "name"), "name");
	const description = charField(present(body, "description"), "description", {
		max: MAX_DESCRIPTION_LENGTH,
	}) as string;
	const text = bodyField(present(body, "body"), "body");
	const license = optionalChar(body, "license", MAX_LICENSE_LENGTH) ?? "";
	const compatibility = optionalChar(body, "compatibility", MAX_COMPATIBILITY_LENGTH) ?? "";
	const tools =
		body.allowed_tools === undefined ? [] : toolsField(body.allowed_tools, "allowed_tools");
	const metadata = body.metadata === undefined ? {} : metadataField(body.metadata, "metadata");
	const files = body.files === undefined ? [] : filesField(body.files, "files");
	const library = libraryOf(ctx);
	ctx.review?.();
	const made = await library.createSkill({
		name,
		description,
		body: text,
		license,
		compatibility,
		allowed_tools: tools,
		metadata,
		files,
		by: ctx.by,
		now: ctx.now,
		store_max_bytes: ctx.storeMaxBytes,
	});
	if (isRefused(made)) throw refusalError(made.refused);
	return writtenSkillJson(made);
}

const PUBLISH_FIELDS = [
	"body",
	"edits",
	"description",
	"license",
	"compatibility",
	"allowed_tools",
	"metadata",
	"files",
	"file_edits",
	"base_version",
	"version_description",
];

/**
 * `PATCH /v0/skills/{name}`: PostHog's publish — the next version from
 * `base_version`; `body` or `edits`, `files` or `file_edits`; the rest
 * carried forward. A name is the rename route's to change.
 */
export async function publishSkill(ctx: SkillsContext, name: string, raw: unknown): Promise<Json> {
	const library = libraryOf(ctx);
	const body = objectBody(raw);
	if ("name" in body)
		throw invalid("immutable", "Use the rename endpoint to change a skill's name.", "name");
	onlyFields(body, PUBLISH_FIELDS, "a skill's new version", NOT_HERE);
	checkWellFormed(body, "");
	const text = body.body === undefined ? undefined : bodyField(body.body, "body");
	const edits = body.edits === undefined ? undefined : editsField(body.edits, "edits");
	const description =
		body.description === undefined
			? undefined
			: (charField(body.description, "description", { max: MAX_DESCRIPTION_LENGTH }) as string);
	const license = optionalChar(body, "license", MAX_LICENSE_LENGTH);
	const compatibility = optionalChar(body, "compatibility", MAX_COMPATIBILITY_LENGTH);
	const tools =
		body.allowed_tools === undefined ? undefined : toolsField(body.allowed_tools, "allowed_tools");
	const metadata =
		body.metadata === undefined ? undefined : metadataField(body.metadata, "metadata");
	const files = body.files === undefined ? undefined : filesField(body.files, "files");
	let fileEdits: Array<{ path: string; edits: Array<{ old: string; new: string }> }> | undefined;
	if (body.file_edits !== undefined) {
		if (!Array.isArray(body.file_edits))
			throw invalid(
				"not_a_list",
				`Expected a list of items but got type "${pythonType(body.file_edits)}".`,
				"file_edits",
			);
		if (body.file_edits.length === 0)
			throw invalid("invalid", "At least one file_edits entry is required.", "file_edits");
		fileEdits = body.file_edits.map((item: unknown, index: number) => {
			const at = `file_edits[${index}]`;
			if (item === null || typeof item !== "object" || Array.isArray(item))
				throw invalid("invalid", DRF.notObject(item), at);
			const entry = item as Json;
			onlyFields(entry, ["path", "edits"], "a file's edits");
			return {
				path: pathField(present(entry, "path", `${at}.path`), `${at}.path`),
				edits: editsField(present(entry, "edits", `${at}.edits`), `${at}.edits`),
			};
		});
		if (new Set(fileEdits.map((entry) => entry.path)).size !== fileEdits.length)
			throw invalid("invalid", "Duplicate file paths are not allowed in file_edits.", "file_edits");
	}
	const base =
		body.base_version === undefined ? undefined : versionField(body.base_version, "base_version");
	let versionDescription: string | null | undefined;
	if (body.version_description !== undefined) {
		const note = charField(body.version_description, "version_description", {
			max: MAX_VERSION_DESCRIPTION_LENGTH,
			allowBlank: true,
		}) as string;
		versionDescription = note || null;
	}
	if (text !== undefined && edits !== undefined)
		throw invalid("invalid", "Provide either 'body' or 'edits', not both.");
	if (files !== undefined && fileEdits !== undefined)
		throw invalid("invalid", "Provide either 'files' or 'file_edits', not both.");
	if (base === undefined) throw invalid("required", DRF.required, "base_version");
	ctx.review?.();
	const published = await library.publishSkill(name, {
		base_version: base,
		...(text === undefined ? {} : { body: text }),
		...(edits === undefined ? {} : { edits }),
		...(description === undefined ? {} : { description }),
		...(license === undefined ? {} : { license }),
		...(compatibility === undefined ? {} : { compatibility }),
		...(tools === undefined ? {} : { allowed_tools: tools }),
		...(metadata === undefined ? {} : { metadata }),
		...(files === undefined ? {} : { files }),
		...(fileEdits === undefined ? {} : { file_edits: fileEdits }),
		...(versionDescription === undefined ? {} : { version_description: versionDescription }),
		by: ctx.by,
		now: ctx.now,
		store_max_bytes: ctx.storeMaxBytes,
	});
	if (published === null) throw await noProjectSkill(ctx, name);
	if (isRefused(published)) throw refusalError(published.refused);
	return writtenSkillJson(published);
}

/** `DELETE /v0/skills/{name}`: PostHog's `archive`, every version; 204. */
export async function archiveSkill(ctx: SkillsContext, name: string): Promise<void> {
	const library = libraryOf(ctx);
	ctx.review?.();
	const archived = await library.archiveSkill(name, ctx.now);
	if (archived === null) throw await noProjectSkill(ctx, name);
}

/** A file write's `base_version`, PostHog's: optional, then checked. */
function baseVersionOf(body: Json): number | undefined {
	return body.base_version === undefined
		? undefined
		: versionField(body.base_version, "base_version");
}

/** `POST /v0/skills/{name}/files`: PostHog's `create_file`, the next version; 201. */
export async function createSkillFile(
	ctx: SkillsContext,
	name: string,
	raw: unknown,
): Promise<Json> {
	const library = libraryOf(ctx);
	const body = objectBody(raw);
	onlyFields(body, ["path", "content", "content_type", "base_version"], "a skill's new file");
	checkWellFormed(body, "");
	const { base_version: _base, ...file } = body;
	const input = fileField(file, "");
	const base = baseVersionOf(body);
	ctx.review?.();
	const written = await library.createSkillFile(name, input, {
		...(base === undefined ? {} : { base_version: base }),
		by: ctx.by,
		now: ctx.now,
		store_max_bytes: ctx.storeMaxBytes,
	});
	if (written === null) throw await noProjectSkill(ctx, name);
	if (isRefused(written)) throw refusalError(written.refused);
	return writtenSkillJson(written);
}

/** `DELETE /v0/skills/{name}/files/{path}`: PostHog's `delete_file`, the next version. */
export async function deleteSkillFile(
	ctx: SkillsContext,
	name: string,
	raw: string,
	url: URL,
): Promise<Json> {
	const library = libraryOf(ctx);
	const path = filePathOf(raw);
	const params = readParams(url, ["base_version"]);
	const base = intParam(params, "base_version", 1);
	ctx.review?.();
	const written = await library.deleteSkillFile(name, path, {
		...(base === undefined ? {} : { base_version: base }),
		by: ctx.by,
		now: ctx.now,
		store_max_bytes: ctx.storeMaxBytes,
	});
	if (written === null) throw await noProjectSkill(ctx, name);
	if (isRefused(written)) throw refusalError(written.refused);
	return writtenSkillJson(written);
}

/** `POST /v0/skills/{name}/files_rename`: PostHog's `rename_file`, the next version. */
export async function renameSkillFile(
	ctx: SkillsContext,
	name: string,
	raw: unknown,
): Promise<Json> {
	const library = libraryOf(ctx);
	const body = objectBody(raw);
	onlyFields(body, ["old_path", "new_path", "base_version"], "a file's rename");
	checkWellFormed(body, "");
	const oldPath = pathField(present(body, "old_path"), "old_path");
	const newPath = pathField(present(body, "new_path"), "new_path");
	const base = baseVersionOf(body);
	if (oldPath === newPath) throw invalid("invalid", "new_path must differ from old_path.");
	ctx.review?.();
	const written = await library.renameSkillFile(name, oldPath, newPath, {
		...(base === undefined ? {} : { base_version: base }),
		by: ctx.by,
		now: ctx.now,
		store_max_bytes: ctx.storeMaxBytes,
	});
	if (written === null) throw await noProjectSkill(ctx, name);
	if (isRefused(written)) throw refusalError(written.refused);
	return writtenSkillJson(written);
}

/** A body's `new_name`, PostHog's `LLMSkillDuplicateSerializer` and `LLMSkillRenameSerializer`. */
function newNameOf(raw: unknown, what: string): string {
	const body = objectBody(raw);
	onlyFields(body, ["new_name"], what);
	checkWellFormed(body, "");
	return newName(present(body, "new_name"), "new_name");
}

/**
 * `POST /v0/skills/{name}/duplicate`: PostHog's `duplicate` — the latest
 * version copied to a new name at version 1 — of the project's skill, or of
 * Plovent's, which is how one of Plovent's own is changed; 201.
 */
export async function duplicateSkill(
	ctx: SkillsContext,
	name: string,
	raw: unknown,
	url: URL,
): Promise<Json> {
	const library = libraryOf(ctx);
	const params = readParams(url, ["source"]);
	const source = sourceParam(params);
	const target = newNameOf(raw, "a skill's copy");
	ctx.review?.();
	const writer = { by: ctx.by, now: ctx.now, store_max_bytes: ctx.storeMaxBytes };
	if (source !== "plovent") {
		const copied = await library.duplicateSkill(name, target, writer);
		if (copied !== null) {
			if (isRefused(copied)) throw refusalError(copied.refused);
			return writtenSkillJson(copied);
		}
		if (source === "project") throw await noSkill(ctx, name, { project: true, shipped: false });
	}
	const shipped = shippedSkill(name);
	if (!shipped) throw await noSkill(ctx, name, { project: source !== "plovent", shipped: true });
	const tools = shipped.frontmatter["allowed-tools"];
	const made = await library.createSkill({
		name: target,
		description: shipped.frontmatter.description,
		body: shipped.body,
		license: shipped.frontmatter.license ?? "",
		compatibility: shipped.frontmatter.compatibility ?? "",
		allowed_tools: tools ? tools.split(" ") : [],
		metadata: shipped.frontmatter.metadata ?? {},
		files: shipped.files.map((file) => ({
			path: file.path,
			content: file.content,
			content_type: file.content_type,
		})),
		...writer,
	});
	if (isRefused(made)) {
		const refusal =
			made.refused.attr === "name" ? { ...made.refused, attr: "new_name" } : made.refused;
		throw refusalError(refusal);
	}
	return writtenSkillJson(made);
}

/** `POST /v0/skills/{name}/rename`: PostHog's `rename`, every version moved, its history kept. */
export async function renameSkill(ctx: SkillsContext, name: string, raw: unknown): Promise<Json> {
	const library = libraryOf(ctx);
	const target = newNameOf(raw, "a skill's rename");
	ctx.review?.();
	const renamed = await library.renameSkill(name, target, ctx.now);
	if (renamed === null) throw await noProjectSkill(ctx, name);
	if (isRefused(renamed)) throw refusalError(renamed.refused);
	return writtenSkillJson(renamed);
}
