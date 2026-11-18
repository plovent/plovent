/**
 * Landing pages made by a person with no access to the site's repository
 * (the internal plan's F1, "publish without merge", API.md §5.68): a
 * page entry is a slug and an ordered list of sections, each a slot of the
 * site's own catalogue and its props, kept here with every version of it.
 *
 * The site's repository holds everything that renders: one landing route
 * (`/lp/$slug`, `src/pages/lp/[slug].astro`) whose page is these sections,
 * each a `defineSlot` of its own with its schema and locked props. What is
 * kept here is data its schema checks, never markup, script or style: an
 * entry can say only what the site's own components can say.
 *
 * - **Versions.** Each save is a version, numbered from 1, its content
 *   hashed (SHA-256 of its canonical JSON) and never changed. A page is
 *   live at one version or none; the site reads which from the pages index
 *   (`pagesIndex`) and the content by its hash, so an old version is put
 *   back by publishing it again, never by editing it.
 * - **Publishing** is a person's approval, always (`api/pages.ts`): this
 *   store moves a page's live version only where it is told the version that
 *   was live when the change was asked (`expected_live`), so an approval of
 *   something since changed is refused.
 * - **Limits.** `PAGES_MOST` entries a project, `PAGE_SECTIONS_MOST`
 *   sections a page, `PAGE_SECTION_BYTES` a section's props (a slot
 *   variant's own cap), `PAGE_CONTENT_BYTES` a version, `PAGE_VERSIONS_KEPT`
 *   versions a page (the live one never dropped).
 *
 * `pagesOver` is the logic over any rows; `sqlPages` and `memoryPages` the
 * rows in a Durable Object's SQLite and in memory.
 */

import { sha256Hex } from "./sha256.ts";

type Json = Record<string, unknown>;

/** A page's slug: one path segment, lowercase letters, digits and inner hyphens, at most 80. */
export const PAGE_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/u;
/** Page entries a project keeps at most. */
export const PAGES_MOST = 500;
/** Sections a page holds at most. */
export const PAGE_SECTIONS_MOST = 40;
/** A section's props at most, as canonical JSON: a slot variant's own cap (B1). */
export const PAGE_SECTION_BYTES = 8192;
/** A version's content at most, as canonical JSON. */
export const PAGE_CONTENT_BYTES = 131_072;
/** Versions a page keeps at most: the oldest dropped first, never the live one. */
export const PAGE_VERSIONS_KEPT = 50;
/** A title's most characters. */
export const PAGE_TITLE_MOST = 120;
/** A description's most characters. */
export const PAGE_DESCRIPTION_MOST = 320;

/** Who made, changed or published one. */
export interface PagePrincipal {
	id: string;
	label: string;
}

/** One section of a page: a slot of the site's catalogue, and its props. */
export interface PageSection {
	slot: string;
	props: Json;
}

/** What a version says: everything the site renders of it, and nothing else. */
export interface PageContent {
	/** The page's `<title>`. */
	title: string;
	/** Its meta description; empty for none. */
	description: string;
	/** Its canonical URL, absolute `https:`, or a path on the site; null for its own URL. */
	canonical: string | null;
	/** Whether search engines may index it: false until a person says so. */
	indexable: boolean;
	sections: PageSection[];
}

/** A check a version was saved with: its gates', per section, and the page's own. */
export interface PageCheck {
	id: string;
	name: string;
	status: "pass" | "warn" | "fail";
	detail: string;
	/** The section it is of, from 0; absent for the page's own. */
	section?: number;
	artifacts?: Json;
}

/** A version, as kept. */
export interface PageVersion {
	page: string;
	version: number;
	/** SHA-256 of its content's canonical JSON, lowercase hex. */
	hash: string;
	content: PageContent;
	at: number;
	by: PagePrincipal;
	/** What its writer said of it; null for nothing. */
	note: string | null;
	checks: PageCheck[];
	/** Its worst check's status. */
	worst: "pass" | "warn" | "fail";
	/** The version it was made from, where it puts an older one back. */
	from: number | null;
}

/** A page entry, as kept. */
export interface PageEntry {
	/** `pg_` and 24 hex characters. */
	id: string;
	slug: string;
	created_at: number;
	created_by: PagePrincipal;
	updated_at: number;
	updated_by: PagePrincipal;
	/** Its newest version. */
	latest: number;
	latest_hash: string;
	/** The version visitors are shown; null where none is. */
	live: number | null;
	live_hash: string | null;
	/** Whether the live version may be indexed. */
	live_indexable: boolean;
	published_at: number | null;
	published_by: PagePrincipal | null;
	/** The change request asking to publish a version, while it waits. */
	request: { id: number; version: number } | null;
}

