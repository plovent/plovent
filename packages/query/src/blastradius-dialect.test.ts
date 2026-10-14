/**
 * Whom a flag's rule reaches (`blastradius.ts`) as Basin SQL takes it, and
 * run in DataFusion, its engine, over the rows DuckDB answers from, with
 * the same counts: people's latest versions, a negated condition, any of a
 * person's distinct ids, and groups by their latest version. PostHog's own
 * cases are the API's (`blastradius.node.test.ts`).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { groupsReachPlan, personsReachPlan, type ReachCondition } from "./blastradius.ts";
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
import type { PropertyFilter } from "./filters.ts";
import { unkept } from "./project.fixture.ts";
import {
	type FixtureDistinctId,
	type FixtureGroup,
	type FixturePerson,
	writeFixture,
} from "./questions.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const T0 = Date.parse("2024-01-01T00:00:00Z");

const person = (
	id: string,
	properties: Record<string, unknown>,
	extra: Partial<FixturePerson> = {},
) =>
	({
		id,
		key: `k-${id}`,
		version: 1,
		properties,
		is_deleted: false,
		created_at: T0,
		is_identified: true,
		last_seen_at: null,
		...extra,
	}) satisfies FixturePerson;

const PERSONS: FixturePerson[] = [
	person("a", { plan: "free", seats: 1 }),
	person("a", { plan: "pro", seats: 30 }, { version: 2 }),
	person("b", { plan: "pro", seats: 5 }),
	person("b", { plan: "pro" }, { version: 2, is_deleted: true }),
	person("c", { plan: "free" }),
	person("d", {}),
];

const IDS: FixtureDistinctId[] = [
	{ distinct_id: "alias-a", person_id: "a", person_key: "k-a", version: 1, arrived_at: T0 },
	{ distinct_id: "alias-b", person_id: "a", person_key: "k-a", version: 1, arrived_at: T0 },
	// Moved to c since: its latest home is c's.
	{ distinct_id: "moved", person_id: "a", person_key: "k-a", version: 1, arrived_at: T0 },
	{ distinct_id: "moved", person_id: "c", person_key: "k-c", version: 2, arrived_at: T0 + 1 },
];

const group = (key: string, properties: Record<string, unknown>, version = 1): FixtureGroup => ({
	group_type: "organization",
	group_key: key,
	properties,
	created_at: T0,
	version,
});

const GROUPS: FixtureGroup[] = [
	group("org-prod-001", { tier: "free" }),
	group("org-prod-001", { tier: "enterprise" }, 2),
	group("org-staging-002", { tier: "startup" }),
	group("workspace-003", {}),
];

const exact = (key: string, value: string[], type: "person" | "group" = "person"): PropertyFilter =>
	({
		type,
		key,
		operator: "exact",
		value,
		...(type === "group" ? { group_type: "organization" } : {}),
	}) as PropertyFilter;

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	const pro: ReachCondition = { filter: exact("plan", ["pro"]) };
	const many: ReachCondition = {
		filter: { type: "person", key: "seats", operator: "gt", value: 10 } as PropertyFilter,
	};
	const ids = (value: string[], negated = false): ReachCondition => ({
		filter: {
			type: "event_metadata",
			key: "distinct_id",
			operator: "exact",
			value,
		} as PropertyFilter,
		on: "distinct_id",
		...(negated ? { negated: true } : {}),
	});
	return [
		["everyone", personsReachPlan([], given)],
		["people on pro, as they are now", personsReachPlan([pro], given)],
		[
			"people not on pro: a missing plan passes",
			personsReachPlan([{ ...pro, negated: true }], given),
		],
		[
			"not over ten seats: a missing count passes",
			personsReachPlan([{ ...many, negated: true }], given),
		],
		["by any of their distinct ids", personsReachPlan([ids(["alias-a", "alias-b"])], given)],
		["a distinct id by its latest home", personsReachPlan([ids(["moved"])], given)],
		["one of their ids is not these", personsReachPlan([ids(["alias-a"], true)], given)],
		["every group of the type", groupsReachPlan([], "organization", given)],
		[
			"groups by their latest version, and their key",
			groupsReachPlan(
				[
					{ filter: exact("tier", ["enterprise", "startup"], "group") },
					{
						filter: {
							type: "group",
							key: "$group_key",
							group_type: "organization",
							operator: "starts_with",
							value: ["org-"],
						} as PropertyFilter,
					},
				],
				"organization",
				given,
			),
		],
	];
}

describe("whom a rule reaches, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("whom a rule reaches, in both engines", () => {
	const dir = mkdtempSync(join(tmpdir(), "reach-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const engine = new DuckDbEngine({
		tables: writeFixture(
			{
				events: [],
				overrides: new Map(),
				overrideRows: [],
				persons: PERSONS,
				distinctIds: IDS,
				groups: GROUPS,
			},
			dir,
		),
	});
	const iso = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
	const tables: Record<string, FusionTable> = {
		persons: {
			columns: {
				project_id: "string",
				id: "string",
				key: "string",
				version: "int",
				properties: "string",
				is_deleted: "bool",
			},
			rows: PERSONS.map((p) => ({
				project_id: "test",
				id: p.id,
				key: p.key,
				version: p.version,
				properties: JSON.stringify(p.properties),
				is_deleted: p.is_deleted,
			})),
		},
		person_distinct_ids: {
			columns: { project_id: "string", distinct_id: "string", person_id: "string", version: "int" },
			rows: IDS.map((d) => ({
				project_id: "test",
				distinct_id: d.distinct_id,
				person_id: d.person_id,
				version: d.version,
			})),
		},
		groups: {
			columns: {
				project_id: "string",
				group_type: "string",
				group_key: "string",
				properties: "string",
				created_at: "timestamp",
				version: "int",
			},
			rows: GROUPS.map((g) => ({
				project_id: "test",
				group_type: g.group_type,
				group_key: g.group_key,
				properties: JSON.stringify(g.properties),
				created_at: iso(g.created_at),
				version: g.version,
			})),
		},
	};
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const expected = [3, 1, 2, 2, 1, 1, 2, 3, 2];
	for (const [i, [name, plan]] of duckPlans.entries()) {
		it(name, async () => {
			const duck = comparable((await engine.run(plan)).rows);
			const fusion = comparable(
				datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables),
			);
			expect(duck).toEqual([{ n: expected[i] }]);
			expect(fusion).toEqual(duck);
		});
	}
});
