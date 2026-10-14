/**
 * Annotations (API.md §5.30), held to PostHog's tests of them at `6e7cc9f`
 * (MIT, (c) PostHog Inc.): `products/annotations/backend/api/test/test_annotation.py`,
 * and, for `?insight=`, the chart overlay's `relevantAnnotations` in
 * `frontend/src/lib/components/AnnotationsOverlay/annotationsOverlayLogic.test.ts`
 * (lines 256-443). Each test is named after PostHog's, a parameterized
 * one's rows as pytest names them. They run over a project's real
 * `LibraryDO`, on `node:sqlite`; where PostHog's tests write a model with
 * the ORM, these write the object's table.
 *
 * Asserted as PostHog asserts, but where plovent differs by design:
 * - Unknown fields are refused, `team` among them; a scope is `project`
 *   unless sent; an insight's or a dashboard's scope needs its pointer.
 * - `hidden_in_user_interface=banana` is refused, where PostHog reads any
 *   value it does not know as false.
 * - Instants are §3.4's: a date-time needs its offset, a relative date is
 *   one, and the messages say so after PostHog's "Invalid date range".
 * - Pages are by cursor; `created_by` is a token's id.
 * - "Another team" is another project, its own object: an id of its is one
 *   this project does not have. There are no organizations: one scoped to
 *   the organization is shown project-wide.
 * - The overlay's insight is a saved one, by id; its own `annotationsScope`
 *   is asked as `scope`, saved insights not keeping it.
 *
 * Left out: the analytics events and the activity log, query counts
 * (`test_retrieving_annotation_is_not_n_plus_1`), and what needs
 * organizations (`test_downgrading_scope_from_org_to_project_uses_team_id_from_api`,
 * the dashboard `…different_org…` cases).
 */

import type { AnnotationFields } from "@plovent/library";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject, type Project } from "./library.fixture.ts";

const PAGEVIEWS: Json = { kind: "trend", series: [{ event: "$pageview" }] };

const project = () => libraryProject(nodeSql());

/** An annotation written straight to its table, as `Annotation.objects.create`: its model's defaults. */
function annotationRecord(p: Project, fields: Partial<AnnotationFields> = {}): number {
	return p.work.annotations.state.insert(
		{
			content: null,
			date_marker: null,
			scope: "dashboard_item",
			insight_id: null,
			dashboard_id: null,
			emoji: null,
			creation_type: "USR",
			hidden_in_user_interface: null,
			deleted: false,
			...fields,
		},
		{ by: "admin", now: p.now() },
	);
}

async function list(p: Project, query = ""): Promise<Json[]> {
	const got = await p.call("GET", `/v0/annotations${query}`);
	expect(got.status, JSON.stringify(got.body)).toBe(200);
	return got.body.annotations as Json[];
}

async function create(p: Project, data: Json, expected = 201): Promise<Json> {
	const made = await p.call("POST", "/v0/annotations", data);
	expect(made.status, JSON.stringify(made.body)).toBe(expected);
	return made.body;
}

async function createInsight(p: Project, name = "My Insight"): Promise<number> {
	const made = await p.call("POST", "/v0/insights", { question: PAGEVIEWS, name });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.id as number;
}

async function createDashboard(p: Project, name = "My Dashboard"): Promise<number> {
	const made = await p.call("POST", "/v0/dashboards", { name });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.id as number;
}

async function softDelete(p: Project, kind: "insights" | "dashboards", id: number, deleted = true) {
	const changed = await p.call("PATCH", `/v0/${kind}/${id}`, { deleted });
	expect(changed.status, JSON.stringify(changed.body)).toBe(200);
}

