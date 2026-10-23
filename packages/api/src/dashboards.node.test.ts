/**
 * Dashboards and their tiles (API.md §5.28), held to PostHog's tests of them
 * at `6e7cc9f`: `posthog/api/test/dashboards/test_dashboard.py`
 * (`TestDashboard`), `test_dashboard_text_tiles.py`,
 * `test_dashboard_delete_tile.py`, `test_dashboard_duplication.py`, and
 * `products/dashboards/backend/api/test/test_dashboard_filters_validation.py`.
 * Each test is named after PostHog's, a parameterized one's rows as pytest
 * names them. They run over a project's real `LibraryDO`, on `node:sqlite`.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - A dashboard read shows its insights' questions as saved: what a tile
 *   asks, the dashboard's filters laid over it, is `GET …/answers`'
 *   (`answers.node.test.ts`), where PostHog's every read runs its tiles.
 * - Filters are this API's (`overlay.ts`): `window` for `date_from` and
 *   `date_to`, `filters` for `properties`, `filter_test_accounts`.
 * - A tile is made by `create_insight_tile` or `create_text_tile`, never by a
 *   `PATCH`, whose `tiles` change display fields and `deleted` alone; a text
 *   tile's body changes by `update_text_tile`. PostHog's `DashboardAPI`
 *   helpers that `PATCH` a text tile in are those endpoints here.
 * - Unknown fields are refused, 400: PostHog's web app's layout extras (`i`,
 *   `moved`, `static`, `minW`, `minH`), `is_cached`, `insight_id`, `text`
 *   and `button_tile` on a tile, `type` and `agent_context` on a text,
 *   `use_template`, `creation_mode`.
 * - Errors are this API's: `attr` as this API writes paths
 *   (`tiles[0].layouts.sm`); `created_by` a token's id; lists
 *   `{"dashboards", "has_more"}`.
 * - "Another team" is another project, its own object.
 *
 * Left out: access control and collaborators, the activity log, PostHog's
 * analytics events, templates (`use_template`, `create_from_template_json`,
 * unlisted dashboards), button tiles and widgets, variables, quick filters,
 * color themes, `breakdown_colors` and `customization`, project-tree
 * folders and the view log, sharing, SSE (`stream_tiles`), impersonation,
 * query-count guards, `last_accessed_at`, `primary_dashboard` and group-type
 * detail dashboards.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject, type Project } from "./library.fixture.ts";

const PAGEVIEWS: Json = { kind: "trend", series: [{ event: "$pageview" }] };

const project = (options: Parameters<typeof libraryProject>[1] = {}) =>
	libraryProject(nodeSql(), options);

type Tile = Json & { id: number };

async function createDashboard(p: Project, data: Json = {}, expected = 201): Promise<Json> {
	const made = await p.call("POST", "/v0/dashboards", data);
	expect(made.status, JSON.stringify(made.body)).toBe(expected);
	return made.body;
}

async function getDashboard(p: Project, id: number, expected = 200): Promise<Json> {
	const got = await p.call("GET", `/v0/dashboards/${id}`);
	expect(got.status, JSON.stringify(got.body)).toBe(expected);
	return got.body;
}

async function updateDashboard(p: Project, id: number, data: Json, expected = 200): Promise<Json> {
	const changed = await p.call("PATCH", `/v0/dashboards/${id}`, data);
	expect(changed.status, JSON.stringify(changed.body)).toBe(expected);
	return changed.body;
}

async function listDashboards(p: Project, query = ""): Promise<Json[]> {
	const listed = await p.call("GET", `/v0/dashboards${query}`);
	expect(listed.status, JSON.stringify(listed.body)).toBe(200);
	return listed.body.dashboards as Json[];
}

const tilesOf = (dashboard: Json) => dashboard.tiles as Tile[];

/** `DashboardAPI.create_insight`: on each of `dashboards`, by `create_insight_tile`. */
async function createInsight(p: Project, data: Json = {}): Promise<Json> {
	const { dashboards, ...rest } = data;
	const made = await p.call("POST", "/v0/insights", { question: PAGEVIEWS, ...rest });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	for (const id of (dashboards as number[] | undefined) ?? []) {
		const placed = await p.call("POST", `/v0/dashboards/${id}/create_insight_tile`, {
			insight: made.body.id,
		});
		expect(placed.status, JSON.stringify(placed.body)).toBe(201);
	}
	return (await p.call("GET", `/v0/insights/${made.body.id}`)).body;
}

