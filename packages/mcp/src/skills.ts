/**
 * Skills over MCP (API.md §9, §5.44): the Skills extension
 * (`io.modelcontextprotocol/skills`, SEP-2640) and the resources it rides
 * on, in both of the protocol's eras. A skill is served as one resource per
 * file — `skill://plovent/<name>/<path>` for plovent's own,
 * `skill://project/<name>/<path>` for the project's — listed by
 * `skills/list` with its frontmatter and a digest of every file, so a host
 * can check what it reads and bind its user's approval to it.
 *
 * Everything is asked of the API with the caller's token, as every tool is
 * (`GET /v0/skills…`): the project's skills appear only to a token holding
 * `llm_skill:read`, and nothing here reads a table.
 */

type Json = Record<string, unknown>;

/** The extension's identifier, under `capabilities.extensions`. */
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

/** How long a listing may be kept: a minute, as the project's skills change when its people publish. */
export const LIST_TTL_MS = 60_000;
/** plovent's own files change only with a deploy, and are the same for every token. */
export const SHIPPED_TTL_MS = 3_600_000;
/** A page of `skills/list` and `resources/list`: whole entries, each holding every file's digest. */
export const PAGE = 50;

/** A GET of the API, as the caller: its status and its answer. */
export type AskApi = (
	path: string,
	query: Array<[string, string]>,
) => Promise<{ status: number; body: unknown }>;

/** A skill's file in an entry: SEP-2640's `{uri, digest, size}`. */
export interface SkillResource {
	uri: string;
	digest: string;
	size: number;
}

/** SEP-2640's skill entry: its `SKILL.md`'s URI, its frontmatter verbatim, and every file. */
export interface SkillEntry {
	uri: string;
	frontmatter: Json;
	resources: SkillResource[];
}

/** A skill URI's parts: whose, which skill, and which of its files. */
export interface SkillUri {
	source: "plovent" | "project";
	name: string;
	/** The file's path in the skill, decoded: `SKILL.md`, `references/guide.md`. */
	path: string;
}

