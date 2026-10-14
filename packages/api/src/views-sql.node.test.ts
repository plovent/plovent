/**
 * A view's parents, and views read inside views (API.md §5.37), held to
 * PostHog's tests at `938cae8f0d` (MIT):
 * `products/data_warehouse/backend/models/test/test_modeling.py`'s
 * `test_get_parents_from_model_query` rows and its `TestBoundedResolver`.
 * Parents are what the compile reads itself, in any subquery, CTEs expanded
 * where read (`Compiled.reads`); a view read is compiled with the views being
 * compiled as its stack — one met again is a cycle, 32 deep the most.
 *
 * Where plovent differs: no table functions, `WITH RECURSIVE`, `VALUES` or
 * `PREWHERE` (refused, §6.1); `count()` is `count(*)`; views nest 32 deep
 * at most, where PostHog's bound is 100, as DataFusion's parser takes no more.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { compileSql, SqlError, useParser } from "@plovent/sql";
import type { StoredView } from "@plovent/warehouse";
import { describe, expect, it } from "vitest";
import { viewsInSql } from "./views.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const NOW = Date.parse("2026-10-01T00:00:00Z");
const WINDOW = { from: "2026-09-01", to: "2026-10-01" };

function view(name: string, query: string): StoredView {
	return {
		id: `id-${name}`,
		name,
		deleted: false,
		deleted_at: null,
		deleted_name: null,
		query: { kind: "sql", query, window: WINDOW },
		query_revision: "r",
		description: null,
		columns: [],
		sync_frequency: null,
		max_bytes: null,
		incremental: null,
		incremental_state: null,
		is_materialized: false,
		table: null,
		generation: 0,
		status: null,
		last_run: null,
		suspended: null,
		suspension_reset: null,
		owes_rebuild: null,
		lineage_issue: null,
		origin: "data_warehouse",
		created_by: null,
		created_at: NOW,
		updated_at: NOW,
	};
}

/** PostHog's `get_parents_from_model_query`: what `text` reads, compiled as the view `caller`. */
function parents(text: string, views: StoredView[] = [], caller = "test_model"): Set<string> {
	const compiled = compileSql(
		{
			query: text,
			project_id: "test",
			window: { from: new Date("2026-09-01"), to: new Date("2026-10-01") },
			views: viewsInSql(
				views,
				{
					clock: { now: NOW, weekStart: "sunday" },
					warehouse: [],
					revenue: [],
					materialized: false,
				},
				[caller],
			),
		},
		{ dialect: "duckdb" },
	);
	return new Set([...compiled.reads.tables, ...compiled.reads.warehouse, ...compiled.reads.views]);
}

const refusedWith = (text: string, views: StoredView[] = [], caller = "test_model") => {
	try {
		parents(text, views, caller);
	} catch (error) {
		expect(error).toBeInstanceOf(SqlError);
		return (error as SqlError).message;
	}
	throw new Error("not refused");
};

describe("test_modeling.py: TestModelPath.test_get_parents_from_model_query", () => {
	it.each([
		["select events.*, persons.* from events, persons", ["events", "persons"]],
		[
			"with cte as (select * from events), cte2 as (select * from cte), cte3 as (select 1) select * from cte2",
			["events"],
		],
		["select 1", []],
		[
			"select * from ( select events.*, num.* from events inner join ( select 1 as number ) num on 1 = 1 )",
			["events"],
		],
		["select * from (select * from (select * from (select * from events)))", ["events"]],
		["select * from ( select 'x' as number union all select event from events )", ["events"]],
		[
			"WITH cte AS (SELECT * FROM events) SELECT * FROM cte UNION ALL SELECT * FROM cte",
			["events"],
		],
		[
			"WITH cte AS (SELECT event, person_id FROM events GROUP BY event, person_id) SELECT p.id, c.event FROM persons p JOIN cte c ON p.id = c.person_id",
			["events", "persons"],
		],
		[
			"WITH outer_cte AS ( WITH inner_data AS ( SELECT event, person_id FROM events GROUP BY event, person_id ), inner_agg AS ( SELECT person_id, count(*) AS cnt FROM inner_data GROUP BY person_id ) SELECT p.id, ia.cnt FROM persons p JOIN inner_agg ia ON p.id = ia.person_id ) SELECT * FROM outer_cte",
			["events", "persons"],
		],
		[
			"WITH cte AS ( WITH cte AS ( SELECT event, person_id FROM events GROUP BY event, person_id ), agg AS ( SELECT person_id, count(*) AS cnt FROM cte GROUP BY person_id ) SELECT p.id, a.cnt FROM persons p JOIN agg a ON p.id = a.person_id ) SELECT * FROM cte",
			["events", "persons"],
		],
		["select event from events where person_id in (select id from persons)", ["events", "persons"]],
		["select event, (select count(*) from persons) as total from events", ["events", "persons"]],
		[
			"select event, count(*) as c from events group by event having count(*) > (select count(*) from persons)",
			["events", "persons"],
		],
		["select event from events order by (select count(*) from persons)", ["events", "persons"]],
		[
			"with cte as (select id from persons) select event from events where person_id in (select id from cte)",
			["events", "persons"],
		],
		[
			"select a.event from events a join events b on a.person_id in (select id from persons)",
			["events", "persons"],
		],
	])("%s", (text, expected) => {
		expect(parents(text)).toEqual(new Set(expected));
	});

	it.each([
		["select number from numbers(10)", /`numbers\(…\)` is a table function/],
		[
			"WITH RECURSIVE cte AS ( SELECT 1 AS n UNION ALL SELECT n + 1 FROM cte WHERE n < 10 ) SELECT * FROM cte",
			/`WITH RECURSIVE` is not available here/,
		],
	])("refused here: %s", (text, message) => {
		expect(refusedWith(text)).toMatch(message);
	});

	it("test_get_parents_from_model_query_unknown_table_raises", () => {
		expect(refusedWith("select * from some_random_view")).toMatch(
			/`some_random_view` is not a table here/,
		);
	});
});