/** `DashboardAPI.create_text_tile`: the dashboard, as after, where PostHog's `PATCH` answers it. */
async function createTextTile(
	p: Project,
	dashboardId: number,
	body = "I AM TEXT!",
	extra: Json = {},
): Promise<Json> {
	const made = await p.call("POST", `/v0/dashboards/${dashboardId}/create_text_tile`, {
		body,
		...extra,
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return getDashboard(p, dashboardId);
}

async function deleteTile(p: Project, dashboardId: number, tileId: number, expected = 204) {
	const gone = await p.call("POST", `/v0/dashboards/${dashboardId}/delete_tile`, {
		tile_id: tileId,
	});
	expect(gone.status, JSON.stringify(gone.body)).toBe(expected);
}

/** `DashboardAPI.soft_delete`: deleted by `PATCH`, then not there. */
async function softDelete(
	p: Project,
	id: number,
	kind: "insights" | "dashboards",
	extra: Json = {},
) {
	const deleted = await p.call("PATCH", `/v0/${kind}/${id}`, { deleted: true, ...extra });
	expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
	expect((await p.call("GET", `/v0/${kind}/${id}`)).status).toBe(404);
}

/** An insight written straight to its table, as `Insight.objects.create`. */
function insightRecord(p: Project, fields: Json = {}): number {
	const now = p.now();
	return p.work.insights.insert(
		{
			short_id: p.work.insights.freeShortId(),
			name: null,
			derived_name: null,
			description: null,
			question: { v: 1, ...PAGEVIEWS },
			display: null,
			favorited: false,
			tags: [],
			deleted: false,
			created_at: now,
			created_by: "admin",
			agent_made: false,
			last_modified_at: now,
			last_modified_by: "admin",
			updated_at: now,
			...fields,
		} as Parameters<Project["work"]["insights"]["insert"]>[0],
		[],
	);
}

/** A dashboard written straight to its table, as `Dashboard.objects.create`. */
function dashboardRecord(p: Project, fields: Json = {}): number {
	const now = p.now();
	return p.work.dashboards.insert({
		name: null,
		description: "",
		pinned: false,
		filters: {},
		tags: [],
		creation_mode: "default",
		deleted: false,
		created_at: now,
		created_by: "admin",
		agent_made: false,
		updated_at: now,
		...fields,
	} as Parameters<Project["work"]["dashboards"]["insert"]>[0]);
}

/** A tile written straight to its table, as `DashboardTile.objects.create`. */
function tileRecord(p: Project, fields: Json): number {
	return p.work.dashboards.insertTile({
		insight_id: null,
		text_id: null,
		layouts: {},
		color: null,
		filters_overrides: {},
		show_description: null,
		transparent_background: null,
		deleted: false,
		...fields,
	} as Parameters<Project["work"]["dashboards"]["insertTile"]>[0]);
}

function textRecord(p: Project, body: string): number {
	return p.work.dashboards.insertText({
		body,
		created_at: p.now(),
		created_by: "admin",
		last_modified_at: p.now(),
		last_modified_by: null,
	});
}

const layoutsOf = (p: Project, tileId: number) => p.work.dashboards.tile(tileId)?.layouts;

// ---------------------------------------------------------------------------
// Lists.

describe("TestDashboard: lists", () => {
	it("test_retrieve_dashboard_list", async () => {
		const p = project();
		for (const name of ["a dashboard", "b dashboard"]) await createDashboard(p, { name });
		expect((await listDashboards(p)).map((one) => one.name)).toEqual([
			"a dashboard",
			"b dashboard",
		]);
	});

	it("test_list_filter_by_tag", async () => {
		const p = project();
		await createDashboard(p, { name: "tagged", tags: ["tag"] });
		await createDashboard(p, { name: "also tagged", tags: ["tag2"] });
		await createDashboard(p, { name: "not tagged" });
		expect((await listDashboards(p, "?tags=tag")).map((one) => one.name)).toEqual(["tagged"]);
	});

	it("test_list_filter_by_multiple_tags", async () => {
		const p = project();
		await createDashboard(p, { name: "tagged", tags: ["tag"] });
		await createDashboard(p, { name: "also tagged", tags: ["tag2"] });
		await createDashboard(p, { name: "not tagged" });
		await createDashboard(p, { name: "not with the right tag", tags: ["wrong-tag"] });
		const listed = await listDashboards(p, "?tags=tag&tags=tag2");
		expect(new Set(listed.map((one) => one.name))).toEqual(new Set(["tagged", "also tagged"]));
	});

	for (const [name, query] of [
		["default order", ""],
		["pinned only", "&pinned=true"],
		["search", "&search=Tied"],
	] as const) {
		it(`test_list_dashboards_pages_tied_rows_without_gaps_or_repeats_${name.replace(" ", "_")}`, async () => {
			const p = project();
			const tied: number[] = [];
			for (let i = 0; i < 5; i++)
				tied.push((await createDashboard(p, { name: "Tied", pinned: true })).id as number);
			const paged: number[] = [];
			for (let offset = 0; offset < tied.length; offset += 2) {
				const listed = await listDashboards(p, `?limit=2&offset=${offset}${query}`);
				paged.push(...listed.map((one) => one.id as number));
			}
			expect(paged).toEqual([...tied].sort((a, b) => a - b));
		});
	}

	it("test_listing_dashboards_does_not_include_tiles", async () => {
		const p = project();
		const one = (await createDashboard(p, { name: "dashboard-1" })).id as number;
		const two = (await createDashboard(p, { name: "dashboard-2" })).id as number;
		await createInsight(p, { dashboards: [two, one], name: "insight" });
		expect(tilesOf(await getDashboard(p, one))).toHaveLength(1);
		expect(tilesOf(await getDashboard(p, two))).toHaveLength(1);
		const listed = await listDashboards(p, "?limit=100");
		expect(listed.map((row) => row.items)).toEqual([undefined, undefined]);
		expect(listed.map((row) => row.tiles)).toEqual([undefined, undefined]);
	});

	it("test_filter_dashboards_by_creation_mode (`default` and `duplicate`: the modes kept here)", async () => {
		const p = project();
		const normal = (await createDashboard(p, { name: "Normal Dashboard" })).id;
		const duplicate = (await createDashboard(p, { name: "Duplicate", use_dashboard: normal })).id;
		expect((await listDashboards(p, "?creation_mode=duplicate")).map((one) => one.id)).toEqual([
			duplicate,
		]);
		expect((await listDashboards(p, "?creation_mode=default")).map((one) => one.id)).toEqual([
			normal,
		]);
		const refused = await p.call("GET", "/v0/dashboards?creation_mode=unlisted");
		expect(refused).toMatchObject({ status: 400, body: { attr: "creation_mode" } });
	});
});

describe("TestDashboard: search", () => {
	const names = (rows: Json[]) => rows.map((one) => one.name);

	for (const [name, dashboardNames, search, expectedFirst, excluded] of [
		[
			"exact match wins over partial matches",
			[
				"Ad Sales",
				"Email Sales",
				"Sales",
				"Sales Funnel",
				"Salesforce sync",
				"Weekly Sales",
				"Unrelated",
			],
			"Sales",
			"Sales",
			["Unrelated"],
		],
		[
			"typo / transposition still matches via trigram",
			["Dashboard overview", "Unrelated"],
			"dahsboard",
			"Dashboard overview",
			["Unrelated"],
		],
		[
			"prefix-as-you-type",
			["Marketing funnel", "Engineering metrics"],
			"Marke",
			"Marketing funnel",
			["Engineering metrics"],
		],
		[
			"case-insensitive: lower",
			["VMS Feature - History Browser - Nova", "Engineering metrics"],
			"nova",
			"VMS Feature - History Browser - Nova",
			["Engineering metrics"],
		],
		[
			"case-insensitive: upper",
			["VMS Feature - History Browser - Nova", "Engineering metrics"],
			"NOVA",
			"VMS Feature - History Browser - Nova",
			["Engineering metrics"],
		],
	] as const) {
		it(`test_list_filter_by_search_relevance_${name.replaceAll(/[^a-z]+/gi, "_")}`, async () => {
			const p = project();
			for (const one of dashboardNames) await createDashboard(p, { name: one });
			const found = names(await listDashboards(p, `?search=${encodeURIComponent(search)}`));
			expect(found[0]).toBe(expectedFirst);
			for (const one of excluded) expect(found).not.toContain(one);
		});
	}

	it("test_list_filter_by_search_matches_description_with_lower_rank_than_name", async () => {
		const p = project();
		const byName = (await createDashboard(p, { name: "revenue" })).id;
		const byDescription = (
			await createDashboard(p, { name: "Q4 review", description: "Quarterly revenue dashboard" })
		).id;
		await createDashboard(p, { name: "Unrelated", description: "nothing here" });
		const found = await listDashboards(p, "?search=revenue");
		expect(found.map((one) => one.id).slice(0, 2)).toEqual([byName, byDescription]);
		expect(names(found)).not.toContain("Unrelated");
	});

	it("test_list_filter_by_search_handles_null_name_with_description_match", async () => {
		const p = project();
		const named = (await createDashboard(p, { name: "Marketing funnel" })).id;
		const unnamed = dashboardRecord(p, { name: null, description: "A marketing-focused overview" });
		const found = (await listDashboards(p, "?search=marketing")).map((one) => one.id);
		expect(found).toContain(named);
		expect(found).toContain(unnamed);
		expect(found.indexOf(named)).toBeLessThan(found.indexOf(unnamed));
	});

	it("test_list_filter_by_search_is_team_scoped", async () => {
		const p = project();
		dashboardRecord(project({ id: "other" }), { name: "Sales Funnel" });
		const own = (await createDashboard(p, { name: "Sales Funnel" })).id;
		expect((await listDashboards(p, "?search=Sales")).map((one) => one.id)).toEqual([own]);
	});

	it("test_list_filter_by_search_combines_with_tag_filter", async () => {
		const p = project();
		const target = (await createDashboard(p, { name: "Sales", tags: ["finance"] })).id;
		await createDashboard(p, { name: "Sales Funnel", tags: ["marketing"] });
		await createDashboard(p, { name: "Other", tags: ["finance"] });
		expect((await listDashboards(p, "?search=Sales&tags=finance")).map((one) => one.id)).toEqual([
			target,
		]);
	});

	it("test_list_filter_by_search_decides_match_tier_after_tag_filter", async () => {
		const p = project();
		await createDashboard(p, { name: "sales dashboard", tags: ["marketing"] });
		const similar = (await createDashboard(p, { name: "dahsboard metrics", tags: ["finance"] })).id;
		const found = await listDashboards(p, "?search=dashboard&tags=finance");
		expect(found.map((one) => [one.id, one.search_match_type])).toEqual([[similar, "similar"]]);
	});

	for (const [name, search] of [
		["whitespace-only", "   "],
		["empty", ""],
	] as const) {
		it(`test_list_filter_by_search_blank_returns_all_${name}`, async () => {
			const p = project();
			const a = (await createDashboard(p, { name: "Alpha" })).id;
			const b = (await createDashboard(p, { name: "Beta" })).id;
			const found = (await listDashboards(p, `?search=${encodeURIComponent(search)}`)).map(
				(one) => one.id,
			);
			expect(found).toEqual(expect.arrayContaining([a, b]));
		});
	}

	for (const [name, search] of [
		["plain symbols", "&|!"],
		["sql-injection-shaped", "'; DROP TABLE--"],
	] as const) {
		it(`test_list_filter_by_search_pathological_input_does_not_500_${name.replaceAll(/[^a-z]+/gi, "_")}`, async () => {
			const p = project();
			await createDashboard(p, { name: "Dashboard overview" });
			expect(await listDashboards(p, `?search=${encodeURIComponent(search)}`)).toEqual([]);
		});
	}

	for (const [name, length, expected] of [
		["at cap (200)", 200, 200],
		["just over cap (201)", 201, 400],
		["very long (10k)", 10_000, 400],
	] as const) {
		it(`test_list_filter_by_search_enforces_length_cap_${name.replaceAll(/[^a-z0-9]+/gi, "_")}`, async () => {
			const p = project();
			await createDashboard(p, { name: "Dashboard overview" });
			const { status, body } = await p.call("GET", `/v0/dashboards?search=${"a".repeat(length)}`);
			expect(status).toBe(expected);
			if (expected === 400) {
				expect(body.attr).toBe("search");
				expect(body.detail).toContain("200 characters");
			}
		});
	}

	for (const [name, dashboardName, search] of [
		["email in name", "alerts+ops@example.com", "alerts+ops@example.com"],
		[
			"uuid in name",
			"run 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
			"1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
		],
		["dotted identifier", "com.acme.billing dashboard", "com.acme.billing"],
	] as const) {
		it(`test_list_filter_by_search_matches_literal_substring_below_trigram_threshold_${name.replaceAll(" ", "_")}`, async () => {
			const p = project();
			const matching = (await createDashboard(p, { name: dashboardName })).id;
			await createDashboard(p, { name: "Totally unrelated" });
			const found = await listDashboards(p, `?search=${encodeURIComponent(search)}`);
			expect(found.find((one) => one.id === matching)?.search_match_type).toBe("exact");
			expect(names(found)).not.toContain("Totally unrelated");
		});
	}

	it("test_list_filter_by_search_hides_similar_matches_when_exact_matches_exist", async () => {
		const p = project();
		for (const name of [
			"dashboard overview",
			"sales dashboard",
			"dahsboard metrics",
			"Engineering metrics",
		])
			await createDashboard(p, { name });
		const found = await listDashboards(p, "?search=dashboard");
		expect(Object.fromEntries(found.map((one) => [one.name, one.search_match_type]))).toEqual({
			"dashboard overview": "exact",
			"sales dashboard": "exact",
		});
	});

	it("test_list_filter_by_search_match_type_absent_without_search", async () => {
		const p = project();
		await createDashboard(p, { name: "Alpha" });
		const listed = await listDashboards(p);
		expect(listed.length).toBeGreaterThan(0);
		for (const one of listed) expect(one).not.toHaveProperty("search_match_type");
	});

	it("test_list_filter_by_search_matches_tag_content", async () => {
		const p = project();
		const tagged = (await createDashboard(p, { name: "Q4 review", tags: ["revenue-forecast"] })).id;
		await createDashboard(p, { name: "Unrelated", tags: ["marketing"] });
		const found = await listDashboards(p, "?search=revenue-forecast");
		expect(found.find((one) => one.id === tagged)?.search_match_type).toBe("exact");
		expect(names(found)).not.toContain("Unrelated");
	});

	it("test_list_filter_by_search_does_not_duplicate_dashboard_with_multiple_matching_tags", async () => {
		const p = project();
		const target = (
			await createDashboard(p, {
				name: "needle",
				tags: ["needle-tag-a", "needle-tag-b", "needle-tag-c"],
			})
		).id;
		const found = await listDashboards(p, "?search=needle");
		expect(found.filter((one) => one.id === target)).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// One dashboard.

describe("TestDashboard: one dashboard", () => {
	it("test_retrieve_dashboard (access levels left out)", async () => {
		const p = project();
		const id = dashboardRecord(p, { name: "private dashboard" });
		expect(await getDashboard(p, id)).toMatchObject({
			name: "private dashboard",
			description: "",
			created_by: "admin",
			creation_mode: "default",
		});
	});

	it("test_create_basic_dashboard", async () => {
		const p = project();
		const made = await createDashboard(p, { name: "My new dashboard", description: "" });
		expect(made).toMatchObject({
			name: "My new dashboard",
			description: "",
			tags: [],
			creation_mode: "default",
		});
		expect(p.work.dashboards.get(made.id as number)?.name).toBe("My new dashboard");
	});

	it("test_update_dashboard (`creation_mode` refused, where PostHog ignores it)", async () => {
		const p = project();
		const id = dashboardRecord(p, { name: "private dashboard", creation_mode: "duplicate" });
		const refused = await p.call("PATCH", `/v0/dashboards/${id}`, {
			name: "dashboard new name",
			creation_mode: "default",
		});
		expect(refused).toMatchObject({
			status: 400,
			body: { code: "unknown_field", attr: "creation_mode" },
		});
		const changed = await updateDashboard(p, id, { name: "dashboard new name" });
		expect(changed).toMatchObject({
			name: "dashboard new name",
			created_by: "admin",
			creation_mode: "duplicate",
		});
		expect(p.work.dashboards.get(id)?.name).toBe("dashboard new name");
	});

	it("test_create_dashboard_item", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "public dashboard" });
		const made = await createInsight(p, { dashboards: [dashboard], name: "dashboard item" });
		expect(made.name).toBe("dashboard item");
		expect((made.dashboard_tiles as Json[]).map((tile) => tile.dashboard_id)).toEqual([dashboard]);
		expect(made.short_id).toMatch(/^[0-9A-Za-z]{8}$/);
	});

	it("test_dashboard_insights_out_of_synch_with_tiles_are_not_shown", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { filters: { window: { from: "-14d" } } }))
			.id as number;
		await createInsight(p, { dashboards: [dashboard], name: "some_item" });
		const outOfSynch = await createInsight(p, { dashboards: [dashboard], name: "out of synch" });
		expect(tilesOf(await getDashboard(p, dashboard))).toHaveLength(2);
		// Deleted under the API, its tile left live.
		p.work.insights.setDeleted([outOfSynch.id as number], true, p.now());
		expect(p.work.dashboards.tilesOf(dashboard)).toHaveLength(2);
		expect(tilesOf(await getDashboard(p, dashboard))).toHaveLength(1);
	});

	it("test_dashboard_does_not_load_insight_that_was_deleted", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const made = await createInsight(p, { dashboards: [dashboard] });
		await softDelete(p, made.id as number, "insights");
		expect(tilesOf(await getDashboard(p, dashboard))).toEqual([]);
	});

	it("test_relations_on_insights_when_dashboards_were_deleted", async () => {
		const p = project();
		const one = (await createDashboard(p, { name: "dashboard one" })).id as number;
		const two = (await createDashboard(p, { name: "dashboard two" })).id as number;
		const made = await createInsight(p, { dashboards: [one, two] });
		await softDelete(p, one, "dashboards");
		const after = (await p.call("GET", `/v0/insights/${made.id}`)).body;
		expect((after.dashboard_tiles as Json[]).map((tile) => tile.dashboard_id)).toEqual([two]);
		const onTwo = (tilesOf(await getDashboard(p, two))[0] as Json).insight as Json;
		expect((onTwo.dashboard_tiles as Json[]).map((tile) => tile.dashboard_id)).toEqual([two]);
	});

	it("test_add_insight_to_multiple_dashboards_via_patch (by `create_insight_tile`)", async () => {
		const p = project();
		const one = dashboardRecord(p, { name: "Dashboard 1" });
		const two = dashboardRecord(p, { name: "Dashboard 2" });
		const insight = insightRecord(p, { name: "Shared Insight" });
		const first = await p.call("POST", `/v0/dashboards/${one}/create_insight_tile`, { insight });
		expect(first.status).toBe(201);
		expect(
			((first.body.insight as Json).dashboard_tiles as Json[]).map((tile) => tile.dashboard_id),
		).toEqual([one]);
		const second = await p.call("POST", `/v0/dashboards/${two}/create_insight_tile`, { insight });
		expect(
			((second.body.insight as Json).dashboard_tiles as Json[])
				.map((tile) => tile.dashboard_id)
				.sort(),
		).toEqual([one, two]);
	});

	it("test_omitting_dashboard_from_dashboards_removes_tile (by `delete_tile`)", async () => {
		const p = project();
		const one = dashboardRecord(p, { name: "Dashboard 1" });
		const two = dashboardRecord(p, { name: "Dashboard 2" });
		const insight = insightRecord(p, { name: "Shared Insight" });
		tileRecord(p, { dashboard_id: one, insight_id: insight });
		const onTwo = tileRecord(p, { dashboard_id: two, insight_id: insight });
		await deleteTile(p, two, onTwo);
		const got = (await p.call("GET", `/v0/insights/${insight}`)).body;
		expect((got.dashboard_tiles as Json[]).map((tile) => tile.dashboard_id)).toEqual([one]);
		expect(p.work.dashboards.tile(onTwo)?.deleted).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Soft delete.

describe("TestDashboard: soft delete", () => {
	it("test_hard_delete_is_forbidden", async () => {
		const p = project();
		const id = (await createDashboard(p, { name: "dashboard" })).id as number;
		const deleted = await p.call("DELETE", `/v0/dashboards/${id}`);
		expect(deleted.status).toBe(405);
		await getDashboard(p, id);
	});

	it("test_dashboard_endpoints", async () => {
		const p = project();
		const made = await createDashboard(p, { name: "Default", pinned: true });
		expect(made).toMatchObject({ name: "Default", creation_mode: "default", pinned: true });
		const listed = await listDashboards(p);
		expect(listed).toMatchObject([{ id: made.id, name: "Default" }]);
		await softDelete(p, made.id as number, "dashboards");
		expect(await listDashboards(p)).toEqual([]);
		await updateDashboard(p, made.id as number, { deleted: false });
		expect(await listDashboards(p)).toHaveLength(1);
		await getDashboard(p, made.id as number);
	});

	it("test_delete_does_not_delete_insights_by_default", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { filters: { window: { from: "-14d" } } }))
			.id as number;
		const insight = await createInsight(p, { dashboards: [dashboard], name: "some_item" });
		expect(tilesOf(await getDashboard(p, dashboard))).toHaveLength(1);
		await softDelete(p, dashboard, "dashboards");
		expect((await p.call("GET", `/v0/insights/${insight.id}`)).status).toBe(200);
		const tile = p.work.dashboards.tileFor(dashboard, {
			insight_id: insight.id as number,
			text_id: null,
		});
		expect(tile?.deleted).toBe(true);
	});

	it("test_delete_dashboard_can_delete_tiles", async () => {
		const p = project();
		const one = (await createDashboard(p, { filters: { window: { from: "-14d" } } })).id as number;
		const two = (await createDashboard(p, { filters: { window: { from: "-14d" } } })).id as number;
		const onOne = await createInsight(p, { name: "on one dashboard", dashboards: [one] });
		const onBoth = await createInsight(p, { name: "on two dashboards", dashboards: [one, two] });
		expect(tilesOf(await getDashboard(p, one))).toHaveLength(2);
		expect(tilesOf(await getDashboard(p, two))).toHaveLength(1);
		await softDelete(p, one, "dashboards", { delete_insights: true });
		expect((await p.call("GET", `/v0/insights/${onOne.id}`)).status).toBe(404);
		expect((await p.call("GET", `/v0/insights/${onBoth.id}`)).status).toBe(200);
		expect(tilesOf(await getDashboard(p, two))).toHaveLength(1);
	});

	it("test_undelete_dashboard_restores_insight_filesystem_entries (the insights it deleted, back; the file system left out)", async () => {
		const p = project();
		const dashboard = (await createDashboard(p)).id as number;
		const insight = await createInsight(p, { name: "round-tripped", dashboards: [dashboard] });
		await softDelete(p, dashboard, "dashboards", { delete_insights: true });
		expect((await p.call("GET", `/v0/insights/${insight.id}`)).status).toBe(404);
		await updateDashboard(p, dashboard, { deleted: false });
		expect((await p.call("GET", `/v0/insights/${insight.id}`)).body.deleted).toBe(false);
	});

	it("test_soft_delete_can_be_reversed_with_patch", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		await createInsight(p, { dashboards: [dashboard] });
		await createTextTile(p, dashboard);
		expect(tilesOf(await getDashboard(p, dashboard))).toHaveLength(2);
		await softDelete(p, dashboard, "dashboards");
		await updateDashboard(p, dashboard, { deleted: false });
		expect(tilesOf(await getDashboard(p, dashboard))).toHaveLength(2);
	});

	it("test_soft_delete_does_not_delete_tiles", async () => {
		const p = project();
		const doomed = (await createDashboard(p, { name: "to delete" })).id as number;
		const kept = (await createDashboard(p, { name: "not to delete" })).id as number;
		const one = await createInsight(p, { dashboards: [doomed, kept] });
		const two = await createInsight(p, { dashboards: [doomed] });
		await createTextTile(p, doomed);
		await softDelete(p, doomed, "dashboards");
		const oneAfter = (await p.call("GET", `/v0/insights/${one.id}`)).body;
		expect((oneAfter.dashboard_tiles as Json[]).map((tile) => tile.dashboard_id)).toEqual([kept]);
		expect(oneAfter.deleted).toBe(false);
		const twoAfter = (await p.call("GET", `/v0/insights/${two.id}`)).body;
		expect(twoAfter.dashboard_tiles).toEqual([]);
		expect(twoAfter.deleted).toBe(false);
	});

	it("test_can_soft_delete_insight_after_soft_deleting_dashboard", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const made = await createInsight(p, { dashboards: [dashboard] });
		await softDelete(p, dashboard, "dashboards");
		expect((await p.call("GET", `/v0/insights/${made.id}`)).body.dashboard_tiles).toEqual([]);
		await softDelete(p, made.id as number, "insights");
	});

	it("test_can_soft_delete_dashboard_after_soft_deleting_insight", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const made = await createInsight(p, { dashboards: [dashboard] });
		await softDelete(p, made.id as number, "insights");
		expect((await p.call("GET", `/v0/insights/${made.id}`)).status).toBe(404);
		expect(tilesOf(await getDashboard(p, dashboard))).toHaveLength(0);
		await softDelete(p, dashboard, "dashboards");
	});
});