/** A page as the site's Worker reads the index: what is live where. */
export interface PageIndexEntry {
	slug: string;
	version: number;
	hash: string;
	indexable: boolean;
	/** When it was published, ISO 8601: a sitemap's `lastmod`. */
	published_at: string;
}

/** What the store is asked. */
export type PagesOp =
	| { op: "create"; entry: PageEntry; version: PageVersion }
	| { op: "draft"; id: string; expected: number; version: Omit<PageVersion, "version"> }
	| { op: "get"; id: string }
	| { op: "slug"; slug: string }
	| { op: "list" }
	| { op: "versions"; id: string }
	| { op: "version"; id: string; version: number }
	| { op: "content"; hash: string }
	/** Each page's newest version and its live one, where that is another: what a new one is compared with. */
	| { op: "contents" }
	| { op: "submit"; id: string; version: number; request: number | null; now: number }
	| {
			op: "publish";
			id: string;
			version: number;
			/** The version live when the change was asked: null for none. */
			expected_live: number | null;
			by: PagePrincipal;
			now: number;
	  }
	| { op: "unpublish"; id: string; by: PagePrincipal; now: number }
	| { op: "remove"; id: string }
	| { op: "index" };

/** Why the store refused. */
export interface PageRefusal {
	refused: "not_found" | "slug_taken" | "too_many" | "stale" | "live_changed" | "live";
	detail: string;
}