const isObject = (value: unknown): value is Json =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** A `skill://` URI this server serves, read: null for any other. */
export function parseSkillUri(uri: unknown): SkillUri | null {
	if (typeof uri !== "string") return null;
	const match = /^skill:\/\/(plovent|project)\/([^/?#]+)\/([^?#]+)$/.exec(uri);
	if (!match) return null;
	try {
		const segments = (match[3] as string).split("/").map((segment) => decodeURIComponent(segment));
		if (segments.some((segment) => segment === "" || segment.includes("/"))) return null;
		return {
			source: match[1] as SkillUri["source"],
			name: decodeURIComponent(match[2] as string),
			path: segments.join("/"),
		};
	} catch {
		return null;
	}
}

/** An API skill's entry, from `GET /v0/skills?manifests=true`: `SKILL.md` first, then its files. */
function entryOf(skill: Json): SkillEntry | null {
	const manifest = skill.skill_md;
	if (typeof skill.uri !== "string" || !isObject(skill.frontmatter) || !isObject(manifest))
		return null;
	const files = Array.isArray(skill.files) ? skill.files.filter(isObject) : [];
	return {
		uri: skill.uri,
		frontmatter: skill.frontmatter,
		resources: [
			{ uri: skill.uri, digest: `sha256:${String(manifest.sha256)}`, size: Number(manifest.size) },
			...files.map((file) => ({
				uri: String(file.uri),
				digest: `sha256:${String(file.sha256)}`,
				size: Number(file.size),
			})),
		],
	};
}

/** What a list method answers, or why a cursor was refused. */
export type Paged<T> = { items: T[]; nextCursor?: string } | { invalidCursor: true };

/** A cursor this server gave: the offset of the next page, opaque to the client. */
function offsetOf(cursor: unknown): number | null {
	if (cursor === undefined) return 0;
	if (typeof cursor !== "string" || !/^\d{1,15}$/.test(cursor)) return null;
	return Number(cursor);
}

/** A page of `GET /v0/skills?manifests=true`: the skills, and whether there are more. */
async function page(
	ask: AskApi,
	offset: number,
	more: Array<[string, string]> = [],
): Promise<{ skills: Json[]; has_more: boolean }> {
	const answered = await ask("/v0/skills", [
		["manifests", "true"],
		["limit", String(PAGE)],
		["offset", String(offset)],
		...more,
	]);
	if (answered.status !== 200 || !isObject(answered.body))
		throw new Error(`the API answered ${answered.status} for the skills`);
	return {
		skills: Array.isArray(answered.body.skills) ? answered.body.skills.filter(isObject) : [],
		has_more: answered.body.has_more === true,
	};
}

/** `skills/list`: a page of entries, never one split across pages. */
export async function listSkillEntries(ask: AskApi, cursor: unknown): Promise<Paged<SkillEntry>> {
	const offset = offsetOf(cursor);
	if (offset === null) return { invalidCursor: true };
	const { skills, has_more } = await page(ask, offset);
	return {
		items: skills.flatMap((skill) => entryOf(skill) ?? []),
		...(has_more ? { nextCursor: String(offset + PAGE) } : {}),
	};
}

/** `skills/get`: the entry of the skill whose `SKILL.md` the URI names, or null for none served. */
export async function skillEntry(ask: AskApi, uri: unknown): Promise<SkillEntry | null> {
	const parsed = parseSkillUri(uri);
	if (!parsed || parsed.path !== "SKILL.md") return null;
	const answered = await ask("/v0/skills", [
		["manifests", "true"],
		["source", parsed.source],
		["name", parsed.name],
		["limit", "1"],
	]);
	if (answered.status !== 200 || !isObject(answered.body)) return null;
	const skill = Array.isArray(answered.body.skills) ? answered.body.skills.find(isObject) : null;
	const entry = skill ? entryOf(skill) : null;
	return entry && entry.uri === uri ? entry : null;
}

/** `resources/list`: each skill's `SKILL.md`, named and described by its frontmatter (SEP-2640's resource metadata). */
export async function listSkillResources(ask: AskApi, cursor: unknown): Promise<Paged<Json>> {
	const offset = offsetOf(cursor);
	if (offset === null) return { invalidCursor: true };
	const { skills, has_more } = await page(ask, offset);
	return {
		items: skills.flatMap((skill) => {
			const manifest = skill.skill_md;
			if (typeof skill.uri !== "string" || !isObject(manifest)) return [];
			return [
				{
					uri: skill.uri,
					name: String(skill.name),
					description: String(skill.description),
					mimeType: "text/markdown",
					size: Number(manifest.size),
				},
			];
		}),
		...(has_more ? { nextCursor: String(offset + PAGE) } : {}),
	};
}

/** What `resources/read` answers: the file's text and type, and whose it is; or why there is none. */
export type ReadOutcome = { contents: Json[]; source: SkillUri["source"] } | { missing: string };

/** `resources/read` of a skill's file: `SKILL.md` the exact bytes its digest covers. */
export async function readSkillResource(ask: AskApi, uri: unknown): Promise<ReadOutcome> {
	const parsed = parseSkillUri(uri);
	if (!parsed) return { missing: `No resource is served at ${String(uri)}` };
	const path = parsed.path.split("/").map(encodeURIComponent).join("%2F");
	const answered = await ask(`/v0/skills/${encodeURIComponent(parsed.name)}/files/${path}`, [
		["source", parsed.source],
	]);
	if (
		answered.status === 200 &&
		isObject(answered.body) &&
		typeof answered.body.content === "string"
	)
		return {
			source: parsed.source,
			contents: [
				{
					uri,
					mimeType: String(answered.body.content_type),
					text: answered.body.content,
				},
			],
		};
	// The API's own words: no such skill or file, or a scope the token lacks.
	const detail = isObject(answered.body) ? answered.body.detail : undefined;
	return {
		missing: typeof detail === "string" ? detail : `No resource is served at ${String(uri)}`,
	};
}