// ---------------------------------------------------------------------------
// Filters.

describe("TestDashboard: filters", () => {
	it("test_cannot_update_dashboard_with_invalid_filters", async () => {
		const p = project();
		const id = dashboardRecord(p, { name: "private dashboard" });
		const refused = await p.call("PATCH", `/v0/dashboards/${id}`, {
			filters: [{ key: "brand", value: ["1"], operator: "exact", type: "event" }],
		});
		expect(refused).toMatchObject({ status: 400, body: { attr: "filters" } });
		expect(p.work.dashboards.get(id)?.filters).toEqual({});
	});

	it("test_can_clear_dashboard_filters", async () => {
		const p = project();
		const id = dashboardRecord(p, { name: "dashboard", filters: { window: { from: "-7d" } } });
		await updateDashboard(p, id, { filters: {} });
		expect(p.work.dashboards.get(id)?.filters).toEqual({});
	});

	it("test_dashboard_filtering_on_properties (kept as sent; their effect is `answers.node.test.ts`')", async () => {
		const p = project();
		const id = (await createDashboard(p, { filters: { window: { from: "-24h" } } })).id as number;
		const changed = await updateDashboard(p, id, {
			filters: {
				window: { from: "-24h" },
				filters: [{ type: "event", key: "prop", value: "val" }],
			},
		});
		expect((changed.filters as Json).filters).toEqual([
			{ type: "event", key: "prop", value: "val" },
		]);
	});

	it("test_dashboard_interval_and_test_account_overrides_round_trip", async () => {
		const p = project();
		const id = (await createDashboard(p, { filters: { window: { from: "-24h" } } })).id as number;
		const changed = await updateDashboard(p, id, {
			filters: { window: { from: "-24h" }, interval: "week", filter_test_accounts: true },
		});
		expect(changed.filters).toMatchObject({ interval: "week", filter_test_accounts: true });
		expect((await getDashboard(p, id)).filters).toMatchObject({
			interval: "week",
			filter_test_accounts: true,
		});
	});

	it("checks a filter as a question would read it, and a window's instants (Plovent's own)", async () => {
		const p = project();
		const id = (await createDashboard(p)).id as number;
		for (const [filters, attr] of [
			[{ window: { from: "yesterday" } }, "filters.window.from"],
			[
				{ filters: [{ type: "event", key: "$browser", operator: "gt", value: "x" }] },
				"filters.filters[0]",
			],
			[{ breakdowns: [{ type: "event" }] }, "filters.breakdowns[0].property"],
			[{ interval: "total" }, "filters.interval"],
			[{ ignore_dashboard_filters: true }, "filters.ignore_dashboard_filters"],
		] as const) {
			const { status, body } = await p.call("PATCH", `/v0/dashboards/${id}`, { filters });
			expect(status, JSON.stringify(filters)).toBe(400);
			expect(String(body.attr), JSON.stringify(body)).toContain(attr);
		}
		expect(p.work.dashboards.get(id)?.filters).toEqual({});
	});
});

describe("test_dashboard_filters_validation.py (through the API)", () => {
	const PROP = { type: "event", key: "$browser", value: "Chrome" };

	it("test_rejects_non_dict", async () => {
		const p = project();
		const id = (await createDashboard(p)).id as number;
		const refused = await p.call("PATCH", `/v0/dashboards/${id}`, {
			filters: ["not", "a", "dict"],
		});
		expect(refused).toMatchObject({ status: 400, body: { attr: "filters" } });
	});

	it("test_rejects_non_list_non_group_properties", async () => {
		const p = project();
		const id = (await createDashboard(p)).id as number;
		const refused = await p.call("PATCH", `/v0/dashboards/${id}`, {
			filters: { filters: "not-a-list-or-group" },
		});
		expect(refused).toMatchObject({ status: 400, body: { attr: "filters.filters" } });
	});

	it("test_normalizes_property_group_dict_to_flat_list", async () => {
		const p = project();
		const id = (await createDashboard(p)).id as number;
		const changed = await updateDashboard(p, id, {
			filters: { window: { from: "-7d" }, filters: [{ all: [{ all: [PROP] }] }] },
		});
		expect(changed.filters).toEqual({ window: { from: "-7d" }, filters: [PROP] });
	});

	it("test_rejects_or_property_group", async () => {
		const p = project();
		const id = (await createDashboard(p)).id as number;
		const refused = await p.call("PATCH", `/v0/dashboards/${id}`, {
			filters: { filters: [{ any: [PROP] }] },
		});
		expect(refused).toMatchObject({
			status: 400,
			body: {
				attr: "filters.filters[0]",
				detail: "Property groups must be AND-combined; OR groups are not supported",
			},
		});
	});

	it("test_normalizes_property_group_dict_on_tile_filters_overrides", async () => {
		const p = project();
		const id = (await createDashboard(p)).id as number;
		const tile = (await createTextTile(p, id)).tiles as Tile[];
		const changed = await updateDashboard(p, id, {
			tiles: [
				{
					id: tile[0]?.id,
					filters_overrides: { window: { from: "-7d" }, filters: [{ all: [PROP] }] },
				},
			],
		});
		expect((tilesOf(changed)[0] as Json).filters_overrides).toEqual({
			window: { from: "-7d" },
			filters: [PROP],
		});
	});

	it("test_rejects_non_dict_tile_filters_overrides", async () => {
		const p = project();
		const id = (await createDashboard(p)).id as number;
		const tile = tilesOf(await createTextTile(p, id))[0] as Tile;
		const refused = await p.call("PATCH", `/v0/dashboards/${id}`, {
			tiles: [{ id: tile.id, filters_overrides: [] }],
		});
		expect(refused).toMatchObject({ status: 400, body: { attr: "tiles[0].filters_overrides" } });
	});

	it("test_allows_clearing_tile_filters_overrides", async () => {
		const p = project();
		const id = (await createDashboard(p)).id as number;
		const tile = tilesOf(await createTextTile(p, id))[0] as Tile;
		await updateDashboard(p, id, {
			tiles: [{ id: tile.id, filters_overrides: { interval: "week" } }],
		});
		const cleared = await updateDashboard(p, id, {
			tiles: [{ id: tile.id, filters_overrides: null }],
		});
		expect((tilesOf(cleared)[0] as Json).filters_overrides).toEqual({});
	});
});

