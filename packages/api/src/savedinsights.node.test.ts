/**
 * Insights (API.md §5.28), held to PostHog's tests of them at `6e7cc9f`:
 * `products/product_analytics/backend/tests/api/test_insight.py`
 * (`TestInsight`'s create, read, list, search, soft-delete and dashboard
 * cases), `test_insight_query.py`, `tests/test_insight_write_validation.py`,
 * `models/test/test_insight_model.py`, `test_deprecated_dashboards_field.py`'s
 * forward shape, and `products/dashboards/backend/test/test_insight_tile_facade.py`.
 * Each test is named after PostHog's, a parameterized one's rows as pytest
 * names them. They run over a project's real `LibraryDO`, on `node:sqlite`.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - An insight holds a Plovent question, not a PostHog query node: each
 *   test's query is written as the question it maps to (API.md §11), its
 *   drawing keys (`trendsFilter.display`, `funnelsFilter.layout`) as
 *   `display`. PostHog's `default_pageview_query()` is `PAGEVIEWS`.
 * - Unknown fields are refused, 400: PostHog's legacy `filters` (a 403
 *   there), `filters_hash`, `dashboard` and `dashboards` among them.
 * - An insight is put on a dashboard by `create_insight_tile` and taken off
 *   by `delete_tile` (`onDashboards`, PostHog's `dashboards` field written
 *   by them); `dashboard_tiles` items are `{id, dashboard_id}`.
 * - Errors are this API's: `attr` as this API writes paths
 *   (`question.series`), codes its own. Lists are `{"insights", "has_more"}`;
 *   instants ISO 8601; `created_by` a token's id.
 * - "Another team" is another project, its own object: an id of its is one
 *   this project does not have.
 *
 * Left out: the activity log (`assert_insight_activity`), PostHog's
 * analytics events (`mock_capture`), users, organizations and access
 * control (`effective_restriction_level`, `user`), subscriptions and alerts
 * deleted with an insight, the legacy `filters` rows and `saved`
 * (`test_get_saved_insight_items`, `test_saved_filter_returns_saved_or_on_visible_dashboard`,
 * `test_dashboard_template_insights_default_to_saved`), the `feature_flag`
 * and `hide_feature_flag_insights` filters, HogQL, `EventsQuery` and
 * `DataTableNode` insights (not saveable here yet), PostHog's wrapper nodes
 * (`test_create_wraps_bare_query_sources`, `test_mcp_create_normalizes_query`),
 * query-count guards, project-tree folders, `query_metadata`, views and
 * trending, and `test_cannot_create_insight_in_another_team` (`@skip`
 * upstream).
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject, type Project } from "./library.fixture.ts";

/** PostHog's `default_pageview_query()`, as a question. */
const PAGEVIEWS: Json = { kind: "trend", series: [{ event: "$pageview" }] };

const project = (options: Parameters<typeof libraryProject>[1] = {}) =>
	libraryProject(nodeSql(), options);

/** `DashboardAPI.create_insight`: a question unless one is sent; `dashboards` placed by `create_insight_tile`. */
async function createInsight(p: Project, data: Json = {}, expected = 201): Promise<Json> {
	const { dashboards, ...rest } = data;
	const made = await p.call("POST", "/v0/insights", { question: PAGEVIEWS, ...rest });
	expect(made.status, JSON.stringify(made.body)).toBe(expected);
	if (made.status === 201 && Array.isArray(dashboards)) {
		for (const id of dashboards) await place(p, id as number, made.body.short_id as string);
		return getInsight(p, made.body.id as number);
	}
	return made.body;
}

async function createDashboard(p: Project, data: Json = {}): Promise<number> {
	const made = await p.call("POST", "/v0/dashboards", data);
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.id as number;
}

async function getInsight(p: Project, ref: number | string, expected = 200): Promise<Json> {
	const got = await p.call("GET", `/v0/insights/${ref}`);
	expect(got.status, JSON.stringify(got.body)).toBe(expected);
	return got.body;
}

async function updateInsight(p: Project, ref: number | string, data: Json, expected = 200) {
	const changed = await p.call("PATCH", `/v0/insights/${ref}`, data);
	expect(changed.status, JSON.stringify(changed.body)).toBe(expected);
	return changed.body;
}

/** The insight put on a dashboard: a tile, by `create_insight_tile`. */
async function place(p: Project, dashboardId: number, insight: string | number, expected = 201) {
	const made = await p.call("POST", `/v0/dashboards/${dashboardId}/create_insight_tile`, {
		insight,
	});
	expect(made.status, JSON.stringify(made.body)).toBe(expected);
	return made.body;
}

/**
 * PostHog's `dashboards` field written: the insight's tiles made exactly
 * these dashboards', by `create_insight_tile` and `delete_tile`.
 */
async function onDashboards(p: Project, insightId: number, dashboardIds: number[]) {
	const insight = await getInsight(p, insightId);
	const tiles = insight.dashboard_tiles as Array<{ id: number; dashboard_id: number }>;
	for (const tile of tiles) {
		if (dashboardIds.includes(tile.dashboard_id)) continue;
		const gone = await p.call("POST", `/v0/dashboards/${tile.dashboard_id}/delete_tile`, {
			tile_id: tile.id,
		});
		expect(gone.status).toBe(204);
	}
	for (const id of dashboardIds) {
		if (tiles.some((tile) => tile.dashboard_id === id)) continue;
		await place(p, id, insightId);
	}
	return getInsight(p, insightId);
}

