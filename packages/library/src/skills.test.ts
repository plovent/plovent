/**
 * The project's skills in the library object, over `node:sqlite` (API.md
 * §5.44): what the API's tests (`packages/api/src/skills.node.test.ts`,
 * PostHog's ported, and `skills-plovent.node.test.ts`) do not reach — the
 * migration that makes the tables, a live name and version unique in the
 * database itself, each text kept once by its digest, an archived name
 * free again with its history kept, a rename's every `SKILL.md` rendered
 * and digested again, and a refused write that keeps nothing.
 */

import { digestOf, renderSkillMd } from "@plovent/skills";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { MIGRATIONS } from "./migrations.ts";
import { Library } from "./object.ts";
import type { NewSkill } from "./skills.ts";

const NOW = Date.parse("2026-10-04T12:00:00Z");

function setup() {
	const sql = nodeSql();
	return { sql, library: new Library(sql) };
}

const skill = (fields: Partial<NewSkill> = {}): NewSkill => ({
	name: "my-skill",
	description: "A test skill",
	body: "# Test\nDo the thing.",
	license: "",
	compatibility: "",
	allowed_tools: [],
	metadata: {},
	files: [],
	by: "tok_1",
	now: NOW,
	store_max_bytes: 1e12,
	...fields,
});

const count = (sql: ReturnType<typeof nodeSql>, table: string) =>
	(sql.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("skills in the library object", () => {
	it("are the twelfth migration, its tables made", () => {
		expect(MIGRATIONS[11]).toMatchObject({ version: 12, name: "skills" });
		const { sql } = setup();
		const tables = sql.db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'skill%' ORDER BY name",
			)
			.all()
			.map((row) => (row as { name: string }).name);
		expect(tables).toEqual(["skill_blobs", "skill_files", "skills"]);
	});

	it("keep a live name's versions unique, and one latest, in the database itself", () => {
		const { sql, library } = setup();
		const made = library.skills.create(skill());
		expect("refused" in made).toBe(false);
		const row = (version: number, latest: number) => () =>
			sql.db
				.prepare(
					`INSERT INTO skills (id, name, version, is_latest, description, version_description, body_blob,
						frontmatter, skill_md_sha256, skill_md_size, created_by, created_at, updated_at)
					 VALUES (?, 'my-skill', ?, ?, 'd', NULL, 'b', 'f', 's', 1, 'tok_1', 0, 0)`,
				)
				.run(`x-${version}-${latest}`, version, latest);
		expect(row(1, 0)).toThrow(/UNIQUE/);
		expect(row(2, 1)).toThrow(/UNIQUE/);
		expect(row(2, 0)).not.toThrow();
		// Archived, the name is free again.
		library.skills.archive("my-skill", NOW);
		expect(row(1, 1)).not.toThrow();
	});

	it("keep each body and file once, by its digest, however many versions and skills hold it", () => {
		const { sql, library } = setup();
		const files = [
			{ path: "references/guide.md", content: "# Guide\n", content_type: "text/markdown" },
		];
		library.skills.create(skill({ files }));
		library.skills.create(skill({ name: "twin", files }));
		expect(count(sql, "skill_blobs")).toBe(2);
		const published = library.skills.publish("my-skill", {
			base_version: 1,
			body: "# Test\nDo it better.",
			by: "tok_1",
			now: NOW,
			store_max_bytes: 1e12,
		});
		expect(published && !("refused" in published)).toBe(true);
		// The new body only: the guide is carried forward by its digest.
		expect(count(sql, "skill_blobs")).toBe(3);
		expect(count(sql, "skill_files")).toBe(3);
		const blobs = sql.db
			.prepare("SELECT DISTINCT blob FROM skill_files")
			.all()
			.map((row) => (row as { blob: string }).blob);
		expect(blobs).toEqual([digestOf("# Guide\n").sha256]);
	});

	it("free an archived name, keeping its versions", () => {
		const { sql, library } = setup();
		library.skills.create(skill());
		library.skills.publish("my-skill", {
			base_version: 1,
			body: "v2",
			by: "tok_1",
			now: NOW,
			store_max_bytes: 1e12,
		});
		expect(library.skills.archive("my-skill", NOW)).toEqual([1, 2]);
		expect(library.skills.read("my-skill")).toBeNull();
		const again = library.skills.create(skill());
		expect("refused" in again ? again.refused : again.version).toBe(1);
		expect(count(sql, "skills")).toBe(3);
		expect(library.skills.archive("absent", NOW)).toBeNull();
	});

	it("render and digest every version's SKILL.md again on a rename: the name is its first field", () => {
		const { sql, library } = setup();
		library.skills.create(skill());
		library.skills.publish("my-skill", {
			base_version: 1,
			body: "v2",
			by: "tok_1",
			now: NOW,
			store_max_bytes: 1e12,
		});
		const renamed = library.skills.rename("my-skill", "our-skill", NOW + 1000);
		expect(renamed && !("refused" in renamed)).toBe(true);
		const rows = sql.db
			.prepare(
				`SELECT s.version, s.frontmatter, s.skill_md_sha256, s.skill_md_size, s.updated_at, b.content AS body
				 FROM skills AS s JOIN skill_blobs AS b ON b.sha256 = s.body_blob ORDER BY s.version`,
			)
			.all() as Array<{
			version: number;
			frontmatter: string;
			skill_md_sha256: string;
			skill_md_size: number;
			updated_at: number;
			body: string;
		}>;
		expect(rows.map((row) => row.version)).toEqual([1, 2]);
		for (const row of rows) {
			expect(row.frontmatter).toContain('name: "our-skill"');
			expect(row.frontmatter).toContain(`"version": "${row.version}"`);
			const digest = digestOf(renderSkillMd(row.frontmatter, row.body));
			expect({ sha256: row.skill_md_sha256, size: row.skill_md_size }).toEqual(digest);
			expect(row.updated_at).toBe(NOW + 1000);
		}
	});

	it("keep nothing of a refused write", () => {
		const { sql, library } = setup();
		const refused = library.skills.create(
			skill({
				files: [
					{ path: "a.md", content: "one", content_type: "text/markdown" },
					{ path: "A.md", content: "two", content_type: "text/markdown" },
				],
			}),
		);
		expect("refused" in refused && refused.refused).toMatchObject({
			status: 400,
			attr: "files",
			extra: { file_path: "A.md" },
		});
		expect([count(sql, "skills"), count(sql, "skill_blobs"), count(sql, "skill_files")]).toEqual([
			0, 0, 0,
		]);
		// Nor of one past the project's limit.
		const over = library.skills.create(skill({ store_max_bytes: 10 }));
		expect("refused" in over && over.refused.detail).toContain("SKILLS_MAX_BYTES");
		expect(count(sql, "skill_blobs")).toBe(0);
	});
});
