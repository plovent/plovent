/**
 * Whom a flag reaches (API.md §5.45), through `handleApi` over DuckDB:
 * PostHog's `TestBlastRadius` (`products/feature_flags/backend/api/test/
 * test_feature_flag.py` at 0d892228384f, MIT), ported case by case with
 * its numbers, on Plovent's persons, groups and Rules v2 conditions; then
 * what is Plovent's own: a negated condition, a condition on another flag,
 * a flag's reach rule by rule, and a dry run's before and after.
 *
 * Not ported: the cases weighing a condition on another flag by its odds
 * (`FlagDependencyEstimator`), which Plovent counts as though it held; the
 * ClickHouse argMax modifier's; and the persons listing's.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import {
	type FixtureDistinctId,
	type FixtureGroup,
	type FixturePerson,
	writeFixture,
} from "@plovent/query/fixture";
import { personKeyFor } from "@plovent/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

type Json = Record<string, unknown>;

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const T0 = Date.parse("2023-01-01T00:00:00Z");

/** A person as `_create_person` makes one: their id, key, and properties. */
function person(name: string, properties: Json, extra: Partial<FixturePerson> = {}): FixturePerson {
	const id = `00000000-0000-4000-8000-${name.padStart(12, "0").slice(-12)}`;
	return {
		id,
		key: personKeyFor(id),
		version: 1,
		properties,
		is_deleted: false,
		created_at: T0,
		is_identified: true,
		last_seen_at: null,
		...extra,
	};
}

/** Their distinct ids, as `person_distinct_ids` keeps them. */
const idsOf = (one: FixturePerson, ids: readonly string[]): FixtureDistinctId[] =>
	ids.map((distinct_id) => ({
		distinct_id,
		person_id: one.id,
		person_key: one.key,
		version: 1,
		arrived_at: T0,
	}));

const group = (type: string, key: string, properties: Json, version = 1): FixtureGroup => ({
	group_type: type,
	group_key: key,
	properties,
	created_at: T0,
	version,
});

let root = "";
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "api-blast-radius-"));
});
afterAll(() => {
	if (root) rmSync(root, { recursive: true, force: true });
});

interface Data {
	persons?: FixturePerson[];
	distinctIds?: FixtureDistinctId[];
	groups?: FixtureGroup[];
	/** The project's group types, by index. */
	groupTypes?: string[];
	now?: number;
}

/** A deployment over these tables, with its flags in memory. */
async function deployment(data: Data) {
	const dir = mkdtempSync(join(root, "t-"));
	const tables = writeFixture(
		{
			events: [],
			overrides: new Map(),
			overrideRows: [],
			persons: data.persons ?? [],
			groups: data.groups ?? [],
			distinctIds: data.distinctIds ?? [],
		},
		dir,
	);
	const now = data.now ?? Date.parse("2026-10-08T12:00:00Z");
	const flags = new MemoryFlagStore();
	if (data.groupTypes) await flags.seeGroupTypes(data.groupTypes, now);
	const options = {
		tokens: new MemoryTokenStore(),
		now: () => now,
		engine: new DuckDbEngine({ tables }),
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" as const },
		flags,
	};
	const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			options,
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
	};
	/** `POST …/user_blast_radius`, as PostHog's tests post it. */
	const radius = async (condition: Json, groupTypeIndex?: number | null) => {
		const answer = await call("POST", "/v0/blast_radius", {
			condition,
			...(groupTypeIndex === undefined ? {} : { group_type_index: groupTypeIndex }),
		});
		return answer;
	};
	const counted = async (condition: Json, groupTypeIndex?: number | null) => {
		const { status, body } = await radius(condition, groupTypeIndex);
		expect(status, JSON.stringify(body)).toBe(200);
		return { affected: body.affected, total: body.total };
	};
	return { call, radius, counted, flags };
}

const tenGroups = (n: number) =>
	Array.from({ length: n }, (_, i) => person(`p${i}`, { group: `${i}` }));

const exact = (key: string, value: unknown, type = "person", extra: Json = {}) => ({
	key,
	type,
	value,
	operator: "exact",
	...extra,
});