export type PagesAnswer =
	| PageEntry
	| PageEntry[]
	| PageVersion
	| PageVersion[]
	| PageContent
	| PageIndexEntry[]
	| PageRefusal
	| null;

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON with every object's keys sorted and undefined fields left out: equal values are equal text. */
export function pageCanonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map((one) => pageCanonical(one ?? null)).join(",")}]`;
	if (isObject(value)) {
		const keys = Object.keys(value)
			.filter((key) => value[key] !== undefined)
			.sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${pageCanonical(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

/** A version's content hash: SHA-256 of its canonical JSON. */
export const pageHash = (content: PageContent): string => sha256Hex(pageCanonical(content));

const utf8 = (text: string) => new TextEncoder().encode(text).length;

/** A problem with a page's content: where, and what. */
export interface PageProblem {
	attr: string;
	detail: string;
}

/**
 * What is wrong with a page's content as a shape, before any slot's schema
 * reads it: its limits, its canonical and its sections' sizes. Each section's
 * props are checked against its slot by the caller.
 */
export function pageContentProblems(content: PageContent): PageProblem[] {
	const problems: PageProblem[] = [];
	if (content.title.trim() === "") problems.push({ attr: "title", detail: "a page has a title" });
	if (content.title.length > PAGE_TITLE_MOST)
		problems.push({ attr: "title", detail: `a title is at most ${PAGE_TITLE_MOST} characters` });
	if (content.description.length > PAGE_DESCRIPTION_MOST)
		problems.push({
			attr: "description",
			detail: `a description is at most ${PAGE_DESCRIPTION_MOST} characters`,
		});
	if (content.canonical !== null && !canonicalOk(content.canonical))
		problems.push({
			attr: "canonical",
			detail: "a canonical is an absolute `https:` URL, or a path on the site starting with `/`",
		});
	if (content.sections.length === 0)
		problems.push({ attr: "sections", detail: "a page has a section at least" });
	if (content.sections.length > PAGE_SECTIONS_MOST)
		problems.push({
			attr: "sections",
			detail: `a page has at most ${PAGE_SECTIONS_MOST} sections`,
		});
	content.sections.forEach((section, i) => {
		if (utf8(pageCanonical(section.props)) > PAGE_SECTION_BYTES)
			problems.push({
				attr: `sections[${i}].props`,
				detail: `a section's props are at most ${PAGE_SECTION_BYTES} bytes as JSON, a slot variant's own cap`,
			});
	});
	if (utf8(pageCanonical(content)) > PAGE_CONTENT_BYTES)
		problems.push({
			attr: "sections",
			detail: `a page is at most ${PAGE_CONTENT_BYTES} bytes as JSON`,
		});
	return problems;
}

/** Whether a canonical is one a page may name: absolute `https:` with a host, or a path. */
export function canonicalOk(value: string): boolean {
	if (value.length > 2000) return false;
	if (value.startsWith("/")) return !value.startsWith("//") && !/[\s\\]/u.test(value);
	try {
		const url = new URL(value);
		return url.protocol === "https:" && url.hostname !== "" && url.username === "";
	} catch {
		return false;
	}
}

/** The rows the store keeps: entries by id, versions by page and number. */
export interface PageRows {
	entry(id: string): PageEntry | null;
	entries(): PageEntry[];
	putEntry(entry: PageEntry): void;
	deleteEntry(id: string): void;
	version(page: string, version: number): PageVersion | null;
	versions(page: string): PageVersion[];
	byHash(hash: string): PageVersion | null;
	putVersion(version: PageVersion): void;
	deleteVersion(page: string, version: number): void;
}

const refusal = (refused: PageRefusal["refused"], detail: string): PageRefusal => ({
	refused,
	detail,
});

/** Answers one ask of the store, over any rows. */
export function pagesOver(rows: PageRows): (op: PagesOp) => PagesAnswer {
	/** The oldest versions past the most kept, dropped: never the live one, nor one a request waits on. */
	const prune = (entry: PageEntry) => {
		const all = rows.versions(entry.id).sort((a, b) => a.version - b.version);
		let over = all.length - PAGE_VERSIONS_KEPT;
		for (const one of all) {
			if (over <= 0) break;
			if (one.version === entry.live || one.version === entry.request?.version) continue;
			if (one.version === entry.latest) continue;
			rows.deleteVersion(entry.id, one.version);
			over--;
		}
	};
	return (op) => {
		switch (op.op) {
			case "create": {
				if (rows.entries().some((one) => one.slug === op.entry.slug)) {
					return refusal("slug_taken", `a page at \`${op.entry.slug}\` is kept already`);
				}
				if (rows.entries().length >= PAGES_MOST) {
					return refusal(
						"too_many",
						`the project keeps ${PAGES_MOST} pages already: remove one no visitor is shown first`,
					);
				}
				rows.putEntry(op.entry);
				rows.putVersion(op.version);
				return op.entry;
			}
			case "draft": {
				const entry = rows.entry(op.id);
				if (!entry) return refusal("not_found", `there is no page ${op.id}`);
				if (entry.latest !== op.expected) {
					return refusal(
						"stale",
						`page ${op.id} is at version ${entry.latest}, not ${op.expected}: read it again and save over that`,
					);
				}
				const version: PageVersion = { ...op.version, version: entry.latest + 1 };
				rows.putVersion(version);
				const updated: PageEntry = {
					...entry,
					latest: version.version,
					latest_hash: version.hash,
					updated_at: version.at,
					updated_by: version.by,
				};
				rows.putEntry(updated);
				prune(updated);
				return version;
			}
			case "get":
				return rows.entry(op.id);
			case "slug":
				return rows.entries().find((one) => one.slug === op.slug) ?? null;
			case "list":
				return rows.entries().sort((a, b) => b.updated_at - a.updated_at || (a.id < b.id ? -1 : 1));
			case "versions":
				return rows.versions(op.id).sort((a, b) => b.version - a.version);
			case "version":
				return rows.version(op.id, op.version);
			case "content":
				return rows.byHash(op.hash)?.content ?? null;
			case "contents":
				return rows.entries().flatMap((entry) => {
					const kept = [
						entry.latest,
						...(entry.live !== null && entry.live !== entry.latest ? [entry.live] : []),
					];
					return kept
						.map((n) => rows.version(entry.id, n))
						.filter((one): one is PageVersion => one !== null);
				});
			case "submit": {
				const entry = rows.entry(op.id);
				if (!entry) return refusal("not_found", `there is no page ${op.id}`);
				const updated: PageEntry = {
					...entry,
					request: op.request === null ? null : { id: op.request, version: op.version },
				};
				rows.putEntry(updated);
				return updated;
			}
			case "publish": {
				const entry = rows.entry(op.id);
				if (!entry) return refusal("not_found", `there is no page ${op.id}`);
				if (entry.live !== op.expected_live) {
					return refusal(
						"live_changed",
						`page \`${entry.slug}\` is live at ${entry.live === null ? "no version" : `version ${entry.live}`} now, not ${op.expected_live === null ? "none" : `version ${op.expected_live}`} as when this was asked: ask again`,
					);
				}
				const version = rows.version(op.id, op.version);
				if (!version) return refusal("not_found", `page ${op.id} keeps no version ${op.version}`);
				const updated: PageEntry = {
					...entry,
					live: version.version,
					live_hash: version.hash,
					live_indexable: version.content.indexable,
					published_at: op.now,
					published_by: op.by,
					request: entry.request?.version === op.version ? null : entry.request,
				};
				rows.putEntry(updated);
				return updated;
			}
			case "unpublish": {
				const entry = rows.entry(op.id);
				if (!entry) return refusal("not_found", `there is no page ${op.id}`);
				const updated: PageEntry = {
					...entry,
					live: null,
					live_hash: null,
					live_indexable: false,
					published_at: op.now,
					published_by: op.by,
				};
				rows.putEntry(updated);
				return updated;
			}
			case "remove": {
				const entry = rows.entry(op.id);
				if (!entry) return refusal("not_found", `there is no page ${op.id}`);
				if (entry.live !== null) {
					return refusal(
						"live",
						`page \`${entry.slug}\` is live: take it down first, so its visitors are told it is gone`,
					);
				}
				for (const one of rows.versions(op.id)) rows.deleteVersion(op.id, one.version);
				rows.deleteEntry(op.id);
				return entry;
			}
			case "index":
				return rows
					.entries()
					.filter((one) => one.live !== null && one.live_hash !== null)
					.map((one) => ({
						slug: one.slug,
						version: one.live as number,
						hash: one.live_hash as string,
						indexable: one.live_indexable,
						published_at: new Date(one.published_at ?? one.updated_at).toISOString(),
					}))
					.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
		}
	};
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS page_entries (
	id TEXT PRIMARY KEY,
	slug TEXT NOT NULL UNIQUE,
	doc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS page_versions (
	page TEXT NOT NULL,
	version INTEGER NOT NULL,
	hash TEXT NOT NULL,
	doc TEXT NOT NULL,
	PRIMARY KEY (page, version)
);
CREATE INDEX IF NOT EXISTS page_versions_hash ON page_versions (hash);
`;

/** The pages, in SQLite. */
export function sqlPages(sql: SqlStorage): (op: PagesOp) => PagesAnswer {
	sql.exec(SCHEMA);
	const docs = <T>(query: string, ...bindings: unknown[]): T[] =>
		sql
			.exec<{ doc: string }>(query, ...bindings)
			.toArray()
			.map((row) => JSON.parse(row.doc) as T);
	return pagesOver({
		entry: (id) => docs<PageEntry>("SELECT doc FROM page_entries WHERE id = ?", id)[0] ?? null,
		entries: () => docs<PageEntry>("SELECT doc FROM page_entries"),
		putEntry: (entry) => {
			sql.exec(
				"INSERT OR REPLACE INTO page_entries (id, slug, doc) VALUES (?, ?, ?)",
				entry.id,
				entry.slug,
				JSON.stringify(entry),
			);
		},
		deleteEntry: (id) => {
			sql.exec("DELETE FROM page_entries WHERE id = ?", id);
		},
		version: (page, version) =>
			docs<PageVersion>(
				"SELECT doc FROM page_versions WHERE page = ? AND version = ?",
				page,
				version,
			)[0] ?? null,
		versions: (page) => docs<PageVersion>("SELECT doc FROM page_versions WHERE page = ?", page),
		byHash: (hash) =>
			docs<PageVersion>("SELECT doc FROM page_versions WHERE hash = ? LIMIT 1", hash)[0] ?? null,
		putVersion: (version) => {
			sql.exec(
				"INSERT OR REPLACE INTO page_versions (page, version, hash, doc) VALUES (?, ?, ?, ?)",
				version.page,
				version.version,
				version.hash,
				JSON.stringify(version),
			);
		},
		deleteVersion: (page, version) => {
			sql.exec("DELETE FROM page_versions WHERE page = ? AND version = ?", page, version);
		},
	});
}

/** The same, in memory. */
export function memoryPages(): (op: PagesOp) => PagesAnswer {
	const entries = new Map<string, PageEntry>();
	const versions = new Map<string, PageVersion>();
	const at = (page: string, version: number) => `${page}\n${version}`;
	return pagesOver({
		entry: (id) => structuredClone(entries.get(id) ?? null),
		entries: () => [...entries.values()].map((one) => structuredClone(one)),
		putEntry: (entry) => {
			entries.set(entry.id, structuredClone(entry));
		},
		deleteEntry: (id) => {
			entries.delete(id);
		},
		version: (page, version) => structuredClone(versions.get(at(page, version)) ?? null),
		versions: (page) =>
			[...versions.values()].filter((one) => one.page === page).map((one) => structuredClone(one)),
		byHash: (hash) =>
			structuredClone([...versions.values()].find((one) => one.hash === hash) ?? null),
		putVersion: (version) => {
			versions.set(at(version.page, version.version), structuredClone(version));
		},
		deleteVersion: (page, version) => {
			versions.delete(at(page, version));
		},
	});
}