// ---------------------------------------------------------------------------
// Tiles through `PATCH`.

describe("TestDashboard: tiles through PATCH", () => {
	it("test_removing_already_soft_deleted_tile_is_idempotent", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "d" })).id as number;
		const made = await createInsight(p, { dashboards: [dashboard], name: "i" });
		const tile = p.work.dashboards.tileFor(dashboard, {
			insight_id: made.id as number,
			text_id: null,
		});
		await softDelete(p, made.id as number, "insights");
		expect(p.work.dashboards.tile(tile?.id as number)?.deleted).toBe(true);
		const changed = await updateDashboard(p, dashboard, {
			tiles: [{ id: tile?.id, deleted: true }],
		});
		expect(changed.id).toBe(dashboard);
		expect(p.work.dashboards.tile(tile?.id as number)?.deleted).toBe(true);
	});

	for (const [name, layout] of [
		["negative x", { x: -1, y: 0, w: 6, h: 5 }],
		["negative y", { x: 0, y: -1, w: 6, h: 5 }],
		["zero width", { x: 0, y: 0, w: 0, h: 5 }],
		["zero height", { x: 0, y: 0, w: 6, h: 0 }],
		["extends past grid", { x: 10, y: 0, w: 3, h: 5 }],
	] as const) {
		it(`test_layout_patch_rejects_invalid_desktop_grid_box_${name.replaceAll(" ", "_")}`, async () => {
			const p = project();
			const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
			await createInsight(p, { dashboards: [dashboard], name: "insight" });
			const tile = tilesOf(await getDashboard(p, dashboard))[0] as Tile;
			const refused = await p.call("PATCH", `/v0/dashboards/${dashboard}`, {
				tiles: [{ id: tile.id, layouts: { sm: layout } }],
			});
			expect(refused.status).toBe(400);
			expect(String(refused.body.attr)).toMatch(/^tiles\[0\]\.layouts\.sm/);
			if (name === "extends past grid")
				expect(refused.body.detail).toContain(
					"The tile must fit within the 12-column dashboard grid.",
				);
		});
	}

	it("test_layout_patch_merges_breakpoint_with_existing_layout", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		await createInsight(p, { dashboards: [dashboard], name: "insight" });
		const tileId = (tilesOf(await getDashboard(p, dashboard))[0] as Tile).id;
		const desktop = { x: 2, y: 3, w: 6, h: 5 };
		const stored = p.work.dashboards.tile(tileId);
		p.work.dashboards.putTile({
			...(stored as NonNullable<typeof stored>),
			layouts: { sm: desktop, xs: { x: 0, y: 3, w: 1, h: 5 } },
		});
		await updateDashboard(p, dashboard, {
			tiles: [{ id: tileId, layouts: { xs: { x: 0, y: 8, w: 1, h: 4 } } }],
		});
		expect(layoutsOf(p, tileId)).toEqual({ sm: desktop, xs: { x: 0, y: 8, w: 1, h: 4 } });
	});

	it("test_layout_patch_succeeds_on_dashboard_with_mixed_tile_state (no button tile; boxes of `x`, `y`, `w`, `h` only)", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "mixed-tile-state" })).id as number;
		const withLayout: number[] = [];
		for (let i = 0; i < 5; i++)
			withLayout.push(
				(await createInsight(p, { dashboards: [dashboard], name: `with-layout-${i}` }))
					.id as number,
			);
		for (let i = 0; i < 3; i++)
			await createInsight(p, { dashboards: [dashboard], name: `empty-layout-${i}` });
		for (let i = 0; i < 2; i++) {
			const cascade = await createInsight(p, { dashboards: [dashboard], name: `cascade-${i}` });
			await softDelete(p, cascade.id as number, "insights");
		}
		for (let i = 0; i < 2; i++) {
			const direct = await createInsight(p, { dashboards: [dashboard], name: `direct-${i}` });
			const tile = p.work.dashboards.tileFor(dashboard, {
				insight_id: direct.id as number,
				text_id: null,
			});
			await updateDashboard(p, dashboard, { tiles: [{ id: tile?.id, deleted: true }] });
		}
		await createTextTile(p, dashboard, "hello");
		for (const [y, insight] of withLayout.entries()) {
			const tile = p.work.dashboards.tileFor(dashboard, { insight_id: insight, text_id: null });
			p.work.dashboards.putTile({
				...(tile as NonNullable<typeof tile>),
				layouts: { sm: { h: 5, w: 6, x: 0, y: y * 5 } },
			});
		}
		const visible = tilesOf(await getDashboard(p, dashboard));
		expect(visible).toHaveLength(5 + 3 + 1);
		const expected = new Map<number, Json>();
		const payload = visible.map((tile, i) => {
			const sm = (tile.layouts as { sm?: { x: number; y: number; w: number; h: number } }).sm;
			const box = sm ? { ...sm, y: sm.y + 1 } : { h: 5, w: 6, x: 0, y: 100 + i };
			expected.set(tile.id, { sm: box });
			return { id: tile.id, layouts: { sm: box } };
		});
		await updateDashboard(p, dashboard, { tiles: payload });
		for (const [id, layouts] of expected) expect(layoutsOf(p, id)).toEqual(layouts);
	});

	for (const scenario of [
		"tile_belongs_to_another_dashboard",
		"tile_id_does_not_exist_anywhere",
	] as const) {
		it(`test_layout_patch_rejects_unknown_tile_id_${scenario}`, async () => {
			const p = project();
			const dashboard = (await createDashboard(p, { name: "target" })).id as number;
			const valid = await createInsight(p, { dashboards: [dashboard], name: "valid" });
			const validTile = p.work.dashboards.tileFor(dashboard, {
				insight_id: valid.id as number,
				text_id: null,
			});
			let unknown = 99_999_999;
			let stranger: ReturnType<Project["work"]["dashboards"]["tile"]> = null;
			if (scenario === "tile_belongs_to_another_dashboard") {
				const other = (await createDashboard(p, { name: "other" })).id as number;
				const theirs = await createInsight(p, { dashboards: [other], name: "stranger" });
				stranger = p.work.dashboards.tileFor(other, {
					insight_id: theirs.id as number,
					text_id: null,
				});
				unknown = stranger?.id as number;
			}
			for (const box of [
				// PostHog's payload: the box past the grid refused before the id is looked up.
				{ x: 99, y: 99, w: 1, h: 1 },
				{ x: 0, y: 9, w: 1, h: 1 },
			]) {
				const refused = await p.call("PATCH", `/v0/dashboards/${dashboard}`, {
					tiles: [
						{ id: validTile?.id, layouts: { sm: { h: 7, w: 8, x: 1, y: 2 } } },
						{ id: unknown, layouts: { sm: box } },
					],
				});
				expect(refused.status).toBe(400);
				expect(layoutsOf(p, validTile?.id as number)).toEqual({});
			}
			if (stranger) {
				const after = p.work.dashboards.tile(stranger.id);
				expect(after?.layouts).toEqual(stranger.layouts);
				expect(after?.dashboard_id).toBe(stranger.dashboard_id);
			} else {
				expect(p.work.dashboards.tile(unknown)).toBeNull();
			}
		});
	}

	it("refuses tile ids not on the dashboard, naming them, and changes nothing (Plovent's own)", async () => {
		const p = project();
		const dashboard = (await createDashboard(p)).id as number;
		const tile = tilesOf(await createTextTile(p, dashboard))[0] as Tile;
		const refused = await p.call("PATCH", `/v0/dashboards/${dashboard}`, {
			name: "renamed",
			tiles: [
				{ id: tile.id, color: "red" },
				{ id: 99_999_999, color: "red" },
			],
		});
		expect(refused).toMatchObject({
			status: 400,
			body: { attr: "tiles", detail: "Tile IDs not found on this dashboard: [99999999]." },
		});
		expect((await getDashboard(p, dashboard)).name).toBeNull();
		expect(p.work.dashboards.tile(tile.id)?.color).toBeNull();
	});

	it("test_dashboard_item_layout", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "asdasd", pinned: true })).id as number;
		await createInsight(p, { dashboards: [dashboard], name: "another" });
		const tiles = tilesOf(await getDashboard(p, dashboard));
		expect(tiles).toHaveLength(1);
		// PostHog's `set_tile_layout`.
		await updateDashboard(p, dashboard, {
			tiles: [
				{
					id: (tiles[0] as Tile).id,
					layouts: { sm: { w: 7, h: 5, x: 1, y: 1 }, xs: { x: 0, y: 0, w: 6, h: 5 } },
				},
			],
		});
		expect((tilesOf(await getDashboard(p, dashboard))[0] as Json).layouts).toHaveProperty("sm");
	});

	it("test_dashboard_tile_color_can_be_set_for_new_or_existing_tiles (`is_cached` and a new tile by `PATCH` refused)", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "asdasd", pinned: true })).id as number;
		await createInsight(p, { dashboards: [dashboard], name: "another" });
		const tileId = (tilesOf(await getDashboard(p, dashboard))[0] as Tile).id;
		for (const tile of [
			{ id: tileId, color: "red", is_cached: true },
			{ id: tileId + 1, color: "red", text: { body: "an example" }, layouts: {} },
		]) {
			const refused = await p.call("PATCH", `/v0/dashboards/${dashboard}`, { tiles: [tile] });
			expect(refused).toMatchObject({ status: 400, body: { code: "unknown_field" } });
		}
		await updateDashboard(p, dashboard, { tiles: [{ id: tileId, color: "red" }] });
		expect((tilesOf(await getDashboard(p, dashboard))[0] as Json).color).toBe("red");
	});

	it("test_dashboard_tile_show_description_can_be_toggled", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "test", pinned: true })).id as number;
		await createInsight(p, { dashboards: [dashboard], name: "insight" });
		const tile = tilesOf(await getDashboard(p, dashboard))[0] as Tile;
		expect(tile.show_description).toBeNull();
		for (const value of [true, false]) {
			await updateDashboard(p, dashboard, { tiles: [{ id: tile.id, show_description: value }] });
			expect((tilesOf(await getDashboard(p, dashboard))[0] as Json).show_description).toBe(value);
		}
	});

	it("test_update_text_tile_cannot_hijack_other_teams_tile", async () => {
		const p = project();
		const other = project({ id: "other" });
		const theirDashboard = dashboardRecord(other, { name: "other dashboard" });
		const theirText = textRecord(other, "secret text");
		const theirTile = tileRecord(other, { dashboard_id: theirDashboard, text_id: theirText });
		const dashboard = (await createDashboard(p, { name: "my dashboard" })).id as number;
		const patched = await p.call("PATCH", `/v0/dashboards/${dashboard}`, {
			tiles: [{ id: theirTile, text: { id: theirText, body: "hijacked" } }],
		});
		expect(patched.status).not.toBe(200);
		const updated = await p.call("POST", `/v0/dashboards/${dashboard}/update_text_tile`, {
			tile_id: theirTile,
			body: "hijacked",
		});
		expect(updated.status).toBe(404);
		expect(other.work.dashboards.text(theirText)?.body).toBe("secret text");
		expect(other.work.dashboards.tile(theirTile)?.dashboard_id).toBe(theirDashboard);
	});

	it("test_cannot_inject_insight_id_into_tile_update (refused, 400, where PostHog ignores it)", async () => {
		const p = project();
		const theirs = insightRecord(project({ id: "other" }), { name: "secret insight" });
		const dashboard = (await createDashboard(p, { name: "my dashboard" })).id as number;
		const made = await createInsight(p, { dashboards: [dashboard] });
		const tileId = (tilesOf(await getDashboard(p, dashboard))[0] as Tile).id;
		const refused = await p.call("PATCH", `/v0/dashboards/${dashboard}`, {
			tiles: [{ id: tileId, color: "blue", insight_id: theirs }],
		});
		expect(refused).toMatchObject({ status: 400, body: { code: "unknown_field" } });
		await updateDashboard(p, dashboard, { tiles: [{ id: tileId, color: "blue" }] });
		const tile = p.work.dashboards.tile(tileId);
		expect(tile?.insight_id).toBe(made.id);
		expect(tile?.color).toBe("blue");
	});

	it("test_cannot_modify_text_tile_from_another_dashboard", async () => {
		const p = project();
		const a = (await createDashboard(p, { name: "dashboard A" })).id as number;
		const b = (await createDashboard(p, { name: "dashboard B" })).id as number;
		const onB = tilesOf(await createTextTile(p, b, "original text on B"))[0] as Tile;
		const refused = await p.call("POST", `/v0/dashboards/${a}/update_text_tile`, {
			tile_id: onB.id,
			body: "hijacked via dashboard A",
		});
		expect(refused.status).toBe(404);
		expect(String(refused.body.detail).toLowerCase()).toContain("no tile");
		expect(p.work.dashboards.text((onB.text as Json).id as number)?.body).toBe(
			"original text on B",
		);
	});

	it("test_cannot_modify_button_tile_from_another_dashboard (no button tiles: refused as an unknown field)", async () => {
		const p = project();
		const a = (await createDashboard(p, { name: "dashboard A" })).id as number;
		const refused = await p.call("PATCH", `/v0/dashboards/${a}`, {
			tiles: [{ button_tile: { url: "https://evil.com", text: "hijacked" } }],
		});
		expect(refused).toMatchObject({ status: 400, body: { code: "unknown_field" } });
	});
});