describe.skipIf(!hasDuckDb())("PostHog's TestBlastRadius, ported", () => {
	it("test_user_blast_radius: 4 of 10, and the rollout's share", async () => {
		const d = await deployment({ persons: tenGroups(10) });
		const { status, body } = await d.radius({
			properties: [exact("group", [0, 1, 2, 3])],
			rollout_percentage: 25,
		});
		expect(status, JSON.stringify(body)).toBe(200);
		expect(body).toMatchObject({ affected: 4, total: 10, reached: 1, neutral: [] });
		expect(body.method).toContain("five minutes");
	});

	it("counts a request property's condition as though it held, as no person has one (Plovent's)", async () => {
		const d = await deployment({
			persons: [...tenGroups(4), person("p9", { group: "0", "$request.utm_source": "nope" })],
		});
		const { status, body } = await d.radius({
			properties: [exact("group", ["0", "1"]), exact("$request.utm_source", "google")],
		});
		expect(status, JSON.stringify(body)).toBe(200);
		expect(body).toMatchObject({
			affected: 3,
			total: 5,
			neutral: [
				"the request property $request.utm_source, which is each request's, not a person's",
			],
		});
	});

	it("test_user_blast_radius_rejects_unevaluable_filters: an event filter, a cohort id not a number, and a cohort not there", async () => {
		const d = await deployment({ persons: tenGroups(2) });
		const event = await d.radius({ properties: [exact("$browser", ["Chrome"], "event")] });
		expect(event.status).toBe(400);
		const notNumber = await d.radius({
			properties: [{ key: "id", type: "cohort", value: "not-a-cohort-id" }],
		});
		expect(notNumber.status).toBe(400);
		const missing = await d.radius({
			properties: [{ key: "id", type: "cohort", value: 999999999 }],
		});
		expect(missing.status, JSON.stringify(missing.body)).toBe(400);
	});

	it("test_user_blast_radius_with_relative_date_filters: `-10m` is ten months before now", async () => {
		const persons = Array.from({ length: 8 }, (_, i) =>
			person(`p${i}`, { group: `${i}`, created_at: `2023-0${i + 1}-04` }),
		);
		// PostHog's test travels to 2024-01-11.
		const d = await deployment({ persons, now: Date.parse("2024-01-11T00:00:00Z") });
		expect(
			await d.counted({
				properties: [
					{ key: "created_at", type: "person", value: "-10m", operator: "is_date_before" },
				],
				rollout_percentage: 100,
			}),
		).toEqual({ affected: 3, total: 8 });
	});

	it("test_user_blast_radius_with_zero_users", async () => {
		const d = await deployment({});
		expect(await d.counted({ properties: [exact("group", [0, 1, 2, 3])] })).toEqual({
			affected: 0,
			total: 0,
		});
	});

	it("test_user_blast_radius_with_zero_selected_users", async () => {
		const d = await deployment({ persons: tenGroups(5) });
		expect(await d.counted({ properties: [exact("group", [8])] })).toEqual({
			affected: 0,
			total: 5,
		});
	});

	it("test_user_blast_radius_with_all_selected_users", async () => {
		const d = await deployment({ persons: tenGroups(5) });
		expect(await d.counted({ properties: [], rollout_percentage: 100 })).toEqual({
			affected: 5,
			total: 5,
		});
	});

	it("test_user_blast_radius_with_distinct_id_filter: a person's distinct ids, not their properties", async () => {
		const persons = tenGroups(5);
		const distinctIds = persons.flatMap((one, i) => idsOf(one, [`person${i}`]));
		const d = await deployment({ persons, distinctIds });
		expect(await d.counted({ properties: [exact("distinct_id", ["person1", "person3"])] })).toEqual(
			{ affected: 2, total: 5 },
		);
	});

	it("test_user_blast_radius_with_distinct_id_filter_multiple_distinct_ids_per_person: counted once", async () => {
		const a = person("a", { group: "0" });
		const b = person("b", { group: "1" });
		const d = await deployment({
			persons: [a, b],
			distinctIds: [...idsOf(a, ["alias-a", "alias-b"]), ...idsOf(b, ["other"])],
		});
		expect(await d.counted({ properties: [exact("distinct_id", ["alias-a", "alias-b"])] })).toEqual(
			{ affected: 1, total: 2 },
		);
	});

	it("test_user_blast_radius_with_single_cohort: integers for the property, a dynamic cohort", async () => {
		const persons = Array.from({ length: 10 }, (_, i) => person(`p${i}`, { group: i }));
		const d = await deployment({ persons });
		const cohort = await d.call("POST", "/v0/cohorts", {
			name: "cohort1",
			filters: {
				properties: {
					type: "OR",
					values: [
						{
							type: "OR",
							values: [
								{ key: "group", value: "none", type: "person" },
								{ key: "group", value: ["1", "2", "3"], type: "person" },
							],
						},
					],
				},
			},
		});
		expect(cohort.status, JSON.stringify(cohort.body)).toBe(201);
		expect(
			await d.counted({
				properties: [{ key: "id", type: "cohort", value: cohort.body.id }],
				rollout_percentage: 50,
			}),
		).toEqual({ affected: 3, total: 10 });
	});

	it("test_user_blast_radius_with_multiple_precalculated_cohorts: both must hold", async () => {
		const d = await deployment({ persons: tenGroups(10) });
		const one = await d.call("POST", "/v0/cohorts", {
			name: "cohort1",
			filters: {
				properties: {
					type: "OR",
					values: [
						{
							type: "OR",
							values: [
								{ key: "group", value: "none", type: "person" },
								{ key: "group", value: ["1", "2", "3"], type: "person" },
							],
						},
					],
				},
			},
		});
		const two = await d.call("POST", "/v0/cohorts", {
			name: "cohort2",
			filters: {
				properties: {
					type: "OR",
					values: [
						{
							type: "OR",
							values: [{ key: "group", value: ["1", "2", "4", "5", "6"], type: "person" }],
						},
					],
				},
			},
		});
		expect(
			await d.counted({
				properties: [
					{ key: "id", type: "cohort", value: one.body.id },
					{ key: "id", type: "cohort", value: two.body.id },
				],
				rollout_percentage: 50,
			}),
		).toEqual({ affected: 2, total: 10 });
	});

	it("test_user_blast_radius_with_multiple_static_cohorts: a static cohort's people and a dynamic one's", async () => {
		const persons = tenGroups(10);
		const d = await deployment({ persons });
		const listed = await d.call("POST", "/v0/cohorts", { name: "static", is_static: true });
		expect(listed.status, JSON.stringify(listed.body)).toBe(201);
		await d.flags.recordMembers(
			listed.body.id as number,
			persons.slice(0, 3).map((one) => one.id),
			true,
			T0,
		);
		const dynamic = await d.call("POST", "/v0/cohorts", {
			name: "cohort2",
			filters: {
				properties: {
					type: "OR",
					values: [
						{
							type: "OR",
							values: [{ key: "group", value: ["1", "2", "4", "5", "6"], type: "person" }],
						},
					],
				},
			},
		});
		expect(
			await d.counted({
				properties: [
					{ key: "id", type: "cohort", value: listed.body.id },
					{ key: "id", type: "cohort", value: dynamic.body.id },
				],
				rollout_percentage: 50,
			}),
		).toEqual({ affected: 2, total: 10 });
	});

	it("test_user_blast_radius_with_dynamic_cohort: a cohort by email", async () => {
		const d = await deployment({
			persons: [
				person("p1", { email: "user@posthog.com" }),
				person("p2", { email: "user@example.com" }),
			],
		});
		const cohort = await d.call("POST", "/v0/cohorts", {
			name: "Dynamic cohort",
			filters: {
				properties: {
					type: "OR",
					values: [{ key: "email", type: "person", value: "@posthog.com", operator: "icontains" }],
				},
			},
		});
		expect(
			await d.counted({ properties: [{ key: "id", type: "cohort", value: cohort.body.id }] }),
		).toEqual({ affected: 1, total: 2 });
	});

	it("test_user_blast_radius_with_integer_property_values: 25 and '25' both match", async () => {
		const d = await deployment({
			persons: [
				person("p1", { age: 25, score: 100 }),
				person("p2", { age: "25", score: "100" }),
				person("p3", { age: 30, score: 200 }),
			],
		});
		expect(await d.counted({ properties: [exact("age", [25])] })).toEqual({
			affected: 2,
			total: 3,
		});
	});

	const ORGS = ["organization"];
	const orgs = (n: number, properties: (i: number) => Json, type = "organization") =>
		Array.from({ length: n }, (_, i) => group(type, `org:${i}`, properties(i)));

	it("test_user_blast_radius_with_groups: 4 of 10 organizations", async () => {
		const d = await deployment({
			groups: orgs(10, (i) => ({ industry: `${i}` })),
			groupTypes: ORGS,
		});
		expect(
			await d.counted(
				{
					properties: [exact("industry", [0, 1, 2, 3], "group", { group_type_index: 0 })],
					rollout_percentage: 25,
				},
				0,
			),
		).toEqual({ affected: 4, total: 10 });
	});

	it("test_user_blast_radius_with_groups_zero_selected", async () => {
		const d = await deployment({
			groups: orgs(5, (i) => ({ industry: `${i}` })),
			groupTypes: ORGS,
		});
		expect(
			await d.counted(
				{ properties: [exact("industry", [8], "group", { group_type_index: 0 })] },
				0,
			),
		).toEqual({ affected: 0, total: 5 });
	});

	it("test_user_blast_radius_with_groups_all_selected: a group's second version is still one group", async () => {
		const d = await deployment({
			groups: [
				...orgs(5, (i) => ({ industry: `${i}` }), "company"),
				group("company", "org:0", { industry: "updated" }, 2),
			],
			groupTypes: ["organization", "company"],
		});
		expect(await d.counted({ properties: [], rollout_percentage: 25 }, 1)).toEqual({
			affected: 5,
			total: 5,
		});
	});

	it("test_user_blast_radius_with_groups_multiple_queries: both conditions hold", async () => {
		const d = await deployment({
			groups: orgs(10, (i) => ({ industry: `${i}` })),
			groupTypes: ["organization", "company"],
		});
		expect(
			await d.counted(
				{
					properties: [
						exact("industry", [0, 1, 2, 3, 4], "group", { group_type_index: 0 }),
						exact("industry", [2, 3, 4, 5, 6], "group", { group_type_index: 0 }),
					],
				},
				0,
			),
		).toEqual({ affected: 3, total: 10 });
	});

	it("test_user_blast_radius_with_groups_incorrect_group_type: PostHog's 400", async () => {
		const d = await deployment({
			groups: orgs(10, (i) => ({ industry: `${i}` })),
			groupTypes: ["organization", "company"],
		});
		const { status, body } = await d.radius(
			{
				properties: [
					exact("industry", [0, 1, 2, 3, 4], "group", { group_type_index: 0 }),
					exact("industry", [2, 3, 4, 5, 6], "group", { group_type_index: 0 }),
				],
			},
			1,
		);
		expect(status).toBe(400);
		expect(body).toMatchObject({
			code: "invalid_input",
			detail: "Invalid group type index for feature flag condition.",
		});
	});

	it("test_user_blast_radius_with_group_key_property: by the key itself, exactly or contained", async () => {
		const d = await deployment({
			groups: [
				...orgs(10, (i) => ({ industry: `tech-${i}` })),
				group("organization", "special-workspace", { industry: "special" }),
			],
			groupTypes: ORGS,
		});
		expect(
			await d.counted(
				{
					properties: [exact("$group_key", "special-workspace", "group", { group_type_index: 0 })],
				},
				0,
			),
		).toEqual({ affected: 1, total: 11 });
		expect(
			await d.counted(
				{
					properties: [
						{
							key: "$group_key",
							type: "group",
							value: "org:",
							operator: "icontains",
							group_type_index: 0,
						},
					],
				},
				0,
			),
		).toEqual({ affected: 10, total: 11 });
	});

	describe("test_user_blast_radius_with_group_key_operators", () => {
		const cases: Array<[string, string, number]> = [
			["regex", "^org-(prod|staging)-\\d+$", 2],
			["not_regex", "^org-(prod|staging)-\\d+$", 1],
			["not_icontains", "ORG", 1],
			["starts_with", "org-", 2],
			["not_starts_with", "org-", 1],
			["ends_with", "001", 1],
			["not_ends_with", "001", 2],
		];
		it.each(cases)("%s", async (operator, value, affected) => {
			const d = await deployment({
				groups: [
					group("organization", "org-prod-001", {}),
					group("organization", "org-staging-002", {}),
					group("organization", "workspace-test-003", {}),
				],
				groupTypes: ORGS,
			});
			expect(
				await d.counted(
					{
						properties: [
							{ key: "$group_key", type: "group", value, operator, group_type_index: 0 },
						],
					},
					0,
				),
			).toEqual({ affected, total: 3 });
		});
	});

	it("test_user_blast_radius_with_group_key_and_regular_properties", async () => {
		const d = await deployment({
			groups: [
				group("organization", "org:premium", { plan: "enterprise" }),
				group("organization", "org:free", { plan: "free" }),
				group("organization", "workspace:premium", { plan: "enterprise" }),
			],
			groupTypes: ORGS,
		});
		expect(
			await d.counted(
				{
					properties: [
						{
							key: "$group_key",
							type: "group",
							value: "org:",
							operator: "icontains",
							group_type_index: 0,
						},
						exact("plan", "enterprise", "group", { group_type_index: 0 }),
					],
				},
				0,
			),
		).toEqual({ affected: 1, total: 3 });
	});

	const alphaBetaGamma = () => ({
		groups: ["org-alpha", "org-beta", "org-gamma"].map((key) => group("organization", key, {})),
		groupTypes: ORGS,
	});

	it("test_user_blast_radius_with_group_key_unsupported_operator: PostHog's 400", async () => {
		const d = await deployment(alphaBetaGamma());
		const { status, body } = await d.radius(
			{
				properties: [
					{ key: "$group_key", type: "group", value: "5", operator: "gt", group_type_index: 0 },
				],
			},
			0,
		);
		expect(status).toBe(400);
		expect(String(body.detail).toLowerCase()).toContain("not supported");
	});

	it("test_user_blast_radius_with_group_key_exact_list_values: any of them", async () => {
		const d = await deployment(alphaBetaGamma());
		expect(
			await d.counted(
				{
					properties: [
						exact("$group_key", ["org-alpha", "org-beta"], "group", { group_type_index: 0 }),
					],
				},
				0,
			),
		).toEqual({ affected: 2, total: 3 });
	});

	it("test_user_blast_radius_with_group_key_is_not_list_values: none of them", async () => {
		const d = await deployment(alphaBetaGamma());
		expect(
			await d.counted(
				{
					properties: [
						{
							key: "$group_key",
							type: "group",
							value: ["org-alpha", "org-beta"],
							operator: "is_not",
							group_type_index: 0,
						},
					],
				},
				0,
			),
		).toEqual({ affected: 1, total: 3 });
	});

	it.each(["icontains", "starts_with"])(
		"test_user_blast_radius_with_group_key_%s_list_values_raises_error",
		async (operator) => {
			const d = await deployment(alphaBetaGamma());
			const { status, body } = await d.radius(
				{
					properties: [
						{
							key: "$group_key",
							type: "group",
							value: ["alpha", "beta"],
							operator,
							group_type_index: 0,
						},
					],
				},
				0,
			);
			expect(status).toBe(400);
			expect(String(body.detail).toLowerCase()).toContain("does not support list values");
		},
	);

	it("test_user_blast_radius_with_semver_operators", async () => {
		const versions = ["0.9.0", "1.0.0", "1.2.0", "1.2.3", "1.2.5", "1.3.0", "2.0.0", "2.1.0"];
		const d = await deployment({
			persons: versions.map((version, i) => person(`v${i}`, { app_version: version })),
		});
		const by = async (operator: string, value: string) =>
			(
				await d.counted({
					properties: [{ key: "app_version", type: "person", value, operator }],
					rollout_percentage: 100,
				})
			).affected;
		expect(await by("semver_eq", "1.2.3")).toBe(1);
		expect(await by("semver_gt", "1.2.3")).toBe(4);
		expect(await by("semver_gte", "1.2.3")).toBe(5);
		expect(await by("semver_lt", "1.2.3")).toBe(3);
		expect(await by("semver_lte", "1.2.3")).toBe(4);
		expect(await by("semver_tilde", "1.2.3")).toBe(2);
		expect(await by("semver_caret", "1.2.3")).toBe(3);
		expect(await by("semver_wildcard", "1.2.*")).toBe(3);
		expect(await by("semver_wildcard", "1.*")).toBe(5);
	});

	it("test_user_blast_radius_with_semver_caret_0x_versions", async () => {
		const versions = ["0.0.1", "0.0.3", "0.0.5", "0.1.0", "0.2.3", "0.2.5", "0.3.0", "1.0.0"];
		const d = await deployment({
			persons: versions.map((version, i) => person(`v${i}`, { app_version: version })),
		});
		const caret = async (value: string) =>
			d.counted({
				properties: [{ key: "app_version", type: "person", value, operator: "semver_caret" }],
			});
		expect(await caret("0.2.3")).toEqual({ affected: 2, total: 8 });
		expect(await caret("0.0.3")).toEqual({ affected: 1, total: 8 });
	});

	it("test_user_blast_radius_with_semver_operators_on_groups", async () => {
		const versions = ["1.0.0", "1.5.0", "2.0.0", "2.5.0", "3.0.0"];
		const d = await deployment({
			groups: versions.map((version) =>
				group("organization", `org-${version}`, { min_version: version }),
			),
			groupTypes: ORGS,
		});
		expect(
			await d.counted(
				{
					properties: [
						{
							key: "min_version",
							type: "group",
							value: "2.0.0",
							operator: "semver_gte",
							group_type_index: 0,
						},
					],
				},
				0,
			),
		).toEqual({ affected: 3, total: 5 });
	});

	it("test_user_blast_radius_person_condition_separate_from_group_condition", async () => {
		const d = await deployment({
			persons: Array.from({ length: 10 }, (_, i) =>
				person(`p${i}`, { plan: i < 6 ? "pro" : "free" }),
			),
			groups: orgs(8, (i) => ({ size: i < 3 ? "enterprise" : "startup" })),
			groupTypes: ORGS,
		});
		expect(await d.counted({ properties: [exact("plan", ["pro"])] }, null)).toEqual({
			affected: 6,
			total: 10,
		});
		expect(
			await d.counted(
				{ properties: [exact("size", ["enterprise"], "group", { group_type_index: 0 })] },
				0,
			),
		).toEqual({ affected: 3, total: 8 });
	});

	it("test_user_blast_radius_cohort_condition_and_group_condition_separate", async () => {
		const d = await deployment({
			persons: Array.from({ length: 8 }, (_, i) =>
				person(`p${i}`, { plan: i < 5 ? "pro" : "free" }),
			),
			groups: orgs(4, (i) => ({ tier: i < 2 ? "enterprise" : "startup" })),
			groupTypes: ORGS,
		});
		const cohort = await d.call("POST", "/v0/cohorts", {
			name: "Pro users",
			filters: {
				properties: {
					type: "AND",
					values: [
						{
							type: "AND",
							values: [{ key: "plan", value: ["pro"], type: "person", operator: "exact" }],
						},
					],
				},
			},
		});
		expect(
			await d.counted({ properties: [{ key: "id", type: "cohort", value: cohort.body.id }] }, null),
		).toEqual({ affected: 5, total: 8 });
		expect(
			await d.counted(
				{ properties: [exact("tier", ["enterprise"], "group", { group_type_index: 0 })] },
				0,
			),
		).toEqual({ affected: 2, total: 4 });
	});
});

