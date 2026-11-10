/**
 * The directory of who wrote here (API.md §5.51), over `node:sqlite`: a
 * principal noted with its newest label, an older note never undoing a
 * newer one; ids looked up, unknown ones left out; seeded once from the
 * activity record's principals without overwriting what it noted itself;
 * and, from the twentieth migration, the credentials that reported gaps
 * already known by the labels they reported with. The API's route over it is
 * `packages/api/src/principals.node.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { MIGRATIONS, migrate } from "./migrations.ts";
import { Library } from "./object.ts";
import { PRINCIPAL_MAX_CHARS } from "./principals.ts";
import { savepoints } from "./sql.ts";

const NOW = Date.parse("2026-11-10T12:00:00Z");

describe("the directory of principals", () => {
	it("keeps each principal's newest label, an older note never undoing it", () => {
		const { principals } = new Library(nodeSql());
		principals.note("oauth:u1", "Ana", NOW);
		principals.note("oauth:u1", "Ana Silva", NOW + 1_000);
		principals.note("oauth:u1", "Old name", NOW - 1_000);
		principals.note("tok_1", "CI deploys", NOW);
		expect(principals.lookup(["oauth:u1", "tok_1"])).toEqual({
			principals: expect.arrayContaining([
				{ id: "oauth:u1", label: "Ana Silva", seen_at: NOW + 1_000 },
				{ id: "tok_1", label: "CI deploys", seen_at: NOW },
			]),
			seeded: false,
		});
	});

	it("leaves out ids it does not know, and keeps no empty or overlong one", () => {
		const { principals } = new Library(nodeSql());
		principals.note("tok_1", "CI deploys", NOW);
		principals.note("", "Nobody", NOW);
		principals.note("tok_2", "", NOW);
		principals.note("tok_3", "x".repeat(PRINCIPAL_MAX_CHARS + 1), NOW);
		expect(principals.lookup(["tok_1", "tok_2", "tok_3", "tok_9", "tok_1"]).principals).toEqual([
			{ id: "tok_1", label: "CI deploys", seen_at: NOW },
		]);
		expect(principals.lookup([]).principals).toEqual([]);
	});

	it("is seeded once from the record, what it noted itself kept over the record's", () => {
		const { principals } = new Library(nodeSql());
		principals.note("oauth:u1", "Ana Silva", NOW);
		const found = principals.seed(
			[
				{ id: "oauth:u1", label: "Ana", seen_at: NOW - 60_000 },
				{ id: "tok_old", label: "Old script", seen_at: NOW - 120_000 },
				{ id: "", label: "nobody", seen_at: NOW },
			],
			NOW,
			["oauth:u1", "tok_old", "tok_unknown"],
		);
		expect(found.seeded).toBe(true);
		expect(found.principals).toEqual(
			expect.arrayContaining([
				{ id: "oauth:u1", label: "Ana Silva", seen_at: NOW },
				{ id: "tok_old", label: "Old script", seen_at: NOW - 120_000 },
			]),
		);
		expect(found.principals).toHaveLength(2);
		expect(principals.lookup(["tok_old"]).seeded).toBe(true);
	});

	it("arrives with the twentieth migration, knowing who reported gaps", () => {
		expect(MIGRATIONS[19]).toMatchObject({ version: 20, name: "principals" });
		const sql = nodeSql();
		const transact = savepoints(sql);
		expect(migrate(sql, transact, NOW, MIGRATIONS.slice(0, 19))).toBe(19);
		const gap = (at: number, credential: string, label: string | null) =>
			sql.exec(
				`INSERT INTO agent_gaps (at, kind, goal, tried, problem, credential, label, via)
				 VALUES (?, 'other', 'g', 't', 'p', ?, ?, 'mcp')`,
				at,
				credential,
				label,
			);
		gap(NOW - 2_000, "oauth:u2", "Ben");
		gap(NOW - 1_000, "oauth:u2", "Ben Ito");
		gap(NOW, "tok_x", null);
		expect(migrate(sql, transact, NOW, MIGRATIONS)).toBe(MIGRATIONS.length);
		const { principals } = new Library(sql, { transact });
		expect(principals.lookup(["oauth:u2", "tok_x"])).toEqual({
			principals: [{ id: "oauth:u2", label: "Ben Ito", seen_at: NOW - 1_000 }],
			seeded: false,
		});
	});
});