describe("test_dashboard_text_tiles.py", () => {
	it("test_can_create_a_single_text_tile (this API's tile shape)", async () => {
		const p = project({ at: "2022-04-01T12:45:00Z" });
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const after = await createTextTile(p, dashboard, "hello world");
		expect(tilesOf(after)).toEqual([
			{
				id: expect.any(Number),
				order: 0,
				layouts: {},
				color: null,
				filters_overrides: {},
				show_description: null,
				transparent_background: null,
				insight: null,
				text: {
					id: expect.any(Number),
					body: "hello world",
					created_at: "2022-04-01T12:45:00Z",
					created_by: "admin",
					last_modified_at: "2022-04-01T12:45:00Z",
					last_modified_by: null,
				},
			},
		]);
	});

	it("test_can_update_a_single_text_tile (by `update_text_tile`; tokens for users)", async () => {
		const p = project({ at: "2022-04-01T12:45:00Z" });
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		await createTextTile(p, dashboard, "hello world");
		const both = tilesOf(await createTextTile(p, dashboard, "ciao il mondo"));
		const ids = both.map((tile) => tile.id).sort((a, b) => a - b);
		p.later(10 * 3_600_000);
		// Another person: a limited credential's change to a person's dashboard is asked of one (§5.45).
		const other = await p.issue(["dashboard:write"], true);
		const otherId = ((await p.call("GET", "/v0", undefined, other)).body.token as Json).id;
		const updated = await p.call(
			"POST",
			`/v0/dashboards/${dashboard}/update_text_tile`,
			{ tile_id: ids[0], body: "anche ciao" },
			other,
		);
		expect(updated.status).toBe(200);
		const sorted = [...tilesOf(await getDashboard(p, dashboard))].sort((a, b) => a.id - b.id);
		const texts = sorted.map((tile) => tile.text as Json);
		expect(sorted.map((tile) => tile.id)).toEqual(ids);
		expect(texts.map((text) => text.body)).toEqual(["anche ciao", "ciao il mondo"]);
		expect(texts.map((text) => text.created_by)).toEqual(["admin", "admin"]);
		expect(texts.map((text) => text.last_modified_by)).toEqual([otherId, null]);
		expect(texts.map((text) => text.last_modified_at)).toEqual([
			"2022-04-01T22:45:00Z",
			"2022-04-01T12:45:00Z",
		]);
	});

	it("test_can_update_a_single_text_tile_color", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		await createTextTile(p, dashboard, "hello world");
		const tiles = tilesOf(await createTextTile(p, dashboard, "ciao il mondo"));
		const ids = tiles.map((tile) => tile.id);
		await p.call("POST", `/v0/dashboards/${dashboard}/update_text_tile`, {
			tile_id: ids[0],
			color: "purple",
		});
		const after = tilesOf(await getDashboard(p, dashboard));
		expect(new Set(after.map((tile) => `${tile.id}:${tile.color}`))).toEqual(
			new Set([`${ids[0]}:purple`, `${ids[1]}:null`]),
		);
	});

	it("test_can_remove_text_tiles_from_dashboard", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		for (const body of ["io sono testo", "soy texto", "i am text"])
			await createTextTile(p, dashboard, body);
		const tiles = tilesOf(await createTextTile(p, dashboard, "ich bin text"));
		await updateDashboard(p, dashboard, { tiles: [{ id: tiles.at(-1)?.id, deleted: true }] });
		expect(
			tilesOf(await getDashboard(p, dashboard)).map((tile) => (tile.text as Json).body),
		).toEqual(["io sono testo", "soy texto", "i am text"]);
	});

	it("test_do_not_see_deleted_text_tiles_when_adding_new_ones", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		await createTextTile(p, dashboard, "io sono testo");
		const tiles = tilesOf(await createTextTile(p, dashboard, "soy texto"));
		expect(tiles).toHaveLength(2);
		await updateDashboard(p, dashboard, { tiles: [{ id: (tiles[0] as Tile).id, deleted: true }] });
		expect(tilesOf(await getDashboard(p, dashboard))).toHaveLength(1);
		const withAnother = tilesOf(await createTextTile(p, dashboard, "i am a third text"));
		expect(withAnother.map((tile) => (tile.text as Json).body).sort()).toEqual(
			["soy texto", "i am a third text"].sort(),
		);
	});

	it("test_cannot_create_text_tile_with_body_over_4000_characters (by `create_text_tile`, in its words)", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		await createTextTile(p, dashboard, "a".repeat(4000));
		const refused = await p.call("POST", `/v0/dashboards/${dashboard}/create_text_tile`, {
			body: "a".repeat(4001),
		});
		expect(refused).toMatchObject({
			status: 400,
			body: {
				type: "validation_error",
				detail: "Tile body cannot exceed 4000 characters",
				attr: "body",
			},
		});
	});

	it("test_cannot_update_text_tile_with_body_over_4000_characters (by `update_text_tile`)", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const tile = tilesOf(await createTextTile(p, dashboard, "hello world"))[0] as Tile;
		const refused = await p.call("POST", `/v0/dashboards/${dashboard}/update_text_tile`, {
			tile_id: tile.id,
			body: "b".repeat(4001),
		});
		expect(refused).toMatchObject({
			status: 400,
			body: {
				type: "validation_error",
				detail: "Text body cannot exceed 4000 characters",
				attr: "body",
			},
		});
	});

	it("test_can_create_text_tile_with_transparent_background", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const tiles = tilesOf(
			await createTextTile(p, dashboard, "hello", { transparent_background: true }),
		);
		expect((tiles[0] as Json).transparent_background).toBe(true);
	});

	it("test_can_update_text_tile_transparent_background", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const tile = tilesOf(await createTextTile(p, dashboard, "hello"))[0] as Tile;
		expect(tile.transparent_background).toBeNull();
		const changed = await updateDashboard(p, dashboard, {
			tiles: [{ id: tile.id, transparent_background: true }],
		});
		expect((tilesOf(changed)[0] as Json).transparent_background).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// The tile endpoints.

describe("TestDashboard: create_text_tile and update_text_tile", () => {
	it("test_create_text_tile_accepts_tile_types (`type` and `agent_context` not taken)", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const body = "## Section heading\n\nIntro markdown.";
		const made = await p.call("POST", `/v0/dashboards/${dashboard}/create_text_tile`, {
			body,
			layouts: { sm: { x: 0, y: 0, w: 12, h: 1 } },
		});
		expect(made.status).toBe(201);
		expect(made.body).toMatchObject({
			id: expect.any(Number),
			insight: null,
			text: { body },
			layouts: { sm: { x: 0, y: 0, w: 12, h: 1 } },
		});
		expect(
			tilesOf(await getDashboard(p, dashboard)).map((tile) => (tile.text as Json).body),
		).toEqual([body]);
		for (const extra of [{ type: "image" }, { agent_context: "Use completed checkout events." }]) {
			const refused = await p.call("POST", `/v0/dashboards/${dashboard}/create_text_tile`, {
				body,
				...extra,
			});
			expect(refused).toMatchObject({ status: 400, body: { code: "unknown_field" } });
		}
	});

	it("test_create_text_tile_without_layouts_uses_default", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const made = await p.call("POST", `/v0/dashboards/${dashboard}/create_text_tile`, {
			body: "Just a divider",
		});
		expect(made.status).toBe(201);
		expect((made.body.text as Json).body).toBe("Just a divider");
		expect(made.body.layouts).toEqual({});
	});

	for (const [name, body] of [
		["empty", ""],
		["over_max_length", "x".repeat(4001)],
	] as const) {
		it(`test_create_text_tile_rejects_invalid_body_${name}`, async () => {
			const p = project();
			const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
			const refused = await p.call("POST", `/v0/dashboards/${dashboard}/create_text_tile`, {
				body,
			});
			expect(refused.status).toBe(400);
			expect(refused.body.detail).toBe(
				name === "empty" ? "Tile body cannot be empty" : "Tile body cannot exceed 4000 characters",
			);
		});
	}

	it("test_create_text_tile_on_deleted_dashboard_returns_404", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard", deleted: true });
		const refused = await p.call("POST", `/v0/dashboards/${dashboard}/create_text_tile`, {
			body: "Some text",
		});
		expect(refused.status).toBe(404);
	});

	it("test_update_text_tile_updates_body_context_and_layout (no `agent_context`)", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const text = textRecord(p, "original");
		const tile = tileRecord(p, {
			dashboard_id: dashboard,
			text_id: text,
			layouts: { sm: { x: 0, y: 0, w: 6, h: 1 } },
		});
		// Another person: a limited credential's change to a person's dashboard is asked of one (§5.45).
		const other = await p.issue(["dashboard:write"], true);
		const updated = await p.call(
			"POST",
			`/v0/dashboards/${dashboard}/update_text_tile`,
			{ tile_id: tile, body: "## Updated heading", layouts: { sm: { x: 0, y: 5, w: 12, h: 2 } } },
			other,
		);
		expect(updated.status).toBe(200);
		expect(updated.body).toMatchObject({
			text: { body: "## Updated heading" },
			layouts: { sm: { x: 0, y: 5, w: 12, h: 2 } },
		});
		expect(p.work.dashboards.text(text)?.body).toBe("## Updated heading");
		expect(p.work.dashboards.text(text)?.last_modified_by).not.toBeNull();
		expect(layoutsOf(p, tile)).toEqual({ sm: { x: 0, y: 5, w: 12, h: 2 } });
	});

	it("test_update_text_tile_leaves_omitted_fields_unchanged", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const text = textRecord(p, "original");
		const tile = tileRecord(p, {
			dashboard_id: dashboard,
			text_id: text,
			layouts: { sm: { x: 1, y: 2, w: 6, h: 1 } },
		});
		const updated = await p.call("POST", `/v0/dashboards/${dashboard}/update_text_tile`, {
			tile_id: tile,
			body: "new body",
		});
		expect(updated.status).toBe(200);
		expect(layoutsOf(p, tile)).toEqual({ sm: { x: 1, y: 2, w: 6, h: 1 } });
		expect(p.work.dashboards.text(text)?.body).toBe("new body");
	});

	for (const [name, body] of [
		["null", null],
		["empty", ""],
	] as const) {
		it(`test_update_text_tile_rejects_empty_or_null_body_${name}`, async () => {
			const p = project();
			const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
			const text = textRecord(p, "original");
			const tile = tileRecord(p, { dashboard_id: dashboard, text_id: text });
			const refused = await p.call("POST", `/v0/dashboards/${dashboard}/update_text_tile`, {
				tile_id: tile,
				body,
			});
			expect(refused).toMatchObject({ status: 400, body: { detail: "Text body cannot be empty" } });
			expect(p.work.dashboards.text(text)?.body).toBe("original");
		});
	}

	it("test_update_text_tile_rejects_insight_tile", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const tile = tileRecord(p, {
			dashboard_id: dashboard,
			insight_id: insightRecord(p, { name: "Insight 1" }),
		});
		const refused = await p.call("POST", `/v0/dashboards/${dashboard}/update_text_tile`, {
			tile_id: tile,
			body: "should fail",
		});
		expect(refused).toMatchObject({ status: 400, body: { detail: "Tile is not a text tile." } });
	});

	it("test_update_text_tile_returns_404_for_unknown_tile", async () => {
		const p = project();
		const a = dashboardRecord(p, { name: "A" });
		const b = dashboardRecord(p, { name: "B" });
		const onA = tileRecord(p, { dashboard_id: a, text_id: textRecord(p, "A's tile") });
		for (const [dashboard, tile] of [
			[a, 9_999_999],
			[b, onA],
		] as const) {
			const refused = await p.call("POST", `/v0/dashboards/${dashboard}/update_text_tile`, {
				tile_id: tile,
				body: "should fail",
			});
			expect(refused.status).toBe(404);
		}
	});
});

