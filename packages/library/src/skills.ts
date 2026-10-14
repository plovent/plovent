/**
 * The project's skills (API.md §5.44): PostHog's `LLMSkill` and
 * `LLMSkillFile` (`products/skills/backend/models/skills.py`,
 * `api/skill_services.py` at `019dfc5109`), a skill a name and a numbered
 * history of versions, each its fields, its body and its files; kept beside
 * insights, notebooks and endpoints, the project's other saved things.
 *
 * PostHog's version rules: every write but an archive or a rename makes the
 * next version, carrying forward what it does not change; a write behind
 * the latest version is refused with the one it missed; a name is unique
 * among the live, and freed when archived; at most 2,000 versions. Each
 * version's `SKILL.md` is rendered as it is written — its frontmatter block
 * kept as written, so the bytes served are the bytes digested — and its
 * digest and size stamped then, as PostHog stamps them on every save.
 *
 * Unlike PostHog, which copies every file into every version, a body or a
 * file is kept once, by its SHA-256 (`skill_blobs`), and a version names
 * what it holds: a version costs what it changed. What a version's files
 * cannot be together — two that differ only in case, a file where a
 * directory must be — is refused when written, where PostHog reports it.
 */

import { inParts, rowBytes, SQL_LIMITS, uuidT } from "@plovent/schema";
import {
	charCount,
	type Digest,
	digestOf,
	filePathProblems,
	frontmatterDocument,
	lineCount,
	markdownOutline,
	MAX_BODY_BYTES,
	MAX_FILE_BYTES,
	MAX_FILE_COUNT,
	MAX_SKILL_BYTES,
	MAX_SKILL_NAME_LENGTH,
	MAX_VERSION,
	type OutlineEntry,
	renderFrontmatter,
	renderSkillMd,
	type SkillFields,
	utf8Size,
} from "@plovent/skills";
import type { Writer } from "./object.ts";
import { type Outcome, refuse, written } from "./refusals.ts";
import { marks, parsed, type Sql, type Transact } from "./sql.ts";

