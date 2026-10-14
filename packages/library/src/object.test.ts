/**
 * The library object's work over `node:sqlite`: its migrations, and what
 * crosses its tables in one write — an insight's soft delete hiding its
 * tiles, a dashboard's delete and restore, a tile's twin revived or removed,
 * a refused write keeping nothing. PostHog's own tests of these, through the
 * API, are `packages/api/src/savedinsights.node.test.ts` and
 * `dashboards.node.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Migration, migrate, MIGRATIONS } from "./migrations.ts";
import { type DashboardOutcome, type DashboardView, Library, type TileOutcome } from "./object.ts";
import { savepoints } from "./sql.ts";

const NOW = Date.parse("2026-10-02T12:00:00Z");
const BY = { by: "tok_1", now: NOW };
const TREND = { v: 1, kind: "trend", series: [{ event: "$pageview" }] };

function setup() {
	const sql = nodeSql();
	return { sql, library: new Library(sql) };
}

const insight = (library: Library, fields: Partial<Parameters<Library["createInsight"]>[0]> = {}) =>
	library.createInsight({
		name: null,
		derived_name: null,
		description: null,
		question: TREND,
		display: null,
		favorited: false,
		tags: [],
		actions: [],
		...BY,
		...fields,
	});

const dashboard = (
	library: Library,
	fields: Partial<Parameters<Library["createDashboard"]>[0]> = {},
) =>
	viewOf(
		library.createDashboard({
			name: "d",
			description: "",
			pinned: false,
			tags: [],
			...BY,
			...fields,
		}),
	);

function viewOf(outcome: DashboardOutcome | null): DashboardView {
	if (!outcome || "refused" in outcome) throw new Error(JSON.stringify(outcome));
	return outcome.dashboard;
}

function tileOf(outcome: TileOutcome) {
	if ("refused" in outcome) throw new Error(JSON.stringify(outcome.refused));
	return outcome.tile.tile;
}

describe("migrations", () => {
	it("applies each once, in order, and records it", () => {
		const { sql } = setup();
		const versions = sql.db.prepare("SELECT version, name FROM migrations ORDER BY version").all();
		expect(versions).toEqual(MIGRATIONS.map(({ version, name }) => ({ version, name })));
		// A second object over the same database finds them applied.
		expect(new Library(sql).insights).toBeDefined();
		expect(sql.db.prepare("SELECT count(*) AS n FROM migrations").get()).toEqual({
			n: MIGRATIONS.length,
		});
	});

	it("applies only those an object has not, and refuses a list out of order", () => {
		const sql = nodeSql();
		const transact = savepoints(sql);
		const first: Migration = {
			version: 1,
			name: "one",
			statements: ["CREATE TABLE a (x INTEGER)"],
		};
		expect(migrate(sql, transact, NOW, [first])).toBe(1);
		const second: Migration = {
			version: 2,
			name: "two",
			statements: ["CREATE TABLE b (x INTEGER)"],
		};
		expect(migrate(sql, transact, NOW, [first, second])).toBe(2);
		expect(() => migrate(sql, transact, NOW, [second])).toThrow(/version 2, not 1/);
	});

	it("keeps nothing of a migration that fails part way", () => {
		const sql = nodeSql();
		const broken: Migration = {
			version: 1,
			name: "broken",
			statements: ["CREATE TABLE a (x INTEGER)", "CREATE TABLE a (x INTEGER)"],
		};
		expect(() => migrate(sql, savepoints(sql), NOW, [broken])).toThrow();
		expect(sql.db.prepare("SELECT name FROM sqlite_master WHERE name = 'a'").all()).toEqual([]);
	});
});

describe("insights", () => {
	it("gives each an eight-character short id, and finds it by that or its id", () => {
		const { library } = setup();
		const made = insight(library);
		expect(made.short_id).toMatch(/^[A-Za-z0-9]{8}$/);
		expect(library.insight(String(made.id))?.id).toBe(made.id);
		expect(library.insight(made.short_id)?.id).toBe(made.id);
		expect(library.insight("notthere")).toBeNull();
	});

	it("tries digits as an id first, then as a short id", () => {
		const { library } = setup();
		const made = insight(library);
		library.insights.sql.exec("UPDATE insights SET short_id = '99999999999' WHERE id = ?", made.id);
		expect(library.insight("99999999999")?.id).toBe(made.id);
	});

	it("moves last_modified_at only for what changes the insight, and updated_at for anything", () => {
		const { library } = setup();
		const made = insight(library);
		const favorited = library.updateInsight(made.short_id, {
			favorited: true,
			by: "tok_2",
			now: NOW + 1,
		});
		expect(favorited).toMatchObject({
			last_modified_at: NOW,
			last_modified_by: "tok_1",
			updated_at: NOW + 1,
		});
		const renamed = library.updateInsight(made.short_id, { name: "x", by: "tok_2", now: NOW + 2 });
		expect(renamed).toMatchObject({ last_modified_at: NOW + 2, last_modified_by: "tok_2" });
	});

	it("keeps the actions its question names, rewritten with the question", () => {
		const { library } = setup();
		const made = insight(library, { actions: [3, 3, 5] });
		expect(library.insightsNamingAction(3).map((one) => one.id)).toEqual([made.id]);
		library.updateInsight(made.short_id, { question: TREND, actions: [5], ...BY });
		expect(library.insightsNamingAction(3)).toEqual([]);
		expect(library.actionReferenceCounts()).toEqual({ 5: 1 });
		library.updateInsight(made.short_id, { deleted: true, ...BY });
		expect(library.insightsNamingAction(5)).toEqual([]);
	});

	it("hides every tile when deleted, and leaves them hidden when brought back", () => {
		const { library } = setup();
		const made = insight(library);
		const one = dashboard(library).dashboard.id;
		const two = dashboard(library).dashboard.id;
		tileOf(library.createInsightTile(one, { insight: made.short_id, ...BY }));
		tileOf(library.createInsightTile(two, { insight: made.short_id, ...BY }));
		expect(
			library.insight(made.short_id)?.dashboard_tiles.map((tile) => tile.dashboard_id),
		).toEqual([one, two]);
		library.updateInsight(made.short_id, { deleted: true, ...BY });
		expect(library.insight(made.short_id)).toBeNull();
		// Only `deleted: false` finds a deleted insight.
		expect(library.updateInsight(made.short_id, { name: "x", ...BY })).toBeNull();
		const back = library.updateInsight(made.short_id, { deleted: false, ...BY });
		expect(back?.deleted).toBe(false);
		expect(back?.dashboard_tiles).toEqual([]);
	});
});

describe("tiles", () => {
	it("revives an insight's hidden tile rather than make a second, keeping its layout", () => {
		const { library } = setup();
		const made = insight(library);
		const id = dashboard(library).dashboard.id;
		const tile = tileOf(
			library.createInsightTile(id, {
				insight: made.short_id,
				layouts: { sm: { x: 0, y: 0, w: 6, h: 5 } },
				...BY,
			}),
		);
		const again = library.createInsightTile(id, { insight: made.short_id, ...BY });
		expect(again).toMatchObject({ refused: { status: 400, attr: "insight" } });
		expect(library.deleteTile(id, tile.id)).toEqual({ done: true });
		const revived = tileOf(library.createInsightTile(id, { insight: made.short_id, ...BY }));
		expect(revived).toMatchObject({
			id: tile.id,
			deleted: false,
			layouts: { sm: { x: 0, y: 0, w: 6, h: 5 } },
		});
	});

	it("closes the gap a deleted tile leaves, column by column", () => {
		const { library } = setup();
		const id = dashboard(library).dashboard.id;
		const text = (layouts: object) =>
			tileOf(library.createTextTile(id, { body: "t", layouts, ...BY }));
		const top = text({ sm: { x: 0, y: 0, w: 6, h: 2 } });
		const below = text({ sm: { x: 0, y: 2, w: 6, h: 2 } });
		const beside = text({ sm: { x: 6, y: 1, w: 6, h: 2 } });
		library.deleteTile(id, top.id);
		const layouts = new Map(
			viewOf(library.updateDashboard(id, BY)).tiles.map(({ tile }) => [tile.id, tile.layouts]),
		);
		expect(layouts.get(below.id)).toEqual({ sm: { x: 0, y: 0, w: 6, h: 2 } });
		expect(layouts.get(beside.id)).toEqual({ sm: { x: 6, y: 0, w: 6, h: 2 } });
	});

	it("moves a tile, removing a hidden twin on the destination first, and refuses a live one", () => {
		const { library } = setup();
		const made = insight(library);
		const from = dashboard(library).dashboard.id;
		const to = dashboard(library).dashboard.id;
		const tile = tileOf(library.createInsightTile(from, { insight: made.short_id, ...BY }));
		const twin = tileOf(library.createInsightTile(to, { insight: made.short_id, ...BY }));
		expect(library.moveTile(from, to, tile.id)).toMatchObject({ refused: { status: 400 } });
		library.deleteTile(to, twin.id);
		expect(viewOf(library.moveTile(from, to, tile.id)).tiles).toEqual([]);
		expect(library.dashboards.tile(twin.id)).toBeNull();
		expect(library.dashboard(to)?.tiles.map(({ tile: one }) => one.id)).toEqual([tile.id]);
	});

	it("copies a tile's insight, the same one, reviving a hidden twin with the source's display", () => {
		const { library } = setup();
		const made = insight(library);
		const from = dashboard(library).dashboard.id;
		const to = dashboard(library).dashboard.id;
		const tile = tileOf(
			library.createInsightTile(from, { insight: made.short_id, color: "blue", ...BY }),
		);
		const twin = tileOf(library.createInsightTile(to, { insight: made.short_id, ...BY }));
		expect(library.copyTile(to, from, tile.id)).toMatchObject({
			refused: { detail: "This insight is already on the destination dashboard." },
		});
		library.deleteTile(to, twin.id);
		const copied = viewOf(library.copyTile(to, from, tile.id)).tiles;
		expect(copied.map(({ tile: one }) => [one.id, one.color, one.insight_id])).toEqual([
			[twin.id, "blue", made.id],
		]);
	});
});

describe("dashboards", () => {
	it("deletes the insights whose only live tile was on a deleted dashboard, and brings them back with it", () => {
		const { library } = setup();
		const only = insight(library);
		const shared = insight(library);
		const id = dashboard(library).dashboard.id;
		const other = dashboard(library).dashboard.id;
		tileOf(library.createInsightTile(id, { insight: only.short_id, ...BY }));
		tileOf(library.createInsightTile(id, { insight: shared.short_id, ...BY }));
		tileOf(library.createInsightTile(other, { insight: shared.short_id, ...BY }));
		viewOf(library.updateDashboard(id, { deleted: true, delete_insights: true, ...BY }));
		expect(library.dashboard(id)).toBeNull();
		expect(library.insight(only.short_id)).toBeNull();
		expect(
			library.insight(shared.short_id)?.dashboard_tiles.map((tile) => tile.dashboard_id),
		).toEqual([other]);
		const back = viewOf(library.updateDashboard(id, { deleted: false, ...BY }));
		const byId = (a: number | undefined, b: number | undefined) => (a ?? 0) - (b ?? 0);
		expect(back.tiles.map(({ insight: one }) => one?.id).sort(byId)).toEqual(
			[only.id, shared.id].sort(byId),
		);
	});

	it("duplicates a dashboard's tiles: the same insights, or copies of them", () => {
		const { library } = setup();
		const made = insight(library, { name: "signups", actions: [7] });
		const source = dashboard(library, { filters: { window: { from: "-30d" } } }).dashboard.id;
		tileOf(library.createInsightTile(source, { insight: made.short_id, ...BY }));
		tileOf(library.createTextTile(source, { body: "hello", ...BY }));
		const shallow = dashboard(library, { use_dashboard: source });
		expect(shallow.dashboard).toMatchObject({
			creation_mode: "duplicate",
			filters: { window: { from: "-30d" } },
		});
		expect(shallow.tiles.map(({ insight: one }) => one?.id ?? null)).toContain(made.id);
		const deep = dashboard(library, { use_dashboard: source, duplicate_tiles: true });
		const copied = deep.tiles.find(({ insight: one }) => one !== null)?.insight;
		expect(copied).toMatchObject({ name: "signups (Copy)" });
		expect(copied?.id).not.toBe(made.id);
		expect(library.insightsNamingAction(7).map((one) => one.id)).toEqual([made.id, copied?.id]);
	});

	it("keeps nothing of a duplication refused part way", () => {
		const { library } = setup();
		const made = insight(library, { name: "x".repeat(400) });
		const source = dashboard(library).dashboard.id;
		tileOf(library.createInsightTile(source, { insight: made.short_id, ...BY }));
		const refused = library.createDashboard({
			name: "copy",
			description: "",
			pinned: false,
			tags: [],
			use_dashboard: source,
			duplicate_tiles: true,
			...BY,
		});
		expect(refused).toMatchObject({ refused: { status: 400 } });
		expect(library.listDashboards({}, 100, 0).dashboards.map((one) => one.id)).toEqual([source]);
	});

	it("refuses a display change to a tile not on the dashboard, changing nothing", () => {
		const { library } = setup();
		const id = dashboard(library).dashboard.id;
		const tile = tileOf(library.createTextTile(id, { body: "t", ...BY }));
		const refused = library.updateDashboard(id, {
			name: "renamed",
			tiles: [
				{ id: tile.id, color: "red", at: "tiles[0]" },
				{ id: 999, color: "red", at: "tiles[1]" },
			],
			...BY,
		});
		expect(refused).toMatchObject({
			refused: { detail: "Tile IDs not found on this dashboard: [999]." },
		});
		expect(library.dashboard(id)?.dashboard.name).toBe("d");
		expect(library.dashboard(id)?.tiles[0]?.tile.color).toBeNull();
	});
});