/** An insight written straight to its table, as `Insight.objects.create`. */
function insightRecord(p: Project, fields: Json = {}): number {
	const now = p.now();
	return p.work.insights.insert(
		{
			short_id: (fields.short_id as string) ?? p.work.insights.freeShortId(),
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

const ids = (body: Json, list = "insights") => (body[list] as Json[]).map((one) => one.id);
const names = (body: Json) => (body.insights as Json[]).map((one) => one.name);

async function list(p: Project, query = ""): Promise<Json> {
	const listed = await p.call("GET", `/v0/insights${query}`);
	expect(listed.status, JSON.stringify(listed.body)).toBe(200);
	return listed.body;
}

// ---------------------------------------------------------------------------
// Create, check, defaults.

describe("TestInsight: writes", () => {
	it("test_creating_insight_with_legacy_filters_is_rejected (refused as an unknown field, 400, where PostHog answers 403)", async () => {
		const p = project();
		const { status, body } = await p.call("POST", "/v0/insights", {
			name: "Legacy filter insight",
			filters: { insight: "TRENDS", events: [{ id: "$pageview" }] },
		});
		expect(status).toBe(400);
		// Said of `filters`, though no question was sent either: PostHog's order.
		expect(body).toMatchObject({ code: "unknown_field", attr: "filters" });
		expect(body.detail).toContain("legacy");
	});

	it("test_updating_an_insight_with_legacy_filters_is_rejected", async () => {
		const p = project();
		const made = await createInsight(p, { name: "Query insight" });
		const { status, body } = await p.call("PATCH", `/v0/insights/${made.id}`, {
			filters: { insight: "TRENDS", events: [{ id: "$pageview" }] },
		});
		expect(status).toBe(400);
		expect(body.attr).toBe("filters");
	});

	it("test_creating_an_insight_without_a_query_is_rejected", async () => {
		const p = project();
		const { status, body } = await p.call("POST", "/v0/insights", { name: "Shell insight" });
		expect(status).toBe(400);
		expect(body.attr).toBe("question");
	});

	it("test_updating_an_insight_to_remove_its_query_is_rejected", async () => {
		const p = project();
		const made = await createInsight(p, { name: "Query insight" });
		const { status, body } = await p.call("PATCH", `/v0/insights/${made.id}`, { question: null });
		expect(status).toBe(400);
		expect(body.attr).toBe("question");
		expect((await getInsight(p, made.id as number)).question).toEqual(made.question);
	});

	it("test_creating_query_insight_is_allowed", async () => {
		const p = project();
		await createInsight(p, { name: "Query insight", question: PAGEVIEWS });
	});

	it("test_create_insight_items (the activity log left out)", async () => {
		const p = project({ at: "2012-01-14T03:21:34Z" });
		const { status, body } = await p.call("POST", "/v0/insights", {
			name: "a created dashboard",
			question: {
				kind: "trend",
				series: [{ event: "$pageview" }],
				filters: [{ type: "event", key: "$browser", value: "Mac OS X" }],
				window: { from: "-90d" },
			},
		});
		expect(status).toBe(201);
		expect(body.description).toBeNull();
		expect(body.tags).toEqual([]);
		const stored = p.work.insights.page({
			order: { field: "id", descending: false },
			limit: 10,
			offset: 0,
		}).insights;
		expect(stored).toHaveLength(1);
		expect(stored[0]?.question).toMatchObject({
			series: [{ event: "$pageview" }],
			window: { from: "-90d" },
		});
		expect(stored[0]?.short_id).toHaveLength(8);
	});

	it("test_create_insight_with_no_names_logs_no_activity (its names' defaults)", async () => {
		const p = project();
		const made = await createInsight(p, { question: PAGEVIEWS });
		expect(made.name).toBeNull();
		expect(made.derived_name).toBeNull();
	});

	it("test_create_insight_logs_derived_name_if_there_is_no_name (the field)", async () => {
		const p = project();
		const made = await createInsight(p, { derived_name: "pageview unique users" });
		expect(made.derived_name).toBe("pageview unique users");
	});

	it("test_save_new_funnel (PostHog's legacy `dashboard` key refused, and the funnel kept as sent)", async () => {
		const p = project();
		const dashboard = await createDashboard(p, { name: "My Dashboard" });
		const question = {
			kind: "funnel",
			steps: [{ event: "$pageview" }, { event: "$rageclick" }],
			interval: "day",
			window: { from: "-30d" },
		};
		const refused = await p.call("POST", "/v0/insights", {
			question,
			name: "My Funnel One",
			dashboard,
		});
		expect(refused).toMatchObject({
			status: 400,
			body: { code: "unknown_field", attr: "dashboard" },
		});
		await createInsight(p, { question, name: "My Funnel One", display: { layout: "horizontal" } });
		const stored = p.work.insights.page({
			order: { field: "id", descending: false },
			limit: 10,
			offset: 0,
		}).insights;
		expect(stored).toHaveLength(1);
		expect(stored[0]?.question).toEqual({ v: 1, ...question });
		expect(stored[0]?.display).toEqual({ layout: "horizontal" });
		expect(stored[0]?.short_id).toHaveLength(8);
	});

	it("test_created_updated_and_last_modified (tokens for users; PostHog's analytics events left out)", async () => {
		const p = project({ at: "2021-08-23T12:00:00Z" });
		const made = await createInsight(p, { name: "test" });
		expect(made).toMatchObject({
			created_at: "2021-08-23T12:00:00Z",
			created_by: "admin",
			updated_at: "2021-08-23T12:00:00Z",
			last_modified_at: "2021-08-23T12:00:00Z",
			last_modified_by: "admin",
		});

		// What does not change the insight moves `updated_at`, not `last_modified_at`.
		p.travel("2021-09-20T12:00:00Z");
		expect(await updateInsight(p, made.id as number, { favorited: true })).toMatchObject({
			created_at: "2021-08-23T12:00:00Z",
			updated_at: "2021-09-20T12:00:00Z",
			last_modified_at: "2021-08-23T12:00:00Z",
			last_modified_by: "admin",
		});

		// What does moves both.
		p.travel("2021-10-21T12:00:00Z");
		expect(
			await updateInsight(p, made.id as number, {
				question: { kind: "trend", series: [{ event: "$autocapture" }] },
			}),
		).toMatchObject({
			updated_at: "2021-10-21T12:00:00Z",
			last_modified_at: "2021-10-21T12:00:00Z",
		});
		p.travel("2021-12-23T12:00:00Z");
		expect(await updateInsight(p, made.id as number, { name: "XYZ" })).toMatchObject({
			updated_at: "2021-12-23T12:00:00Z",
			last_modified_at: "2021-12-23T12:00:00Z",
		});

		// Another person's change is theirs.
		const other = await p.issue(["insight:write"], true);
		p.travel("2022-01-01T12:00:00Z");
		const changed = await p.call(
			"PATCH",
			`/v0/insights/${made.id}`,
			{ description: "Lorem ipsum." },
			other,
		);
		expect(changed.status).toBe(200);
		expect(changed.body).toMatchObject({
			created_by: "admin",
			updated_at: "2022-01-01T12:00:00Z",
			last_modified_at: "2022-01-01T12:00:00Z",
		});
		const otherId = ((await p.call("GET", "/v0", undefined, other)).body.token as Json).id;
		expect(changed.body.last_modified_by).toBe(otherId);
		expect(otherId).not.toBe("admin");
	});

	it("test_update_insight (access levels and the activity log left out)", async () => {
		const p = project({ at: "2012-01-14T03:21:34Z" });
		const made = await createInsight(p, { name: "insight name" });
		p.later(10 * 60_000);
		const changed = await updateInsight(p, made.id as number, {
			name: "insight new name",
			tags: ["add", "these", "tags"],
		});
		expect(changed.name).toBe("insight new name");
		expect([...(changed.tags as string[])].sort()).toEqual(["add", "tags", "these"]);
		expect(changed.created_by).toBe("admin");
		expect((await getInsight(p, made.id as number)).name).toBe("insight new name");
	});

	it("test_cannot_set_filters_hash_via_api (refused as an unknown field: there is no cache key field)", async () => {
		const p = project();
		const made = await createInsight(p, { name: "should not update the filters_hash" });
		const { status, body } = await p.call("PATCH", `/v0/insights/${made.id}`, {
			filters_hash: "should not update the value",
		});
		expect(status).toBe(400);
		expect(body).toMatchObject({ code: "unknown_field", attr: "filters_hash" });
	});
});

describe("test_insight_query.py", () => {
	it("test_can_save_insights_query_to_an_insight", async () => {
		const p = project();
		await createInsight(p, {
			name: "Insight with insights query",
			question: {
				kind: "trend",
				filters: [
					{
						any: [
							{
								type: "event",
								key: "$current_url",
								operator: "exact",
								value: ["https://hedgebox.net/files/"],
							},
							{
								type: "event",
								key: "$geoip_country_code",
								operator: "exact",
								value: ["US", "AU"],
							},
						],
					},
				],
				filter_test_accounts: false,
				interval: "day",
				window: { from: "-7d" },
				series: [{ event: "$pageview", label: "Views" }],
				breakdowns: [{ type: "event", property: "$geoip_country_code" }],
			},
			display: { chart: "ActionsAreaGraph" },
		});
	});

	it("test_cannot_save_a_completely_invalid_query_to_an_insight", async () => {
		const p = project();
		const { status, body } = await p.call("POST", "/v0/insights", {
			name: "Insight with events query",
			question: "not a valid query",
		});
		expect(status).toBe(400);
		expect(body.attr).toBe("question");
	});

	it("test_rejects_a_query_the_rules_reject_once_enforced (always: the reader refuses empty series)", async () => {
		const p = project();
		const { status, body } = await p.call("POST", "/v0/insights", {
			name: "Empty series",
			question: { kind: "stickiness", series: [] },
		});
		expect(status).toBe(400);
		expect(body.attr).toBe("question.series");
		expect((await list(p)).insights).toEqual([]);
	});

	it("test_create_stores_non_bare_queries_verbatim (a question round-trips exactly, with its version)", async () => {
		const p = project();
		for (const question of [
			{ kind: "trend", series: [{ event: "$pageview" }], window: { from: "-7d" }, interval: "day" },
			{ kind: "web_overview", filters: [], window: { from: "-7d" } },
		]) {
			const made = await createInsight(p, { name: "Verbatim query insight", question });
			expect(p.work.insights.byId(made.id as number)?.question).toEqual({ v: 1, ...question });
			expect(made.question).toEqual({ v: 1, ...question });
		}
	});

	it("test_update_wraps_bare_query_sources (a change of kind)", async () => {
		const p = project();
		const made = await createInsight(p, { name: "Insight to update" });
		await updateInsight(p, made.id as number, {
			question: { kind: "funnel", steps: [{ event: "$pageview" }, { event: "$pageleave" }] },
		});
		expect(p.work.insights.byId(made.id as number)?.question.kind).toBe("funnel");
	});

	it("test_mcp_create_rejects_disallowed_query_kind (a kind not saved here, named)", async () => {
		const p = project();
		const { status, body } = await p.call("POST", "/v0/insights", {
			name: "Unsupported insight",
			favorited: false,
			question: { kind: "error_issues", window: { from: "-7d" } },
		});
		expect(status).toBe(400);
		expect(body.attr).toBe("question.kind");
		expect(body.detail).toContain("`trend`");
		expect(JSON.stringify(body)).not.toContain("Traceback");
	});
});

describe("test_insight_write_validation.py (the reader, always)", () => {
	const PAGEVIEW_STEP = [{ event: "$pageview" }];
	for (const [name, question, attr] of [
		["empty trends series", { kind: "trend", series: [] }, "question.series"],
		["empty trends series, unwrapped", { kind: "trend", series: [] }, "question.series"],
		["empty lifecycle series", { kind: "lifecycle", series: [] }, "question.series"],
		["funnel with a single step", { kind: "funnel", steps: PAGEVIEW_STEP }, "question.steps"],
	] as const) {
		it(`test_rejects_a_query_no_runner_can_execute_${name.replaceAll(/[ ,]+/g, "_")}`, async () => {
			const p = project();
			const { status, body } = await p.call("POST", "/v0/insights", { question });
			expect(status).toBe(400);
			expect(body.attr).toBe(attr);
		});
	}

	it("test_accepts_everything_the_rules_do_not_refuse (here the reader refuses what PostHog's rules pass)", async () => {
		const p = project();
		await createInsight(p, { question: { kind: "trend", series: PAGEVIEW_STEP } });
		for (const [question, attr] of [
			[{ kind: "SomeQueryWeDoNotHave", series: [] }, "question.kind"],
			[{ kind: "trend", series: [{ nope: true }] }, "question.series[0]"],
			[{ kind: "HogQLQuery", query: "select 1" }, "question.kind"],
			[null, "question"],
		] as const) {
			const { status, body } = await p.call("POST", "/v0/insights", { question });
			expect(status, JSON.stringify(question)).toBe(400);
			expect(String(body.attr)).toContain(attr);
		}
	});
});

describe("saved questions (Plovent's own)", () => {
	it("keeps a question's version, takes one sent back as read, and refuses one it does not know", async () => {
		const p = project();
		const made = await createInsight(p);
		expect(made.question).toEqual({ v: 1, ...PAGEVIEWS });
		// Read and sent back whole, `v` and all.
		await updateInsight(p, made.id as number, { question: made.question });
		const { status, body } = await p.call("PATCH", `/v0/insights/${made.id}`, {
			question: { ...PAGEVIEWS, v: 2 },
		});
		expect(status).toBe(400);
		expect(body.attr).toBe("question.v");
	});

	it("refuses the run options in a saved question, naming the field: an answer takes them", async () => {
		const p = project();
		for (const option of ["dry_run", "max_bytes", "refresh", "raw"]) {
			const { status, body } = await p.call("POST", "/v0/insights", {
				question: { ...PAGEVIEWS, [option]: option === "max_bytes" ? 1000 : true },
			});
			expect(status).toBe(400);
			expect(body.attr).toBe(`question.${option}`);
			expect(body.detail).toContain("/answer");
		}
	});

	it("says where in the question a field is wrong", async () => {
		const p = project();
		const { status, body } = await p.call("POST", "/v0/insights", {
			question: { kind: "trend", series: [{ event: "$pageview", math: "nope" }] },
		});
		expect(status).toBe(400);
		expect(body.attr).toBe("question.series[0].math");
		expect(body.detail).toContain("`question.series[0].math`");
	});

	it("keeps `display` as written, up to 16 KB, and never reads it", async () => {
		const p = project();
		const display = { chart: "BoldNumber", anything: { nested: [1, 2, 3] } };
		const made = await createInsight(p, { display });
		expect(made.display).toEqual(display);
		const { status, body } = await p.call("PATCH", `/v0/insights/${made.id}`, {
			display: { chart: "x".repeat(17_000) },
		});
		expect(status).toBe(400);
		expect(body.attr).toBe("display");
		expect((await updateInsight(p, made.id as number, { display: null })).display).toBeNull();
	});

	it("keeps tags as PostHog's tagify does: trimmed, lower case, each once", async () => {
		const p = project();
		const made = await createInsight(p, { tags: [" Growth ", "growth", "KPI"] });
		expect(made.tags).toEqual(["growth", "kpi"]);
	});

	it("caps names at PostHog's 400 characters", async () => {
		const p = project();
		await createInsight(p, { name: "x".repeat(400) });
		const { status, body } = await p.call("POST", "/v0/insights", {
			question: PAGEVIEWS,
			name: "x".repeat(401),
		});
		expect(status).toBe(400);
		expect(body.attr).toBe("name");
	});
});

describe("test_insight_model.py", () => {
	it("test_short_id_and_team_must_be_unique_together", async () => {
		const p = project();
		insightRecord(p, { short_id: "123456" });
		// The same id in another project, its own object.
		const other = project({ id: "other" });
		insightRecord(other, { short_id: "123456" });
		expect(() => insightRecord(p, { short_id: "123456" })).toThrow();
		expect((await list(p)).insights).toHaveLength(1);
	});

	it("test_short_id_is_automatically_generated", async () => {
		const p = project();
		expect((await createInsight(p)).short_id).toMatch(/^[0-9A-Za-z]{8}$/);
	});
});

// ---------------------------------------------------------------------------
// Read and list.

describe("TestInsight: reads", () => {
	it("test_get_insight_by_short_id", async () => {
		const p = project();
		insightRecord(p, { short_id: "12345678" });
		insightRecord(p, { short_id: "not-that-one" });
		// Another project's, the same short id.
		insightRecord(project({ id: "other" }), { short_id: "12345678" });
		const listed = await list(p, "?short_id=12345678");
		expect(listed.insights).toHaveLength(1);
		expect(listed.insights).toMatchObject([
			{ short_id: "12345678", question: { series: [{ event: "$pageview" }] } },
		]);
	});

	for (const [name, lookup] of [
		["numeric_id", (insight: Json) => insight.id],
		["short_id", (insight: Json) => insight.short_id],
	] as const) {
		it(`test_retrieve_insight_by_id_or_short_id_${name}`, async () => {
			const p = project();
			const id = insightRecord(p, { short_id: "abcd1234", name: "dual-lookup" });
			insightRecord(project({ id: "other" }), { short_id: "abcd1234", name: "other-team" });
			const got = await getInsight(p, lookup({ id, short_id: "abcd1234" }) as string);
			expect(got).toMatchObject({ id, short_id: "abcd1234", name: "dual-lookup" });
		});
	}

	it("test_retrieve_insight_by_unknown_short_id_returns_404", async () => {
		const p = project();
		await getInsight(p, "notthere", 404);
	});

	it("test_retrieve_insight_by_numeric_short_id_falls_back_to_short_id", async () => {
		const p = project();
		const id = insightRecord(p, { short_id: "99999999999", name: "numeric-short-id" });
		expect(await getInsight(p, "99999999999")).toMatchObject({
			id,
			short_id: "99999999999",
			name: "numeric-short-id",
		});
	});

	it("test_get_insight_items_all_environments_included (a project's own only)", async () => {
		const p = project();
		const own = insightRecord(p);
		insightRecord(project({ id: "other" }));
		expect(ids(await list(p))).toEqual([own]);
	});

	it("test_get_favorited_insight_items (the `user` filter left out)", async () => {
		const p = project();
		insightRecord(p, { favorited: true });
		insightRecord(p);
		const listed = await list(p, "?favorited=true");
		expect(listed.insights).toHaveLength(1);
		expect((listed.insights as Json[])[0]?.favorited).toBe(true);
		expect((await list(p, "?favorited=false")).insights).toHaveLength(1);
	});

	it("test_basic_results (every list row is basic: no answer; its own keys)", async () => {
		const p = project();
		insightRecord(p, { short_id: "12345678" });
		insightRecord(p);
		const listed = await list(p);
		expect(listed.insights).toHaveLength(2);
		expect(new Set(Object.keys((listed.insights as Json[])[0] as Json))).toEqual(
			new Set([
				"id",
				"short_id",
				"name",
				"derived_name",
				"description",
				"question",
				"display",
				"favorited",
				"tags",
				"deleted",
				"dashboard_tiles",
				"created_at",
				"created_by",
				"last_modified_at",
				"last_modified_by",
				"updated_at",
			]),
		);
	});

	for (const [name, query] of [
		["search", "?search=needle"],
		["tags filter", "?tags=needle-tag-a&tags=needle-tag-b&tags=needle-tag-c"],
	] as const) {
		it(`test_list_does_not_duplicate_insights_with_multiple_matching_tags_${name.replaceAll(" ", "_")}`, async () => {
			const p = project();
			const id = insightRecord(p, {
				short_id: "search-tg",
				name: "needle",
				tags: ["needle-tag-a", "needle-tag-b", "needle-tag-c"],
			});
			expect(ids(await list(p, query))).toEqual([id]);
		});
	}

	it("test_list_without_order_sorts_by_last_modified_at_descending", async () => {
		const p = project();
		const now = p.now();
		const older = insightRecord(p, { name: "older", last_modified_at: now - 2 * 86_400_000 });
		const newer = insightRecord(p, { name: "newer", last_modified_at: now - 86_400_000 });
		const listed = ids(await list(p));
		expect(listed.indexOf(newer)).toBeLessThan(listed.indexOf(older));
	});

	it("test_can_list_insights_by_which_dashboards_they_are_in", async () => {
		const p = project();
		const one = (await createInsight(p, { name: "insight 1" })).id as number;
		const two = (await createInsight(p, { name: "insight 2" })).id as number;
		await createInsight(p, { name: "insight 3" });
		const first = await createDashboard(p, {
			name: "dashboard 1",
			filters: { window: { from: "-180d" } },
		});
		const second = await createDashboard(p, {
			name: "dashboard 1",
			filters: { window: { from: "-180d" } },
		});
		await onDashboards(p, one, [first]);
		await onDashboards(p, two, [first, second]);
		expect(ids(await list(p, `?dashboard=${first}`)).sort()).toEqual([one, two]);
		// Every one of them, not any.
		expect(ids(await list(p, `?dashboard=${first}&dashboard=${second}`))).toEqual([two]);
		// A tile taken off does not count.
		await onDashboards(p, two, []);
		expect(ids(await list(p, `?dashboard=${first}`))).toEqual([one]);
	});

	it("test_listing_insights_shows_legacy_and_hogql_ones (by kind, PostHog's `insight`: `trend` for TRENDS)", async () => {
		const p = project();
		await createInsight(p, {
			question: { kind: "funnel", steps: [{ event: "a" }, { event: "b" }] },
		});
		await createInsight(p, { question: PAGEVIEWS });
		await createInsight(p, { question: { ...PAGEVIEWS, interval: "week" } });
		expect((await list(p, "?kind=trend")).insights).toHaveLength(2);
		const refused = await p.call("GET", "/v0/insights?kind=TRENDS");
		expect(refused).toMatchObject({ status: 400, body: { attr: "kind" } });
	});

	it("test_listing_insights_by_journeys_type (`paths`, Journeys, apart from `paths_v1`)", async () => {
		const p = project();
		const journeys = await createInsight(p, { question: { kind: "paths" } });
		const paths = await createInsight(p, { question: { kind: "paths_v1" } });
		expect(ids(await list(p, "?kind=paths"))).toEqual([journeys.id]);
		expect(ids(await list(p, "?kind=paths_v1"))).toEqual([paths.id]);
	});

	it("pages by `limit` and `offset`, ties by id, `has_more` saying there are more (Plovent's own)", async () => {
		const p = project();
		const made = [];
		for (let i = 0; i < 5; i++) made.push(insightRecord(p, { name: `n${i}` }));
		const pages = [];
		for (let offset = 0; offset < 5; offset += 2) {
			const page = await list(p, `?limit=2&offset=${offset}`);
			pages.push(...ids(page));
			expect(page.has_more).toBe(offset + 2 < 5);
		}
		// One instant for all: newest id first, none repeated or skipped.
		expect(pages).toEqual([...made].reverse());
		expect((await p.call("GET", "/v0/insights?limit=1001")).body.attr).toBe("limit");
	});

	it("filters by who made it, and by when it was made or last changed (Plovent's own)", async () => {
		const p = project();
		const other = await p.issue(["insight:write"]);
		const theirs = await p.call("POST", "/v0/insights", { question: PAGEVIEWS }, other);
		p.later(86_400_000);
		const mine = await createInsight(p);
		const by = theirs.body.created_by as string;
		expect(ids(await list(p, `?created_by=${encodeURIComponent(by)}`))).toEqual([theirs.body.id]);
		expect(ids(await list(p, "?created_after=-1h"))).toEqual([mine.id]);
		expect(ids(await list(p, "?modified_before=-1h"))).toEqual([theirs.body.id]);
		expect((await p.call("GET", "/v0/insights?created_after=yesterday")).body.attr).toBe(
			"created_after",
		);
	});
});

// ---------------------------------------------------------------------------
// Search.

describe("TestInsight: search", () => {
	const named = (p: Project, ...names: Array<string | null>) =>
		names.map((name) => insightRecord(p, { name }));

	for (const [name, insightNames, search, expectedFirst, excluded] of [
		[
			"exact match wins over partial matches",
			["Ad Sales", "Email Sales", "Sales", "Sales Funnel", "Weekly Sales", "Unrelated"],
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
			["Revenue by region", "Engineering metrics"],
			"revenue",
			"Revenue by region",
			["Engineering metrics"],
		],
		[
			"case-insensitive: upper",
			["Revenue by region", "Engineering metrics"],
			"REVENUE",
			"Revenue by region",
			["Engineering metrics"],
		],
	] as const) {
		it(`test_list_filter_by_search_relevance_${name.replaceAll(/[^a-z]+/gi, "_")}`, async () => {
			const p = project();
			named(p, ...insightNames);
			const found = names(await list(p, `?search=${encodeURIComponent(search)}`));
			expect(found[0]).toBe(expectedFirst);
			for (const one of excluded) expect(found).not.toContain(one);
		});
	}

	it("test_list_filter_by_search_matches_derived_name", async () => {
		const p = project();
		const [named1] = named(p, "Marketing funnel");
		const derived = insightRecord(p, { name: null, derived_name: "Signup conversion" });
		named(p, "Unrelated");
		const found = ids(await list(p, "?search=signup"));
		expect(found).toContain(derived);
		expect(found).not.toContain(named1);
	});

	it("test_list_filter_by_search_matches_description_with_lower_rank_than_name", async () => {
		const p = project();
		const [byName] = named(p, "revenue");
		const byDescription = insightRecord(p, {
			name: "Q4 review",
			description: "Quarterly revenue breakdown",
		});
		named(p, "Unrelated");
		const listed = await list(p, "?search=revenue");
		expect(ids(listed).slice(0, 2)).toEqual([byName, byDescription]);
		expect(names(listed)).not.toContain("Unrelated");
	});

	for (const [name, search] of [
		["whitespace-only", "   "],
		["empty", ""],
	] as const) {
		it(`test_list_filter_by_search_blank_returns_all_${name}`, async () => {
			const p = project();
			const made = named(p, "Alpha", "Beta");
			expect(ids(await list(p, `?search=${encodeURIComponent(search)}`))).toEqual(
				expect.arrayContaining(made),
			);
		});
	}

	for (const [name, search] of [
		["plain symbols", "&|!"],
		["sql-injection-shaped", "'; DROP TABLE--"],
	] as const) {
		it(`test_list_filter_by_search_pathological_input_does_not_500_${name.replaceAll(/[^a-z]+/gi, "_")}`, async () => {
			const p = project();
			named(p, "Dashboard overview");
			expect(
				(await p.call("GET", `/v0/insights?search=${encodeURIComponent(search)}`)).status,
			).toBe(200);
		});
	}

	for (const [name, length, expected] of [
		["at cap (200)", 200, 200],
		["just over cap (201)", 201, 400],
		["very long (10k)", 10_000, 400],
	] as const) {
		it(`test_list_filter_by_search_enforces_length_cap_${name.replaceAll(/[^a-z0-9]+/gi, "_")}`, async () => {
			const p = project();
			const { status, body } = await p.call("GET", `/v0/insights?search=${"a".repeat(length)}`);
			expect(status).toBe(expected);
			if (expected === 400) {
				expect(body.attr).toBe("search");
				expect(body.detail).toContain("200 characters");
			}
		});
	}

	it("test_list_filter_by_search_nul_bytes_do_not_500", async () => {
		const p = project();
		named(p, "Alpha");
		expect(
			(await p.call("GET", `/v0/insights?search=${encodeURIComponent("\u0000\u0000\u0000")}`))
				.status,
		).toBe(200);
	});

	it("test_list_filter_by_search_explicit_order_overrides_relevance", async () => {
		const p = project();
		const [older, newer] = named(p, "revenue funnel", "revenue trends");
		const found = ids(await list(p, "?search=revenue&order=-id"));
		expect(found.indexOf(newer)).toBeLessThan(found.indexOf(older));
	});

	it("test_list_filter_by_search_hides_similar_matches_when_exact_matches_exist", async () => {
		const p = project();
		named(p, "dashboard overview", "sales dashboard", "dahsboard metrics", "Engineering metrics");
		const listed = await list(p, "?search=dashboard&order=-last_modified_at");
		expect(
			Object.fromEntries(
				(listed.insights as Json[]).map((one) => [one.name, one.search_match_type]),
			),
		).toEqual({ "dashboard overview": "exact", "sales dashboard": "exact" });
	});

	it("test_list_filter_by_search_match_type_absent_without_search", async () => {
		const p = project();
		named(p, "Alpha");
		const listed = (await list(p)).insights as Json[];
		expect(listed.length).toBeGreaterThan(0);
		for (const one of listed) expect(one).not.toHaveProperty("search_match_type");
	});

	it("test_list_filter_by_search_matches_substring_below_trigram_threshold", async () => {
		const p = project();
		const [matching] = named(p, "experimentation overview", "Totally unrelated");
		const listed = (await list(p, "?search=ment")).insights as Json[];
		expect(listed.find((one) => one.id === matching)?.search_match_type).toBe("exact");
		expect(listed.map((one) => one.name)).not.toContain("Totally unrelated");
	});

	it("matches a tag's name, as PostHog's tag search does (Plovent's own)", async () => {
		const p = project();
		const tagged = insightRecord(p, { name: "Unrelated", tags: ["onboarding"] });
		named(p, "Something else");
		const listed = (await list(p, "?search=boarding")).insights as Json[];
		expect(listed.map((one) => one.id)).toEqual([tagged]);
		expect(listed[0]?.search_match_type).toBe("exact");
	});
});

// ---------------------------------------------------------------------------
// On dashboards.

describe("TestInsight: on dashboards", () => {
	type Tile = { id: number; dashboard_id: number };
	const tilesOf = (insight: Json) => insight.dashboard_tiles as Tile[];

	it("test_create_insight_items_on_a_dashboard (placed by `create_insight_tile`)", async () => {
		const p = project();
		const dashboard = await createDashboard(p);
		const made = await createInsight(p, { dashboards: [dashboard] });
		expect(tilesOf(made)).toEqual([{ id: expect.any(Number), dashboard_id: dashboard }]);
	});

	it("test_insight_items_on_a_dashboard_ignore_deleted_dashboards", async () => {
		const p = project();
		const dashboard = await createDashboard(p);
		const deleted = await createDashboard(p);
		const made = await createInsight(p, { dashboards: [dashboard, deleted] });
		await p.call("PATCH", `/v0/dashboards/${deleted}`, { deleted: true });
		expect(tilesOf(await getInsight(p, made.id as number))).toEqual([
			{ id: expect.any(Number), dashboard_id: dashboard },
		]);
		// Put on a deleted dashboard by accident: refused, nothing changed.
		const added = await p.call("POST", `/v0/dashboards/${deleted}/create_insight_tile`, {
			insight: made.id,
		});
		expect(added.status).toBe(404);
		expect(tilesOf(await getInsight(p, made.id as number))).toEqual([
			{ id: expect.any(Number), dashboard_id: dashboard },
		]);
	});

	it("test_insight_items_on_a_dashboard_ignore_deleted_dashboard_tiles", async () => {
		const p = project();
		const dashboard = await createDashboard(p);
		const made = await createInsight(p, { dashboards: [dashboard] });
		const tile = tilesOf(made)[0] as Tile;
		const stored = p.work.dashboards.tile(tile.id);
		p.work.dashboards.putTile({ ...(stored as NonNullable<typeof stored>), deleted: true });
		expect(tilesOf(await getInsight(p, made.id as number))).toEqual([]);
		const byShortId = await list(p, `?short_id=${made.short_id}`);
		expect((byShortId.insights as Json[])[0]?.dashboard_tiles).toEqual([]);
		// Put back: the same tile.
		await place(p, dashboard, made.id as number);
		expect(tilesOf(await getInsight(p, made.id as number))).toEqual([
			{ id: tile.id, dashboard_id: dashboard },
		]);
	});

	it("test_can_update_insight_with_inconsistent_dashboards", async () => {
		const p = project();
		const dashboard = await createDashboard(p);
		const deleted = await createDashboard(p);
		const made = await createInsight(p, { name: "the insight", dashboards: [dashboard, deleted] });
		// Deleted outside the API, so its tile is left live.
		const row = p.work.dashboards.get(deleted);
		p.work.dashboards.update(deleted, { ...(row as NonNullable<typeof row>), deleted: true });
		expect(p.work.dashboards.tilesOf(deleted)).toHaveLength(1);
		expect(tilesOf(await getInsight(p, made.id as number))).toEqual([
			{ id: expect.any(Number), dashboard_id: dashboard },
		]);
		const added = await p.call("POST", `/v0/dashboards/${deleted}/create_insight_tile`, {
			insight: made.id,
		});
		expect(added.status).toBe(404);
		expect(tilesOf(await getInsight(p, made.id as number))).toEqual([
			{ id: expect.any(Number), dashboard_id: dashboard },
		]);
	});

	it("test_dashboards_relation_is_tile_soft_deletion_aware", async () => {
		const p = project();
		const one = await createDashboard(p, { name: "dash 1" });
		const two = await createDashboard(p, { name: "dash 2" });
		const made = await createInsight(p, {
			name: "start with two dashboards",
			dashboards: [one, two],
		});
		const changed = await onDashboards(p, made.id as number, [one]);
		expect(changed).not.toHaveProperty("dashboards");
		expect(tilesOf(changed)).toEqual([{ id: expect.any(Number), dashboard_id: one }]);
		expect(tilesOf(await getInsight(p, made.id as number))).toEqual([
			{ id: expect.any(Number), dashboard_id: one },
		]);
		const listed = await list(p);
		expect((listed.insights as Json[]).map((one) => one.dashboard_tiles)).toEqual([
			[{ id: expect.any(Number), dashboard_id: one }],
		]);
	});

	it("test_can_update_insight_dashboards_without_deleting_tiles", async () => {
		const p = project();
		const one = await createDashboard(p);
		const two = await createDashboard(p);
		const made = await createInsight(p, { dashboards: [one, two] });
		const tileOn = (dashboard: Json) => (dashboard.tiles as Json[])[0] as Json;
		const before = (await p.call("GET", `/v0/dashboards/${one}`)).body;
		const laid = await p.call("PATCH", `/v0/dashboards/${one}`, {
			tiles: [
				{
					id: tileOn(before).id,
					layouts: { sm: { w: 7, h: 5, x: 1, y: 1 }, xs: { x: 0, y: 0, w: 6, h: 5 } },
				},
			],
		});
		expect(laid.status).toBe(200);
		const original = (await p.call("GET", `/v0/dashboards/${one}`)).body;
		// The same dashboards again: nothing made anew.
		await onDashboards(p, made.id as number, [one, two]);
		const after = (await p.call("GET", `/v0/dashboards/${one}`)).body;
		expect((after.tiles as Json[]).map((tile) => tile.id)).toEqual(
			(original.tiles as Json[]).map((tile) => tile.id),
		);
		expect(tileOn(after).layouts).toEqual(tileOn(original).layouts);
		// One taken off: the other tile untouched.
		await onDashboards(p, made.id as number, [one]);
		const removed = (await p.call("GET", `/v0/dashboards/${one}`)).body;
		expect(removed.tiles).toHaveLength(1);
		expect(tileOn(removed).id).toBe(tileOn(original).id);
		expect(tileOn(removed).layouts).toEqual(tileOn(original).layouts);
		expect(
			((tileOn(original).insight as Json).dashboard_tiles as Tile[])
				.map((tile) => tile.dashboard_id)
				.sort(),
		).toEqual([one, two]);
		expect(
			((tileOn(removed).insight as Json).dashboard_tiles as Tile[]).map(
				(tile) => tile.dashboard_id,
			),
		).toEqual([one]);
	});

	it("test_cannot_create_insight_with_dashboards_relation_from_another_team (another project's dashboard is not here)", async () => {
		const p = project();
		const own = await createDashboard(p);
		const other = project({ id: "other" });
		await createDashboard(other);
		const theirs = await createDashboard(other);
		const made = await createInsight(p);
		await place(p, own, made.id as number);
		await place(p, theirs, made.id as number, 404);
		expect(
			tilesOf(await getInsight(p, made.id as number)).map((tile) => tile.dashboard_id),
		).toEqual([own]);
	});

	it("test_cannot_create_insight_on_a_dashboard_that_does_not_exist", async () => {
		const p = project();
		const made = await createInsight(p, { name: "insight" });
		await place(p, 9_999_999, made.id as number, 404);
	});

	it("test_cannot_update_insight_with_dashboard_from_another_team", async () => {
		const p = project();
		const other = project({ id: "other" });
		await createDashboard(other);
		const theirs = await createDashboard(other);
		const own = await createDashboard(p);
		const made = await createInsight(p, { dashboards: [own] });
		await place(p, theirs, made.id as number, 404);
	});

	it("test_session_auth_does_not_receive_deprecated_dashboards_field (the forward shape: `dashboard_tiles` only)", async () => {
		const p = project();
		const dashboard = await createDashboard(p);
		const made = await createInsight(p, { dashboards: [dashboard] });
		expect(made).not.toHaveProperty("dashboards");
		expect(made.dashboard_tiles).toEqual([{ id: expect.any(Number), dashboard_id: dashboard }]);
		for (const one of (await list(p)).insights as Json[])
			expect(one).not.toHaveProperty("dashboards");
	});
});

describe("test_insight_tile_facade.py (where a tile can be put)", () => {
	for (const [name, which, placed] of [
		["live_dashboard", "live", true],
		["soft_deleted_dashboard", "soft_deleted", false],
		["another_teams_dashboard", "other_team_dashboard", false],
	] as const) {
		it(`test_reports_ids_this_team_cannot_place_a_tile_on_${name}`, async () => {
			const p = project();
			const live = await createDashboard(p, { name: "live" });
			const softDeleted = await createDashboard(p, { name: "gone" });
			await p.call("PATCH", `/v0/dashboards/${softDeleted}`, { deleted: true });
			const other = project({ id: "other" });
			for (let i = 0; i < 3; i++) await createDashboard(other, { name: "theirs" });
			const id = { live, soft_deleted: softDeleted, other_team_dashboard: 3 }[which];
			const made = await createInsight(p);
			await place(p, id, made.id as number, placed ? 201 : 404);
		});
	}

	it("test_reports_an_id_that_does_not_exist", async () => {
		const p = project();
		const live = await createDashboard(p, { name: "live" });
		const made = await createInsight(p);
		await place(p, live, made.id as number);
		await place(p, 9_999_999, made.id as number, 404);
	});
});

// ---------------------------------------------------------------------------
// Soft delete.

describe("TestInsight: soft delete", () => {
	it("test_hard_delete_is_forbidden", async () => {
		const p = project();
		const made = await createInsight(p, { name: "to be deleted" });
		const deleted = await p.call("DELETE", `/v0/insights/${made.id}`);
		expect(deleted.status).toBe(405);
		expect(deleted.headers.get("allow")).toBe("GET, PATCH");
		await getInsight(p, made.id as number);
	});

	it("test_soft_delete_causes_404 (subscriptions left out)", async () => {
		const p = project();
		const made = await createInsight(p, { name: "to be deleted" });
		await getInsight(p, made.id as number);
		await updateInsight(p, made.id as number, { deleted: true });
		await getInsight(p, made.id as number, 404);
		await getInsight(p, made.short_id as string, 404);
		expect((await list(p)).insights).toEqual([]);
	});

	it("test_soft_delete_can_be_reversed_by_patch (the activity log left out)", async () => {
		const p = project();
		const made = await createInsight(p, { name: "an insight" });
		// With another field too.
		await updateInsight(p, made.id as number, { deleted: true, name: "an insight" });
		await getInsight(p, made.id as number, 404);
		const back = await updateInsight(p, made.id as number, { deleted: false, name: "an insight" });
		expect(back.deleted).toBe(false);
		await getInsight(p, made.id as number);
	});

	it("test_soft_delete_cannot_be_reversed_for_another_team", async () => {
		const p = project();
		const other = project({ id: "other" });
		const theirs = insightRecord(other, { short_id: "abcabc", deleted: true });
		const refused = await p.call("PATCH", `/v0/insights/${theirs}`, { deleted: false });
		expect(refused.status).toBe(404);
	});

	it("hides a deleted insight's tiles, and leaves them hidden when it is brought back (PostHog's, derived from its code)", async () => {
		const p = project();
		const dashboard = await createDashboard(p);
		const made = await createInsight(p, { dashboards: [dashboard] });
		await updateInsight(p, made.id as number, { deleted: true });
		expect((await p.call("GET", `/v0/dashboards/${dashboard}`)).body.tiles).toEqual([]);
		const back = await updateInsight(p, made.id as number, { deleted: false });
		expect(back.dashboard_tiles).toEqual([]);
		// Put back by hand: its own tile, revived.
		await place(p, dashboard, made.id as number);
		expect((await getInsight(p, made.id as number)).dashboard_tiles).toHaveLength(1);
	});

	it("is not configured without the library object", async () => {
		const p = project({ noLibrary: true });
		const { status, body } = await p.call("GET", "/v0/insights");
		expect(status).toBe(404);
		expect(body).toMatchObject({ code: "not_configured" });
		expect(String(body.detail)).toContain("LIBRARY");
	});
});

describe("scopes (API.md §3.2)", () => {
	it("reads with `insight:read`, writes with `insight:write`, and refuses one without", async () => {
		const p = project();
		const made = await createInsight(p);
		const reader = await p.issue(["insight:read"]);
		expect((await p.call("GET", `/v0/insights/${made.id}`, undefined, reader)).status).toBe(200);
		const refused = await p.call("PATCH", `/v0/insights/${made.id}`, { name: "x" }, reader);
		expect(refused).toMatchObject({
			status: 403,
			body: { code: "missing_scope", extra: { scope: "insight:write" } },
		});
		const none = await p.issue(["query:read"]);
		expect((await p.call("GET", "/v0/insights", undefined, none)).status).toBe(403);
	});
});