describe("TestAnnotation (products/annotations/backend/api/test/test_annotation.py)", () => {
	it("test_retrieving_annotation", async () => {
		const p = project();
		annotationRecord(p, { content: "hello world!" });
		const results = await list(p);
		expect(results).toHaveLength(1);
		expect(results[0]?.content).toBe("hello world!");
	});

	it("test_paginated_list_is_stable_when_annotations_share_a_date_marker", async () => {
		const p = project();
		// Inserted in the reverse of the order the list answers, so falling back to row order shows.
		const earlier = [0, 1].map((index) =>
			annotationRecord(p, {
				content: `earlier ${index}`,
				date_marker: Date.parse("2024-01-01T00:00:00Z"),
			}),
		);
		const later = [0, 1].map((index) =>
			annotationRecord(p, {
				content: `later ${index}`,
				date_marker: Date.parse("2024-01-02T00:00:00Z"),
			}),
		);
		const first = await p.call("GET", "/v0/annotations?limit=2");
		expect(first.status).toBe(200);
		const second = await p.call(
			"GET",
			`/v0/annotations?limit=2&cursor=${first.body.next_cursor as string}`,
		);
		const paged = [...(first.body.annotations as Json[]), ...(second.body.annotations as Json[])];
		expect(paged.map((one) => one.id)).toEqual([later[1], later[0], earlier[1], earlier[0]]);
		expect(second.body.next_cursor).toBeNull();
	});

	it("test_org_scoped_annotations_are_returned_between_projects", async () => {
		// Adapted: no organizations, so one scoped to it is the project's, shown project-wide.
		const p = project();
		annotationRecord(p, { content: "Cross-project annotation!", scope: "organization" });
		const results = await list(p);
		expect(results).toHaveLength(1);
		expect(results[0]?.content).toBe("Cross-project annotation!");
	});

	it("test_cannot_fetch_annotations_of_org_user_does_not_belong_to", async () => {
		// Adapted: another project is its own object; none of its annotations is listed here.
		const mine = project();
		const theirs = libraryProject(nodeSql(), { id: "other" });
		annotationRecord(theirs, { content: "Intra-project annotation!", scope: "project" });
		annotationRecord(theirs, { content: "Cross-project annotation!", scope: "organization" });
		expect(await list(mine)).toEqual([]);
		expect(await list(theirs)).toHaveLength(2);
	});

	it("test_creating_annotation", async () => {
		const p = project();
		// Adapted: the project is the token's, and `team` is refused, as every unknown field is.
		const refused = await create(
			p,
			{ content: "Marketing campaign", scope: "organization", team: 2 },
			400,
		);
		expect(refused).toMatchObject({ code: "unknown_field", attr: "team" });
		const made = await create(p, {
			content: "Marketing campaign",
			scope: "organization",
			date_marker: "2020-01-01T00:00:00.000000Z",
		});
		const got = await p.call("GET", `/v0/annotations/${made.id as number}`);
		expect(got.body).toMatchObject({
			content: "Marketing campaign",
			scope: "organization",
			date_marker: "2020-01-01T00:00:00Z",
			creation_type: "USR",
			created_by: "admin",
		});
	});

	it("test_can_create_annotations_as_a_bot", async () => {
		const p = project();
		const made = await create(p, {
			content: "Marketing campaign",
			scope: "organization",
			date_marker: "2020-01-01T00:00:00.000000Z",
			creation_type: "GIT",
		});
		expect(made.creation_type).toBe("GIT");
		const got = await p.call("GET", `/v0/annotations/${made.id as number}`);
		expect(got.body.creation_type).toBe("GIT");
	});

	it("test_updating_annotation", async () => {
		const p = project();
		const id = annotationRecord(p, { content: "hello world!" });
		const changed = await p.call("PATCH", `/v0/annotations/${id}`, {
			content: "Updated text",
			scope: "organization",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body).toMatchObject({
			content: "Updated text",
			scope: "organization",
			date_marker: null,
		});
	});

	describe("test_creating_annotation_emoji", () => {
		const cases: Array<[string, string, string | null]> = [
			["simple_emoji", "🚀", "🚀"],
			["zwj_sequence", "👨‍👩‍👦", "👨‍👩‍👦"],
			["max_length_boundary", "🚀".repeat(16), "🚀".repeat(16)],
			["blank_normalised_to_null", "", null],
		];
		for (const [name, emoji, expected] of cases) {
			it(`test_creating_annotation_emoji_${name}`, async () => {
				const p = project();
				const made = await create(p, {
					content: "Release shipped",
					scope: "project",
					date_marker: "2020-01-01T00:00:00.000000Z",
					emoji,
				});
				expect(made.emoji).toBe(expected);
				expect((await p.call("GET", `/v0/annotations/${made.id as number}`)).body.emoji).toBe(
					expected,
				);
			});
		}
	});

	it("test_creating_annotation_with_too_long_emoji_is_rejected", async () => {
		const p = project();
		const refused = await create(
			p,
			{
				content: "Release shipped",
				scope: "project",
				date_marker: "2020-01-01T00:00:00.000000Z",
				// 17 code points is over the 16-character limit.
				emoji: "🚀".repeat(17),
			},
			400,
		);
		expect(refused).toMatchObject({ attr: "emoji", code: "max_length" });
	});

	it("test_updating_and_clearing_annotation_emoji", async () => {
		const p = project();
		const id = annotationRecord(p, { content: "hello world!" });
		const set = await p.call("PATCH", `/v0/annotations/${id}`, { emoji: "🎉" });
		expect(set.status).toBe(200);
		expect(set.body.emoji).toBe("🎉");
		const cleared = await p.call("PATCH", `/v0/annotations/${id}`, { emoji: null });
		expect(cleared.status).toBe(200);
		expect(cleared.body.emoji).toBeNull();
	});

	it("test_creating_annotation_defaults_hidden_in_user_interface_to_null", async () => {
		const p = project();
		const made = await create(p, {
			content: "Release shipped",
			scope: "project",
			date_marker: "2020-01-01T00:00:00.000000Z",
		});
		expect(made.hidden_in_user_interface).toBeNull();
	});

	it("test_creating_and_clearing_hidden_in_user_interface", async () => {
		const p = project();
		const made = await create(p, {
			content: "Deployment",
			scope: "project",
			date_marker: "2020-01-01T00:00:00.000000Z",
			hidden_in_user_interface: true,
		});
		expect(made.hidden_in_user_interface).toBe(true);
		const cleared = await p.call("PATCH", `/v0/annotations/${made.id as number}`, {
			hidden_in_user_interface: null,
		});
		expect(cleared.status).toBe(200);
		expect(cleared.body.hidden_in_user_interface).toBeNull();
	});

	describe("test_filter_annotations_by_hidden_in_user_interface", () => {
		const cases: Array<[string | null, string[] | null]> = [
			[null, ["hidden", "visible", "unset"]],
			["false", ["visible", "unset"]],
			["0", ["visible", "unset"]],
			// Adapted: refused, where PostHog reads a value it does not know as false.
			["banana", null],
			["true", ["hidden"]],
			["1", ["hidden"]],
		];
		for (const [value, expected] of cases) {
			it(`test_filter_annotations_by_hidden_in_user_interface_${value ?? "None"}`, async () => {
				const p = project();
				for (const [content, hidden] of [
					["hidden", true],
					["visible", false],
					["unset", null],
				] as const)
					annotationRecord(p, { content, scope: "project", hidden_in_user_interface: hidden });
				const query = value === null ? "" : `?hidden_in_user_interface=${value}`;
				const got = await p.call("GET", `/v0/annotations${query}`);
				if (expected === null) {
					expect(got.status).toBe(400);
					expect(got.body.attr).toBe("hidden_in_user_interface");
					return;
				}
				expect(got.status, JSON.stringify(got.body)).toBe(200);
				expect(new Set((got.body.annotations as Json[]).map((one) => one.content))).toEqual(
					new Set(expected),
				);
			});
		}
	});

	it("test_deleting_annotation", async () => {
		const p = project();
		const id = annotationRecord(p, { content: "hello" });
		const deleted = await p.call("DELETE", `/v0/annotations/${id}`);
		expect(deleted.status).toBe(405);
		expect(deleted.headers.get("allow")).toBe("GET, PATCH");
		expect((await p.call("GET", `/v0/annotations/${id}`)).status).toBe(200);
	});

	describe("test_annotation_can_be_filtered_by_scope", () => {
		const cases: Array<[string | null, string | null, number]> = [
			["organization", "organization scoped", 1],
			["project", "project scoped", 1],
			["insight", "insight scoped", 1],
			["dashboard_item", "insight scoped", 1],
			["dashboard", "dashboard scoped", 1],
			[null, null, 4],
		];
		for (const [scope, content, count] of cases) {
			it(`test_annotation_can_be_filtered_by_scope_${scope ?? "None"}`, async () => {
				const p = project();
				annotationRecord(p, { content: "organization scoped", scope: "organization" });
				annotationRecord(p, { content: "project scoped", scope: "project" });
				annotationRecord(p, { content: "insight scoped", scope: "dashboard_item" });
				annotationRecord(p, { content: "dashboard scoped", scope: "dashboard" });
				const results = await list(p, scope ? `?scope=${scope}` : "");
				expect(results).toHaveLength(count);
				if (count === 1) expect(results[0]?.content).toBe(content);
			});
		}
	});

	describe("test_filter_annotations_by_date_range_and_scope", () => {
		const cases: Array<["project" | "organization", boolean]> = [
			["project", true],
			["organization", true],
			["project", false],
			["organization", false],
		];
		for (const [i, [scope, inRange]] of cases.entries()) {
			it(`test_filter_annotations_by_date_range_and_scope_${i}`, async () => {
				const p = project();
				const start = Date.parse("2023-01-01T10:00:00Z");
				const marker = inRange ? start + 30 * 60_000 : start - 3_600_000;
				annotationRecord(p, {
					content: `Test annotation - ${scope} scope`,
					scope,
					date_marker: marker,
				});
				const results = await list(
					p,
					`?date_from=${encodeURIComponent("2023-01-01T10:00:00+00:00")}&date_to=${encodeURIComponent(
						"2023-01-01T11:00:00+00:00",
					)}&scope=${scope}`,
				);
				if (inRange) {
					expect(results).toHaveLength(1);
					expect(results[0]).toMatchObject({ content: `Test annotation - ${scope} scope`, scope });
				} else {
					expect(results).toHaveLength(0);
				}
			});
		}
	});

	it("test_filter_annotations_400_for_invalid_scope", async () => {
		const p = project();
		const got = await p.call("GET", "/v0/annotations?scope=invalid_scope");
		expect(got.status).toBe(400);
		expect(got.body.detail).toBe("Invalid scope: invalid_scope");
	});

	it("test_create_annotations_400_for_recording_scope", async () => {
		const p = project();
		const refused = await create(p, { scope: "recording" }, 400);
		expect(refused.detail).toBe("Recording scope is deprecated");
	});

	describe("test_filter_annotations_400_for_invalid_date_range", () => {
		const cases: Array<[string, string, string]> = [
			["invalid_date", "2024-01-01T11:00:00Z", "date_from must be"],
			["2024-01-01T11:00:00Z", "invalid_date", "date_to must be"],
			["2024-01-01T11:00:00Z", "2024-01-01T10:00:00Z", "date_from must be before date_to"],
		];
		for (const [i, [from, to, message]] of cases.entries()) {
			it(`test_filter_annotations_400_for_invalid_date_range_${i}`, async () => {
				const p = project();
				const got = await p.call("GET", `/v0/annotations?date_from=${from}&date_to=${to}`);
				expect(got.status).toBe(400);
				// Adapted: what an instant may be is §3.4's, said after PostHog's words.
				expect(got.body.detail).toContain(`Invalid date range: ${message}`);
			});
		}
	});

	it("test_creating_annotation_with_dashboard_from_same_team", async () => {
		const p = project();
		const dashboard = await createDashboard(p, "Test Dashboard");
		const made = await create(p, {
			content: "Dashboard annotation",
			scope: "dashboard",
			date_marker: "2024-01-01T00:00:00.000000Z",
			dashboard_id: dashboard,
		});
		expect(made).toMatchObject({ dashboard_id: dashboard, dashboard_name: "Test Dashboard" });
	});

	it("test_creating_annotation_with_nonexistent_dashboard_returns_400", async () => {
		const p = project();
		const refused = await create(
			p,
			{
				content: "Dashboard annotation",
				scope: "dashboard",
				date_marker: "2024-01-01T00:00:00.000000Z",
				dashboard_id: 999999,
			},
			400,
		);
		expect(refused).toEqual({
			type: "validation_error",
			code: "invalid",
			detail: "Dashboard not found.",
			attr: "dashboard_id",
		});
	});

	it("test_creating_annotation_with_dashboard_from_different_team_returns_400", async () => {
		const p = project();
		const other = libraryProject(nodeSql(), { id: "other" });
		const theirs = await createDashboard(other, "Other Dashboard");
		await createDashboard(p, "Mine");
		await createDashboard(p, "Mine too");
		// Another project's dashboard is one this project does not have, whatever its id.
		const refused = await create(
			p,
			{
				content: "Dashboard annotation",
				scope: "dashboard",
				date_marker: "2024-01-01T00:00:00.000000Z",
				dashboard_id: theirs + 10,
			},
			400,
		);
		expect(refused).toMatchObject({ detail: "Dashboard not found.", attr: "dashboard_id" });
	});

	it("test_updating_annotation_with_dashboard_from_different_team_returns_400", async () => {
		const p = project();
		const id = annotationRecord(p, { content: "Original annotation", scope: "project" });
		const changed = await p.call("PATCH", `/v0/annotations/${id}`, { dashboard_id: 424242 });
		expect(changed.status).toBe(400);
		expect(changed.body).toMatchObject({ detail: "Dashboard not found.", attr: "dashboard_id" });
	});

	it("test_creating_annotation_with_insight_from_different_team_returns_400", async () => {
		const p = project();
		const refused = await create(
			p,
			{
				content: "Insight annotation",
				scope: "dashboard_item",
				date_marker: "2024-01-01T00:00:00.000000Z",
				dashboard_item: 424242,
			},
			400,
		);
		expect(refused).toMatchObject({ attr: "dashboard_item", code: "does_not_exist" });
	});

	it("test_updating_annotation_with_insight_from_different_team_returns_400", async () => {
		const p = project();
		const id = annotationRecord(p, { content: "Original annotation", scope: "project" });
		const changed = await p.call("PATCH", `/v0/annotations/${id}`, { dashboard_item: 424242 });
		expect(changed.status).toBe(400);
		expect(changed.body).toMatchObject({ attr: "dashboard_item", code: "does_not_exist" });
	});

	describe("test_annotations_attached_to_soft_deleted_parent_are_hidden", () => {
		for (const kind of ["insight", "dashboard"] as const) {
			it(`test_annotations_attached_to_soft_deleted_parent_are_hidden_${kind}`, async () => {
				const p = project();
				const parent = kind === "insight" ? await createInsight(p) : await createDashboard(p);
				const id = annotationRecord(
					p,
					kind === "insight"
						? { content: "Insight annotation", insight_id: parent }
						: { content: "Dashboard annotation", scope: "dashboard", dashboard_id: parent },
				);
				const kinds = kind === "insight" ? "insights" : "dashboards";
				expect((await list(p)).map((one) => one.id)).toContain(id);
				await softDelete(p, kinds, parent);
				expect((await list(p)).map((one) => one.id)).not.toContain(id);
				expect((await p.call("GET", `/v0/annotations/${id}`)).status).toBe(404);
				expect((await p.call("PATCH", `/v0/annotations/${id}`, { content: "edited" })).status).toBe(
					404,
				);
				await softDelete(p, kinds, parent, false);
				expect((await list(p)).map((one) => one.id)).toContain(id);
			});
		}
	});

	describe("test_project_and_org_scoped_annotations_survive_a_soft_deleted_parent", () => {
		const cases: Array<[string, "project" | "organization", "dashboard" | "insight"]> = [
			["project_scope_deleted_dashboard", "project", "dashboard"],
			["project_scope_deleted_insight", "project", "insight"],
			["organization_scope_deleted_dashboard", "organization", "dashboard"],
		];
		for (const [name, scope, kind] of cases) {
			it(`test_project_and_org_scoped_annotations_survive_a_soft_deleted_parent_${name}`, async () => {
				const p = project();
				const insight = await createInsight(p);
				const dashboard = await createDashboard(p);
				const id = annotationRecord(p, {
					content: "Rolled out the new checkout",
					scope,
					insight_id: insight,
					dashboard_id: dashboard,
				});
				await softDelete(
					p,
					kind === "dashboard" ? "dashboards" : "insights",
					kind === "dashboard" ? dashboard : insight,
				);
				expect((await list(p)).map((one) => one.id)).toContain(id);
				expect((await p.call("GET", `/v0/annotations/${id}`)).status).toBe(200);
				// Both pointers echoed back, as PostHog's UI echoes them on every write.
				const echoed = { dashboard_item: insight, dashboard_id: dashboard };
				const edited = await p.call("PATCH", `/v0/annotations/${id}`, {
					content: "Rolled back the new checkout",
					...echoed,
				});
				expect(edited.status, JSON.stringify(edited.body)).toBe(200);
				expect(edited.body.content).toBe("Rolled back the new checkout");
				const deleted = await p.call("PATCH", `/v0/annotations/${id}`, {
					deleted: true,
					...echoed,
				});
				expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
				expect((await list(p)).map((one) => one.id)).not.toContain(id);
			});
		}
	});

	it("test_creating_annotation_with_nonexistent_insight_returns_400", async () => {
		const p = project();
		const refused = await create(
			p,
			{
				content: "Insight annotation",
				scope: "dashboard_item",
				date_marker: "2024-01-01T00:00:00.000000Z",
				dashboard_item: 999999,
			},
			400,
		);
		expect(refused).toMatchObject({ attr: "dashboard_item", code: "does_not_exist" });
	});

	describe("test_creating_an_annotation_pointing_at_a_soft_deleted_parent_returns_400", () => {
		const cases: Array<[string, "insight" | "dashboard", string, string]> = [
			["insight_scope", "insight", "dashboard_item", "dashboard_item"],
			["dashboard_scope", "dashboard", "dashboard", "dashboard_id"],
			["project_scope_insight_pointer", "insight", "project", "dashboard_item"],
			["project_scope_dashboard_pointer", "dashboard", "project", "dashboard_id"],
		];
		for (const [name, kind, scope, attr] of cases) {
			it(`test_creating_an_annotation_pointing_at_a_soft_deleted_parent_returns_400_${name}`, async () => {
				const p = project();
				const parent =
					kind === "insight"
						? await createInsight(p, `Soft deleted ${kind}`)
						: await createDashboard(p, `Soft deleted ${kind}`);
				await softDelete(p, kind === "insight" ? "insights" : "dashboards", parent);
				const made = await p.call("POST", "/v0/annotations", {
					content: "Rolled out the new checkout",
					scope,
					date_marker: "2024-01-01T00:00:00.000000Z",
					[attr]: parent,
				});
				expect(made.status).toBe(400);
				expect(made.body.attr).toBe(attr);
				expect(JSON.stringify(made.body)).not.toContain(`Soft deleted ${kind}`);
			});
		}
	});

	describe("test_repointing_an_annotation_at_an_unrelated_soft_deleted_parent_returns_400", () => {
		const cases: Array<["insight" | "dashboard", string]> = [
			["insight", "dashboard_item"],
			["dashboard", "dashboard_id"],
		];
		for (const [kind, attr] of cases) {
			it(`test_repointing_an_annotation_at_an_unrelated_soft_deleted_parent_returns_400_${kind}`, async () => {
				const p = project();
				const parent =
					kind === "insight"
						? await createInsight(p, `Soft deleted ${kind}`)
						: await createDashboard(p, `Soft deleted ${kind}`);
				await softDelete(p, kind === "insight" ? "insights" : "dashboards", parent);
				const id = annotationRecord(p, {
					content: "Rolled out the new checkout",
					scope: "project",
				});
				const changed = await p.call("PATCH", `/v0/annotations/${id}`, { [attr]: parent });
				expect(changed.status).toBe(400);
				expect(changed.body.attr).toBe(attr);
				expect(JSON.stringify(changed.body)).not.toContain(`Soft deleted ${kind}`);
			});
		}
	});

	it("test_creating_annotation_with_insight_from_same_team", async () => {
		const p = project();
		const insight = await createInsight(p);
		const made = await create(p, {
			content: "Insight annotation",
			scope: "dashboard_item",
			date_marker: "2024-01-01T00:00:00.000000Z",
			dashboard_item: insight,
		});
		expect(made).toMatchObject({ dashboard_item: insight, insight_name: "My Insight" });
	});
});

/** PostHog's mock annotations, with their own ids (two of PostHog's share 20; one is 26 here). */
const MOCKS: Array<{
	id: number;
	content: string;
	date_marker: string;
	scope: AnnotationFields["scope"];
	insight_id: number | null;
	dashboard_id?: number;
}> = [
	{
		id: 20,
		content: "MOCK_ANNOTATION_ORG_SCOPED",
		date_marker: "2022-08-10T04:00:00.000Z",
		scope: "organization",
		insight_id: null,
	},
	{
		id: 10,
		content: "MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_3",
		date_marker: "2022-08-10T04:00:01.000Z",
		scope: "organization",
		insight_id: 3,
	},
	{
		id: 17,
		content: "MOCK_ANNOTATION_PROJECT_SCOPED",
		date_marker: "2022-08-10T04:01:00.000Z",
		scope: "project",
		insight_id: null,
	},
	{
		id: 19,
		content: "MOCK_ANNOTATION_INSIGHT_1_SCOPED",
		date_marker: "2022-08-10T05:00:00.000Z",
		scope: "dashboard_item",
		insight_id: 1,
	},
	{
		id: 26,
		content: "MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_1",
		date_marker: "2022-08-11T04:00:00.000Z",
		scope: "project",
		insight_id: 1,
	},
	{
		id: 21,
		content: "MOCK_ANNOTATION_INSIGHT_3_SCOPED",
		date_marker: "2022-08-17T04:00:00.000Z",
		scope: "dashboard_item",
		insight_id: 3,
	},
	{
		id: 40,
		content: "MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_1",
		date_marker: "2022-08-17T04:00:00.000Z",
		scope: "organization",
		insight_id: 1,
	},
	{
		id: 22,
		content: "MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_3",
		date_marker: "2022-09-10T04:00:00.000Z",
		scope: "project",
		insight_id: 3,
	},
	{
		id: 23,
		content: "MOCK_ANNOTATION_DASHBOARD_SCOPED",
		date_marker: "2022-08-10T04:00:00.000Z",
		scope: "dashboard",
		insight_id: 1,
		dashboard_id: 1,
	},
	{
		id: 24,
		content: "MOCK_ANNOTATION_DASHBOARD_SCOPED_2",
		date_marker: "2022-08-10T04:00:00.000Z",
		scope: "dashboard",
		insight_id: 2,
		dashboard_id: 2,
	},
	// PostHog's MOCK_DASHBOARD_ID_3 is 2, the same as MOCK_DASHBOARD_ID_2.
	{
		id: 25,
		content: "MOCK_ANNOTATION_DASHBOARD_SCOPED_3",
		date_marker: "2022-08-10T04:00:00.000Z",
		scope: "dashboard",
		insight_id: 2,
		dashboard_id: 2,
	},
];

/** A project with insights 1 to 4 and dashboards 1 and 2, and PostHog's mock annotations. */
async function overlayProject(): Promise<Project> {
	const p = project();
	for (const name of ["Pageviews", "Second", "Clicks", "New"]) await createInsight(p, name);
	await createDashboard(p, "One");
	await createDashboard(p, "Two");
	for (const mock of MOCKS) {
		p.work.annotations.state.sql.exec(
			`INSERT INTO annotations (id, content, date_marker, scope, insight_id, dashboard_id, creation_type,
				deleted, created_at, created_by, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'USR', 0, ?, 'admin', ?)`,
			mock.id,
			mock.content,
			Date.parse(mock.date_marker),
			mock.scope,
			mock.insight_id,
			mock.dashboard_id ?? null,
			p.now(),
			p.now(),
		);
	}
	return p;
}

/** What `?insight=` answers, as the overlay's `relevantAnnotations`: their contents, any order. */
async function relevant(p: Project, query: string): Promise<string[]> {
	return (await list(p, `?${query}`)).map((one) => one.content as string).sort();
}

const contents = (...names: string[]) => [...names].sort();

describe("relevantAnnotations (annotationsOverlayLogic.test.ts)", () => {
	const YEAR = "date_from=2022-01-01&date_to=2023-01-01";

	it("returns annotations scoped to the insight for a saved insight", async () => {
		const p = await overlayProject();
		expect(await relevant(p, `insight=1&dashboard=1&${YEAR}`)).toEqual(
			contents(
				// The annotation scoped to insight 3 should be omitted
				"MOCK_ANNOTATION_ORG_SCOPED",
				"MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_3",
				"MOCK_ANNOTATION_PROJECT_SCOPED",
				"MOCK_ANNOTATION_INSIGHT_1_SCOPED",
				"MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_1",
				"MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_1",
				"MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_3",
				"MOCK_ANNOTATION_DASHBOARD_SCOPED",
			),
		);
	});

	it("returns annotations scoped to the dashboard or matching insight", async () => {
		const p = await overlayProject();
		// The insight by its short id, as a path takes it.
		const insight = (await p.call("GET", "/v0/insights/1")).body.short_id as string;
		expect(await relevant(p, `insight=${insight}&dashboard=1&${YEAR}`)).toEqual(
			contents(
				"MOCK_ANNOTATION_ORG_SCOPED",
				"MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_3",
				"MOCK_ANNOTATION_PROJECT_SCOPED",
				"MOCK_ANNOTATION_INSIGHT_1_SCOPED",
				"MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_1",
				"MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_1",
				"MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_3",
				"MOCK_ANNOTATION_DASHBOARD_SCOPED",
			),
		);
	});

	it("returns only annotations scoped to the dashboard when insight id doesn't match", async () => {
		const p = await overlayProject();
		expect(await relevant(p, `insight=2&dashboard=2&${YEAR}`)).toEqual(
			contents(
				"MOCK_ANNOTATION_ORG_SCOPED",
				"MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_3",
				"MOCK_ANNOTATION_PROJECT_SCOPED",
				"MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_1",
				"MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_1",
				"MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_3",
				// dashboard id matches
				"MOCK_ANNOTATION_DASHBOARD_SCOPED_2",
				// insightNumericId == dashboard_item for 3
				"MOCK_ANNOTATION_DASHBOARD_SCOPED_3",
			),
		);
	});

	it("returns annotations scoped to the project for a new insight", async () => {
		// Adapted: a saved insight no annotation names and on no dashboard, as PostHog's unsaved one.
		const p = await overlayProject();
		expect(await relevant(p, `insight=4&${YEAR}`)).toEqual(
			contents(
				"MOCK_ANNOTATION_ORG_SCOPED",
				"MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_3",
				"MOCK_ANNOTATION_PROJECT_SCOPED",
				"MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_1",
				"MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_1",
				"MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_3",
			),
		);
	});

	describe("narrows to annotations with the $annotationsScope scope", () => {
		const cases: Array<[string, string[]]> = [
			[
				"organization",
				[
					"MOCK_ANNOTATION_ORG_SCOPED",
					"MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_3",
					"MOCK_ANNOTATION_ORG_SCOPED_FROM_INSIGHT_1",
				],
			],
			[
				"project",
				[
					"MOCK_ANNOTATION_PROJECT_SCOPED",
					"MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_1",
					"MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_3",
				],
			],
		];
		for (const [scope, expected] of cases) {
			it(`narrows to annotations with the ${scope} scope`, async () => {
				const p = await overlayProject();
				expect(await relevant(p, `insight=1&dashboard=1&scope=${scope}&${YEAR}`)).toEqual(
					contents(...expected),
				);
			});
		}
	});

	it("excludes annotations that are outside of insight date range", async () => {
		const p = await overlayProject();
		expect(await relevant(p, "insight=4&date_from=2022-09-01&date_to=2022-10-01")).toEqual([
			// This is the only September annotation
			"MOCK_ANNOTATION_PROJECT_SCOPED_FROM_INSIGHT_3",
		]);
	});
});

describe("annotations: plovent's own", () => {
	it("scopes one to the project unless said, and needs an insight's or a dashboard's pointer", async () => {
		const p = project();
		const made = await create(p, { content: "deploy", date_marker: "2026-10-01T09:00:00Z" });
		expect(made.scope).toBe("project");
		const noInsight = await create(p, { content: "x", scope: "dashboard_item" }, 400);
		expect(noInsight).toMatchObject({ code: "missing_field", attr: "dashboard_item" });
		const noDashboard = await create(p, { content: "x", scope: "dashboard" }, 400);
		expect(noDashboard).toMatchObject({ code: "missing_field", attr: "dashboard_id" });
		// Taking the pointer away from its scope is refused too.
		const insight = await createInsight(p);
		const scoped = await create(p, {
			content: "x",
			scope: "dashboard_item",
			dashboard_item: insight,
		});
		const unpointed = await p.call("PATCH", `/v0/annotations/${scoped.id as number}`, {
			dashboard_item: null,
		});
		expect(unpointed.status).toBe(400);
		expect(unpointed.body.attr).toBe("dashboard_item");
	});

	it("refuses a date-time without its offset, and a read-only field by name", async () => {
		const p = project();
		const naive = await create(p, { content: "x", date_marker: "2026-10-01T09:00:00" }, 400);
		expect(naive).toMatchObject({ attr: "date_marker" });
		const readOnly = await create(p, { content: "x", insight_name: "y" }, 400);
		expect(readOnly).toMatchObject({ code: "unknown_field", attr: "insight_name" });
		const deleted = await create(p, { content: "x", deleted: true }, 400);
		expect(deleted).toMatchObject({ code: "unknown_field", attr: "deleted" });
		const relative = await p.call("GET", "/v0/annotations?date_from=-7d");
		expect(relative.status).toBe(200);
	});

	it("searches as DRF splits a search: every term, any case, a quoted phrase whole", async () => {
		const p = project();
		annotationRecord(p, { content: "Released v2, checkout", scope: "project" });
		annotationRecord(p, { content: "checkout released", scope: "project" });
		annotationRecord(p, { content: null, scope: "project" });
		const search = async (term: string) =>
			(await list(p, `?search=${encodeURIComponent(term)}`)).map((one) => one.content).sort();
		expect(await search("RELEASED checkout")).toEqual([
			"Released v2, checkout",
			"checkout released",
		]);
		expect(await search("released,v2")).toEqual(["Released v2, checkout"]);
		expect(await search('"checkout released"')).toEqual(["checkout released"]);
		expect(await search("nothing")).toEqual([]);
	});

	it("pages through a search, and refuses a cursor asked with other parameters", async () => {
		const p = project();
		for (let i = 0; i < 5; i++) annotationRecord(p, { content: `deploy ${i}`, scope: "project" });
		annotationRecord(p, { content: "incident", scope: "project" });
		const first = await p.call("GET", "/v0/annotations?search=deploy&limit=2");
		const seen = (first.body.annotations as Json[]).map((one) => one.content);
		let cursor = first.body.next_cursor as string | null;
		while (cursor) {
			const next = await p.call("GET", `/v0/annotations?search=deploy&limit=2&cursor=${cursor}`);
			seen.push(...(next.body.annotations as Json[]).map((one) => one.content));
			cursor = next.body.next_cursor as string | null;
		}
		expect(seen).toEqual(["deploy 4", "deploy 3", "deploy 2", "deploy 1", "deploy 0"]);
		const other = await p.call(
			"GET",
			`/v0/annotations?search=incident&cursor=${first.body.next_cursor as string}`,
		);
		expect(other.status).toBe(400);
		expect(other.body.attr).toBe("cursor");
	});

	it("draws on a chart only what is shown and dated, and needs the insight with a dashboard", async () => {
		const p = project();
		const insight = await createInsight(p);
		annotationRecord(p, {
			content: "shown",
			scope: "project",
			date_marker: Date.parse("2026-09-01"),
		});
		annotationRecord(p, {
			content: "hidden",
			scope: "project",
			date_marker: Date.parse("2026-09-01"),
			hidden_in_user_interface: true,
		});
		annotationRecord(p, { content: "undated", scope: "project" });
		expect((await list(p, `?insight=${insight}`)).map((one) => one.content)).toEqual(["shown"]);
		const lone = await p.call("GET", "/v0/annotations?dashboard=1");
		expect(lone.status).toBe(400);
		expect(lone.body.attr).toBe("insight");
		const unknown = await p.call("GET", "/v0/annotations?insight=nope");
		expect(unknown.status).toBe(400);
		expect(unknown.body.attr).toBe("insight");
	});

	it("brings a deleted one back with a change, and hides it from everything else", async () => {
		const p = project();
		const made = await create(p, { content: "oops" });
		const id = made.id as number;
		expect((await p.call("PATCH", `/v0/annotations/${id}`, { deleted: true })).status).toBe(200);
		expect((await p.call("GET", `/v0/annotations/${id}`)).status).toBe(404);
		expect(await list(p)).toEqual([]);
		const back = await p.call("PATCH", `/v0/annotations/${id}`, { deleted: false });
		expect(back.status).toBe(200);
		expect(back.body.deleted).toBe(false);
	});

	it("needs the annotation scopes, and the library object", async () => {
		const p = project();
		const reader = await p.issue(["annotation:read"]);
		expect((await p.call("GET", "/v0/annotations", undefined, reader)).status).toBe(200);
		const write = await p.call("POST", "/v0/annotations", { content: "x" }, reader);
		expect(write.status).toBe(403);
		expect(write.body).toMatchObject({
			code: "missing_scope",
			extra: { scope: "annotation:write" },
		});
		const bare = libraryProject(nodeSql(), { noLibrary: true });
		const off = await bare.call("GET", "/v0/annotations");
		expect(off.status).toBe(404);
		expect(off.body.code).toBe("not_configured");
	});
});