describe("test_dashboard_delete_tile.py", () => {
	it("test_can_delete_a_text_tile", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		await createTextTile(p, dashboard, "hello world");
		const tiles = tilesOf(await createTextTile(p, dashboard, "second tile"));
		const doomed = tiles[0] as Tile;
		await deleteTile(p, dashboard, doomed.id);
		const remaining = tilesOf(await getDashboard(p, dashboard));
		expect(remaining).toHaveLength(1);
		expect(remaining[0]?.id).not.toBe(doomed.id);
		const stored = p.work.dashboards.tile(doomed.id);
		expect(stored?.deleted).toBe(true);
		expect(stored?.text_id).not.toBeNull();
	});

	it("test_can_delete_an_insight_tile_without_deleting_the_insight", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const made = await createInsight(p, { name: "insight", dashboards: [dashboard] });
		const tiles = tilesOf(await getDashboard(p, dashboard));
		expect(tiles).toHaveLength(1);
		await deleteTile(p, dashboard, (tiles[0] as Tile).id);
		expect(tilesOf(await getDashboard(p, dashboard))).toEqual([]);
		expect((await p.call("GET", `/v0/insights/${made.id}`)).status).toBe(200);
	});

	const setups: Record<string, (p: Project) => Promise<[number, number]>> = {
		unknown_tile_id: async (p) => [
			(await createDashboard(p, { name: "dashboard" })).id as number,
			9_999_999,
		],
		tile_belongs_to_other_dashboard: async (p) => {
			const a = (await createDashboard(p, { name: "a" })).id as number;
			const b = (await createDashboard(p, { name: "b" })).id as number;
			return [b, (tilesOf(await createTextTile(p, a, "on a"))[0] as Tile).id];
		},
		parent_dashboard_soft_deleted: async (p) => {
			const id = (await createDashboard(p, { name: "dashboard" })).id as number;
			const tile = (tilesOf(await createTextTile(p, id, "hi"))[0] as Tile).id;
			await updateDashboard(p, id, { deleted: true });
			return [id, tile];
		},
		tile_already_soft_deleted: async (p) => {
			const id = (await createDashboard(p, { name: "dashboard" })).id as number;
			const tile = (tilesOf(await createTextTile(p, id, "hi"))[0] as Tile).id;
			await deleteTile(p, id, tile);
			return [id, tile];
		},
	};
	for (const [name, setup] of Object.entries(setups)) {
		it(`test_delete_returns_404_${name}`, async () => {
			const p = project();
			const [dashboard, tile] = await setup(p);
			await deleteTile(p, dashboard, tile, 404);
		});
	}

	it("test_delete_tile_requires_tile_id", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const refused = await p.call("POST", `/v0/dashboards/${dashboard}/delete_tile`, {});
		expect(refused).toMatchObject({ status: 400, body: { attr: "tile_id" } });
	});

	async function textTiles(p: Project, dashboard: number, bodies: string[]): Promise<number[]> {
		let tiles: Tile[] = [];
		for (const body of bodies) tiles = tilesOf(await createTextTile(p, dashboard, body));
		return tiles.map((tile) => tile.id);
	}

	function lay(p: Project, tileId: number, layouts: Json) {
		const tile = p.work.dashboards.tile(tileId);
		p.work.dashboards.putTile({ ...(tile as NonNullable<typeof tile>), layouts });
	}

	it("test_delete_tile_compacts_remaining_layout", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const ids = await textTiles(p, dashboard, ["top", "middle", "bottom"]);
		for (const [index, id] of ids.entries()) {
			lay(p, id, {
				sm: { x: 0, y: index * 5, w: 6, h: 5 },
				xs: { x: 0, y: index * 5, w: 6, h: 5 },
			});
		}
		await deleteTile(p, dashboard, ids[1] as number);
		expect(layoutsOf(p, ids[0] as number)?.sm).toEqual({ x: 0, y: 0, w: 6, h: 5 });
		expect(layoutsOf(p, ids[2] as number)?.sm).toEqual({ x: 0, y: 5, w: 6, h: 5 });
		expect(layoutsOf(p, ids[2] as number)?.xs).toEqual({ x: 0, y: 5, w: 6, h: 5 });
	});

	it("test_delete_tile_compacts_per_column_without_disturbing_other_columns", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const ids = await textTiles(p, dashboard, [
			"left top",
			"right top",
			"left middle",
			"right gapped",
		]);
		const boxes = [
			{ x: 0, y: 0, w: 6, h: 5 },
			{ x: 6, y: 0, w: 6, h: 5 },
			{ x: 0, y: 5, w: 6, h: 5 },
			{ x: 6, y: 10, w: 6, h: 5 },
		];
		for (const [i, id] of ids.entries())
			lay(p, id, { sm: boxes[i], xs: { ...boxes[i], x: 0, w: 1 } });
		await deleteTile(p, dashboard, ids[2] as number);
		expect(layoutsOf(p, ids[0] as number)?.sm).toEqual({ x: 0, y: 0, w: 6, h: 5 });
		expect(layoutsOf(p, ids[1] as number)?.sm).toEqual({ x: 6, y: 0, w: 6, h: 5 });
		expect(layoutsOf(p, ids[3] as number)?.sm).toEqual({ x: 6, y: 5, w: 6, h: 5 });
	});

	it("test_delete_tile_leaves_tiles_without_layouts_alone", async () => {
		const p = project();
		const dashboard = (await createDashboard(p, { name: "dashboard" })).id as number;
		const ids = await textTiles(p, dashboard, ["positioned", "unpositioned", "to delete"]);
		lay(p, ids[0] as number, { sm: { x: 0, y: 10, w: 6, h: 5 } });
		lay(p, ids[1] as number, {});
		await deleteTile(p, dashboard, ids[2] as number);
		expect(layoutsOf(p, ids[0] as number)?.sm).toEqual({ x: 0, y: 0, w: 6, h: 5 });
		expect(layoutsOf(p, ids[1] as number)).toEqual({});
	});
});

