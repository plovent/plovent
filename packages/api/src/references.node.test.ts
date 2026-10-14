/**
 * What names an action (API.md §5.28): `GET /v0/actions/{id}/references`
 * and `GET /v0/actions?include_reference_count`, held to PostHog's tests of
 * its `references` action and `include_reference_count`, at `6e7cc9f`
 * (`products/actions/backend/api/test/test_action.py`). Each test is named
 * after PostHog's. Insights are kept in a project's real `LibraryDO`, on
 * `node:sqlite`; cohorts and destinations in its flag store.
 *
 * Asserted as PostHog asserts, but where plovent differs by design: the
 * references are `{"references": […]}`, without PostHog's `url` (there is no
 * app here to link to); and "another team" is another project, its own
 * object.
 *
 * Left out: experiments, which name no action here, and insights' legacy
 * `filters`, which this API never takes.
 */

import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject, type Project, type ProjectOptions } from "./library.fixture.ts";

const project = (options: ProjectOptions = {}) => libraryProject(nodeSql(), options);

async function createAction(p: Project, name = "test action"): Promise<number> {
	const made = await p.call("POST", "/v0/actions", { name, steps: [{ event: "$pageview" }] });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.id as number;
}

/** An insight whose trend counts the action. */
async function insightOn(
	p: Project,
	action: number,
	name: string | null = "My insight",
): Promise<Json> {
	const made = await p.call("POST", "/v0/insights", {
		name,
		question: { kind: "trend", series: [{ action }] },
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body;
}

/** A cohort of those who did the action lately, as PostHog's behavioural `event_type: "actions"`. */
async function cohortOn(p: Project, action: number, name = "My cohort"): Promise<number> {
	const made = await p.call("POST", "/v0/cohorts", {
		name,
		filters: {
			properties: {
				type: "AND",
				values: [
					{
						type: "AND",
						values: [
							{
								type: "behavioral",
								key: action,
								event_type: "actions",
								value: "performed_event",
								time_value: 30,
								time_interval: "day",
							},
						],
					},
				],
			},
		},
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.id as number;
}

/** A destination whose filters name the action, written to the store as `HogFunction.objects.create`. */
async function destinationOn(
	flags: MemoryFlagStore,
	action: number,
	fields: { id?: string; name?: string; deleted?: boolean } = {},
): Promise<string> {
	const id = fields.id ?? "0199a000-0000-7000-8000-000000000001";
	await flags.putHogFunction({
		id,
		type: "destination",
		name: fields.name ?? "My destination",
		description: "",
		created_at: Date.parse("2026-10-01T00:00:00Z"),
		created_by: "admin",
		updated_at: Date.parse("2026-10-01T00:00:00Z"),
		enabled: true,
		deleted: fields.deleted ?? false,
		hog: "",
		bytecode: null,
		inputs_schema: [],
		inputs: {},
		encrypted_inputs: null,
		filters: { actions: [{ id: String(action), type: "actions" }] },
		mappings: null,
		masking: null,
		icon_url: null,
		template_id: null,
		execution_order: null,
		version: 1,
	});
	return id;
}

async function references(p: Project, action: number): Promise<Json[]> {
	const got = await p.call("GET", `/v0/actions/${action}/references`);
	expect(got.status, JSON.stringify(got.body)).toBe(200);
	return got.body.references as Json[];
}

async function counts(p: Project): Promise<Map<unknown, unknown>> {
	const listed = await p.call("GET", "/v0/actions?include_reference_count=1");
	expect(listed.status, JSON.stringify(listed.body)).toBe(200);
	return new Map((listed.body.actions as Json[]).map((one) => [one.id, one.reference_count]));
}

describe("test_action.py: TestActionApi, references", () => {
	it("test_references_returns_insight_using_action", async () => {
		const p = project();
		const action = await createAction(p);
		const insight = await insightOn(p, action);
		const found = await references(p, action);
		expect(found).toEqual([
			{
				type: "insight",
				id: insight.short_id,
				name: "My insight",
				created_at: "2026-10-02T12:00:00Z",
				created_by: expect.any(String),
			},
		]);
	});

	it("test_references_returns_cohort_using_action", async () => {
		const p = project();
		const action = await createAction(p);
		const cohort = await cohortOn(p, action);
		expect(await references(p, action)).toMatchObject([
			{ type: "cohort", name: "My cohort", id: String(cohort) },
		]);
	});

	it("test_references_returns_hog_function_using_action", async () => {
		const flags = new MemoryFlagStore();
		const p = project({ flags });
		const action = await createAction(p);
		const fn = await destinationOn(flags, action);
		expect(await references(p, action)).toMatchObject([
			{ type: "hog_function", name: "My destination", id: fn },
		]);
	});

	it("test_references_returns_empty_list_when_no_references", async () => {
		const p = project();
		const action = await createAction(p, "orphan action");
		expect(await references(p, action)).toEqual([]);
	});

	it("test_references_does_not_return_deleted_insights", async () => {
		const p = project();
		const action = await createAction(p);
		const insight = await insightOn(p, action, "Deleted insight");
		await p.call("PATCH", `/v0/insights/${insight.id}`, { deleted: true });
		expect(await references(p, action)).toEqual([]);
	});

	it("test_references_does_not_return_deleted_cohorts", async () => {
		const p = project();
		const action = await createAction(p);
		const cohort = await cohortOn(p, action, "Deleted cohort");
		expect((await p.call("DELETE", `/v0/cohorts/${cohort}`)).status).toBeLessThan(300);
		expect(await references(p, action)).toEqual([]);
	});

	it("test_references_does_not_return_deleted_hog_functions", async () => {
		const flags = new MemoryFlagStore();
		const p = project({ flags });
		const action = await createAction(p);
		await destinationOn(flags, action, { name: "Deleted destination", deleted: true });
		expect(await references(p, action)).toEqual([]);
	});

	it("test_references_matches_action_id_stored_as_string", async () => {
		const flags = new MemoryFlagStore();
		const p = project({ flags });
		const action = await createAction(p);
		const fn = await destinationOn(flags, action, { name: "String ID destination" });
		expect((await references(p, action)).map((one) => [one.type, one.id])).toEqual([
			["hog_function", fn],
		]);
	});

	it("test_references_does_not_return_other_team_resources", async () => {
		const p = project();
		const other = project({ id: "other" });
		const action = await createAction(p);
		await insightOn(other, await createAction(other), "Other team insight");
		expect(await references(p, action)).toEqual([]);
	});
});

describe("test_action.py: TestActionApi, include_reference_count", () => {
	it("test_include_reference_count_param_adds_count_to_list", async () => {
		const p = project();
		const action = await createAction(p, "action with refs");
		await insightOn(p, action, "Referencing insight");
		expect((await counts(p)).get(action)).toBe(1);
	});

	it("test_list_without_include_reference_count_omits_count", async () => {
		const p = project();
		await createAction(p, "some action");
		const listed = await p.call("GET", "/v0/actions");
		const actions = listed.body.actions as Json[];
		expect(actions.length).toBeGreaterThan(0);
		for (const one of actions) expect(one).not.toHaveProperty("reference_count");
	});

	it("test_include_reference_count_returns_correct_counts_for_multiple_actions", async () => {
		const p = project();
		const withRefs = await createAction(p, "action with refs");
		const withoutRefs = await createAction(p, "action without refs");
		await insightOn(p, withRefs, "Referencing insight");
		const counted = await counts(p);
		expect(counted.get(withRefs)).toBe(1);
		expect(counted.get(withoutRefs)).toBe(0);
	});

	it("test_include_reference_count_counts_across_all_resource_types (an insight, a cohort, a destination: no experiment)", async () => {
		const flags = new MemoryFlagStore();
		const p = project({ flags });
		const action = await createAction(p, "widely used action");
		await insightOn(p, action, "Insight ref");
		await cohortOn(p, action, "Cohort ref");
		await destinationOn(flags, action, { name: "Hog function ref" });
		expect((await counts(p)).get(action)).toBe(3);
		expect((await references(p, action)).map((one) => one.type)).toEqual([
			"insight",
			"cohort",
			"hog_function",
		]);
	});
});

describe("references (plovent's own)", () => {
	it("follows an insight's question as it is rewritten, and its behavioural filters too", async () => {
		const p = project();
		const first = await createAction(p, "first");
		const second = await createAction(p, "second");
		const insight = await insightOn(p, first);
		const changed = await p.call("PATCH", `/v0/insights/${insight.id}`, {
			question: {
				kind: "trend",
				series: [{ event: "$pageview" }],
				filters: [
					{
						type: "behavioral",
						key: second,
						event_type: "actions",
						value: "performed_event",
						time_value: 30,
						time_interval: "day",
					},
				],
			},
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(await references(p, first)).toEqual([]);
		expect((await references(p, second)).map((one) => one.id)).toEqual([insight.short_id]);
	});

	it("lists each kind by id, an insight by its name, else its derived name, else `Unnamed`", async () => {
		const p = project();
		const action = await createAction(p);
		const named = await insightOn(p, action, "named");
		const unnamed = await insightOn(p, action, null);
		const derived = await p.call("POST", "/v0/insights", {
			derived_name: "Pageviews of the action",
			question: { kind: "trend", series: [{ action }] },
		});
		expect((await references(p, action)).map((one) => [one.id, one.name])).toEqual([
			[named.short_id, "named"],
			[unnamed.short_id, "Unnamed"],
			[derived.body.short_id, "Pageviews of the action"],
		]);
	});

	it("is the action's: none there, 404; `action:read` reads them", async () => {
		const p = project();
		expect((await p.call("GET", "/v0/actions/99/references")).status).toBe(404);
		const action = await createAction(p);
		const token = await p.issue(["action:read"]);
		expect((await p.call("GET", `/v0/actions/${action}/references`, undefined, token)).status).toBe(
			200,
		);
		const other = await p.issue(["insight:read"]);
		expect(
			(await p.call("GET", `/v0/actions/${action}/references`, undefined, other)).body,
		).toMatchObject({
			code: "missing_scope",
			extra: { scope: "action:read" },
		});
	});

	it("lists cohorts and destinations where the deployment keeps no insights", async () => {
		const p = project({ noLibrary: true });
		const action = await createAction(p);
		await cohortOn(p, action);
		expect((await references(p, action)).map((one) => one.type)).toEqual(["cohort"]);
		expect((await counts(p)).get(action)).toBe(1);
	});
});