/** The skills' tables, as the twelfth migration makes them. */
export const SKILL_TABLES: readonly string[] = [
	// A body or a file's text, once, by its SHA-256: what versions share.
	`CREATE TABLE skill_blobs (
		sha256 TEXT PRIMARY KEY,
		size INTEGER NOT NULL,
		chars INTEGER NOT NULL,
		lines INTEGER NOT NULL,
		content TEXT NOT NULL
	) WITHOUT ROWID`,
	`CREATE TABLE skills (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		id TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL,
		version INTEGER NOT NULL,
		is_latest INTEGER NOT NULL DEFAULT 1,
		deleted INTEGER NOT NULL DEFAULT 0,
		description TEXT NOT NULL,
		license TEXT NOT NULL DEFAULT '',
		compatibility TEXT NOT NULL DEFAULT '',
		allowed_tools TEXT NOT NULL DEFAULT '[]',
		metadata TEXT NOT NULL DEFAULT '{}',
		version_description TEXT,
		body_blob TEXT NOT NULL,
		frontmatter TEXT NOT NULL,
		skill_md_sha256 TEXT NOT NULL,
		skill_md_size INTEGER NOT NULL,
		outline TEXT NOT NULL DEFAULT '[]',
		created_by TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	// PostHog's two constraints, among live rows: one row a version, one latest a name.
	"CREATE UNIQUE INDEX skills_live_version ON skills (name, version) WHERE deleted = 0",
	"CREATE UNIQUE INDEX skills_live_latest ON skills (name) WHERE deleted = 0 AND is_latest = 1",
	`CREATE TABLE skill_files (
		skill_seq INTEGER NOT NULL,
		path TEXT NOT NULL,
		blob TEXT NOT NULL,
		content_type TEXT NOT NULL,
		PRIMARY KEY (skill_seq, path)
	) WITHOUT ROWID`,
];

/** A file of a version, as its manifest lists it: never its text. */
export interface SkillFileManifest {
	path: string;
	content_type: string;
	line_count: number;
	char_count: number;
	size: number;
	sha256: string;
}

/** A version of a skill, as a list shows it: everything but its body. */
export interface SkillVersionView {
	/** The version's own id, a time-ordered UUID, PostHog's per version. */
	id: string;
	name: string;
	version: number;
	is_latest: boolean;
	deleted: boolean;
	description: string;
	license: string;
	compatibility: string;
	allowed_tools: string[];
	metadata: Record<string, string>;
	version_description: string | null;
	/** Its `SKILL.md`'s frontmatter block, as served. */
	frontmatter: string;
	/** Its `SKILL.md`'s digest and size. */
	skill_md: Digest;
	outline: OutlineEntry[];
	files: SkillFileManifest[];
	/** The token's id that wrote this version, or `oauth:<id>`. */
	created_by: string;
	created_at: number;
	updated_at: number;
	latest_version: number;
	version_count: number;
	first_version_created_at: number;
}

/** A version with its body. */
export interface StoredSkill extends SkillVersionView {
	body: string;
}

/** A version's summary, PostHog's `LLMSkillVersionSummarySerializer`. */
export interface SkillVersionSummary {
	id: string;
	version: number;
	version_description: string | null;
	created_by: string;
	created_at: number;
	is_latest: boolean;
}

/** A file as written: its path, checked and canonical, its text, and its type. */
export interface SkillFileInput {
	path: string;
	content: string;
	content_type: string;
}

export interface SkillEdit {
	old: string;
	new: string;
}

/** What every write is bounded by besides its own: the project's skill bytes, at most. */
export interface SkillWriter extends Writer {
	/** `SKILLS_MAX_BYTES`: the most the project's distinct bodies and files may hold. */
	store_max_bytes: number;
}

export interface NewSkill extends SkillWriter {
	name: string;
	description: string;
	body: string;
	license: string;
	compatibility: string;
	allowed_tools: string[];
	metadata: Record<string, string>;
	files: SkillFileInput[];
}

/** A publish, PostHog's `publish_skill_version`: what is sent, and what it is published from. */
export interface SkillPublish extends SkillWriter {
	base_version: number;
	body?: string;
	edits?: SkillEdit[];
	description?: string;
	license?: string;
	compatibility?: string;
	allowed_tools?: string[];
	metadata?: Record<string, string>;
	files?: SkillFileInput[];
	file_edits?: Array<{ path: string; edits: SkillEdit[] }>;
	version_description?: string | null;
}

/** A file's write, its `base_version` optional, as PostHog's file routes take it. */
export interface SkillFileWrite extends SkillWriter {
	base_version?: number;
}

export interface SkillListQuery {
	/** In the name or the description, any case. */
	search?: string;
	/** Written by any of these. */
	created_by?: readonly string[];
	/** Only these names. */
	names?: readonly string[];
	limit: number;
	offset: number;
}

interface SkillRow extends Record<string, SqlStorageValue> {
	seq: number;
	id: string;
	name: string;
	version: number;
	is_latest: number;
	deleted: number;
	description: string;
	license: string;
	compatibility: string;
	allowed_tools: string;
	metadata: string;
	version_description: string | null;
	body_blob: string;
	frontmatter: string;
	skill_md_sha256: string;
	skill_md_size: number;
	outline: string;
	created_by: string;
	created_at: number;
	updated_at: number;
}

interface FileRow extends Record<string, SqlStorageValue> {
	skill_seq: number;
	path: string;
	blob: string;
	content_type: string;
	size: number;
	chars: number;
	lines: number;
}

interface History {
	latest_version: number;
	version_count: number;
	first_version_created_at: number;
}

/** A file of the next version: one carried forward names its blob; a new one brings its text. */
type NextFile =
	| { path: string; content_type: string; blob: string }
	| { path: string; content_type: string; content: string };

const fieldsOf = (row: SkillRow): SkillFields => ({
	name: row.name,
	description: row.description,
	license: row.license,
	compatibility: row.compatibility,
	allowed_tools: parsed<string[]>(row.allowed_tools, []),
	metadata: parsed<Record<string, string>>(row.metadata, {}),
	version: row.version,
});

/** Python's `str.count`: non-overlapping occurrences. */
function occurrences(text: string, needle: string): number {
	let count = 0;
	let at = text.indexOf(needle);
	while (at !== -1) {
		count++;
		at = text.indexOf(needle, at + needle.length);
	}
	return count;
}

/** The first occurrence replaced, its replacement taken as written, never as a pattern. */
function replaceOnce(text: string, old: string, replacement: string): string {
	const at = text.indexOf(old);
	return `${text.slice(0, at)}${replacement}${text.slice(at + old.length)}`;
}

/** PostHog's `apply_skill_body_edits`, in its words. */
function applyBodyEdits(body: string, edits: readonly SkillEdit[]): string {
	let text = body;
	edits.forEach((edit, index) => {
		const count = occurrences(text, edit.old);
		if (count === 0)
			throw refuse(
				400,
				"invalid_value",
				"Text to replace was not found in the skill body.",
				"edits",
				{
					edit_index: index,
				},
			);
		if (count > 1)
			throw refuse(
				400,
				"invalid_value",
				`Text to replace matches ${count} times — provide more context to make it unique.`,
				"edits",
				{ edit_index: index },
			);
		text = replaceOnce(text, edit.old, edit.new);
	});
	if (utf8Size(text) > MAX_BODY_BYTES)
		throw refuse(
			400,
			"invalid_value",
			`Resulting skill body exceeds the ${MAX_BODY_BYTES} byte size limit.`,
			"edits",
			{ edit_index: edits.length - 1 },
		);
	return text;
}

/** PostHog's `apply_skill_file_edits`, in its words. */
function applyFileEdits(content: string, edits: readonly SkillEdit[], path: string): string {
	let text = content;
	edits.forEach((edit, index) => {
		const count = occurrences(text, edit.old);
		if (count === 0)
			throw refuse(
				400,
				"invalid_value",
				`Text to replace was not found in file '${path}'.`,
				"file_edits",
				{ edit_index: index, file_path: path },
			);
		if (count > 1)
			throw refuse(
				400,
				"invalid_value",
				`Text to replace matches ${count} times in file '${path}' — provide more context to make it unique.`,
				"file_edits",
				{ edit_index: index, file_path: path },
			);
		text = replaceOnce(text, edit.old, edit.new);
	});
	if (utf8Size(text) > MAX_FILE_BYTES)
		throw refuse(
			400,
			"invalid_value",
			`Edited file '${path}' exceeds the ${MAX_FILE_BYTES} byte size limit.`,
			"file_edits",
			{ edit_index: edits.length - 1, file_path: path },
		);
	return text;
}

const conflict = (current: number) =>
	refuse(
		409,
		"conflict",
		"The skill changed since you opened it. Reload the latest version and try again.",
		undefined,
		{ current_version: current },
	);

const VERSION_LIMIT = refuse(
	400,
	"invalid_value",
	`Skill has reached the maximum of ${MAX_VERSION} versions. Archive and recreate the skill to continue publishing.`,
);

const nameTaken = (attr: string) =>
	refuse(400, "invalid_value", "A skill with this name already exists.", attr);

/** The project's skills, over the library object's SQL: each write one transaction. */
export class Skills {
	private readonly sql: Sql;
	private readonly transact: Transact;

	constructor(sql: Sql, transact: Transact) {
		this.sql = sql;
		this.transact = transact;
	}

	// ---- Reading ------------------------------------------------------------

	private latestRow(name: string): SkillRow | null {
		return (
			this.sql
				.exec<SkillRow>(
					"SELECT * FROM skills WHERE name = ? AND deleted = 0 AND is_latest = 1",
					name,
				)
				.toArray()[0] ?? null
		);
	}

	private versionRow(name: string, version: number): SkillRow | null {
		return (
			this.sql
				.exec<SkillRow>(
					"SELECT * FROM skills WHERE name = ? AND version = ? AND deleted = 0",
					name,
					version,
				)
				.toArray()[0] ?? null
		);
	}

	private liveVersions(name: string): number[] {
		return this.sql
			.exec<{ version: number }>(
				"SELECT version FROM skills WHERE name = ? AND deleted = 0 ORDER BY version",
				name,
			)
			.toArray()
			.map((row) => row.version);
	}

	/** Each name's history among its live versions: how many, the latest, and when the first was written. */
	private histories(names: readonly string[]): Map<string, History> {
		const rows = inParts(names).flatMap((part) =>
			this.sql
				.exec<{ name: string; latest: number; count: number; first: number | null }>(
					`SELECT name, max(version) AS latest, count(*) AS count,
						min(CASE WHEN version = 1 THEN created_at END) AS first
					 FROM skills WHERE deleted = 0 AND name IN (${marks(part)}) GROUP BY name`,
					...part,
				)
				.toArray(),
		);
		return new Map(
			rows.map((row) => [
				row.name,
				{
					latest_version: row.latest,
					version_count: row.count,
					first_version_created_at: row.first ?? 0,
				},
			]),
		);
	}

	private filesOf(seqs: readonly number[]): Map<number, SkillFileManifest[]> {
		const out = new Map<number, SkillFileManifest[]>();
		// A version's files are all in its part's answer, in order.
		const rows = inParts(seqs).flatMap((part) =>
			this.sql
				.exec<FileRow>(
					`SELECT f.skill_seq, f.path, f.blob, f.content_type, b.size, b.chars, b.lines
					 FROM skill_files f JOIN skill_blobs b ON b.sha256 = f.blob
					 WHERE f.skill_seq IN (${marks(part)}) ORDER BY f.skill_seq, f.path`,
					...part,
				)
				.toArray(),
		);
		for (const row of rows) {
			const list = out.get(row.skill_seq) ?? [];
			list.push({
				path: row.path,
				content_type: row.content_type,
				line_count: row.lines,
				char_count: row.chars,
				size: row.size,
				sha256: row.blob,
			});
			out.set(row.skill_seq, list);
		}
		return out;
	}

	private blob(sha256: string): string {
		return (
			this.sql
				.exec<{ content: string }>("SELECT content FROM skill_blobs WHERE sha256 = ?", sha256)
				.toArray()[0]?.content ?? ""
		);
	}

	private views(rows: readonly SkillRow[]): SkillVersionView[] {
		const histories = this.histories([...new Set(rows.map((row) => row.name))]);
		const files = this.filesOf(rows.map((row) => row.seq));
		return rows.map((row) => {
			const history = histories.get(row.name) ?? {
				latest_version: row.version,
				version_count: 1,
				first_version_created_at: row.created_at,
			};
			return {
				id: row.id,
				name: row.name,
				version: row.version,
				is_latest: row.is_latest === 1,
				deleted: row.deleted === 1,
				description: row.description,
				license: row.license,
				compatibility: row.compatibility,
				allowed_tools: parsed<string[]>(row.allowed_tools, []),
				metadata: parsed<Record<string, string>>(row.metadata, {}),
				version_description: row.version_description,
				frontmatter: row.frontmatter,
				skill_md: { sha256: row.skill_md_sha256, size: row.skill_md_size },
				outline: parsed<OutlineEntry[]>(row.outline, []),
				files: files.get(row.seq) ?? [],
				created_by: row.created_by,
				created_at: row.created_at,
				updated_at: row.updated_at,
				...history,
			};
		});
	}

	private stored(row: SkillRow): StoredSkill {
		return { ...(this.views([row])[0] as SkillVersionView), body: this.blob(row.body_blob) };
	}

	/**
	 * A live skill, at its latest version or the one named. Null where the
	 * project has no live skill of the name; `versions`, those it has, where
	 * it has not the one named: PostHog's two misses.
	 */
	read(name: string, version?: number): { skill: StoredSkill } | { versions: number[] } | null {
		const row = version === undefined ? this.latestRow(name) : this.versionRow(name, version);
		if (row) return { skill: this.stored(row) };
		const versions = this.liveVersions(name);
		return versions.length === 0 ? null : { versions };
	}

	/** A file of a live skill, with its text: null for no skill, `versions` for no such version, `file` null for no such file. */
	file(
		name: string,
		path: string,
		version?: number,
	):
		| { version: number; file: (SkillFileManifest & { content: string }) | null }
		| { versions: number[] }
		| null {
		const row = version === undefined ? this.latestRow(name) : this.versionRow(name, version);
		if (!row) {
			const versions = this.liveVersions(name);
			return versions.length === 0 ? null : { versions };
		}
		const found = this.sql
			.exec<FileRow & { content: string }>(
				`SELECT f.skill_seq, f.path, f.blob, f.content_type, b.size, b.chars, b.lines, b.content
				 FROM skill_files f JOIN skill_blobs b ON b.sha256 = f.blob
				 WHERE f.skill_seq = ? AND f.path = ?`,
				row.seq,
				path,
			)
			.toArray()[0];
		return {
			version: row.version,
			file: found
				? {
						path: found.path,
						content_type: found.content_type,
						line_count: found.lines,
						char_count: found.chars,
						size: found.size,
						sha256: found.blob,
						content: found.content,
					}
				: null,
		};
	}

	/**
	 * Live skills at their latest versions, by name: a page, and whether
	 * there are more. `search` is matched in Unicode's lower case, as
	 * PostHog's `icontains` matches.
	 */
	list(query: SkillListQuery): { skills: SkillVersionView[]; has_more: boolean } {
		const where = ["deleted = 0", "is_latest = 1"];
		const bindings: unknown[] = [];
		if (query.created_by?.length) {
			where.push("created_by IN (SELECT value FROM json_each(?))");
			bindings.push(JSON.stringify(query.created_by));
		}
		if (query.names?.length) {
			where.push("name IN (SELECT value FROM json_each(?))");
			bindings.push(JSON.stringify(query.names));
		}
		let rows = this.sql
			.exec<SkillRow>(
				`SELECT * FROM skills WHERE ${where.join(" AND ")} ORDER BY name`,
				...bindings,
			)
			.toArray();
		const search = query.search?.toLowerCase();
		if (search)
			rows = rows.filter(
				(row) =>
					row.name.toLowerCase().includes(search) || row.description.toLowerCase().includes(search),
			);
		const page = rows.slice(query.offset, query.offset + query.limit);
		return { skills: this.views(page), has_more: rows.length > query.offset + query.limit };
	}

	/** The names a miss suggests from: live skills, by name, at most this many. */
	names(most: number): string[] {
		return this.sql
			.exec<{ name: string }>(
				"SELECT name FROM skills WHERE deleted = 0 AND is_latest = 1 ORDER BY name LIMIT ?",
				most,
			)
			.toArray()
			.map((row) => row.name);
	}

	/**
	 * A live skill's versions, the newest first, PostHog's
	 * `resolve_versions_page`: from `offset`, or before `before_version`.
	 * Null for no live skill of the name.
	 */
	versions(
		name: string,
		page: { limit: number; offset?: number; before_version?: number },
	): { versions: SkillVersionSummary[]; has_more: boolean } | null {
		if (!this.latestRow(name)) return null;
		const where = ["name = ?", "deleted = 0"];
		const bindings: unknown[] = [name];
		if (page.before_version !== undefined) {
			where.push("version < ?");
			bindings.push(page.before_version);
		}
		const rows = this.sql
			.exec<SkillRow>(
				`SELECT * FROM skills WHERE ${where.join(" AND ")}
				 ORDER BY version DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
				...bindings,
				page.limit + 1,
				page.before_version === undefined ? (page.offset ?? 0) : 0,
			)
			.toArray();
		return {
			versions: rows.slice(0, page.limit).map((row) => ({
				id: row.id,
				version: row.version,
				version_description: row.version_description,
				created_by: row.created_by,
				created_at: row.created_at,
				is_latest: row.is_latest === 1,
			})),
			has_more: rows.length > page.limit,
		};
	}

	// ---- Writing ------------------------------------------------------------

	/**
	 * A version written: its `SKILL.md` rendered and digested, its files
	 * named by their blobs, the new blobs kept. Refused where its files
	 * cannot be together, where it would hold more than SEP-2640's 16 MiB, or
	 * where the project's skills would outgrow `SKILLS_MAX_BYTES`.
	 */
	private insertVersion(
		fields: Omit<SkillFields, "version"> & { version: number },
		body: { text: string; blob?: string },
		files: readonly NextFile[],
		meta: {
			version_description: string | null;
			by: string;
			now: number;
			store_max_bytes: number;
			/** The field a path's refusal names: `files`, or a file route's own. */
			path_attr?: string;
		},
	): SkillRow {
		const problem = filePathProblems(files.map((file) => file.path))[0];
		if (problem)
			throw refuse(400, "invalid_value", problem.message, meta.path_attr ?? "files", {
				file_path: problem.file_path,
			});
		if (files.length > MAX_FILE_COUNT)
			throw refuse(
				400,
				"invalid_value",
				`Skill has reached the maximum of ${MAX_FILE_COUNT} files.`,
			);
		const head = renderFrontmatter(frontmatterDocument(fields));
		const skillMd = digestOf(renderSkillMd(head, body.text));
		// The blobs this version needs that the project does not hold yet.
		const fresh = new Map<string, { content: string; size: number }>();
		const known = (sha256: string) =>
			fresh.has(sha256) ||
			this.sql
				.exec<{ n: number }>("SELECT count(*) AS n FROM skill_blobs WHERE sha256 = ?", sha256)
				.toArray()[0]?.n === 1;
		const keep = (content: string): { sha256: string; size: number } => {
			const digest = digestOf(content);
			if (!known(digest.sha256)) fresh.set(digest.sha256, { content, size: digest.size });
			return digest;
		};
		const bodyKey = body.blob ?? keep(body.text).sha256;
		let total = skillMd.size;
		const named: Array<{ path: string; content_type: string; blob: string }> = [];
		for (const file of files) {
			if ("blob" in file) {
				total +=
					this.sql
						.exec<{ size: number }>("SELECT size FROM skill_blobs WHERE sha256 = ?", file.blob)
						.toArray()[0]?.size ?? 0;
				named.push({ path: file.path, content_type: file.content_type, blob: file.blob });
				continue;
			}
			const digest = keep(file.content);
			total += digest.size;
			named.push({ path: file.path, content_type: file.content_type, blob: digest.sha256 });
		}
		if (total > MAX_SKILL_BYTES)
			throw refuse(
				400,
				"invalid_value",
				`A skill's SKILL.md and files hold at most ${MAX_SKILL_BYTES} bytes together, what MCP's Skills extension has every host load; this version would hold ${total}.`,
			);
		const adding = [...fresh.values()].reduce((sum, one) => sum + one.size, 0);
		if (adding > 0) {
			const held =
				this.sql.exec<{ n: number | null }>("SELECT sum(size) AS n FROM skill_blobs").toArray()[0]
					?.n ?? 0;
			if (held + adding > meta.store_max_bytes)
				throw refuse(
					400,
					"invalid_value",
					`This project's skills hold ${held} bytes; this would take them past its limit of ${meta.store_max_bytes} (\`SKILLS_MAX_BYTES\`).`,
				);
		}
		// The version's row, held to a Durable Object's 2 MB: its fields, the frontmatter rendered
		// from them, and its body's outline, which a body of headings makes several times its size.
		const values = [
			uuidT(meta.now),
			fields.name,
			fields.version,
			fields.description,
			fields.license,
			fields.compatibility,
			JSON.stringify(fields.allowed_tools),
			JSON.stringify(fields.metadata),
			meta.version_description,
			bodyKey,
			head,
			skillMd.sha256,
			skillMd.size,
			JSON.stringify(markdownOutline(body.text)),
			meta.by,
			meta.now,
			meta.now,
		];
		// With its sequence, `is_latest` and `deleted`, and room for a rename to the longest
		// name, which the name and the frontmatter both hold.
		const bytes = rowBytes(0, 1, 0, ...values) + 2 * MAX_SKILL_NAME_LENGTH;
		if (bytes > SQL_LIMITS.rowBytes)
			throw refuse(
				400,
				"invalid_value",
				`A skill version's fields, its frontmatter and its body's outline hold at most ${SQL_LIMITS.rowBytes} bytes together, what one row of the project's object holds; this version's would hold ${bytes}.`,
			);
		for (const [sha256, one] of fresh) {
			this.sql.exec(
				"INSERT INTO skill_blobs (sha256, size, chars, lines, content) VALUES (?, ?, ?, ?, ?)",
				sha256,
				one.size,
				charCount(one.content),
				lineCount(one.content),
				one.content,
			);
		}
		this.sql.exec(
			`INSERT INTO skills (id, name, version, is_latest, deleted, description, license, compatibility,
				allowed_tools, metadata, version_description, body_blob, frontmatter, skill_md_sha256, skill_md_size,
				outline, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			...values,
		);
		const row = this.latestRow(fields.name) as SkillRow;
		for (const file of named) {
			this.sql.exec(
				"INSERT INTO skill_files (skill_seq, path, blob, content_type) VALUES (?, ?, ?, ?)",
				row.seq,
				file.path,
				file.blob,
				file.content_type,
			);
		}
		return row;
	}

	/** The files of a version, as the next carries them forward: by blob. */
	private carried(seq: number): Array<{ path: string; content_type: string; blob: string }> {
		return this.sql
			.exec<{ path: string; content_type: string; blob: string }>(
				"SELECT path, content_type, blob FROM skill_files WHERE skill_seq = ? ORDER BY path",
				seq,
			)
			.toArray()
			.map((row) => ({ path: row.path, content_type: row.content_type, blob: row.blob }));
	}

	/** PostHog's `create_skill`: version 1, its name free among the live. */
	create(input: NewSkill): Outcome<StoredSkill> {
		return written(this.transact, () => {
			if (this.latestRow(input.name)) throw nameTaken("name");
			const row = this.insertVersion(
				{
					name: input.name,
					description: input.description,
					license: input.license,
					compatibility: input.compatibility,
					allowed_tools: input.allowed_tools,
					metadata: input.metadata,
					version: 1,
				},
				{ text: input.body },
				input.files,
				{
					version_description: null,
					by: input.by,
					now: input.now,
					store_max_bytes: input.store_max_bytes,
				},
			);
			return this.stored(row);
		});
	}

	/** The latest live row, for a write from `base_version` if one is given: PostHog's `_select_latest_for_write`. */
	private latestForWrite(name: string, baseVersion: number | undefined): SkillRow | null {
		const current = this.latestRow(name);
		if (!current) return null;
		if (baseVersion !== undefined && baseVersion !== current.version)
			throw conflict(current.version);
		if (current.version >= MAX_VERSION) throw VERSION_LIMIT;
		return current;
	}

	/** The next version, its fields and files, the one before marked no longer latest. */
	private next(
		current: SkillRow,
		changes: Partial<Omit<SkillFields, "name" | "version">>,
		body: { text: string; blob?: string },
		files: readonly NextFile[],
		meta: { version_description: string | null; path_attr?: string } & SkillWriter,
	): StoredSkill {
		this.sql.exec("UPDATE skills SET is_latest = 0 WHERE seq = ?", current.seq);
		const fields = { ...fieldsOf(current), ...changes, version: current.version + 1 };
		const row = this.insertVersion(fields, body, files, {
			version_description: meta.version_description,
			by: meta.by,
			now: meta.now,
			store_max_bytes: meta.store_max_bytes,
			...(meta.path_attr === undefined ? {} : { path_attr: meta.path_attr }),
		});
		return this.stored(row);
	}

	/**
	 * PostHog's `publish_skill_version`: from the latest, which `base_version`
	 * must be; the body sent, or edited, or carried; the fields sent, or
	 * carried; the files sent, or the current ones with their edits. Null for
	 * no live skill of the name.
	 */
	publish(name: string, change: SkillPublish): Outcome<StoredSkill> | null {
		return written(this.transact, () => {
			const current = this.latestForWrite(name, change.base_version);
			if (!current) return null;
			const body: { text: string; blob?: string } =
				change.edits !== undefined
					? { text: applyBodyEdits(this.blob(current.body_blob), change.edits) }
					: change.body !== undefined
						? { text: change.body }
						: { text: this.blob(current.body_blob), blob: current.body_blob };
			let files: NextFile[];
			if (change.files !== undefined) files = change.files;
			else {
				files = this.carried(current.seq);
				for (const edit of change.file_edits ?? []) {
					const at = files.findIndex((file) => file.path === edit.path);
					const file = files[at];
					if (file === undefined || !("blob" in file))
						throw refuse(
							400,
							"invalid_value",
							`File '${edit.path}' not found in the current skill version.`,
							"file_edits",
							{ file_path: edit.path },
						);
					files[at] = {
						path: file.path,
						content_type: file.content_type,
						content: applyFileEdits(this.blob(file.blob), edit.edits, edit.path),
					};
				}
			}
			return this.next(
				current,
				{
					...(change.description === undefined ? {} : { description: change.description }),
					...(change.license === undefined ? {} : { license: change.license }),
					...(change.compatibility === undefined ? {} : { compatibility: change.compatibility }),
					...(change.allowed_tools === undefined ? {} : { allowed_tools: change.allowed_tools }),
					...(change.metadata === undefined ? {} : { metadata: change.metadata }),
				},
				body,
				files,
				{ ...change, version_description: change.version_description ?? null },
			);
		});
	}

	/** PostHog's `create_skill_file`: a new path, the next version. */
	createFile(
		name: string,
		file: SkillFileInput,
		write: SkillFileWrite,
	): Outcome<StoredSkill> | null {
		return written(this.transact, () => {
			const current = this.latestForWrite(name, write.base_version);
			if (!current) return null;
			const files = this.carried(current.seq);
			if (files.some((one) => one.path === file.path))
				throw refuse(409, "conflict", `File '${file.path}' already exists in skill '${name}'.`);
			if (files.length >= MAX_FILE_COUNT)
				throw refuse(
					400,
					"invalid_value",
					`Skill has reached the maximum of ${MAX_FILE_COUNT} files.`,
				);
			return this.next(
				current,
				{},
				{ text: this.blob(current.body_blob), blob: current.body_blob },
				[...files, file],
				{ ...write, version_description: null, path_attr: "path" },
			);
		});
	}

	/** PostHog's `delete_skill_file`: the path gone, the next version. */
	deleteFile(name: string, path: string, write: SkillFileWrite): Outcome<StoredSkill> | null {
		return written(this.transact, () => {
			const current = this.latestForWrite(name, write.base_version);
			if (!current) return null;
			const files = this.carried(current.seq);
			if (!files.some((one) => one.path === path))
				throw refuse(404, "not_found", `File '${path}' not found in skill '${name}'.`);
			return this.next(
				current,
				{},
				{ text: this.blob(current.body_blob), blob: current.body_blob },
				files.filter((one) => one.path !== path),
				{ ...write, version_description: null },
			);
		});
	}

	/** PostHog's `rename_skill_file`: a path moved, its text and type kept, the next version. */
	renameFile(
		name: string,
		oldPath: string,
		newPath: string,
		write: SkillFileWrite,
	): Outcome<StoredSkill> | null {
		return written(this.transact, () => {
			const current = this.latestForWrite(name, write.base_version);
			if (!current) return null;
			const files = this.carried(current.seq);
			if (!files.some((one) => one.path === oldPath))
				throw refuse(404, "not_found", `File '${oldPath}' not found in skill '${name}'.`);
			if (files.some((one) => one.path === newPath))
				throw refuse(409, "conflict", `File '${newPath}' already exists in skill '${name}'.`);
			return this.next(
				current,
				{},
				{ text: this.blob(current.body_blob), blob: current.body_blob },
				files.map((one) => (one.path === oldPath ? { ...one, path: newPath } : one)),
				{ ...write, version_description: null, path_attr: "new_path" },
			);
		});
	}

	/**
	 * PostHog's `archive_skill`: every live version soft-deleted, the name
	 * free again, nothing to restore. The versions archived, or null for no
	 * live skill of the name.
	 */
	archive(name: string, now: number): number[] | null {
		return this.transact(() => {
			const versions = this.liveVersions(name);
			if (versions.length === 0) return null;
			this.sql.exec(
				"UPDATE skills SET deleted = 1, is_latest = 0, updated_at = ? WHERE name = ? AND deleted = 0",
				now,
				name,
			);
			return versions;
		});
	}

	/**
	 * PostHog's `duplicate_skill`: the latest version copied to a new name, at
	 * version 1, written by the duplicator. Null for no live skill of the name.
	 */
	duplicate(name: string, newName: string, writer: SkillWriter): Outcome<StoredSkill> | null {
		return written(this.transact, () => {
			const source = this.latestRow(name);
			if (!source) return null;
			if (this.latestRow(newName)) throw nameTaken("new_name");
			const row = this.insertVersion(
				{ ...fieldsOf(source), name: newName, version: 1 },
				{ text: this.blob(source.body_blob), blob: source.body_blob },
				this.carried(source.seq),
				{
					version_description: null,
					by: writer.by,
					now: writer.now,
					store_max_bytes: writer.store_max_bytes,
				},
			);
			return this.stored(row);
		});
	}

	/**
	 * PostHog's `rename_skill`: every live version moved to the new name, its
	 * history kept; the name is the frontmatter's first field, so each
	 * version's `SKILL.md` is rendered and digested again. Null for no live
	 * skill of the name.
	 */
	rename(name: string, newName: string, now: number): Outcome<StoredSkill> | null {
		return written(this.transact, () => {
			const rows = this.sql
				.exec<SkillRow>(
					"SELECT * FROM skills WHERE name = ? AND deleted = 0 ORDER BY version",
					name,
				)
				.toArray();
			if (rows.length === 0) return null;
			if (newName !== name) {
				if (this.latestRow(newName)) throw nameTaken("new_name");
				const bodies = new Map<string, string>();
				for (const row of rows) {
					const fields = { ...fieldsOf(row), name: newName };
					const head = renderFrontmatter(frontmatterDocument(fields));
					let body = bodies.get(row.body_blob);
					if (body === undefined) {
						body = this.blob(row.body_blob);
						bodies.set(row.body_blob, body);
					}
					const skillMd = digestOf(renderSkillMd(head, body));
					this.sql.exec(
						`UPDATE skills SET name = ?, frontmatter = ?, skill_md_sha256 = ?, skill_md_size = ?, updated_at = ?
						 WHERE seq = ?`,
						newName,
						head,
						skillMd.sha256,
						skillMd.size,
						now,
						row.seq,
					);
				}
			}
			return this.stored(this.latestRow(newName) as SkillRow);
		});
	}
}