describe.skipIf(!hasDuckDb())("Plovent's own", () => {
	it("reads people as they are now: their latest version, the erased and merged-away left out", async () => {
		const d = await deployment({
			persons: [
				person("a", { plan: "free" }),
				person("a", { plan: "pro" }, { version: 2 }),
				person("b", { plan: "pro" }),
				person("b", { plan: "pro" }, { version: 2, is_deleted: true }),
				person("c", { plan: "free" }),
			],
		});
		expect(await d.counted({ properties: [exact("plan", "pro")] })).toEqual({
			affected: 1,
			total: 2,
		});
	});

	it("counts a negated condition as a flag inverts it: a missing property passes", async () => {
		const d = await deployment({
			persons: [
				person("a", { plan: "pro", seats: 20 }),
				person("b", { plan: "free", seats: 2 }),
				person("c", {}),
			],
		});
		expect(
			await d.counted({ properties: [exact("plan", "pro", "person", { negation: true })] }),
		).toEqual({
			affected: 2,
			total: 3,
		});
		expect(
			await d.counted({
				properties: [{ key: "seats", type: "person", value: 10, operator: "gt", negation: true }],
			}),
		).toEqual({ affected: 2, total: 3 });
	});

	it("counts a condition on another flag as though it held, and says so", async () => {
		const d = await deployment({ persons: tenGroups(4) });
		const { body } = await d.radius({
			properties: [
				exact("group", ["1", "2"]),
				{ key: "beta", type: "flag", value: true, operator: "flag_evaluates_to" },
			],
		});
		expect(body).toMatchObject({ affected: 2, total: 4, neutral: ["the value of the flag beta"] });
	});

	it("refuses a group's property in a flag of people", async () => {
		const d = await deployment({ persons: tenGroups(2), groupTypes: ORGS_TYPES });
		const { status, body } = await d.radius({
			properties: [exact("size", "big", "group", { group_type_index: 0 })],
		});
		expect(status).toBe(400);
		expect(String(body.detail)).toContain("not counted in a flag of people");
	});

	it("counts a condition of the asker's choosing only for one who may ask questions too", async () => {
		const d = await deployment({ persons: tenGroups(10) });
		const made = await d.call("POST", "/v0/flags", {
			key: "beta",
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						rule_type: "targeted_release",
						targeting: { properties: [exact("group", ["0", "1"])] },
						value: true,
					},
				],
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const token = async (scopes: string[]) => {
			const issued = await d.call("POST", "/v0/tokens", { label: scopes.join(" "), scopes });
			expect(issued.status, JSON.stringify(issued.body)).toBe(201);
			return issued.body.token as string;
		};
		const body = { condition: { properties: [exact("group", ["0", "1", "2", "3"])] } };
		// A server library's key, PostHog's `local_evaluation`: the flags' scope alone. Whether
		// anyone holds a property is not its to ask, though PostHog's answers it that.
		const flagsOnly = await token(["feature_flag:read"]);
		const refused = await d.call("POST", "/v0/blast_radius", body, flagsOnly);
		expect(refused.status, JSON.stringify(refused.body)).toBe(403);
		expect(JSON.stringify(refused.body)).toContain("query:read");
		// A flag someone wrote is the flags' to show, its reach among it.
		const flags = await d.call("GET", "/v0/flags/beta/blast_radius", undefined, flagsOnly);
		expect(flags.status, JSON.stringify(flags.body)).toBe(200);
		expect(flags.body.total).toBe(10);
		// Nor a question's scope without the flags'.
		const questions = await d.call("POST", "/v0/blast_radius", body, await token(["query:read"]));
		expect(questions.status).toBe(403);
		const both = await d.call(
			"POST",
			"/v0/blast_radius",
			body,
			await token(["feature_flag:read", "query:read"]),
		);
		expect(both.status, JSON.stringify(both.body)).toBe(200);
		expect({ affected: both.body.affected, total: both.body.total }).toEqual({
			affected: 4,
			total: 10,
		});
	});

	it("answers a flag's reach rule by rule, and a dry run's before and after", async () => {
		const d = await deployment({ persons: tenGroups(10) });
		const made = await d.call("POST", "/v0/flags", {
			key: "beta",
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						rule_type: "targeted_release",
						targeting: { properties: [exact("group", ["0"])] },
						value: true,
					},
					{
						rule_type: "percentage_rollout",
						targeting: { properties: [exact("group", ["1", "2", "3", "4"])] },
						rollout_percentage: 50,
						on_rollout_miss: "return_default",
						value: true,
					},
				],
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const reach = await d.call("GET", "/v0/flags/beta/blast_radius");
		expect(reach.status, JSON.stringify(reach.body)).toBe(200);
		expect(reach.body).toMatchObject({
			key: "beta",
			reached: 3,
			total: 10,
			rules: [
				{ rule_type: "targeted_release", matched: 1, share: 100, reached: 1 },
				{ rule_type: "percentage_rollout", matched: 4, share: 50, reached: 2 },
			],
		});
		const dry = await d.call("POST", "/v0/flags/beta/rollout", {
			rollout_percentage: 100,
			dry_run: true,
		});
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		expect(dry.body).toMatchObject({
			dry_run: true,
			reach: { available: true, before: 3, after: 5, total: 10 },
		});
		const off = await d.call("POST", "/v0/flags/beta/disable", { dry_run: true });
		expect(off.body).toMatchObject({ reach: { before: 3, after: 0 } });
		// Nothing was written.
		expect((await d.call("GET", "/v0/flags/beta/blast_radius")).body).toMatchObject({ reached: 3 });
	});

	it("answers a ship's dry run: the experiment as it would be, its variants' reach, nothing written", async () => {
		const d = await deployment({ persons: tenGroups(10) });
		const made = await d.call("POST", "/v0/experiments", {
			name: "Checkout",
			feature_flag_key: "checkout-exp",
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		expect((await d.call("POST", `/v0/experiments/${id}/launch`, {})).status).toBe(200);
		const flag = (await d.call("GET", "/v0/flags/checkout-exp")).body as {
			filters: { rules: Array<{ rollout_percentage: number }> };
		};
		const share = flag.filters.rules[0]?.rollout_percentage ?? 0;
		const shipped = await d.call("POST", `/v0/experiments/${id}/ship_variant`, {
			variant_key: "test",
			dry_run: true,
		});
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
		const everyone = Math.round((10 * share) / 100);
		expect(shipped.body).toMatchObject({
			dry_run: true,
			reach: {
				available: true,
				before: everyone,
				after: everyone,
				variants: { test: { after: everyone }, control: { after: 0 } },
			},
		});
		expect(shipped.body.end_date).not.toBeNull();
		const read = await d.call("GET", `/v0/experiments/${id}`);
		expect(read.body.end_date).toBeNull();
		const all = await d.call("POST", `/v0/experiments/${id}/ship_variant`, {
			variant_key: "test",
			release_to_everyone: true,
			dry_run: true,
		});
		expect(all.body).toMatchObject({ reach: { after: 10 } });
	});
});

const ORGS_TYPES = ["organization"];

describe.skipIf(!hasDuckDb())("a change request on a cohort flags read (§5.45)", () => {
	it("says whom the running flags reading it reach now", async () => {
		const persons = Array.from({ length: 10 }, (_, i) => person(`p${i}`, { group: i }));
		const d = await deployment({ persons });
		const some = (values: string[]) => ({
			properties: {
				type: "OR",
				values: [{ type: "OR", values: [{ key: "group", value: values, type: "person" }] }],
			},
		});
		const cohort = await d.call("POST", "/v0/cohorts", {
			name: "Some",
			filters: some(["1", "2", "3"]),
		});
		expect(cohort.status, JSON.stringify(cohort.body)).toBe(201);
		const flag = await d.call("POST", "/v0/flags", {
			key: "beta",
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						rule_type: "targeted_release",
						value: true,
						targeting: { properties: [{ type: "cohort", key: "id", value: cohort.body.id }] },
					},
				],
			},
		});
		expect(flag.status, JSON.stringify(flag.body)).toBe(201);
		const agent = await d.call("POST", "/v0/tokens", {
			label: "an agent",
			scopes: ["cohort:read", "cohort:write"],
		});
		const asked = await d.call(
			"PATCH",
			`/v0/cohorts/${cohort.body.id}`,
			{ filters: some(["1", "2", "3", "4", "5"]) },
			agent.body.token as string,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		const request = asked.body.request as { refused: { code: string; detail: string } };
		expect(request.refused.code).toBe("agent_cohort_read");
		expect(request.refused.detail).toContain("They reach now: beta about 3 of 10 people.");
	});
});
