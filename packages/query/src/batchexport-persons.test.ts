/**
 * A persons batch export's rows, as PostHog's persons query chooses them
 * (`products/batch_exports/backend/temporal/sql/persons.py` at `6e7cc9f`):
 * through DuckDB, and in DataFusion, Basin SQL's engine, with the same
 * answers; and as Basin SQL takes the SQL.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { batchExportPersons, batchExportPersonsPage } from "./batchexport.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import {
	comparable,
	datafusionWith,
	type FusionTable,
	hasDuckDb,
	hasUv,
} from "./engines.fixture.ts";
import { type FixtureDistinctId, type FixturePerson, writeFixture } from "./questions.fixture.ts";
import { unkept } from "./project.fixture.ts";

const at = (iso: string) => Date.parse(iso);
const START = at("2024-01-01T10:00:00Z");
const END = at("2024-01-01T11:00:00Z");

function person(
	id: string,
	version: number,
	arrived: string,
	properties: Record<string, unknown> = {},
	deleted = false,
): FixturePerson {
	return {
		id,
		key: id.slice(0, 16).padEnd(16, "0"),
		version,
		properties,
		is_deleted: deleted,
		created_at: at("2023-12-01T00:00:00Z"),
		is_identified: true,
		last_seen_at: null,
		arrived_at: at(arrived),
	};
}

const id = (
	distinct_id: string,
	person_id: string,
	version: number,
	arrived: string,
): FixtureDistinctId => ({
	distinct_id,
	person_id,
	version,
	arrived_at: at(arrived),
});

const PERSONS: FixturePerson[] = [
	// Born and seen in the window.
	person("alice", 0, "2024-01-01T10:05:00Z", { plan: "free" }),
	// Changed in the window, its ids long before it.
	person("bob", 0, "2023-12-20T09:00:00Z", { plan: "free" }),
	person("bob", 1, "2024-01-01T10:30:00Z", { plan: "pro" }),
	// Unchanged since before the window; one of its ids moved to it in the window.
	person("carol", 3, "2023-12-25T12:00:00Z", { plan: "team" }),
	// Changed only after the window.
	person("dave", 0, "2023-12-10T00:00:00Z"),
	person("dave", 1, "2024-01-01T11:30:00Z"),
	// Changed in the window, then again after it: its latest version arrived after, so not new.
	person("erin", 0, "2024-01-01T10:10:00Z"),
	person("erin", 1, "2024-01-01T12:00:00Z"),
	// Merged away in the window: PostHog's tombstone.
	person("frank", 1, "2023-12-01T00:00:00Z"),
	person("frank", 2, "2024-01-01T10:40:00Z", {}, true),
];

const IDS: FixtureDistinctId[] = [
	id("alice-device", "alice", 0, "2024-01-01T10:05:00Z"),
	id("bob-device", "bob", 0, "2023-12-20T09:00:00Z"),
	id("bob-phone", "bob", 1, "2023-12-21T09:00:00Z"),
	// Moved to carol in the window, from someone else.
	id("carol-anon", "zed", 0, "2023-12-01T00:00:00Z"),
	id("carol-anon", "carol", 1, "2024-01-01T10:20:00Z"),
	id("carol-device", "carol", 0, "2023-12-25T12:00:00Z"),
	id("dave-device", "dave", 0, "2023-12-10T00:00:00Z"),
	id("erin-device", "erin", 0, "2024-01-01T10:10:00Z"),
	// Frank's id, moved to bob when frank was merged into him: in the window.
	id("frank-device", "frank", 0, "2023-12-01T00:00:00Z"),
	id("frank-device", "bob", 1, "2024-01-01T10:41:00Z"),
	// Moved after the window.
	id("late-device", "dave", 0, "2023-12-10T00:00:00Z"),
	id("late-device", "alice", 1, "2024-01-01T11:10:00Z"),
];

function fusionTables(): Record<string, FusionTable> {
	const iso = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
	return {
		persons: {
			columns: {
				project_id: "string",
				id: "string",
				key: "string",
				version: "int",
				properties: "string",
				is_deleted: "bool",
				created_at: "timestamp",
				is_identified: "bool",
				__ingest_ts: "timestamp",
			},
			rows: PERSONS.map((p) => ({
				project_id: "test",
				id: p.id,
				key: p.key,
				version: p.version,
				properties: JSON.stringify(p.properties),
				is_deleted: p.is_deleted,
				created_at: iso(p.created_at),
				is_identified: p.is_identified,
				__ingest_ts: iso(p.arrived_at ?? p.created_at + 1000),
			})),
		},
		person_distinct_ids: {
			columns: {
				project_id: "string",
				distinct_id: "string",
				person_id: "string",
				version: "int",
				__ingest_ts: "timestamp",
			},
			rows: IDS.map((d) => ({
				project_id: "test",
				distinct_id: d.distinct_id,
				person_id: d.person_id,
				version: d.version,
				__ingest_ts: iso(d.arrived_at),
			})),
		},
	};
}

/** Rows as compared: each engine writes a timestamp its own way. */
const normal = (rows: Array<Record<string, unknown>>) =>
	comparable(
		rows.map((row) => {
			const out: Record<string, unknown> = { ...row };
			for (const key of ["created_at", "_inserted_at"]) {
				const text = String(row[key]).replace(" ", "T");
				out[key] = new Date(/Z|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`).toISOString();
			}
			out.is_deleted = row.is_deleted === true || row.is_deleted === 1 || row.is_deleted === "true";
			return out;
		}),
	);

const SPECS: Array<[string, Parameters<typeof batchExportPersons>[0]]> = [
	["the window", { start: START, end: END }],
	["from the beginning of time", { start: null, end: END }],
	[
		"a page from the beginning of time",
		{ start: null, end: END, page: { after: "bob-phone", last: "erin-device" } },
	],
	[
		"the first page from the beginning of time",
		{ start: null, end: END, page: { after: null, last: "bob-phone" } },
	],
];

const PAGES: Array<[string, Parameters<typeof batchExportPersonsPage>[0]]> = [
	["the first page's end", { after: null, size: 3 }],
	["a later page's end", { after: "carol-anon", size: 3 }],
	["past the last id", { after: "zz", size: 3 }],
];

describe("a persons export's query, as Basin SQL takes it", () => {
	for (const [name, spec] of SPECS) {
		it(name, () => {
			const plan = batchExportPersons(spec, { project: "test", dialect: "r2sql" });
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
	for (const [name, spec] of PAGES) {
		it(name, () => {
			const plan = batchExportPersonsPage(spec, { project: "test", dialect: "r2sql" });
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb())("a persons export's rows", () => {
	const dir = mkdtempSync(join(tmpdir(), "batchexport-persons-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const engine = new DuckDbEngine({
		tables: writeFixture(
			{
				events: [],
				overrides: new Map(),
				overrideRows: [],
				persons: PERSONS,
				distinctIds: IDS,
				groups: [],
				heatmaps: [],
			},
			dir,
		),
	});
	const rows = async (spec: Parameters<typeof batchExportPersons>[0]) =>
		normal(
			(
				await engine.run(
					batchExportPersons(spec, { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" }),
				)
			).rows,
		);
	const pick = (all: Array<Record<string, unknown>>) =>
		all
			.map((row) => [
				row.distinct_id,
				row.person_id,
				row.person_version,
				row.person_distinct_id_version,
				row._inserted_at,
				row.is_deleted,
			])
			.sort((a, b) => String(a[0]).localeCompare(String(b[0])));

	it("exports each distinct id that arrived in the window, and every id of each person that changed in it", async () => {
		expect(pick(await rows({ start: START, end: END }))).toEqual([
			// Both arrived in the window: the earlier.
			["alice-device", "alice", 0, 0, "2024-01-01T10:05:00.000Z", false],
			// Bob changed in the window: his ids since long before, at his change.
			["bob-device", "bob", 1, 0, "2024-01-01T10:30:00.000Z", false],
			["bob-phone", "bob", 1, 1, "2024-01-01T10:30:00.000Z", false],
			// Moved in the window to carol, who did not change: at the move.
			["carol-anon", "carol", 3, 1, "2024-01-01T10:20:00.000Z", false],
			// Arrived in the window, its person changed again after it: as she is now, at its arrival.
			["erin-device", "erin", 1, 0, "2024-01-01T10:10:00.000Z", false],
			// Frank's id, moved to bob: both bob and it arrived in the window.
			["frank-device", "bob", 1, 1, "2024-01-01T10:30:00.000Z", false],
			// Moved to alice after the window, but alice's once she changed in it, as PostHog's
			// query reads every id a changed person has had: as it is now, at alice's arrival.
			["late-device", "alice", 0, 1, "2024-01-01T10:05:00.000Z", false],
		]);
	});

	it("leaves out the ids of a person who changed only after the window, and of one who did not change", async () => {
		const ids = pick(await rows({ start: START, end: END })).map((row) => row[0]);
		expect(ids).not.toContain("dave-device");
		expect(ids).not.toContain("carol-device");
	});

	it("writes PostHog's columns", async () => {
		const [first] = (
			await engine.run(
				batchExportPersons(
					{ start: START, end: END },
					{ project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" },
				),
			)
		).rows;
		expect(Object.keys(first ?? {})).toEqual([
			"team_id",
			"distinct_id",
			"person_id",
			"properties",
			"person_distinct_id_version",
			"person_version",
			"created_at",
			"_inserted_at",
			"is_deleted",
		]);
		expect(first?.team_id).toBe("test");
	});

	it("from the beginning of time a page at a time, every row once, as read whole", async () => {
		const whole = pick(await rows({ start: null, end: END }));
		for (const size of [1, 2, 3, 4, 50]) {
			const paged: Array<Record<string, unknown>> = [];
			const ends: unknown[] = [];
			let after: string | null = null;
			for (;;) {
				const plan = batchExportPersonsPage(
					{ after, size },
					{ project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" },
				);
				const [bound] = (await engine.run(plan)).rows as Array<{
					last: string | null;
					ids: number | bigint;
				}>;
				if (!bound?.last) break;
				ends.push(bound.last);
				paged.push(...(await rows({ start: null, end: END, page: { after, last: bound.last } })));
				after = bound.last;
				if (Number(bound.ids) < size) break;
			}
			expect(pick(paged), `pages of ${size}`).toEqual(whole);
			// Nine ids in all, so a page of one is nine pages, and the last ends at the last id.
			expect(ends.length, `pages of ${size}`).toBe(Math.ceil(9 / size));
			expect(ends.at(-1)).toBe("late-device");
		}
	});

	it("from the beginning of time, every distinct id whose row or person arrived before the end, as it is now", async () => {
		expect(pick(await rows({ start: null, end: END }))).toEqual([
			["alice-device", "alice", 0, 0, "2024-01-01T10:05:00.000Z", false],
			["bob-device", "bob", 1, 0, "2023-12-20T09:00:00.000Z", false],
			["bob-phone", "bob", 1, 1, "2023-12-21T09:00:00.000Z", false],
			["carol-anon", "carol", 3, 1, "2023-12-25T12:00:00.000Z", false],
			["carol-device", "carol", 3, 0, "2023-12-25T12:00:00.000Z", false],
			// Dave's latest version arrived after the end; his ids before it.
			["dave-device", "dave", 1, 0, "2023-12-10T00:00:00.000Z", false],
			["erin-device", "erin", 1, 0, "2024-01-01T10:10:00.000Z", false],
			["frank-device", "bob", 1, 1, "2024-01-01T10:30:00.000Z", false],
			// Moved to alice after the end: as it is now, at alice's arrival.
			["late-device", "alice", 0, 1, "2024-01-01T10:05:00.000Z", false],
		]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("a persons export's query, in both engines", () => {
	const dir = mkdtempSync(join(tmpdir(), "batchexport-persons-fusion-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const engine = new DuckDbEngine({
		tables: writeFixture(
			{
				events: [],
				overrides: new Map(),
				overrideRows: [],
				persons: PERSONS,
				distinctIds: IDS,
				groups: [],
				heatmaps: [],
			},
			dir,
		),
	});
	const tables = fusionTables();
	for (const [name, spec] of SPECS) {
		it(name, async () => {
			const duck = normal(
				(
					await engine.run(
						batchExportPersons(spec, {
							project: "test",
							catalog: LOCAL_CATALOG,
							dialect: "duckdb",
						}),
					)
				).rows,
			);
			const fusion = normal(
				datafusionWith(
					batchExportPersons(spec, { project: "test", catalog: LOCAL_CATALOG, dialect: "r2sql" })
						.sql,
					tables,
				),
			);
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(fusion).toEqual(duck);
		});
	}
	for (const [name, spec] of PAGES) {
		it(name, async () => {
			const duck = (
				await engine.run(
					batchExportPersonsPage(spec, {
						project: "test",
						catalog: LOCAL_CATALOG,
						dialect: "duckdb",
					}),
				)
			).rows.map((row) => ({ last: row.last ?? null, ids: Number(row.ids) }));
			const fusion = datafusionWith(
				batchExportPersonsPage(spec, { project: "test", catalog: LOCAL_CATALOG, dialect: "r2sql" })
					.sql,
				tables,
			).map((row) => ({ last: row.last ?? null, ids: Number(row.ids) }));
			expect(fusion).toEqual(duck);
		});
	}
});