describe("TestDashboard: reorder_tiles", () => {
	const reorder = (p: Project, dashboard: number, body: Json) =>
		p.call("POST", `/v0/dashboards/${dashboard}/reorder_tiles`, body);

	function insightTiles(p: Project, dashboard: number, layouts: Json[] = [{}, {}]): number[] {
		return layouts.map((one, i) =>
			tileRecord(p, {
				dashboard_id: dashboard,
				insight_id: insightRecord(p, { name: `Insight ${i + 1}` }),
				layouts: one,
			}),
		);
	}

	it("test_reorder_tiles", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const [one, two] = insightTiles(p, dashboard) as [number, number];
		const response = await reorder(p, dashboard, { tile_order: [two, one] });
		expect(response.status).toBe(200);
		expect(response.body.id).toBe(dashboard);
		expect(layoutsOf(p, two)?.sm).toEqual({ x: 0, y: 0, w: 6, h: 5 });
		expect(layoutsOf(p, one)?.sm).toEqual({ x: 6, y: 0, w: 6, h: 5 });
		expect(layoutsOf(p, one)?.xs?.w).toBe(1);
		expect(layoutsOf(p, two)?.xs?.w).toBe(1);
	});

	it("test_reorder_tiles_invalid_tile_ids", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const response = await reorder(p, dashboard, { tile_order: [999999] });
		expect(response.status).toBe(404);
		expect(response.body.detail).toBe("Tile IDs not found on this dashboard: [999999]");
	});

	it("test_reorder_tiles_on_deleted_dashboard_returns_404", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard", deleted: true });
		const [tile] = insightTiles(p, dashboard, [{}]);
		expect((await reorder(p, dashboard, { tile_order: [tile] })).status).toBe(404);
	});

	it("test_reorder_tiles_duplicate_tile_ids_returns_400", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const [tile] = insightTiles(p, dashboard, [{}]);
		const response = await reorder(p, dashboard, { tile_order: [tile, tile] });
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe("tile_order must contain unique tile IDs");
	});

	it("test_reorder_tiles_empty_tile_order_returns_400", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		expect((await reorder(p, dashboard, { tile_order: [] })).status).toBe(400);
	});

	it("test_reorder_tiles_with_text_tiles", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const one = tileRecord(p, { dashboard_id: dashboard, text_id: textRecord(p, "Text tile 1") });
		const two = tileRecord(p, { dashboard_id: dashboard, text_id: textRecord(p, "Text tile 2") });
		expect((await reorder(p, dashboard, { tile_order: [two, one] })).status).toBe(200);
		expect(layoutsOf(p, two)?.sm).toEqual({ x: 0, y: 0, w: 6, h: 5 });
		expect(layoutsOf(p, one)?.sm).toEqual({ x: 6, y: 0, w: 6, h: 5 });
		expect(layoutsOf(p, one)?.xs?.w).toBe(1);
		expect(layoutsOf(p, two)?.xs?.w).toBe(1);
	});

	it("test_reorder_tiles_with_mixed_tile_types", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const [insightTile] = insightTiles(p, dashboard, [{}]) as [number];
		const textTile = tileRecord(p, {
			dashboard_id: dashboard,
			text_id: textRecord(p, "Text tile"),
		});
		expect((await reorder(p, dashboard, { tile_order: [textTile, insightTile] })).status).toBe(200);
		expect(layoutsOf(p, textTile)?.sm).toEqual({ x: 0, y: 0, w: 6, h: 5 });
		expect(layoutsOf(p, insightTile)?.sm).toEqual({ x: 6, y: 0, w: 6, h: 5 });
	});

	it("test_reorder_tiles_preserves_existing_widths_by_default", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const [one, two] = insightTiles(p, dashboard, [
			{ sm: { x: 0, y: 0, w: 12, h: 8 }, xs: { x: 0, y: 0, w: 1, h: 8 } },
			{ sm: { x: 0, y: 8, w: 12, h: 8 }, xs: { x: 0, y: 8, w: 1, h: 8 } },
		]) as [number, number];
		expect((await reorder(p, dashboard, { tile_order: [two, one] })).status).toBe(200);
		expect(layoutsOf(p, two)?.sm).toEqual({ x: 0, y: 0, w: 12, h: 8 });
		expect(layoutsOf(p, one)?.sm).toEqual({ x: 0, y: 8, w: 12, h: 8 });
		expect(layoutsOf(p, one)?.xs?.w).toBe(1);
	});

	it("test_reorder_tiles_preserve_packs_mixed_widths", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const [one, two, three] = insightTiles(p, dashboard, [
			{ sm: { x: 0, y: 0, w: 4, h: 5 } },
			{ sm: { x: 0, y: 0, w: 8, h: 5 } },
			{ sm: { x: 0, y: 0, w: 12, h: 5 } },
		]) as [number, number, number];
		expect((await reorder(p, dashboard, { tile_order: [one, two, three] })).status).toBe(200);
		expect(layoutsOf(p, one)?.sm).toMatchObject({ x: 0, y: 0, w: 4 });
		expect(layoutsOf(p, two)?.sm).toMatchObject({ x: 4, y: 0, w: 8 });
		expect(layoutsOf(p, three)?.sm).toMatchObject({ x: 0, y: 5, w: 12 });
		expect(layoutsOf(p, one)?.xs).toEqual({ x: 0, y: 0, w: 1, h: 5 });
		expect(layoutsOf(p, two)?.xs).toEqual({ x: 0, y: 5, w: 1, h: 5 });
		expect(layoutsOf(p, three)?.xs).toEqual({ x: 0, y: 10, w: 1, h: 5 });
	});

	it("test_reorder_tiles_preserve_packs_into_lowest_segment_with_uneven_heights", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const [one, two, three] = insightTiles(p, dashboard, [
			{ sm: { x: 0, y: 0, w: 6, h: 3 } },
			{ sm: { x: 0, y: 0, w: 6, h: 5 } },
			{ sm: { x: 0, y: 0, w: 6, h: 2 } },
		]) as [number, number, number];
		expect((await reorder(p, dashboard, { tile_order: [one, two, three] })).status).toBe(200);
		expect(layoutsOf(p, one)).toEqual({
			sm: { x: 0, y: 0, w: 6, h: 3 },
			xs: { x: 0, y: 0, w: 1, h: 3 },
		});
		expect(layoutsOf(p, two)).toEqual({
			sm: { x: 6, y: 0, w: 6, h: 5 },
			xs: { x: 0, y: 3, w: 1, h: 5 },
		});
		expect(layoutsOf(p, three)).toEqual({
			sm: { x: 0, y: 3, w: 6, h: 2 },
			xs: { x: 0, y: 8, w: 1, h: 2 },
		});
	});

	for (const [mode, expected] of [
		[
			"two_column",
			[
				{ x: 0, y: 0, w: 6, h: 5 },
				{ x: 6, y: 0, w: 6, h: 5 },
				{ x: 0, y: 5, w: 6, h: 5 },
				{ x: 6, y: 5, w: 6, h: 5 },
			],
		],
		[
			"three_column",
			[
				{ x: 0, y: 0, w: 4, h: 5 },
				{ x: 4, y: 0, w: 4, h: 5 },
				{ x: 8, y: 0, w: 4, h: 5 },
				{ x: 0, y: 5, w: 4, h: 5 },
			],
		],
		[
			"full_width",
			[
				{ x: 0, y: 0, w: 12, h: 5 },
				{ x: 0, y: 5, w: 12, h: 5 },
				{ x: 0, y: 10, w: 12, h: 5 },
				{ x: 0, y: 15, w: 12, h: 5 },
			],
		],
	] as const) {
		it(`test_reorder_tiles_layout_mode_overrides_existing_widths_${mode}`, async () => {
			const p = project();
			const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
			const tiles = insightTiles(
				p,
				dashboard,
				[0, 1, 2, 3].map((index) => ({ sm: { x: (index * 4) % 12, y: 0, w: 4, h: 8 } })),
			);
			expect((await reorder(p, dashboard, { tile_order: tiles, layout: mode })).status).toBe(200);
			for (const [i, tile] of tiles.entries()) {
				expect(layoutsOf(p, tile)?.sm).toEqual(expected[i]);
				expect(layoutsOf(p, tile)?.xs?.w).toBe(1);
			}
		});
	}

	it("test_reorder_tiles_invalid_layout_returns_400", async () => {
		const p = project();
		const dashboard = dashboardRecord(p, { name: "Test Dashboard" });
		const [tile] = insightTiles(p, dashboard, [{}]);
		const response = await reorder(p, dashboard, { tile_order: [tile], layout: "stacked" });
		expect(response).toMatchObject({ status: 400, body: { attr: "layout" } });
	});
});

describe("TestDashboard: copy_tile and move_tile", () => {
	const copy = (p: Project, to: number, from: number, tile: number) =>
		p.call("POST", `/v0/dashboards/${to}/copy_tile`, { fromDashboardId: from, tileId: tile });
	const move = (p: Project, from: number, to: number, tile: number) =>
		p.call("POST", `/v0/dashboards/${from}/move_tile`, { tile: { id: tile }, to_dashboard: to });

	it("test_can_copy_tile_between_dashboards", async () => {
		const p = project();
		const one = (await createDashboard(p, { name: "dashboard one" })).id as number;
		const two = (await createDashboard(p, { name: "dashboard two" })).id as number;
		const made = await createInsight(p, { dashboards: [one] });
		const tiles = tilesOf(await getDashboard(p, one));
		expect(tiles).toHaveLength(1);
		expect(tilesOf(await getDashboard(p, two))).toHaveLength(0);
		const copied = await copy(p, two, one, (tiles[0] as Tile).id);
		expect(copied.status).toBe(200);
		expect(tilesOf(copied.body)).toHaveLength(1);
		expect(tilesOf(await getDashboard(p, one))).toHaveLength(1);
		const onTwo = tilesOf(await getDashboard(p, two));
		expect(onTwo).toHaveLength(1);
		expect((onTwo[0]?.insight as Json | undefined)?.id).toBe(made.id);
	});

	it("test_copy_tile_rejects_when_insight_already_on_destination", async () => {
		const p = project();
		const one = (await createDashboard(p, { name: "dashboard one" })).id as number;
		const two = (await createDashboard(p, { name: "dashboard two" })).id as number;
		await createInsight(p, { dashboards: [one, two] });
		const tile = tilesOf(await getDashboard(p, one))[0] as Tile;
		const refused = await copy(p, two, one, tile.id);
		expect(refused.status).toBe(400);
		expect(JSON.stringify(refused.body).toLowerCase()).toContain("already");
	});

	it("test_can_copy_text_tile_between_dashboards", async () => {
		const p = project();
		const one = (await createDashboard(p, { name: "dashboard one" })).id as number;
		const two = (await createDashboard(p, { name: "dashboard two" })).id as number;
		const tile = tilesOf(await createTextTile(p, one, "hello"))[0] as Tile;
		const copied = await copy(p, two, one, tile.id);
		expect(copied.status).toBe(200);
		expect(tilesOf(copied.body)).toHaveLength(1);
		expect(((tilesOf(copied.body)[0] as Json).text as Json).body).toBe("hello");
		const again = await copy(p, two, one, tile.id);
		expect(again.status).toBe(400);
		expect(JSON.stringify(again.body).toLowerCase()).toContain("already");
	});

	it("test_copy_tile_restores_soft_deleted_insight_tile_on_destination", async () => {
		const p = project();
		const a = (await createDashboard(p, { name: "a" })).id as number;
		const b = (await createDashboard(p, { name: "b" })).id as number;
		const made = await createInsight(p, { dashboards: [a, b] });
		const onB = tilesOf(await getDashboard(p, b))[0] as Tile;
		await deleteTile(p, b, onB.id);
		expect(tilesOf(await getDashboard(p, b))).toHaveLength(0);
		const tile = tilesOf(await getDashboard(p, a))[0] as Tile;
		expect((await copy(p, b, a, tile.id)).status).toBe(200);
		const after = tilesOf(await getDashboard(p, b));
		expect(after).toHaveLength(1);
		expect((after[0]?.insight as Json | undefined)?.id).toBe(made.id);
		// The hidden twin revived, not a second tile.
		expect(after[0]?.id).toBe(onB.id);
	});

	it("refuses a copy to the tile's own dashboard (Plovent's own: PostHog's words)", async () => {
		const p = project();
		const one = (await createDashboard(p, { name: "dashboard one" })).id as number;
		const tile = tilesOf(await createTextTile(p, one, "hello"))[0] as Tile;
		const refused = await copy(p, one, one, tile.id);
		expect(refused).toMatchObject({
			status: 400,
			body: { detail: "Destination must be a different dashboard than the source." },
		});
	});

	it("test_can_move_tile_between_dashboards (POST, the tile by its id)", async () => {
		const p = project();
		const one = (await createDashboard(p, { name: "dashboard one" })).id as number;
		const two = (await createDashboard(p, { name: "dashboard two" })).id as number;
		const made = await createInsight(p, { dashboards: [one] });
		const tile = tilesOf(await getDashboard(p, one))[0] as Tile;
		expect(tilesOf(await getDashboard(p, two))).toHaveLength(0);
		const moved = await move(p, one, two, tile.id);
		expect(moved.status).toBe(200);
		expect(moved.body.tiles).toEqual([]);
		const onTwo = tilesOf(await getDashboard(p, two));
		expect(onTwo).toHaveLength(1);
		expect((onTwo[0]?.insight as Json | undefined)?.id).toBe(made.id);
	});

	it("test_move_text_tile_succeeds_when_destination_has_soft_deleted_shadow_tile", async () => {
		const p = project();
		const a = (await createDashboard(p, { name: "a" })).id as number;
		const b = (await createDashboard(p, { name: "b" })).id as number;
		const text = textRecord(p, "hello");
		const onA = tileRecord(p, { dashboard_id: a, text_id: text });
		tileRecord(p, { dashboard_id: b, text_id: text, deleted: true });
		expect((await move(p, a, b, onA)).status).toBe(200);
		const onB = tilesOf(await getDashboard(p, b));
		expect(onB).toHaveLength(1);
		expect((onB[0]?.text as Json | undefined)?.id).toBe(text);
	});

	it("test_move_tile_between_dashboards_is_project_scoped", async () => {
		const p = project();
		const other = project({ id: "other" });
		for (let i = 0; i < 3; i++) dashboardRecord(other, { name: "other dashboard" });
		const dashboard = (await createDashboard(p, { name: "my dashboard" })).id as number;
		await createInsight(p, { dashboards: [dashboard] });
		const tile = tilesOf(await getDashboard(p, dashboard))[0] as Tile;
		expect((await move(p, dashboard, 3, tile.id)).status).toBe(404);
		expect(tilesOf(await getDashboard(p, dashboard))).toHaveLength(1);
	});

	it("refuses a move onto a dashboard where the insight already is, and `PATCH`, the method PostHog also takes (Plovent's own)", async () => {
		const p = project();
		const one = (await createDashboard(p, { name: "one" })).id as number;
		const two = (await createDashboard(p, { name: "two" })).id as number;
		await createInsight(p, { dashboards: [one, two] });
		const tile = tilesOf(await getDashboard(p, one))[0] as Tile;
		expect((await move(p, one, two, tile.id)).status).toBe(400);
		const patched = await p.call("PATCH", `/v0/dashboards/${one}/move_tile`, {
			tile: { id: tile.id },
			to_dashboard: two,
		});
		expect(patched.status).toBe(405);
	});
});

// ---------------------------------------------------------------------------
// Duplication.