describe("test_modeling.py: TestBoundedResolver", () => {
	const DIAMOND = [
		view("shared", "select event from events"),
		view("mid", "select event from shared"),
	];
	const chain = (n: number) =>
		Array.from({ length: n }, (_, i) =>
			view(`v${i}`, i === 0 ? "select event from events" : `select * from v${i - 1}`),
		);
	const AB = [view("a", "select * from b"), view("b", "select * from a")];

	it.each([
		["self_join", "select a.* from shared a join shared b on 1=1", ["shared"]],
		["shared_joined_first", "select m.* from shared s join mid m on 1=1", ["shared", "mid"]],
		["shared_joined_second", "select m.* from mid m join shared s on 1=1", ["shared", "mid"]],
		["union_branches", "select * from shared union all select * from mid", ["shared", "mid"]],
	])("test_sibling_view_joins_resolve_without_cycle [%s]", (_row, text, expected) => {
		expect(parents(text, DIAMOND, "caller")).toEqual(new Set(expected));
	});

	it.each([
		["where", "select * from shared where event in (select event from mid)"],
		[
			"nested_in_from_subquery",
			"select * from (select * from shared where event in (select event from mid))",
		],
	])("test_view_read_from_a_subquery_is_a_parent [%s]", (_row, text) => {
		expect(parents(text, DIAMOND, "caller")).toEqual(new Set(["shared", "mid"]));
	});

	it("test_cycle_raises_typed_error_with_initial_view", () => {
		expect(refusedWith("select * from b", AB, "a")).toBe(
			"Circular dependency detected in view 'a'",
		);
	});

	it("test_ctes_inside_union_body_are_not_parents_when_walking_the_body", () => {
		const body =
			"with a as (select event from events), b as (select event from leaf) select event from a union all select event from b";
		const views = [view("leaf", "select event from events"), view("unioned", body)];
		expect(parents(body, views, "unioned")).toEqual(new Set(["events", "leaf"]));
	});

	it("test_cycle_through_union_bodied_view_raises", () => {
		const views = [
			view("u", "select event from events union all select event from w"),
			view("w", "select event from u"),
		];
		expect(refusedWith("select * from u", views, "caller")).toBe(
			"Circular dependency detected in view 'u' while resolving 'caller'",
		);
	});

	it("test_union_bodied_view_registers_as_parent_under_its_own_name", () => {
		const views = [
			view("leaf", "select event from events"),
			view("regular_view", "select event from leaf"),
			view("union_view", "select event from leaf union all select event from events"),
		];
		expect(parents("select * from regular_view", views, "caller")).toEqual(
			new Set(["regular_view"]),
		);
		expect(parents("select * from union_view", views, "caller")).toEqual(new Set(["union_view"]));
	});

	it("test_values_join_after_view_does_not_crash", () => {
		expect(
			parents("select 1 from shared s join (select 1 as n) v on 1=1", DIAMOND, "caller"),
		).toEqual(new Set(["shared"]));
		expect(
			refusedWith("select n from shared s cross join (values (1), (2)) as v(n)", DIAMOND, "caller"),
		).toMatch(/`VALUES` is not available/);
	});

	it("test_nested_non_initial_union_branch_with_own_cte", () => {
		expect(
			parents(
				"select event from events union all (with y as (select event from events) select event from y union all select event from y)",
				[],
				"nested_union",
			),
		).toEqual(new Set(["events"]));
	});

	it.each(["reservations_all", "some_other_view"])(
		"test_cte_shadowing_a_view_name_resolves_to_the_cte [%s]",
		(name) => {
			const views = [view(name, "select id from persons")];
			expect(
				parents(
					`with ${name} as (select event from events) select * from ${name}`,
					views,
					"reservations_all",
				),
			).toEqual(new Set(["events"]));
		},
	);

	it("test_depth_limit_raises_when_chain_too_deep", () => {
		expect(refusedWith("select * from v32", chain(33), "caller")).toBe(
			"View resolution depth 33 exceeded max 32 while resolving 'caller'",
		);
	});

	it("test_depth_limit_allows_chain_within_budget", () => {
		expect(parents("select * from v2", chain(3), "caller")).toEqual(new Set(["v2"]));
		// Thirty-two views deep, the most: each read inside the one before.
		expect(parents("select * from v31", chain(32), "caller")).toEqual(new Set(["v31"]));
	});

	it("test_bounded_resolver_errors_inherit_query_error", () => {
		expect(() => parents("select * from b", AB, "a")).toThrow(SqlError);
	});
});