describe("TestDashboard: duplication", () => {
	it("test_dashboard_creation_validation (no templates: `use_template` refused)", async () => {
		const p = project();
		const existing = dashboardRecord(p, { name: "existing dashboard" });
		for (const body of [
			{ name: "another", use_template: "DEFAULT_APP", use_dashboard: 1 },
			{ name: "another", use_template: "" },
		]) {
			const refused = await p.call("POST", "/v0/dashboards", body);
			expect(refused).toMatchObject({ status: 400, body: { attr: "use_template" } });
		}
		await createDashboard(p, { name: "another", use_dashboard: existing });
		await createDashboard(p, { name: "another" });
		const empty = await p.call("POST", "/v0/dashboards", { name: "another", use_dashboard: "" });
		expect(empty).toMatchObject({ status: 400, body: { attr: "use_dashboard" } });
	});

	it("test_dashboard_creation_mode (`duplicate` and `default`)", async () => {
		const p = project();
		const existing = dashboardRecord(p, { name: "existing dashboard" });
		expect(
			(await createDashboard(p, { name: "another", use_dashboard: existing })).creation_mode,
		).toBe("duplicate");
		expect((await createDashboard(p, { name: "another" })).creation_mode).toBe("default");
	});

	it("test_dashboard_duplication_does_not_duplicate_tiles_by_default", async () => {
		const p = project();
		const existing = dashboardRecord(p, { name: "existing dashboard" });
		const insight = await createInsight(p, { dashboards: [existing], name: "the insight" });
		const withTiles = await createTextTile(p, existing);
		const duplicate = await createDashboard(p, { name: "another", use_dashboard: existing });
		const insightTile = tilesOf(duplicate).find((tile) => tile.insight) as Tile;
		const textTile = tilesOf(duplicate).find((tile) => tile.text) as Tile;
		expect((insightTile.insight as Json).id).toBe(insight.id);
		expect((insightTile.insight as Json).name).toBe("the insight");
		const original = tilesOf(withTiles).find((tile) => tile.text) as Tile;
		expect((textTile.text as Json).id).toBe((original.text as Json).id);
	});

	it("test_dashboard_duplication_without_tile_duplicate_excludes_soft_deleted_tiles", async () => {
		const p = project();
		const existing = dashboardRecord(p, { name: "existing dashboard" });
		await createInsight(p, { dashboards: [existing], name: "the insight" });
		await createTextTile(p, existing);
		const second = await createInsight(p, { dashboards: [existing], name: "the second insight" });
		const tiles = tilesOf(await getDashboard(p, existing));
		expect(tiles).toHaveLength(3);
		const doomed = tiles.find((tile) => (tile.insight as Json | null)?.id === second.id) as Tile;
		await updateDashboard(p, existing, { tiles: [{ id: doomed.id, deleted: true }] });
		expect(tilesOf(await getDashboard(p, existing))).toHaveLength(2);
		expect(
			tilesOf(await createDashboard(p, { name: "another", use_dashboard: existing })),
		).toHaveLength(2);
	});

	it("test_dashboard_duplication_can_duplicate_tiles", async () => {
		const p = project();
		const existing = dashboardRecord(p, { name: "existing dashboard" });
		const insight = await createInsight(p, { dashboards: [existing], name: "the insight" });
		const withTiles = await createTextTile(p, existing);
		const duplicate = await createDashboard(p, {
			name: "another",
			use_dashboard: existing,
			duplicate_tiles: true,
		});
		const insightTile = tilesOf(duplicate).find((tile) => tile.insight) as Tile;
		const textTile = tilesOf(duplicate).find((tile) => tile.text) as Tile;
		expect((insightTile.insight as Json).id).not.toBe(insight.id);
		expect((insightTile.insight as Json).name).toBe("the insight (Copy)");
		const original = tilesOf(withTiles).find((tile) => tile.text) as Tile;
		expect((textTile.text as Json).id).not.toBe((original.text as Json).id);
	});

	it("test_dashboard_duplication_reports_a_tile_it_cannot_copy", async () => {
		const p = project();
		const existing = dashboardRecord(p, { name: "existing dashboard" });
		await createInsight(p, { dashboards: [existing], name: "n".repeat(400) });
		const refused = await p.call("POST", "/v0/dashboards", {
			name: "another",
			use_dashboard: existing,
			duplicate_tiles: true,
		});
		expect(refused.status).toBe(400);
		expect(refused.body.detail).toContain("Can't copy the insight");
		// Nothing kept of it.
		expect(await listDashboards(p)).toHaveLength(1);
	});

	for (const [name, input, expected] of [
		["with_layouts", { sm: { x: 6, y: 0, w: 6, h: 5 } }, { sm: { x: 6, y: 0, w: 6, h: 5 } }],
		["without_layouts", null, {}],
	] as const) {
		it(`test_duplicate_tile_within_dashboard_uses_provided_layouts_${name}`, async () => {
			const p = project();
			const dashboard = dashboardRecord(p, { name: "test dashboard" });
			const original = tileRecord(p, {
				dashboard_id: dashboard,
				insight_id: insightRecord(p),
				layouts: { sm: { x: 0, y: 0, w: 6, h: 5 } },
			});
			const changed = await updateDashboard(p, dashboard, {
				duplicate_tiles: [{ id: original, ...(input === null ? {} : { layouts: input }) }],
			});
			const tiles = tilesOf(changed);
			expect(tiles).toHaveLength(2);
			expect(tiles.find((tile) => tile.id !== original)?.layouts).toEqual(expected);
		});
	}

	it("test_dashboard_duplication_can_duplicate_tiles_without_editing_name_if_there_is_none", async () => {
		const p = project();
		const existing = dashboardRecord(p, { name: "existing dashboard" });
		await createInsight(p, { dashboards: [existing], name: null });
		await createTextTile(p, existing);
		const duplicate = await createDashboard(p, {
			name: "another",
			use_dashboard: existing,
			duplicate_tiles: true,
		});
		expect(tilesOf(duplicate)).toHaveLength(2);
		expect(
			((tilesOf(duplicate).find((tile) => tile.insight) as Tile).insight as Json).name,
		).toBeNull();
		expect((tilesOf(duplicate).find((tile) => tile.text) as Tile).text).not.toBeNull();
	});

	it("test_invalid_dashboard_duplication", async () => {
		const p = project();
		const refused = await p.call("POST", "/v0/dashboards", {
			name: "another",
			use_dashboard: 12345,
		});
		expect(refused).toMatchObject({
			status: 400,
			body: { attr: "use_dashboard", detail: "Invalid value provided" },
		});
	});

	it("test_duplication_fail_for_different_team", async () => {
		const p = project();
		const other = project({ id: "other" });
		const theirs = dashboardRecord(other, { name: "Another Team's Dashboard" });
		const refused = await p.call("POST", "/v0/dashboards", {
			name: "another",
			use_dashboard: theirs,
		});
		expect(refused.status).toBe(400);
	});

	it("test_dashboard_duplication_copies_filters", async () => {
		const p = project();
		const filters = {
			window: { from: "-7d" },
			filters: [{ key: "$browser", value: "Chrome", type: "event" }],
		};
		const existing = dashboardRecord(p, { name: "Dashboard with filters", filters });
		const duplicate = await createDashboard(p, {
			name: "Duplicated dashboard",
			use_dashboard: existing,
		});
		expect(duplicate.filters).toEqual(filters);
		expect(p.work.dashboards.get(duplicate.id as number)?.filters).toEqual(filters);
	});

	it("test_dashboard_duplication_explicit_filters_override", async () => {
		const p = project();
		const existing = dashboardRecord(p, {
			name: "Dashboard with filters",
			filters: { window: { from: "-7d" } },
		});
		const sent = {
			window: { from: "-30d" },
			filters: [{ key: "$browser", value: "Firefox", type: "event" }],
		};
		const duplicate = await createDashboard(p, {
			name: "Duplicated dashboard",
			use_dashboard: existing,
			filters: sent,
		});
		expect(duplicate.filters).toEqual(sent);
		expect(p.work.dashboards.get(duplicate.id as number)?.filters).toEqual(sent);
	});

	it("test_dashboard_duplication_without_filters", async () => {
		const p = project();
		const existing = dashboardRecord(p, { name: "Dashboard without filters" });
		const duplicate = await createDashboard(p, {
			name: "Duplicated dashboard",
			use_dashboard: existing,
		});
		expect(duplicate.filters).toEqual({});
		expect(p.work.dashboards.get(duplicate.id as number)?.filters).toEqual({});
	});
});

describe("test_dashboard_duplication.py", () => {
	const LAYOUT = { sm: { x: 0, y: 0, w: 6, h: 5 } };

	/** `setUp`: a text tile and an insight tile, each laid out and colored. */
	async function starting(p: Project) {
		const id = (await createDashboard(p)).id as number;
		await createTextTile(p, id, "I AM TEXT!", { layouts: LAYOUT, color: "red" });
		await createInsight(p, { dashboards: [id] });
		const insightTile = tilesOf(await getDashboard(p, id)).find((tile) => tile.insight) as Tile;
		await updateDashboard(p, id, {
			tiles: [{ id: insightTile.id, layouts: LAYOUT, color: "red" }],
		});
		const dashboard = await getDashboard(p, id);
		const childIds = tilesOf(dashboard).map(
			(tile) => ((tile.insight ?? tile.text) as Json).id as number,
		);
		return { dashboard, tileIds: tilesOf(dashboard).map((tile) => tile.id), childIds };
	}

	for (const deep of [true, false]) {
		it(`test_duplicating_dashboard_${deep ? "while" : "without"}_duplicating_tiles`, async () => {
			const p = project();
			const { dashboard, tileIds, childIds } = await starting(p);
			const duplicated = await createDashboard(p, {
				duplicate_tiles: deep,
				use_dashboard: dashboard.id,
				name: "new",
			});
			const tiles = tilesOf(duplicated).filter((tile) => !tileIds.includes(tile.id));
			expect(tiles).toHaveLength(2);
			expect(tiles.map((tile) => tile.id)).not.toEqual(tileIds);
			const children = tiles.map((tile) => ((tile.insight ?? tile.text) as Json).id as number);
			if (deep) expect([...children].sort()).not.toEqual([...childIds].sort());
			else expect([...children].sort()).toEqual([...childIds].sort());
			expect(tiles.map((tile) => tile.color)).toEqual(["red", "red"]);
			expect(tiles.map((tile) => tile.layouts)).toEqual([LAYOUT, LAYOUT]);
		});
	}

	it("test_deep_duplicate_copies_filters_overrides_and_show_description", async () => {
		const p = project();
		const id = (await createDashboard(p)).id as number;
		await createInsight(p, { dashboards: [id] });
		const tile = tilesOf(await getDashboard(p, id)).find((one) => one.insight) as Tile;
		const overrides = { window: { from: "-7d" } };
		await updateDashboard(p, id, {
			tiles: [{ id: tile.id, filters_overrides: overrides, show_description: true }],
		});
		const duplicated = await createDashboard(p, {
			duplicate_tiles: true,
			use_dashboard: id,
			name: "dup",
		});
		const copied = tilesOf(duplicated).find((one) => one.insight && one.id !== tile.id) as Tile;
		expect(copied.filters_overrides).toEqual(overrides);
		expect(copied.show_description).toBe(true);
	});
});

describe("scopes (API.md §3.2)", () => {
	it("reads with `dashboard:read`, writes and lays out tiles with `dashboard:write`", async () => {
		const p = project();
		const id = (await createDashboard(p)).id as number;
		const reader = await p.issue(["dashboard:read"]);
		expect((await p.call("GET", `/v0/dashboards/${id}`, undefined, reader)).status).toBe(200);
		const refused = await p.call(
			"POST",
			`/v0/dashboards/${id}/create_text_tile`,
			{ body: "x" },
			reader,
		);
		expect(refused).toMatchObject({
			status: 403,
			body: { code: "missing_scope", extra: { scope: "dashboard:write" } },
		});
		// A dashboard's read shows its insights' questions: a dashboard is its tiles.
		await createInsight(p, { dashboards: [id] });
		const shown = await p.call("GET", `/v0/dashboards/${id}`, undefined, reader);
		expect(((tilesOf(shown.body)[0] as Json).insight as Json).question).toEqual({
			v: 1,
			...PAGEVIEWS,
		});
	});
});
